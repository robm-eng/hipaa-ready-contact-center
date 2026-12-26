import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  ACCESS_CHANGED_EVENT,
  PERSON_LOGIN_ENV,
  personLoginEnabled,
  gateScreenForResponse,
  createAccessGate,
  LOCK_POLL_MS,
  LOCK_ASK_BACKOFF_MS,
} from "../lib/access-gate.mjs";
import { IDLE_LOCK_MS, TOUCH_MIN_MS } from "../lib/access.mjs";
import {
  operatorGateDecision,
  createUserSessionToken,
  parseCookieHeader,
} from "../lib/operator-gate.mjs";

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

const HOSTED = "desk.example.com";
const SECRET_ENV = { CC_PERSON_LOGIN: "1", CC_SESSION_SECRET: "test-session-secret" };

test("person login switch is off unless CC_PERSON_LOGIN is exactly 1", () => {
  assert.equal(PERSON_LOGIN_ENV, "CC_PERSON_LOGIN");
  assert.equal(personLoginEnabled({}), false);
  assert.equal(personLoginEnabled({ CC_PERSON_LOGIN: "0" }), false);
  assert.equal(personLoginEnabled({ CC_PERSON_LOGIN: "true" }), false);
  assert.equal(personLoginEnabled({ CC_PERSON_LOGIN: "" }), false);
  assert.equal(personLoginEnabled({ CC_PERSON_LOGIN: "1" }), true);
});

test("gate screen follows the /api/auth/me reply", () => {
  assert.deepEqual(
    gateScreenForResponse(200, {
      ok: true,
      signed_in: true,
      locked: false,
      must_change_password: false,
      person: { username: "maya.chen" },
    }),
    { screen: "workspace", notice: "" },
  );
  assert.deepEqual(
    gateScreenForResponse(200, {
      ok: true,
      signed_in: true,
      locked: false,
      must_change_password: true,
      person: { username: "maya.chen" },
    }),
    { screen: "change-password", notice: "" },
  );
  assert.deepEqual(
    gateScreenForResponse(200, {
      ok: true,
      signed_in: true,
      locked: true,
      expires_at: "2026-12-25T00:00:00.000Z",
    }),
    { screen: "locked", notice: "" },
  );
  assert.deepEqual(
    gateScreenForResponse(401, {
      ok: false,
      code: "ACCESS_ENDED",
      error: "Access ended. Your access was removed.",
    }),
    { screen: "ended", notice: "" },
  );
  assert.deepEqual(
    gateScreenForResponse(401, {
      ok: false,
      code: "SESSION_EXPIRED",
      error: "Your session ended. Sign in again.",
    }),
    { screen: "sign-in", notice: "Your session ended. Sign in again." },
  );
  assert.deepEqual(
    gateScreenForResponse(401, {
      ok: false,
      code: "SESSION_REVOKED",
      error: "Access reset. Sign in again.",
    }),
    { screen: "sign-in", notice: "Access reset. Sign in again." },
  );
  assert.deepEqual(
    gateScreenForResponse(401, {
      ok: false,
      code: "SIGNED_OUT",
      error: "Sign in to continue.",
    }),
    { screen: "sign-in", notice: "" },
  );
});

test("only a 200 or a known 401 changes the screen; other answers keep it and ask again", () => {
  // Nothing up yet: never fall into the sign-in form; show a retry screen.
  for (const [status, payload] of [
    [500, { error: "boom" }],
    [503, { error: "down" }],
    [502, null],
    [200, null],
    [200, { ok: true, signed_in: false }],
    [401, { ok: false, code: "SOMETHING_NEW", error: "Unknown." }],
  ]) {
    const failed = gateScreenForResponse(status, payload);
    assert.equal(failed.screen, "check-failed", `${status}`);
    assert.match(failed.notice, /Could not check your sign-in/);
    assert.equal(failed.retry, true, `${status}`);
  }

  // A screen is already up: keep it, including its notice, and ask again.
  for (const [status, payload] of [
    [500, { error: "boom" }],
    [503, { error: "down" }],
    [200, "not json"],
    [401, { ok: false, code: "SOMETHING_NEW", error: "Unknown." }],
  ]) {
    for (const screen of ["workspace", "sign-in", "locked", "change-password"]) {
      const kept = gateScreenForResponse(status, payload, {
        screen,
        notice: "Keep this.",
      });
      assert.equal(kept.screen, screen, `${status} ${screen}`);
      assert.equal(kept.notice, "Keep this.", `${status} ${screen}`);
      assert.equal(kept.retry, true, `${status} ${screen}`);
    }
  }
});

test("a locked answer never replaces a workspace with a live call, but removal still does", () => {
  const locked = gateScreenForResponse(
    200,
    { ok: true, signed_in: true, locked: true, person: null },
    { screen: "workspace", notice: "", liveCall: true },
  );
  assert.equal(locked.screen, "workspace");
  assert.equal(locked.retry, true);

  const ended = gateScreenForResponse(
    401,
    { ok: false, code: "ACCESS_ENDED", error: "Access ended. Your access was removed." },
    { screen: "workspace", notice: "", liveCall: true },
  );
  assert.deepEqual(ended, { screen: "ended", notice: "" });
});

test("a finishing answer keeps the workspace open", () => {
  const finishing = gateScreenForResponse(200, {
    ok: true,
    signed_in: true,
    finishing: true,
    locked: false,
    person: { username: "maya.chen", role: "agent" },
  });
  assert.deepEqual(finishing, { screen: "workspace", notice: "" });
});

const GATE_NOW = 1_800_000_000_000;
const isoAt = (ms) => new Date(ms).toISOString();
const MAYA = { username: "maya.chen", display_name: "Maya Chen", role: "agent" };

function signedIn(extra = {}) {
  return {
    ok: true,
    signed_in: true,
    locked: false,
    must_change_password: false,
    person: MAYA,
    expires_at: isoAt(GATE_NOW + 12 * 60 * 60 * 1000),
    idle_at: isoAt(GATE_NOW),
    ...extra,
  };
}

test("plain gate starts, recovers from a failed first check and keeps the screen afterwards", () => {
  const gate = createAccessGate();
  assert.equal(gate.view().screen, "loading");
  assert.deepEqual(gate.start(GATE_NOW), { check: "me" });
  assert.equal(gate.start(GATE_NOW), null);

  gate.answer(503, { error: "down" }, GATE_NOW);
  let view = gate.view();
  assert.equal(view.screen, "check-failed");
  assert.match(view.notice, /Could not check your sign-in/);
  assert.equal(gate.retry(GATE_NOW + 1).check, "me");
  gate.answer(503, { error: "down" }, GATE_NOW + 2);
  assert.equal(gate.view().screen, "check-failed");

  assert.equal(gate.retry(GATE_NOW + 3).check, "me");
  gate.answer(200, signedIn(), GATE_NOW + 4);
  view = gate.view();
  assert.equal(view.screen, "workspace");
  assert.equal(view.person.username, "maya.chen");
  assert.equal(view.channel, "activity");

  // A later 500 keeps the workspace and its notice, and asks again.
  assert.equal(gate.visible(GATE_NOW + 5).check, "me");
  gate.answer(500, { error: "boom" }, GATE_NOW + 6);
  view = gate.view();
  assert.equal(view.screen, "workspace");
  assert.equal(view.person.username, "maya.chen");
});

test("plain gate clock polls, touches on activity once every TOUCH_MIN_MS, asks when idle and follows tabs", () => {
  const gate = createAccessGate();
  gate.start(GATE_NOW);
  gate.answer(200, signedIn(), GATE_NOW);

  // Not due, fresh mirror: a quiet tick does nothing.
  assert.equal(gate.tick(GATE_NOW + 1000), null);
  // A pointer/key activity broadcasts to other tabs and touches once.
  assert.deepEqual(gate.activity(GATE_NOW + 2000), {
    broadcast: { type: "activity", at: GATE_NOW + 2000 },
    check: "touch",
  });
  gate.answer(200, signedIn({ idle_at: isoAt(GATE_NOW + 2000) }), GATE_NOW + 2000);
  const within = gate.activity(GATE_NOW + 2000 + TOUCH_MIN_MS - 1);
  assert.equal(Boolean(within?.check), false);
  assert.equal(within.broadcast.at, GATE_NOW + 2000 + TOUCH_MIN_MS - 1);

  // A regular poll asks Center every LOCK_POLL_MS.
  const pollAt = GATE_NOW + 2000 + LOCK_POLL_MS;
  assert.deepEqual(gate.tick(pollAt), { check: "me" });
  gate.answer(200, signedIn({ idle_at: isoAt(GATE_NOW + 2000) }), pollAt);

  // After TOUCH_MIN_MS the next activity touches again.
  const touchAt = pollAt + TOUCH_MIN_MS;
  assert.equal(gate.activity(touchAt).check, "touch");
  gate.answer(200, signedIn({ idle_at: isoAt(touchAt) }), touchAt);

  // Becoming visible asks Center at once.
  assert.deepEqual(gate.visible(touchAt + 1000), { check: "me" });
  gate.answer(200, signedIn({ idle_at: isoAt(touchAt) }), touchAt + 1000);

  // Another tab's activity moves the idle anchor forward.
  const idleGate = createAccessGate();
  idleGate.start(GATE_NOW);
  idleGate.answer(200, signedIn(), GATE_NOW);
  const moved = GATE_NOW + IDLE_LOCK_MS - 1000;
  assert.equal(idleGate.message({ type: "activity", at: moved }, moved), null);
  assert.equal(idleGate.tick(moved + 500), null);

  // 15 quiet minutes ask Center; a failure keeps the workspace and backs off.
  const idleAt = moved + IDLE_LOCK_MS;
  assert.deepEqual(idleGate.tick(idleAt), { check: "me" });
  idleGate.answer(500, { error: "down" }, idleAt);
  assert.equal(idleGate.view().screen, "workspace");
  assert.equal(idleGate.tick(idleAt + 1000), null);
  const askAgain = idleAt + LOCK_ASK_BACKOFF_MS;
  assert.deepEqual(idleGate.tick(askAgain), { check: "me" });

  // Center says locked: the lock screen has no person data and listens for unlock.
  idleGate.answer(
    200,
    { ok: true, signed_in: true, locked: true, expires_at: isoAt(GATE_NOW + 1000) },
    askAgain,
  );
  let view = idleGate.view();
  assert.equal(view.screen, "locked");
  assert.equal(view.person, null);
  assert.equal(view.channel, "unlocked");

  // Unlocking in another tab asks Center; a present unlock broadcasts back.
  assert.deepEqual(
    idleGate.message({ type: "unlocked", at: askAgain + 2000 }, askAgain + 2000),
    { check: "me" },
  );
  idleGate.answer(200, signedIn({ idle_at: isoAt(askAgain + 2000) }), askAgain + 2000);
  assert.equal(idleGate.view().screen, "workspace");
  assert.deepEqual(
    idleGate.unlocked(
      { ok: true, signed_in: true, person: MAYA, expires_at: isoAt(GATE_NOW + 1000) },
      askAgain + 3000,
    ),
    { broadcast: { type: "unlocked", at: askAgain + 3000 } },
  );
});

test("live call holds the workspace against lock; finishing ends in sign-in after the outcome", () => {
  const gate = createAccessGate();
  gate.start(GATE_NOW);
  gate.answer(200, signedIn(), GATE_NOW);
  assert.equal(gate.setLiveCall(true, GATE_NOW + 1000), null);
  assert.equal(gate.view().liveCall, true);

  // Center says locked while this page has a live call: stay and ask again.
  assert.deepEqual(gate.visible(GATE_NOW + 2000), { check: "me" });
  gate.answer(200, { ok: true, signed_in: true, locked: true }, GATE_NOW + 2000);
  let view = gate.view();
  assert.equal(view.screen, "workspace");
  assert.equal(view.person.username, "maya.chen");
  assert.equal(view.finishing, false);

  // Reset or 12 h expiry during the call answers finishing: stay open to finish.
  assert.deepEqual(gate.visible(GATE_NOW + 3000), { check: "me" });
  gate.answer(200, signedIn({ finishing: true }), GATE_NOW + 3000);
  view = gate.view();
  assert.equal(view.screen, "workspace");
  assert.equal(view.finishing, true);
  assert.equal(view.person.username, "maya.chen");

  // Even while finishing, a locked reply during the live call stays put.
  assert.deepEqual(gate.visible(GATE_NOW + 4000), { check: "me" });
  gate.answer(200, { ok: true, signed_in: true, locked: true }, GATE_NOW + 4000);
  assert.equal(gate.view().screen, "workspace");
  assert.equal(gate.view().finishing, true);

  // Once the outcome is saved the live work is over: check at once, sign in shows.
  assert.deepEqual(gate.setLiveCall(false, GATE_NOW + 5000), { check: "me" });
  gate.answer(
    401,
    { ok: false, code: "SESSION_EXPIRED", error: "Your session ended. Sign in again." },
    GATE_NOW + 5000,
  );
  view = gate.view();
  assert.equal(view.screen, "sign-in");
  assert.equal(view.notice, "Your session ended. Sign in again.");
  assert.equal(view.finishing, false);
  assert.equal(view.person, null);

  // Removed people still end at once, even with a live call.
  gate.signIn({ person: MAYA, expires_at: isoAt(GATE_NOW + 1000), next: "workspace" }, GATE_NOW + 6000);
  gate.setLiveCall(true, GATE_NOW + 6000);
  assert.deepEqual(gate.visible(GATE_NOW + 7000), { check: "me" });
  gate.answer(
    401,
    { ok: false, code: "ACCESS_ENDED", error: "Access ended. Your access was removed." },
    GATE_NOW + 7000,
  );
  assert.equal(gate.view().screen, "ended");
  assert.equal(gate.view().person, null);
});

test("plain gate sign-in, password change, first admin and ended screens", () => {
  const gate = createAccessGate();
  gate.start(GATE_NOW);
  gate.answer(200, signedIn(), GATE_NOW);
  gate.sessionSignedOut();
  assert.equal(gate.view().screen, "sign-in");
  assert.equal(gate.view().person, null);

  gate.showFirstAdmin();
  assert.equal(gate.view().screen, "first-admin");
  gate.showSignIn();
  assert.equal(gate.view().screen, "sign-in");

  gate.signIn(
    { person: MAYA, expires_at: isoAt(GATE_NOW + 1000), next: "change_password" },
    GATE_NOW + 10,
  );
  assert.equal(gate.view().screen, "change-password");
  assert.equal(gate.view().person.username, "maya.chen");

  gate.changed({ person: MAYA, expires_at: isoAt(GATE_NOW + 1000) }, GATE_NOW + 20);
  assert.equal(gate.view().screen, "workspace");
  assert.equal(gate.view().channel, "activity");

  gate.ended({ code: "ACCESS_ENDED" });
  assert.equal(gate.view().screen, "ended");
  assert.equal(gate.view().person, null);
  gate.showSignIn();

  gate.start(GATE_NOW + 30);
  gate.answer(200, { ok: true, signed_in: true, locked: true }, GATE_NOW + 30);
  assert.equal(gate.view().screen, "locked");
  assert.deepEqual(
    gate.unlocked(
      {
        ok: true,
        signed_in: true,
        must_change_password: true,
        person: MAYA,
        expires_at: isoAt(GATE_NOW + 1000),
      },
      GATE_NOW + 40,
    ),
    { broadcast: { type: "unlocked", at: GATE_NOW + 40 } },
  );
  assert.equal(gate.view().screen, "change-password");
});

test("access push refreshes identity at once and queues behind an in-flight check", () => {
  const gate = createAccessGate();
  assert.equal(ACCESS_CHANGED_EVENT, "aie-access-changed");
  assert.equal(gate.refresh(GATE_NOW), null, "no refresh before the workspace");
  gate.start(GATE_NOW);
  gate.answer(200, signedIn(), GATE_NOW);
  assert.equal(gate.view().person.role, "agent");

  // A push while idle asks /api/auth/me right away.
  assert.deepEqual(gate.refresh(GATE_NOW + 100), { check: "me" });
  // A second push while that check is in flight asks again after its answer.
  assert.equal(gate.refresh(GATE_NOW + 200), null);
  const chained = gate.answer(
    200,
    signedIn({ person: { ...MAYA, role: "supervisor" } }),
    GATE_NOW + 300,
  );
  assert.deepEqual(chained, { check: "me" });
  assert.equal(gate.view().person.role, "supervisor");
  gate.answer(
    200,
    signedIn({ person: { ...MAYA, role: "agent" } }),
    GATE_NOW + 400,
  );
  assert.equal(gate.view().person.role, "agent");

  // Signed out or locked screens ignore the push.
  gate.sessionSignedOut();
  assert.equal(gate.refresh(GATE_NOW + 500), null);
});

test("SSE access invalidation reaches the gate and updates the role", async () => {
  const useDesk = await readFile("components/workspace/useDesk.js", "utf8");
  assert.match(useDesk, /ACCESS_CHANGED_EVENT/);
  assert.match(useDesk, /message\?\.reason === "access"/);
  assert.match(useDesk, /dispatchEvent\(new Event\(ACCESS_CHANGED_EVENT\)\)/);
  const gate = await readFile("components/access/AccessGate.jsx", "utf8");
  assert.match(gate, /window\.addEventListener\(ACCESS_CHANGED_EVENT, onAccessChanged\)/);
  assert.match(gate, /gate\.refresh\(Date\.now\(\)\)/);
  assert.match(gate, /const next = gate\.answer\(/);
  assert.match(gate, /if \(next\?\.check\) void check\(next\.check\)/);
});

test("switch on opens the gate without the shared-password login page and keeps webhooks public", () => {
  const hosted = headers({ host: HOSTED, accept: "text/html" });
  const page = operatorGateDecision({ method: "GET", pathname: "/", headers: hosted, env: SECRET_ENV });
  assert.equal(page.action, "allow");
  assert.equal(page.reason, "person-login-page");

  const asset = operatorGateDecision({
    method: "GET",
    pathname: "/_next/static/chunks/app.js",
    headers: hosted,
    env: SECRET_ENV,
  });
  assert.equal(asset.action, "allow");

  for (const [pathname, method] of [
    ["/api/auth/bootstrap", "GET"],
    ["/api/auth/first-admin", "POST"],
    ["/api/auth/sign-in", "POST"],
    ["/api/auth/sign-out", "POST"],
    ["/api/auth/unlock", "POST"],
    ["/api/auth/change-password", "POST"],
    ["/api/auth/me", "GET"],
    ["/api/auth/session", "GET"],
    ["/api/people", "GET"],
    ["/api/people", "POST"],
  ]) {
    const decision = operatorGateDecision({
      method,
      pathname,
      headers: hosted,
      env: SECRET_ENV,
    });
    assert.equal(decision.action, "allow", `${method} ${pathname}`);
  }

  // Shared-password login and logout are not reachable with person login on.
  for (const pathname of ["/__login", "/api/auth/login", "/api/auth/logout"]) {
    const decision = operatorGateDecision({
      method: pathname === "/__login" ? "GET" : "POST",
      pathname,
      headers: hosted,
      env: SECRET_ENV,
    });
    assert.equal(decision.action, "deny", pathname);
    assert.equal(decision.reason, "legacy-disabled", pathname);
  }

  // The old operator cookie does not open the workspace under the switch.
  const token = createUserSessionToken(
    { sessionId: "sess_1", expiresAtMs: Date.now() + 60_000 },
    SECRET_ENV,
  );
  const oldCookie = headers({
    host: HOSTED,
    cookie: `cc_operator_session=${encodeURIComponent(token)}`,
  });
  const stateWithOld = operatorGateDecision({
    method: "GET",
    pathname: "/api/state",
    headers: oldCookie,
    env: SECRET_ENV,
  });
  assert.equal(stateWithOld.action, "deny");
  assert.equal(stateWithOld.reason, "api-unauthorized");

  // The new access cookie passes the proxy so the route can check live state.
  const accessCookie = headers({
    host: HOSTED,
    cookie: `cc_access_session=${encodeURIComponent(token)}`,
  });
  const stateWithAccess = operatorGateDecision({
    method: "GET",
    pathname: "/api/state",
    headers: accessCookie,
    env: SECRET_ENV,
  });
  assert.equal(stateWithAccess.action, "allow");
  assert.equal(stateWithAccess.reason, "access-session");
  assert.equal(parseCookieHeader(accessCookie.get("cookie")).cc_access_session, token);

  const webhook = operatorGateDecision({
    method: "POST",
    pathname: "/api/telnyx/voice/webhook",
    headers: hosted,
    env: SECRET_ENV,
  });
  assert.equal(webhook.action, "allow");
});

test("switch on refuses to serve without CC_SESSION_SECRET", () => {
  const hosted = headers({ host: HOSTED, accept: "text/html" });
  const decision = operatorGateDecision({
    method: "GET",
    pathname: "/",
    headers: hosted,
    env: { CC_PERSON_LOGIN: "1" },
  });
  assert.equal(decision.action, "deny");
  assert.equal(decision.reason, "person-login-secret-missing");
  const api = operatorGateDecision({
    method: "GET",
    pathname: "/api/auth/me",
    headers: hosted,
    env: { CC_PERSON_LOGIN: "1" },
  });
  assert.equal(api.action, "deny");
  assert.equal(api.reason, "person-login-secret-missing");
});

test("switch off keeps the shared-password gate exactly as before", () => {
  const password = "test-operator-password";
  const hosted = headers({ host: HOSTED, accept: "text/html" });
  const env = { CC_OPERATOR_PASSWORD: password };
  const page = operatorGateDecision({ method: "GET", pathname: "/", headers: hosted, env });
  assert.equal(page.action, "login");
  const legacySignIn = operatorGateDecision({
    method: "POST",
    pathname: "/api/auth/sign-in",
    headers: hosted,
    env,
  });
  assert.equal(legacySignIn.action, "deny");
  const setup = operatorGateDecision({
    method: "GET",
    pathname: "/api/auth/bootstrap",
    headers: hosted,
    env,
  });
  assert.equal(setup.action, "deny");
});

test("page and AccessGate are wired behind the switch", async () => {
  const page = await readFile("app/page.jsx", "utf8");
  assert.match(page, /personLoginEnabled/);
  assert.match(page, /AccessGate/);
  assert.match(page, /<Workspace \/>/);
  const gate = await readFile("components/access/AccessGate.jsx", "utf8");
  assert.match(gate, /\/api\/auth\/me/);
  for (const name of [
    "SignInScreen",
    "FirstAdminScreen",
    "ChangePasswordScreen",
    "LockedScreen",
    "AccessEndedScreen",
    "Workspace",
  ]) {
    assert.match(gate, new RegExp(name), name);
  }
  const workspace = await readFile("components/workspace/Workspace.jsx", "utf8");
  assert.match(workspace, /SessionNotice/);
  assert.match(workspace, /access\.signOut/);
});
