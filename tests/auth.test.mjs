import test from "node:test";
import assert from "node:assert/strict";
import {
  OPERATOR_COOKIE,
  createUserSessionToken,
} from "../lib/operator-gate.mjs";
import {
  authenticateUser,
  checkLoginThrottle,
  createUser,
  createUserSession,
  findUserByUsername,
  hashNewPassword,
  hashPassword,
  listAudit,
  listUsers,
  resolveUserSession,
  revokeSession,
  roleCan,
  verifyCredential,
  verifyPasswordHash,
  writeAudit,
} from "../lib/auth.mjs";
import { requireViewer } from "../lib/viewer.mjs";
import { sql } from "../lib/db.mjs";
import { ensureApp } from "../lib/center/app.mjs";
import { ensureRuntime, getEngine, resetRuntimeForTests, scopeStateForViewer } from "./helpers/center-harness.mjs";
import { POST as loginPOST } from "../app/api/auth/login/route.js";
import { POST as logoutPOST } from "../app/api/auth/logout/route.js";
import { GET as stateGET } from "../app/api/state/route.js";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";
import { POST as callsPOST } from "../app/api/calls/route.js";
import { POST as callPOST } from "../app/api/calls/[id]/route.js";
import { POST as agentPOST } from "../app/api/agent/route.js";
import { GET as usersGET, POST as usersPOST, PATCH as usersPATCH } from "../app/api/users/route.js";
import { GET as auditGET } from "../app/api/audit/route.js";
import { POST as setupPOST } from "../app/api/telnyx/setup/route.js";
import { signedInUser } from "./helpers/person.mjs";

const COOKIE = (token) => `${OPERATOR_COOKIE}=${encodeURIComponent(token)}`;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitFor(fn, timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(25);
  }
}

async function fresh() {
  await sql("delete from auth_sessions").catch(() => {});
  await sql("delete from audit_log").catch(() => {});
  await sql("delete from login_attempts").catch(() => {});
  await sql("delete from users").catch(() => {});
  await resetRuntimeForTests();
}

async function makeUser(input, now = Date.now()) {
  const user = await createUser(input);
  const row = await findUserByUsername(user.username);
  const session = await createUserSession({ ...user, id: user.id }, { now });
  return { user: row, session, viewer: { id: user.id, role: user.role, agentId: user.agentId } };
}

function req(url, { method = "GET", cookie, body } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    "content-type": "application/json",
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  if (cookie) headers.cookie = cookie;
  return new Request(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("D13: user passwords are salted and hashed, and authentication verifies them", async () => {
  await fresh();
  try {
    const { hash, salt } = hashPassword("correct-horse-battery");
    assert.equal(hash.includes("correct-horse-battery"), false);
    assert.equal(verifyPasswordHash("correct-horse-battery", salt, hash), true);
    assert.equal(verifyPasswordHash("wrong-password", salt, hash), false);

    await createUser({
      username: "Maya.Chen",
      displayName: "Maya Chen",
      role: "agent",
      agentId: "agt_maya",
      password: "maya-password-1",
    });
    const stored = await findUserByUsername("maya.chen");
    assert.equal(stored.password_hash.includes("maya-password-1"), false);
    assert.notEqual(stored.password_salt, "");
    assert.equal((await authenticateUser("maya.chen", "maya-password-1"))?.role, "agent");
    assert.equal(await authenticateUser("maya.chen", "wrong"), null);
    assert.equal(roleCan("agent", "users:manage"), false);
    assert.equal(roleCan("supervisor", "audit:read"), false);
    assert.equal(roleCan("admin", "settings:write"), true);
  } finally {
    await fresh();
  }
});

test("D13: login route sets a signed session, throttles failures, and logout revokes it", async () => {
  await fresh();
  // Legacy D13 promise: this login route and its session cookie only exist with sign-in off.
  const prevPersonLogin = process.env.CC_PERSON_LOGIN;
  process.env.CC_PERSON_LOGIN = "0";
  try {
    await createUser({
      username: "sup.one",
      displayName: "Supervisor One",
      role: "supervisor",
      password: "supervisor-pass-1",
    });
    const ok = await loginPOST(
      req("http://127.0.0.1:3100/api/auth/login", {
        method: "POST",
        body: { username: "sup.one", password: "supervisor-pass-1" },
      }),
    );
    assert.equal(ok.status, 200);
    const cookie = ok.headers.get("set-cookie");
    assert.match(cookie, new RegExp(`^${OPERATOR_COOKIE}=`));
    assert.match(cookie, /HttpOnly/);
    const token = decodeURIComponent(cookie.split(";")[0].split("=")[1]);
    const resolved = await resolveUserSession(token);
    assert.equal(resolved.ok, true);
    assert.equal(resolved.identity.role, "supervisor");
    const sessionReq = req("http://127.0.0.1:3100/api/state", { cookie: COOKIE(token) });
    const viewer = await requireViewer(sessionReq);
    assert.equal(viewer.username, "sup.one");

    const entry = (await listAudit()).find((item) => item.action === "auth.login");
    assert.ok(entry);

    const logout = await logoutPOST(
      req("http://127.0.0.1:3100/api/auth/logout", { method: "POST", cookie: COOKIE(token) }),
    );
    assert.equal(logout.status, 200);
    const after = await resolveUserSession(token);
    assert.equal(after.ok, false);
    assert.equal(after.reason, "session_revoked");
    const denied = await requireViewer(sessionReq);
    assert.equal(denied instanceof Response, true);
    assert.equal(denied.status, 401);

    // Throttle: five failures lock the username/IP for the window.
    for (let i = 0; i < 5; i += 1) {
      const attempt = await loginPOST(
        req("http://127.0.0.1:3100/api/auth/login", {
          method: "POST",
          body: { username: "sup.one", password: "wrong-password" },
        }),
      );
      assert.equal(attempt.status, 401);
    }
    const locked = await loginPOST(
      req("http://127.0.0.1:3100/api/auth/login", {
        method: "POST",
        body: { username: "sup.one", password: "supervisor-pass-1" },
      }),
    );
    assert.equal(locked.status, 429);
    assert.equal((await locked.json()).code, "LOGIN_THROTTLED");
    const check = await checkLoginThrottle("sup.one", "local");
    assert.equal(check.locked, true);
    const lockedAudit = await listAudit({ limit: 50 });
    assert.equal(
      lockedAudit.filter((row) => row.action === "auth.locked").length,
      1,
    );
    assert.equal(
      lockedAudit
        .filter((row) => row.action === "auth.login_failed")
        .some((row) => String(row.detail).includes("sup.one")),
      false,
    );
    const unknownAttempt = await loginPOST(
      req("http://127.0.0.1:3100/api/auth/login", {
        method: "POST",
        body: { username: "ghost.typed", password: "wrong-password" },
      }),
    );
    assert.equal(unknownAttempt.status, 401);
    const afterUnknown = await listAudit({ limit: 50 });
    assert.equal(
      JSON.stringify(afterUnknown).includes("ghost.typed"),
      false,
    );
    assert.equal(
      afterUnknown.filter((row) => row.action === "auth.locked").length,
      1,
    );
  } finally {
    if (prevPersonLogin === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = prevPersonLogin;
    await fresh();
  }
});

test("D13: sessions expire and cannot be forged or revoked tokens reused", async () => {
  await fresh();
  try {
    const user = await createUser({ username: "admin.one", role: "admin", password: "admin-password-1" });
    const now = Date.now();
    const session = await createUserSession({ ...user }, { now });
    const valid = await resolveUserSession(session.token, { now });
    assert.equal(valid.ok, true);
    const expired = await resolveUserSession(session.token, { now: now + 9 * 60 * 60 * 1000 });
    assert.equal(expired.ok, false);
    assert.equal(expired.reason, "expired");

    const tampered = `${session.token.slice(0, -2)}xx`;
    assert.equal((await resolveUserSession(tampered, { now })).ok, false);
    const forged = createUserSessionToken({ sessionId: "sess_unknown", expiresAtMs: now + 60000 });
    assert.equal((await resolveUserSession(forged, { now })).ok, false);

    await revokeSession(session.sessionId);
    assert.equal((await resolveUserSession(session.token, { now })).reason, "session_revoked");
  } finally {
    await fresh();
  }
});

test("D13: roles are enforced server-side and agent identity is server-derived", async () => {
  await fresh();
  // Legacy D13 promise: /api/users and makeUser exercise the old operator user store.
  const prevPersonLogin = process.env.CC_PERSON_LOGIN;
  process.env.CC_PERSON_LOGIN = "0";
  const prev = { password: process.env.CC_OPERATOR_PASSWORD };
  delete process.env.CC_OPERATOR_PASSWORD;
  try {
    const maya = await makeUser({
      username: "maya",
      displayName: "Maya Chen",
      role: "agent",
      agentId: "agt_maya",
      password: "maya-password-1",
    });
    const admin = await makeUser({ username: "boss", displayName: "Boss", role: "admin", password: "boss-password-1" });
    await ensureRuntime();

    // Agent state is scoped: only their own account and no contacts/faxes/settings secrets.
    const scopedRes = await stateGET(req("http://127.0.0.1:3100/api/state", { cookie: COOKIE(maya.session.token) }));
    assert.equal(scopedRes.status, 200);
    const scoped = await scopedRes.json();
    assert.equal(scoped.viewer.role, "agent");
    assert.equal(scoped.viewer.agentId, "agt_maya");
    assert.deepEqual(scoped.snapshot.agents.map((a) => a.id), ["agt_maya"]);
    assert.deepEqual(scoped.snapshot.contacts, []);

    // Client-supplied agentId is ignored for agent users.
    const out = await callsPOST(
      req("http://127.0.0.1:3100/api/calls", {
        method: "POST",
        cookie: COOKIE(maya.session.token),
        body: { action: "outbound", agentId: "agt_luis", destination: "+14155550181" },
      }),
    );
    assert.equal(out.status, 200);
    const outBody = await out.json();
    const created = outBody.snapshot.calls[0];
    assert.equal(created.agent_id, "agt_maya");

    // Agent cannot control another agent's call.
    const other = await callsPOST(
      req("http://127.0.0.1:3100/api/calls", {
        method: "POST",
        cookie: COOKIE(admin.session.token),
        body: { action: "outbound", agentId: "agt_luis", destination: "+14155550182" },
      }),
    );
    assert.equal(other.status, 200);
    const otherBody = await other.json();
    const luisCall = otherBody.snapshot.calls.find((call) => call.agent_id === "agt_luis");
    const forbidden = await callPOST(
      req(`http://127.0.0.1:3100/api/calls/${luisCall.id}`, {
        method: "POST",
        cookie: COOKIE(maya.session.token),
        body: { action: "hold" },
      }),
      { params: Promise.resolve({ id: luisCall.id }) },
    );
    assert.equal(forbidden.status, 403);

    // Agent cannot change another agent's status/endpoint.
    const agentRes = await agentPOST(
      req("http://127.0.0.1:3100/api/agent", {
        method: "POST",
        cookie: COOKIE(maya.session.token),
        body: { agentId: "agt_luis", status: "Away" },
      }),
    );
    assert.equal(agentRes.status, 200);
    const afterAgent = await agentRes.json();
    assert.equal(afterAgent.snapshot.agents[0].id, "agt_maya");
    // Maya is on an outbound call, so Away becomes her pending status.
    assert.equal(afterAgent.snapshot.agents[0].pending_status, "Away");
    const luis = (await import("./helpers/center-harness.mjs")).getEngine().snapshot().agents.find((a) => a.id === "agt_luis");
    assert.notEqual(luis.status, "Away");

    // Agents cannot read users/audit or save settings; admin can.
    assert.equal((await usersGET(req("http://127.0.0.1:3100/api/users", { cookie: COOKIE(maya.session.token) }))).status, 403);
    assert.equal((await auditGET(req("http://127.0.0.1:3100/api/audit", { cookie: COOKIE(maya.session.token) }))).status, 403);
    assert.equal(
      (await setupPOST(req("http://127.0.0.1:3100/api/telnyx/setup", {
        method: "POST",
        cookie: COOKIE(maya.session.token),
        body: {},
      }))).status,
      403,
    );
    const adminUsers = await usersGET(req("http://127.0.0.1:3100/api/users", { cookie: COOKIE(admin.session.token) }));
    assert.equal(adminUsers.status, 200);
    assert.equal((await adminUsers.json()).users.length, 2);
    const createdUser = await usersPOST(
      req("http://127.0.0.1:3100/api/users", {
        method: "POST",
        cookie: COOKIE(admin.session.token),
        body: { username: "luis", role: "agent", agentId: "agt_luis", password: "luis-password-1" },
      }),
    );
    assert.equal(createdUser.status, 201);
    const adminAudit = await auditGET(req("http://127.0.0.1:3100/api/audit", { cookie: COOKIE(admin.session.token) }));
    assert.equal(adminAudit.status, 200);
    const entries = (await adminAudit.json()).entries;
    assert.ok(entries.some((entry) => entry.action === "call.outbound"));
  } finally {
    if (prevPersonLogin === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = prevPersonLogin;
    if (prev.password !== undefined) process.env.CC_OPERATOR_PASSWORD = prev.password;
    await fresh();
  }
});

test("D13: user management PATCH lets admins disable users and reset passwords, and enforces role and validation", async () => {
  await fresh();
  // Legacy D13 promise: PATCH /api/users manages password users in the old auth store.
  const prevPersonLogin = process.env.CC_PERSON_LOGIN;
  process.env.CC_PERSON_LOGIN = "0";
  const prev = { password: process.env.CC_OPERATOR_PASSWORD };
  delete process.env.CC_OPERATOR_PASSWORD;
  try {
    const agent = await makeUser({
      username: "luis.patch",
      displayName: "Luis Patch",
      role: "agent",
      agentId: "agt_luis",
      password: "luis-password-1",
    });
    const admin = await makeUser({
      username: "boss.patch",
      displayName: "Boss Patch",
      role: "admin",
      password: "boss-password-1",
    });

    const denied = await usersPATCH(
      req("http://127.0.0.1:3100/api/users", {
        method: "PATCH",
        cookie: COOKIE(agent.session.token),
        body: { userId: admin.user.id, active: false },
      }),
    );
    assert.equal(denied.status, 403);

    const missing = await usersPATCH(
      req("http://127.0.0.1:3100/api/users", {
        method: "PATCH",
        cookie: COOKIE(admin.session.token),
        body: {},
      }),
    );
    assert.equal(missing.status, 400);

    // Password reset replaces the old password and revokes the old session.
    const reset = await usersPATCH(
      req("http://127.0.0.1:3100/api/users", {
        method: "PATCH",
        cookie: COOKIE(admin.session.token),
        body: { userId: agent.user.id, password: "luis-password-2" },
      }),
    );
    assert.equal(reset.status, 200);
    assert.equal((await reset.json()).ok, true);
    assert.equal(await authenticateUser("luis.patch", "luis-password-1"), null);
    assert.equal((await authenticateUser("luis.patch", "luis-password-2"))?.role, "agent");
    assert.equal((await resolveUserSession(agent.session.token)).ok, false);

    // Disabling a user revokes active sessions and blocks login.
    const secondSession = await createUserSession({ ...agent.user }, { now: Date.now() });
    const disable = await usersPATCH(
      req("http://127.0.0.1:3100/api/users", {
        method: "PATCH",
        cookie: COOKIE(admin.session.token),
        body: { userId: agent.user.id, active: false },
      }),
    );
    assert.equal(disable.status, 200);
    assert.equal((await disable.json()).user.active, false);
    assert.equal((await resolveUserSession(secondSession.token)).ok, false);
    assert.equal(await authenticateUser("luis.patch", "luis-password-2"), null);
  } finally {
    if (prevPersonLogin === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = prevPersonLogin;
    if (prev.password !== undefined) process.env.CC_OPERATOR_PASSWORD = prev.password;
    await fresh();
  }
});

test("D14: an unknown viewer role gets an empty state instead of full state", () => {
  const full = {
    mode: "demo",
    snapshot: {
      agents: [{ id: "agt_maya" }],
      queues: [{ id: "q_intake" }],
      contacts: [{ id: "con_1", label: "Jordan Alvarez" }],
      routes: [{ phone_number: "+12028675300" }],
      dispositions: ["Resolved"],
      calls: [{ id: "call_1", caller_number: "+12028675302" }],
      legs: [{ id: "leg_1" }],
      callbacks: [{ id: "cb_1" }],
      settings: { fromNumber: "+12028675300", autoRing: true },
    },
    faxes: [{ id: "fax_1" }],
  };
  const scoped = scopeStateForViewer(full, { role: "mystery-role" });
  assert.deepEqual(scoped.snapshot.calls, []);
  assert.deepEqual(scoped.snapshot.contacts, []);
  assert.deepEqual(scoped.snapshot.callbacks, []);
  assert.deepEqual(scoped.snapshot.settings, {});
  assert.deepEqual(scoped.faxes, []);
  const light = scopeStateForViewer(full, { role: "mystery-role" }, { light: true });
  assert.equal(light.light, true);
  assert.deepEqual(light.snapshot.calls, []);
});

test("refused and failed call controls are audited and call responses stay viewer-scoped", async () => {
  await fresh();
  const prev = { password: process.env.CC_OPERATOR_PASSWORD };
  delete process.env.CC_OPERATOR_PASSWORD;
  try {
    const maya = await signedInUser({
      username: "maya",
      displayName: "Maya Chen",
      role: "agent",
      staffId: "agt_maya",
    });
    const admin = await signedInUser({
      username: "boss",
      displayName: "Boss",
      role: "admin",
      staffId: "agt_luis",
    });
    await ensureRuntime();

    const luisRes = await callsPOST(
      req("http://127.0.0.1:3100/api/calls", {
        method: "POST",
        cookie: admin.cookie,
        body: { action: "outbound", agentId: "agt_luis", destination: "+14155550182" },
      }),
    );
    assert.equal(luisRes.status, 200);
    const luisCall = (await luisRes.json()).snapshot.calls.find((call) => call.agent_id === "agt_luis");
    assert.ok(luisCall);

    // An agent controlling another agent's call is refused and audited.
    const refused = await callPOST(
      req(`http://127.0.0.1:3100/api/calls/${luisCall.id}`, {
        method: "POST",
        cookie: maya.cookie,
        body: { action: "hold" },
      }),
      { params: Promise.resolve({ id: luisCall.id }) },
    );
    assert.equal(refused.status, 403);
    // Audit rows ride the background write lane, so wait for the batch.
    await waitFor(async () => {
      const entries = await listAudit();
      return entries.some(
        (entry) =>
          entry.action === "call.hold_refused" &&
          entry.resource === luisCall.id &&
          /status=403/.test(entry.detail ?? "") &&
          /ownership/.test(entry.detail ?? ""),
      );
    });

    // Untrusted action text is sanitized and redacted before audit storage.
    const weird = await callPOST(
      req(`http://127.0.0.1:3100/api/calls/${luisCall.id}`, {
        method: "POST",
        cookie: maya.cookie,
        body: { action: "mute +14155550182" },
      }),
      { params: Promise.resolve({ id: luisCall.id }) },
    );
    assert.equal(weird.status, 403);
    await waitFor(async () => {
      const entries = await listAudit();
      return entries.some(
        (entry) =>
          entry.action === "call.mute__redacted_phone__refused" &&
          entry.resource === luisCall.id,
      );
    });
    const weirdEntries = await listAudit();
    assert.equal(
      weirdEntries.some((entry) => String(entry.action).includes("4155550182")),
      false,
    );

    // Missing call and invalid engine transition are failures and audited.
    const missing = await callPOST(
      req("http://127.0.0.1:3100/api/calls/missing-call", {
        method: "POST",
        cookie: admin.cookie,
        body: { action: "hold" },
      }),
      { params: Promise.resolve({ id: "missing-call" }) },
    );
    assert.equal(missing.status, 404);
    await waitFor(async () => {
      const entries = await listAudit();
      return entries.some(
        (entry) =>
          entry.action === "call.hold_failed" &&
          entry.resource === "missing-call" &&
          /status=404/.test(entry.detail ?? ""),
      );
    });

    const invalid = await callPOST(
      req(`http://127.0.0.1:3100/api/calls/${luisCall.id}`, {
        method: "POST",
        cookie: admin.cookie,
        body: { action: "unhold" },
      }),
      { params: Promise.resolve({ id: luisCall.id }) },
    );
    assert.equal(invalid.status, 409);
    await waitFor(async () => {
      const entries = await listAudit();
      return entries.some(
        (entry) =>
          entry.action === "call.unhold_failed" &&
          entry.resource === luisCall.id &&
          /status=409/.test(entry.detail ?? ""),
      );
    });

    // Agent command responses and /api/state never include another agent's call.
    const mayaOut = await callsPOST(
      req("http://127.0.0.1:3100/api/calls", {
        method: "POST",
        cookie: maya.cookie,
        body: { action: "outbound", destination: "+14155550183" },
      }),
    );
    assert.equal(mayaOut.status, 200);
    const mayaBody = await mayaOut.json();
    assert.deepEqual(mayaBody.snapshot.agents.map((agent) => agent.id), ["agt_maya"]);
    assert.deepEqual(mayaBody.snapshot.contacts, []);
    assert.equal(mayaBody.snapshot.calls.some((call) => call.id === luisCall.id), false);

    const stateRes = await stateGET(
      req("http://127.0.0.1:3100/api/state", { cookie: maya.cookie }),
    );
    assert.equal(stateRes.status, 200);
    const state = await stateRes.json();
    assert.deepEqual(state.snapshot.agents.map((agent) => agent.id), ["agt_maya"]);
    assert.deepEqual(state.snapshot.contacts, []);
    assert.equal(state.snapshot.calls.some((call) => call.id === luisCall.id), false);
  } finally {
    if (prev.password !== undefined) process.env.CC_OPERATOR_PASSWORD = prev.password;
    await fresh();
  }
});

test("agent status changes save before replying and audit; a failed save returns an error without saving", async () => {
  await fresh();
  const prev = { password: process.env.CC_OPERATOR_PASSWORD };
  delete process.env.CC_OPERATOR_PASSWORD;
  try {
    const maya = await signedInUser({
      username: "maya.status",
      displayName: "Maya Status",
      role: "agent",
      staffId: "agt_maya",
    });
    await ensureRuntime();
    const savedAgent = async () => {
      const rows = await sql("select value from center_records where key = 'agent:agt_maya'");
      return rows.length ? JSON.parse(rows[0].value) : null;
    };

    const ok = await agentPOST(
      req("http://127.0.0.1:3100/api/agent", {
        method: "POST",
        cookie: maya.cookie,
        body: { agentId: "agt_maya", status: "Busy" },
      }),
    );
    assert.equal(ok.status, 200);
    assert.equal((await ok.json()).snapshot.agents[0].status, "Busy");
    assert.equal((await savedAgent()).status, "Busy");
    const audits = await listAudit();
    assert.ok(
      audits.some(
        (entry) =>
          entry.action === "agent.status_updated" &&
          entry.resource === "agt_maya" &&
          entry.detail === "status=Busy",
      ),
    );

    const app = await ensureApp();
    const originalPress = app.press;
    app.press = async () => {
      throw Object.assign(new Error("center store unavailable"), {
        status: 503,
        code: "CENTER_STORE_UNAVAILABLE",
      });
    };
    let failed;
    try {
      failed = await agentPOST(
        req("http://127.0.0.1:3100/api/agent", {
          method: "POST",
          cookie: maya.cookie,
          body: { agentId: "agt_maya", status: "Away" },
        }),
      );
    } finally {
      app.press = originalPress;
    }
    assert.equal(failed.status, 503);
    assert.equal((await failed.json()).error, "center store unavailable");
    assert.equal((await savedAgent()).status, "Busy", "the failed status was never saved");
    assert.equal(
      (await listAudit()).filter((entry) => entry.action === "agent.status_updated").length,
      1,
      "the failed save wrote no audit row",
    );

    const retry = await agentPOST(
      req("http://127.0.0.1:3100/api/agent", {
        method: "POST",
        cookie: maya.cookie,
        body: { agentId: "agt_maya", status: "Away" },
      }),
    );
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).snapshot.agents[0].status, "Away");
    assert.equal((await savedAgent()).status, "Away");
    assert.equal(
      (await listAudit()).filter((entry) => entry.action === "agent.status_updated").length,
      2,
    );
  } finally {
    if (prev.password !== undefined) process.env.CC_OPERATOR_PASSWORD = prev.password;
    await fresh();
  }
});

test("auth helpers: hashNewPassword and verifyCredential follow the access password rules", () => {
  assert.throws(
    () => hashNewPassword("short"),
    (error) => error.status === 400 && /at least 8/.test(error.message),
  );
  assert.throws(
    () => hashNewPassword(undefined),
    (error) => error.status === 400,
  );
  const { hash, salt } = hashNewPassword("eight-plus-chars");
  const record = { hash, salt, active: true, version: 1 };
  assert.equal(hash.includes("eight-plus-chars"), false);
  assert.equal(verifyCredential(record, "eight-plus-chars"), true);
  assert.equal(verifyCredential(record, "wrong-password"), false);
  assert.equal(verifyCredential({ ...record, active: false }, "eight-plus-chars"), true);
  assert.equal(verifyCredential({ ...record, hash: "" }, "eight-plus-chars"), false);
  assert.equal(verifyCredential(null, "eight-plus-chars"), false);
});

test("role table has no admin inheritance and drops deleted permission names", () => {
  for (const action of [
    "state:scoped",
    "state:light",
    "call:any",
    "agent:any",
    "callback:own",
    "callback:any",
    "inbox:read",
    "inbox:reply",
    "inbox:assign",
    "channels:reply",
    "channels:manage",
    "customer:view",
    "ai:handoff",
    "ai:manage",
    "onboarding:view",
    "onboarding:manage",
    "supervisor:actions",
    "conference:manage",
    "audit:write",
    "state:anything",
    "call:anything",
    "agent:anything",
  ]) {
    assert.equal(roleCan("admin", action), false, action);
    assert.equal(roleCan("supervisor", action), false, action);
    assert.equal(roleCan("agent", action), false, action);
  }
  assert.equal(roleCan("admin", "recording:manage"), true);
  assert.equal(roleCan("supervisor", "recording:manage"), false);
  assert.equal(roleCan("nobody", "call:own"), false);
  assert.equal(roleCan(null, "call:own"), false);
});

test("D13/D20: audit log redacts phone numbers and notes, and never stores raw secrets", async () => {
  await fresh();
  try {
    await writeAudit({
      userId: "u1",
      role: "agent",
      action: "call.note",
      resource: "+14155550199",
      detail: "Called +14155550199 about wound care",
    });
    const entries = await listAudit();
    const row = entries[0];
    assert.match(row.detail, /\[redacted-phone\]/);
    assert.equal(row.detail.includes("+14155550199"), false);
    assert.equal(String(row.resource).includes("+14155550199"), false);
  } finally {
    await fresh();
  }
});
