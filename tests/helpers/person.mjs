// Shared test sign-in helper for both sign-in modes.
// With CC_PERSON_LOGIN=1 it seeds a Center person and access session, the
// same records the People plans create, and returns the access cookie. With
// sign-in off it creates the legacy D13 user and session cookie. Test setup
// replaces its own cookie maker with one call here instead of hand-writing
// either sign-in path 132 times.
import { personLoginEnabled, permissionsForRole } from "../../lib/access.mjs";
import { ACCESS_COOKIE } from "../../lib/access-http.mjs";
import { OPERATOR_COOKIE, createUserSessionToken } from "../../lib/operator-gate.mjs";
import { createUser, createUserSession, findUserByUsername } from "../../lib/auth.mjs";
import { ensurePeopleReady } from "../../lib/people.mjs";
import { openApp } from "../../lib/center/app.mjs";

const APP_RESOLVED_KEY = Symbol.for("cc.center.app.resolved");
const DEFAULT_PASSWORD = "test-person-password-1";
let serial = 0;

function normalizeUsername(value) {
  const cleaned = String(value ?? "")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, ".")
    .replace(/^[.-]+/, "")
    .slice(0, 32);
  return cleaned.length >= 2 ? cleaned : `test.${cleaned || "user"}`;
}

function viewerOf(person, session) {
  return {
    id: person.id,
    name: person.display_name || person.username,
    kind: "person",
    role: person.role,
    permissions: permissionsForRole([], person.role),
    agentId: person.staff_id ?? null,
    username: person.username,
    person,
    session,
  };
}

// ensurePeopleReady returns the production ask/submit facade; test fixtures
// still need the local app's store and center to seed records directly.
async function fullLocalApp() {
  await ensurePeopleReady();
  return globalThis[APP_RESOLVED_KEY] ?? (await openApp());
}

async function loadIntoCenter(changedRecords) {
  const app = await fullLocalApp();
  for (let attempt = 0; attempt < 25; attempt += 1) {
    const loaded = await app.store.load();
    const current = loaded.records ?? {};
    const changed = {};
    for (const [key, value] of Object.entries(changedRecords(current))) {
      if (value === null) {
        if (Object.hasOwn(current, key)) changed[key] = null;
        continue;
      }
      if (value !== undefined && JSON.stringify(current[key]) !== JSON.stringify(value)) {
        changed[key] = value;
      }
    }
    if (Object.keys(changed).length === 0) break;
    try {
      await app.store.commit(changed, { expectedVersion: loaded.version });
      break;
    } catch (error) {
      const conflict =
        error?.code === "CENTER_VERSION_CONFLICT" ||
        /version|conflict/i.test(String(error?.message ?? ""));
      if (!conflict || attempt === 24) throw error;
    }
  }
  await app.center.resync();
}

// Puts records (or removes them with null) in the local Center store so the
// real Center questions can read them.
export async function seedCenterRecords(records) {
  await loadIntoCenter(() => records ?? {});
}

async function personSignIn({
  username = "test.user",
  displayName,
  role = "agent",
  staffId = null,
  agentId = null,
} = {}) {
  const cleanUsername = normalizeUsername(username);
  const id = `person_${cleanUsername}`;
  const staff = staffId ?? agentId ?? null;
  const nowIso = new Date().toISOString();
  const expires = new Date(Date.now() + 365 * 24 * 60 * 60 * 1000).toISOString();
  const idle = expires;
  serial += 1;
  const sessionId = `sess_test_${Date.now().toString(36)}_${serial}`;
  const sr = Number(process.env.CC_PERSON_SERIAL_OFFSET ?? 0);
  const person = {
    id,
    username: cleanUsername,
    display_name: displayName || cleanUsername,
    role,
    staff_id: staff,
    active: true,
    password_hash: `test-hash-${sr}`,
    password_salt: `test-salt-${sr}`,
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: nowIso,
    updated_at: nowIso,
  };
  const session = {
    id: sessionId,
    user_id: id,
    created_at: nowIso,
    expires_at: expires,
    idle_at: idle,
    revoked_at: null,
  };
  await loadIntoCenter((current) => {
    const out = {};
    const existing = current[`person:${id}`];
    if (!existing || existing.role !== role || (existing.staff_id ?? null) !== staff) {
      out[`person:${id}`] = person;
    }
    out[`session:${sessionId}`] = session;
    return out;
  });
  const effectivePerson = (await fullLocalApp()).center.read()[`person:${id}`] ?? person;
  const token = createUserSessionToken(
    { sessionId, expiresAtMs: Date.parse(expires) },
    process.env,
  );
  const cookie = `${ACCESS_COOKIE}=${encodeURIComponent(token)}`;
  return {
    mode: "person",
    cookie,
    header: cookie,
    token,
    person: effectivePerson,
    session,
    viewer: viewerOf(effectivePerson, session),
    by: { personId: effectivePerson.id, sessionId },
    id: effectivePerson.id,
    username: effectivePerson.username,
    role: effectivePerson.role,
    agentId: effectivePerson.staff_id ?? null,
    staffId: effectivePerson.staff_id ?? null,
  };
}

async function legacySignIn({
  username = "test.user",
  displayName,
  role = "agent",
  staffId = null,
  agentId = null,
  password = DEFAULT_PASSWORD,
} = {}) {
  const cleanUsername = normalizeUsername(username);
  const staff = staffId ?? agentId ?? null;
  let user = await findUserByUsername(cleanUsername).catch(() => null);
  if (!user) {
    const created = await createUser({
      username: cleanUsername,
      displayName: displayName || cleanUsername,
      role,
      agentId: staff,
      password,
    });
    user = await findUserByUsername(cleanUsername);
    if (!user) user = { ...created, id: created.id };
  }
  const session = await createUserSession(
    { ...user, id: user.id, role: user.role ?? role, agentId: user.agent_id ?? staff },
    { now: Date.now() },
  );
  const cookie = `${OPERATOR_COOKIE}=${encodeURIComponent(session.token)}`;
  const viewer = {
    id: user.id,
    name: user.display_name || cleanUsername,
    kind: "user",
    role: user.role ?? role,
    agentId: user.agent_id ?? staff,
    username: user.username ?? cleanUsername,
    sessionId: session.sessionId,
  };
  return {
    mode: "legacy",
    cookie,
    header: cookie,
    token: session.token,
    person: null,
    session,
    viewer,
    by: { personId: user.id, sessionId: null },
    id: user.id,
    username: cleanUsername,
    role: viewer.role,
    agentId: viewer.agentId,
    staffId: viewer.agentId,
    user,
  };
}

// Sign-in records and stamped event fields for a test-owned Center or
// MemoryStore, without touching the shared test app. Isolated fixtures use
// this so they carry a real person and session in both sign-in modes.
export function personFixture({
  username = "center.admin",
  displayName,
  role = "admin",
  staffId = "agt_maya",
  now = Date.now(),
} = {}) {
  const cleanUsername = normalizeUsername(username);
  const id = `person_${cleanUsername}`;
  const sessionId = `sess_${cleanUsername}`;
  const created = new Date(now).toISOString();
  const expires = new Date(now + 365 * 24 * 60 * 60 * 1000).toISOString();
  const person = {
    id,
    username: cleanUsername,
    display_name: displayName || cleanUsername,
    role,
    staff_id: staffId ?? null,
    active: true,
    password_hash: "test-hash",
    password_salt: "test-salt",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: created,
    updated_at: created,
  };
  const session = {
    id: sessionId,
    user_id: id,
    created_at: created,
    expires_at: expires,
    idle_at: expires,
    revoked_at: null,
  };
  return {
    person,
    session,
    viewer: viewerOf(person, session),
    records: {
      [`person:${id}`]: person,
      [`session:${sessionId}`]: session,
    },
    fields: {
      session_id: sessionId,
      by: { personId: id, sessionId },
    },
    sessionId,
  };
}

export async function signedInUser(options = {}) {
  if (personLoginEnabled()) return personSignIn(options);
  return legacySignIn(options);
}

export async function signedInCookie(options = {}) {
  return (await signedInUser(options)).cookie;
}

// Test-only access fields for direct Center submits (events sent by a route
// normally get these from withViewer).
export async function personFields(options = {}) {
  const signed = await signedInUser(options);
  return { session_id: signed.session?.id ?? null, by: signed.by, signed };
}

// A viewer shape lib/viewer.mjs and lib/settings.mjs accept. Legacy mode uses
// the local admin viewer shape that requireViewer used to give tests.
export async function viewerFor(options = {}) {
  const signed = await signedInUser(options);
  return signed.mode === "person"
    ? signed.viewer
    : {
        id: signed.id,
        name: signed.username,
        kind: "user",
        role: signed.role,
        agentId: signed.agentId,
        person: null,
        session: null,
        signed,
      };
}

// Short-lived cached agent viewer for test harness helpers that act as one
// staff member (presence, drafts, settings). Reset through forgetViewers().
const viewerCache = new Map();
export async function viewerForAgent(agentId = "agt_maya", { role = "admin" } = {}) {
  const key = `${agentId}:${role}:${personLoginEnabled() ? "person" : "legacy"}`;
  if (!viewerCache.has(key)) {
    const username = `${role}.${String(agentId).replace(/^agt_/, "")}.viewer`;
    viewerCache.set(
      key,
      await viewerFor({ username, role, staffId: agentId, displayName: `Test ${agentId}` }),
    );
  }
  return viewerCache.get(key);
}

export function forgetViewers() {
  viewerCache.clear();
}
