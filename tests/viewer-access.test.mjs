import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { POST as firstAdminPOST } from "../app/api/auth/first-admin/route.js";
import { POST as signInPOST } from "../app/api/auth/sign-in/route.js";
import { POST as changePasswordPOST } from "../app/api/auth/change-password/route.js";
import { GET as sessionGET } from "../app/api/auth/session/route.js";
import { POST as peoplePOST } from "../app/api/people/route.js";
import {
  requireViewer,
  requireAction,
  requireAnyAction,
  canViewAll,
  effectiveAgentId,
} from "../lib/viewer.mjs";
import {
  resetPeopleForTests,
  setSessionExpiresForTests,
  setSessionIdleForTests,
  setStaffStateForTests,
  stateForTests,
} from "../lib/people.mjs";
import { createSessionToken } from "../lib/operator-gate.mjs";
import { permissionsForRole } from "../lib/access.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
const BASE = "http://127.0.0.1:3100";
const SETUP_PASSWORD = "test-shared-pass";
const saved = {
  personLogin: process.env.CC_PERSON_LOGIN,
  sessionSecret: process.env.CC_SESSION_SECRET,
  operatorPassword: process.env.CC_OPERATOR_PASSWORD,
  apiKey: process.env.TELNYX_API_KEY,
};

after(() => {
  for (const [key, value] of [
    ["CC_PERSON_LOGIN", saved.personLogin],
    ["CC_SESSION_SECRET", saved.sessionSecret],
    ["CC_OPERATOR_PASSWORD", saved.operatorPassword],
    ["TELNYX_API_KEY", saved.apiKey],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  resetPeopleForTests();
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = "viewer-test-session-secret";
  process.env.CC_OPERATOR_PASSWORD = SETUP_PASSWORD;
  delete process.env.TELNYX_API_KEY;
});

function req(path, { method = "GET", cookie, body } = {}) {
  const headers = { host: "127.0.0.1:3100", "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  return new Request(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookieFrom(response) {
  return (response.headers.get("set-cookie") || "").split(";")[0];
}

async function createAdmin() {
  const response = await firstAdminPOST(
    req("/api/auth/first-admin", {
      method: "POST",
      body: {
        setup_password: SETUP_PASSWORD,
        username: "avery.admin",
        display_name: "Avery Admin",
        password: "admin-pass-1234",
      },
    }),
  );
  const data = await response.json();
  assert.equal(response.status, 200);
  return { cookie: cookieFrom(response), person: data.person };
}

async function addPerson(adminCookie, body) {
  const response = await peoplePOST(req("/api/people", { method: "POST", cookie: adminCookie, body }));
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  const person = data.people.find((row) => row.username === body.username);
  return { tempPassword: data.temp_password, person };
}

async function joinWithNewPassword(username, tempPassword, newPassword) {
  const signIn = await signInPOST(
    req("/api/auth/sign-in", { method: "POST", body: { username, password: tempPassword } }),
  );
  const signedIn = await signIn.json();
  assert.equal(signIn.status, 200, JSON.stringify(signedIn));
  const cookie = cookieFrom(signIn);
  const changed = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie,
      body: { new_password: newPassword },
    }),
  );
  assert.equal(changed.status, 200, JSON.stringify(await changed.clone().json()));
  return cookie;
}

function sessionIdFor(personId) {
  return stateForTests().sessions.find(
    (session) => session.user_id === personId && !session.revoked_at,
  ).id;
}

async function seedRoles() {
  const admin = await createAdmin();
  const maya = await addPerson(admin.cookie, {
    kind: "create",
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
  });
  const luis = await addPerson(admin.cookie, {
    kind: "create",
    username: "luis.ortega",
    display_name: "Luis Ortega",
    role: "supervisor",
    staff_id: "agt_luis",
  });
  const mayaCookie = await joinWithNewPassword("maya.chen", maya.tempPassword, "maya-new-pass-1");
  const luisCookie = await joinWithNewPassword("luis.ortega", luis.tempPassword, "luis-new-pass-1");
  return { admin, maya, luis, mayaCookie, luisCookie };
}

test("switch on requires the access session and refuses the shared-password cookie", async () => {
  await seedRoles();
  let response = await requireViewer(req("/api/state"));
  assert.equal(response instanceof Response, true);
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "Sign in to continue.",
    code: "SIGNED_OUT",
  });

  const legacy = createSessionToken({}, process.env);
  response = await requireViewer(
    req("/api/state", { cookie: `cc_operator_session=${encodeURIComponent(legacy)}` }),
  );
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, "SIGNED_OUT");

  response = await requireViewer(req("/api/state", { cookie: "cc_access_session=nonsense" }));
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, "SIGNED_OUT");
});

test("viewer comes from the signed-in person and role actions follow the table", async () => {
  const { admin, maya, luis, mayaCookie, luisCookie } = await seedRoles();

  const adminViewer = await requireViewer(req("/api/state", { cookie: admin.cookie }));
  assert.equal(adminViewer instanceof Response, false);
  assert.equal(adminViewer.kind, "person");
  assert.equal(adminViewer.id, admin.person.id);
  assert.equal(adminViewer.name, "Avery Admin");
  assert.equal(adminViewer.role, "admin");
  assert.equal(adminViewer.agentId, null);
  assert.equal(canViewAll(adminViewer), true);
  assert.equal(requireAction(adminViewer, "users:manage"), null);

  const mayaViewer = await requireViewer(req("/api/state", { cookie: mayaCookie }));
  assert.equal(mayaViewer.kind, "person");
  assert.equal(mayaViewer.id, maya.person.id);
  assert.equal(mayaViewer.name, "Maya Chen");
  assert.equal(mayaViewer.role, "agent");
  assert.equal(mayaViewer.agentId, "agt_maya");
  assert.equal(canViewAll(mayaViewer), false);
  assert.equal(requireAction(mayaViewer, "call:own"), null);
  assert.equal(requireAction(mayaViewer, "agent:own"), null);
  assert.equal(requireAction(mayaViewer, "outcome:own"), null);
  const forbiddenState = requireAction(mayaViewer, "state:full");
  assert.equal(forbiddenState.status, 403);
  assert.equal((await forbiddenState.json()).code, "FORBIDDEN");
  assert.equal(requireAnyAction(mayaViewer, ["call:own", "agent:own"]), null);
  const forbiddenAny = requireAnyAction(mayaViewer, ["state:full", "settings:write"]);
  assert.equal(forbiddenAny.status, 403);

  const luisViewer = await requireViewer(req("/api/state", { cookie: luisCookie }));
  assert.equal(luisViewer.id, luis.person.id);
  assert.equal(luisViewer.role, "supervisor");
  assert.equal(luisViewer.agentId, "agt_luis");
  assert.equal(canViewAll(luisViewer), true);
  assert.equal(requireAction(luisViewer, "state:full"), null);
  assert.equal(requireAction(luisViewer, "call:listen"), null);
  assert.equal(requireAction(luisViewer, "call:coach"), null);
  assert.equal(requireAction(luisViewer, "call:join"), null);
  assert.equal(requireAction(luisViewer, "settings:write").status, 403);
  assert.equal(requireAction(luisViewer, "users:manage").status, 403);

  const session = await sessionGET(req("/api/auth/session", { cookie: mayaCookie }));
  assert.equal(session.status, 200);
  assert.deepEqual(await session.json(), {
    viewer: {
      id: maya.person.id,
      name: "Maya Chen",
      kind: "person",
      role: "agent",
      role_name: "Agent",
      permissions: permissionsForRole([], "agent"),
      agentId: "agt_maya",
    },
  });
});

test("must-change and locked sessions are stopped before any workspace action", async () => {
  const admin = await createAdmin();
  const priya = await addPerson(admin.cookie, {
    kind: "create",
    username: "priya.shah",
    display_name: "Priya Shah",
    role: "agent",
    staff_id: "agt_priya",
  });
  const first = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      body: { username: "priya.shah", password: priya.tempPassword },
    }),
  );
  assert.equal(first.status, 200);
  const priyaCookie = cookieFrom(first);

  let response = await requireViewer(req("/api/state", { cookie: priyaCookie }));
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "Choose a new password first.",
    code: "PASSWORD_CHANGE_REQUIRED",
  });

  const changed = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie: priyaCookie,
      body: { new_password: "priya-new-pass-1" },
    }),
  );
  assert.equal(changed.status, 200);

  const maya = await addPerson(admin.cookie, {
    kind: "create",
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
  });
  const mayaCookie = await joinWithNewPassword("maya.chen", maya.tempPassword, "maya-new-pass-1");
  const sessionId = sessionIdFor(maya.person.id);

  setSessionIdleForTests(sessionId, Date.now() - 16 * 60 * 1000);
  setStaffStateForTests("agt_maya", { status: "Away" });
  response = await requireViewer(req("/api/state", { cookie: mayaCookie }));
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), {
    ok: false,
    error: "Screen is locked. Enter your password to unlock.",
    code: "SESSION_LOCKED",
  });

  setStaffStateForTests("agt_maya", { status: "Available" });
  const unlocked = await requireViewer(req("/api/state", { cookie: mayaCookie }));
  assert.equal(unlocked instanceof Response, false);
  assert.equal(unlocked.role, "agent");
  assert.equal(requireAction(unlocked, "call:own"), null);

  setStaffStateForTests("agt_maya", { status: "Away" });
  response = await requireViewer(req("/api/state", { cookie: mayaCookie }));
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, "SESSION_LOCKED");

  setStaffStateForTests("agt_maya", null);
  setSessionIdleForTests(sessionId, Date.now() - 5 * 60 * 1000);
  const back = await requireViewer(req("/api/state", { cookie: mayaCookie }));
  assert.equal(back instanceof Response, false);
});

test("effective agent uses the signed-in staff link outside demo", async () => {
  const { admin, mayaCookie, luisCookie } = await seedRoles();
  const mayaViewer = await requireViewer(req("/api/state", { cookie: mayaCookie }));
  const luisViewer = await requireViewer(req("/api/state", { cookie: luisCookie }));
  const adminViewer = await requireViewer(req("/api/state", { cookie: admin.cookie }));

  assert.equal(effectiveAgentId(mayaViewer, "agt_luis"), "agt_maya");
  assert.equal(effectiveAgentId(mayaViewer, null), "agt_maya");

  // Demo: a supervisor may choose any staff member, defaulting to their own.
  assert.equal(effectiveAgentId(luisViewer, "agt_maya"), "agt_maya");
  assert.equal(effectiveAgentId(luisViewer, null), "agt_luis");

  process.env.TELNYX_API_KEY = "test-key";
  try {
    assert.equal(effectiveAgentId(luisViewer, "agt_luis"), "agt_luis");
    assert.equal(effectiveAgentId(luisViewer, null), "agt_luis");
    assert.throws(
      () => effectiveAgentId(luisViewer, "agt_maya"),
      (error) =>
        error.status === 403 &&
        error.code === "FORBIDDEN" &&
        error.message === "Cannot act as another staff member",
    );
    assert.throws(
      () => effectiveAgentId(mayaViewer, "agt_luis"),
      (error) => error.status === 403 && error.code === "FORBIDDEN",
    );
    assert.throws(
      () => effectiveAgentId(adminViewer, "agt_maya"),
      (error) => error.status === 403 && error.code === "STAFF_LINK_REQUIRED",
    );
  } finally {
    delete process.env.TELNYX_API_KEY;
  }
});

test("a reset or expired person on a live or wrap-up call can finish only that call", async () => {
  const { admin, maya, mayaCookie } = await seedRoles();
  setStaffStateForTests("agt_maya", { liveCall: true });
  const reset = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "reset", person_id: maya.person.id },
    }),
  );
  const resetData = await reset.json();
  assert.equal(reset.status, 200);

  const resetViewer = await requireViewer(req("/api/state", { cookie: mayaCookie }));
  assert.equal(resetViewer instanceof Response, false);
  assert.equal(resetViewer.kind, "person");
  assert.equal(requireAction(resetViewer, "call:own"), null);
  assert.equal(requireAction(resetViewer, "outcome:own"), null);
  const other = requireAction(resetViewer, "agent:own");
  assert.equal(other.status, 401);
  assert.equal((await other.json()).code, "SESSION_REVOKED");
  const full = requireAction(resetViewer, "state:full");
  assert.equal(full.status, 401);
  assert.equal((await full.json()).code, "SESSION_REVOKED");

  setStaffStateForTests("agt_maya", { status: "Away" });
  const ended = await requireViewer(req("/api/state", { cookie: mayaCookie }));
  assert.equal(ended.status, 401);
  assert.equal((await ended.json()).code, "SESSION_REVOKED");

  setStaffStateForTests("agt_maya", null);
  const freshCookie = await joinWithNewPassword(
    "maya.chen",
    resetData.temp_password,
    "maya-newer-pass-1",
  );
  setStaffStateForTests("agt_maya", { wrapUp: true });
  const freshSession = sessionIdFor(maya.person.id);
  setSessionExpiresForTests(freshSession, Date.now() - 1000);
  const expiredViewer = await requireViewer(req("/api/state", { cookie: freshCookie }));
  assert.equal(expiredViewer instanceof Response, false);
  assert.equal(requireAction(expiredViewer, "call:own"), null);
  const expiredOther = requireAction(expiredViewer, "state:full");
  assert.equal(expiredOther.status, 401);
  assert.equal((await expiredOther.json()).code, "SESSION_EXPIRED");

  setStaffStateForTests("agt_maya", null);
  const expired = await requireViewer(req("/api/state", { cookie: freshCookie }));
  assert.equal(expired.status, 401);
  assert.equal((await expired.json()).code, "SESSION_EXPIRED");
});
