import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { POST as firstAdminPOST } from "../app/api/auth/first-admin/route.js";
import { POST as signInPOST } from "../app/api/auth/sign-in/route.js";
import { POST as changePasswordPOST } from "../app/api/auth/change-password/route.js";
import { GET as meGET } from "../app/api/auth/me/route.js";
import { POST as peoplePOST } from "../app/api/people/route.js";
import { requireViewer, requireAction, effectiveAgentId } from "../lib/viewer.mjs";
import { mePayload } from "../lib/access-http.mjs";
import {
  resetPeopleForTests,
  setSessionExpiresForTests,
  setStaffStateForTests,
  stateForTests,
} from "../lib/people.mjs";
import {
  createUserSessionToken,
  operatorGateDecision,
  verifyUserSessionToken,
} from "../lib/operator-gate.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
const BASE = "http://127.0.0.1:3100";
const SETUP_PASSWORD = "test-shared-pass";
const HOSTED = "desk.example.com";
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
  process.env.CC_SESSION_SECRET = "finishing-test-session-secret";
  process.env.CC_OPERATOR_PASSWORD = SETUP_PASSWORD;
  delete process.env.TELNYX_API_KEY;
});

function headers(values = {}) {
  const normalized = new Map(
    Object.entries(values).map(([key, value]) => [key.toLowerCase(), value]),
  );
  return {
    get(name) {
      return normalized.get(String(name).toLowerCase()) ?? null;
    },
  };
}

function req(path, { method = "GET", cookie, body } = {}) {
  const requestHeaders = { host: "127.0.0.1:3100", "content-type": "application/json" };
  if (cookie) requestHeaders.cookie = cookie;
  return new Request(`${BASE}${path}`, {
    method,
    headers: requestHeaders,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookieFrom(response) {
  return (response.headers.get("set-cookie") || "").split(";")[0];
}

function accessCookie(token) {
  return `cc_access_session=${encodeURIComponent(token)}`;
}

async function seedPeople() {
  const adminResponse = await firstAdminPOST(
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
  assert.equal(adminResponse.status, 200);
  const admin = { cookie: cookieFrom(adminResponse), person: (await adminResponse.json()).person };
  const add = async (username, display_name, role, staff_id) => {
    const response = await peoplePOST(
      req("/api/people", {
        method: "POST",
        cookie: admin.cookie,
        body: { kind: "create", username, display_name, role, staff_id },
      }),
    );
    assert.equal(response.status, 200);
    const data = await response.json();
    const temp = data.temp_password;
    const person = data.people.find((row) => row.username === username);
    const signIn = await signInPOST(
      req("/api/auth/sign-in", { method: "POST", body: { username, password: temp } }),
    );
    assert.equal(signIn.status, 200);
    const cookie = cookieFrom(signIn);
    const changed = await changePasswordPOST(
      req("/api/auth/change-password", {
        method: "POST",
        cookie,
        body: { new_password: `${username.split(".")[0]}-new-pass-1` },
      }),
    );
    assert.equal(changed.status, 200);
    return { person, cookie };
  };
  const maya = await add("maya.chen", "Maya Chen", "agent", "agt_maya");
  const luis = await add("luis.ortega", "Luis Ortega", "supervisor", "agt_luis");
  return { admin, maya, luis };
}

function sessionIdFor(personId) {
  return stateForTests().sessions.find(
    (session) => session.user_id === personId && !session.revoked_at,
  ).id;
}

test("a signed cookie past its own expiry is checked by signature, and the session record decides", async () => {
  const { maya, luis } = await seedPeople();
  const now = Date.now();
  const env = process.env;
  const sessionId = sessionIdFor(maya.person.id);
  const expiredToken = createUserSessionToken(
    { sessionId, expiresAtMs: now - 1000 },
    env,
  );

  const verified = verifyUserSessionToken(expiredToken, env, now);
  assert.equal(verified.ok, true);
  assert.equal(verified.sessionId, sessionId);

  // A bad signature is a bad signature even when the token is also expired.
  const tampered = `${expiredToken.slice(0, -2)}xx`;
  assert.equal(verifyUserSessionToken(tampered, env, now).reason, "invalid_signature");

  // The proxy admits the signed cookie so the route can apply the session record.
  const envForGate = { ...env };
  const gateHeaders = headers({ host: HOSTED, cookie: accessCookie(expiredToken) });
  for (const [method, pathname] of [
    ["POST", "/api/calls"],
    ["POST", "/api/calls/call_1"],
    ["GET", "/api/calls/finished"],
  ]) {
    const decision = operatorGateDecision({
      method,
      pathname,
      headers: gateHeaders,
      env: envForGate,
      now,
    });
    assert.equal(decision.action, "allow", `${method} ${pathname}`);
    assert.equal(decision.reason, "access-session", `${method} ${pathname}`);
  }
  for (const [label, token] of [
    ["tampered", tampered],
    ["wrong secret", createUserSessionToken({ sessionId, expiresAtMs: now + 60_000 }, { ...env, CC_SESSION_SECRET: "other-secret" })],
    ["unsigned", "u1.not-a-token"],
  ]) {
    const decision = operatorGateDecision({
      method: "POST",
      pathname: "/api/calls",
      headers: headers({ host: HOSTED, cookie: accessCookie(token) }),
      env: envForGate,
      now,
    });
    assert.equal(decision.action, "deny", label);
    assert.equal(decision.reason, "api-unauthorized", label);
  }

  // The session record is still live, so the expired token is a normal signed-in person.
  const active = await meGET(req("/api/auth/me", { cookie: accessCookie(expiredToken) }));
  assert.equal(active.status, 200);
  const activeData = await active.json();
  assert.equal(activeData.signed_in, true);
  assert.equal(activeData.finishing, undefined);

  // Once the session record expires, only finishing a call is allowed.
  setSessionExpiresForTests(sessionId, now - 1000);
  setStaffStateForTests("agt_maya", { liveCall: true });
  const finishing = await meGET(req("/api/auth/me", { cookie: accessCookie(expiredToken) }));
  const finishingData = await finishing.json();
  assert.equal(finishing.status, 200, JSON.stringify(finishingData));
  assert.equal(finishingData.ok, true);
  assert.equal(finishingData.signed_in, true);
  assert.equal(finishingData.finishing, true);
  assert.equal(finishingData.locked, false);
  assert.equal(finishingData.person.username, "maya.chen");

  const viewer = await requireViewer(req("/api/state", { cookie: accessCookie(expiredToken) }));
  assert.equal(viewer instanceof Response, false);
  assert.equal(viewer.id, maya.person.id);
  assert.equal(requireAction(viewer, "call:own"), null);
  assert.equal(requireAction(viewer, "outcome:own"), null);
  const denied = requireAction(viewer, "state:full");
  assert.equal(denied.status, 401);
  assert.equal((await denied.json()).code, "SESSION_EXPIRED");
  assert.equal(effectiveAgentId(viewer, "agt_luis"), "agt_maya");

  // Someone else's expired cookie never gets the finishing grace.
  const luisSessionId = sessionIdFor(luis.person.id);
  setSessionExpiresForTests(luisSessionId, now - 1000);
  const luisToken = createUserSessionToken(
    { sessionId: luisSessionId, expiresAtMs: now - 1000 },
    env,
  );
  const other = await meGET(req("/api/auth/me", { cookie: accessCookie(luisToken) }));
  assert.equal(other.status, 401);
  assert.equal((await other.json()).code, "SESSION_EXPIRED");

  // With no call or wrap-up left, the same person must sign in again.
  setStaffStateForTests("agt_maya", null);
  const afterCall = await meGET(req("/api/auth/me", { cookie: accessCookie(expiredToken) }));
  assert.equal(afterCall.status, 401);
  assert.equal((await afterCall.json()).code, "SESSION_EXPIRED");
});

test("a reset during a call keeps /api/auth/me finishing and mePayload says finishing", async () => {
  const { admin, maya } = await seedPeople();
  const now = Date.now();
  setStaffStateForTests("agt_maya", { liveCall: true });
  const reset = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "reset", person_id: maya.person.id },
    }),
  );
  assert.equal(reset.status, 200);

  const response = await meGET(req("/api/auth/me", { cookie: maya.cookie }));
  const data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.ok, true);
  assert.equal(data.signed_in, true);
  assert.equal(data.finishing, true);
  assert.equal(data.locked, false);
  assert.equal(data.person.username, "maya.chen");

  const stored = stateForTests();
  const person = stored.people.find((row) => row.username === "maya.chen");
  const session = stored.sessions.find((row) => row.user_id === person.id);
  const payload = mePayload(person, session, now, true);
  assert.equal(payload.finishing, true);
  assert.equal(payload.locked, false);
  assert.equal(payload.person.username, "maya.chen");

  // Removed people leave at once even with a live call.
  setStaffStateForTests("agt_maya", { liveCall: true });
  const removed = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "remove", person_id: maya.person.id },
    }),
  );
  assert.equal(removed.status, 200);
  const ended = await meGET(req("/api/auth/me", { cookie: maya.cookie }));
  assert.equal(ended.status, 401);
  assert.equal((await ended.json()).code, "ACCESS_ENDED");
});

test("workspace finishing view keeps only call and outcome controls with the sign-in line", async () => {
  const { readFile } = await import("node:fs/promises");
  const gate = await readFile("components/access/AccessGate.jsx", "utf8");
  assert.match(gate, /finishing:\s*view\.finishing|finishing:\s*gate\.view\(\)\.finishing/);
  assert.match(gate, /onLiveCall/);

  const workspace = await readFile("components/workspace/Workspace.jsx", "utf8");
  assert.match(workspace, /access\?\.onLiveCall/);
  assert.match(workspace, /onLiveCall\?\.\(Boolean\(/);
  assert.match(workspace, /stage \|\| call \|\| wrap \|\| offer \|\| offerRinging/);
  assert.match(workspace, /access\?\.finishing/);
  assert.match(workspace, /FinishingWorkspace/);

  const finishing = await readFile("components/access/FinishingWorkspace.jsx", "utf8");
  assert.match(finishing, /Sign in again after this call/);
  assert.match(finishing, /CallBar/);
  assert.match(finishing, /OUTCOMES/);
  assert.match(finishing, /action:\s*"dispose"/);
  assert.match(finishing, /Finish wrap-up/);
});
