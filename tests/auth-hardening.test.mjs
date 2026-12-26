import test, { after } from "node:test";
import assert from "node:assert/strict";
import { POST as firstAdminPOST } from "../app/api/auth/first-admin/route.js";
import { POST as signInPOST } from "../app/api/auth/sign-in/route.js";
import { POST as peoplePOST } from "../app/api/people/route.js";
import {
  LOGIN_MAX_GLOBAL,
  LOGIN_SLOWDOWN_MS,
  loginVerdict,
} from "../lib/access.mjs";
import { requestIp, trustedClientIpHeader } from "../lib/auth.mjs";
import {
  listAuditForTests,
  resetPeopleForTests,
  stateForTests,
} from "../lib/people.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { peoplePlans } from "../lib/center/people.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
const BASE = "http://127.0.0.1:3100";
const SETUP_PASSWORD = "test-shared-pass";
const originalSetupPassword = process.env.CC_OPERATOR_PASSWORD;
const originalClientIpHeader = process.env.CC_CLIENT_IP_HEADER;

after(() => {
  if (originalSetupPassword === undefined) delete process.env.CC_OPERATOR_PASSWORD;
  else process.env.CC_OPERATOR_PASSWORD = originalSetupPassword;
  if (originalClientIpHeader === undefined) delete process.env.CC_CLIENT_IP_HEADER;
  else process.env.CC_CLIENT_IP_HEADER = originalClientIpHeader;
});

function fresh() {
  resetPeopleForTests();
  process.env.CC_OPERATOR_PASSWORD = SETUP_PASSWORD;
  delete process.env.CC_CLIENT_IP_HEADER;
}

function req(path, { method = "GET", cookie, body, headers: extra = {}, rawBody, contentType } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    ...(contentType === undefined ? { "content-type": "application/json" } : {}),
    ...extra,
  };
  if (contentType !== undefined) headers["content-type"] = contentType;
  if (cookie) headers.cookie = cookie;
  const payload =
    rawBody !== undefined ? rawBody : body === undefined ? undefined : JSON.stringify(body);
  return new Request(`${BASE}${path}`, { method, headers, body: payload });
}

function cookieFrom(response) {
  return (response.headers.get("set-cookie") || "").split(";")[0];
}

async function createAdmin(overrides = {}) {
  const response = await firstAdminPOST(
    req("/api/auth/first-admin", {
      method: "POST",
      body: {
        setup_password: SETUP_PASSWORD,
        username: "avery.admin",
        display_name: "Avery Admin",
        password: "admin-pass-1234",
        ...overrides,
      },
    }),
  );
  return { response, data: await response.json(), cookie: cookieFrom(response) };
}

async function addPerson(adminCookie, body) {
  const response = await peoplePOST(req("/api/people", { method: "POST", cookie: adminCookie, body }));
  return { response, data: await response.json() };
}

test("requestIp ignores caller-supplied forwarding headers unless a trusted platform header is configured", () => {
  const spoofed = req("/api/auth/sign-in", {
    method: "POST",
    headers: { "x-forwarded-for": "203.0.113.77", "x-real-ip": "203.0.113.77" },
    body: {},
  });
  assert.equal(trustedClientIpHeader({}), null);
  assert.equal(requestIp(spoofed, {}), null);
  // Rotating the client-supplied header never changes the address key.
  const rotated = req("/api/auth/sign-in", {
    method: "POST",
    headers: { "x-forwarded-for": "203.0.113.78", "x-real-ip": "198.51.100.1" },
    body: {},
  });
  assert.equal(requestIp(rotated, {}), null);

  process.env.CC_CLIENT_IP_HEADER = "cf-connecting-ip";
  try {
    const platform = req("/api/auth/sign-in", {
      method: "POST",
      headers: { "cf-connecting-ip": "198.51.100.9", "x-forwarded-for": "203.0.113.77" },
      body: {},
    });
    assert.equal(requestIp(platform), "198.51.100.9");
    assert.equal(trustedClientIpHeader({ CC_CLIENT_IP_HEADER: "cf-connecting-ip" }), "cf-connecting-ip");
  } finally {
    delete process.env.CC_CLIENT_IP_HEADER;
  }
});

test("loginVerdict leaves unknown addresses out of the address count and slows username spraying globally", () => {
  const NOW = 1_800_000_000_000;
  const iso = (at) => new Date(at).toISOString();
  const fail = (username, ip, at) => ({ username, ip, at: iso(at) });

  const unknownFails = Array.from({ length: 60 }, (_, i) =>
    fail(`spray${i}`, "unknown", NOW - 1000),
  );
  // No usable client address: the address rule cannot lock everyone, and the
  // global slow-down does not lock either.
  const spoiled = loginVerdict(unknownFails, "maya", null, NOW);
  assert.equal(spoiled.locked, false);
  assert.equal(spoiled.reason, null);
  assert.equal(spoiled.slowdownMs, LOGIN_SLOWDOWN_MS);

  const belowThreshold = unknownFails.slice(0, LOGIN_MAX_GLOBAL - 1);
  assert.equal(loginVerdict(belowThreshold, "maya", null, NOW).slowdownMs, 0);

  // A trusted address still locks only itself.
  const known = Array.from({ length: 50 }, (_, i) =>
    fail(`user${i}`, "203.0.113.7", NOW - 1000),
  );
  const locked = loginVerdict(known, "maya", "203.0.113.7", NOW);
  assert.equal(locked.locked, true);
  assert.equal(locked.reason, "ip");
  assert.equal(loginVerdict(known, "maya", "203.0.113.8", NOW).locked, false);

  // Five fails on one username still lock that username.
  const userFails = [1, 2, 3, 4, 5].map((i) => fail("maya", "unknown", NOW - i * 1000));
  const userLocked = loginVerdict(userFails, "maya", null, NOW);
  assert.equal(userLocked.locked, true);
  assert.equal(userLocked.reason, "username");
});

test("center sign-in keeps unknown-address fails under one key, locks per username and slows global spraying", async () => {
  const clock = { now: 1_700_000_000_000 };
  const center = await openCenter({
    store: new MemoryStore(),
    plans: peoplePlans(),
    clock: () => clock.now,
  });
  await center.submit({
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    password_hash: "hash-not-a-password",
    password_salt: "salt-1",
  });

  let last;
  for (let i = 0; i < LOGIN_MAX_GLOBAL; i += 1) {
    last = await center.submit({
      type: "access.signIn",
      username: `ghost.${i}`,
      ip: null,
      verified: false,
    });
    assert.equal(last.result.error, "invalid_credentials");
    assert.equal(last.result.slowdownMs, 0);
  }
  const slowed = await center.submit({
    type: "access.signIn",
    username: "ghost.extra",
    ip: null,
    verified: false,
  });
  assert.equal(slowed.result.error, "invalid_credentials");
  assert.equal(slowed.result.slowdownMs, LOGIN_SLOWDOWN_MS);
  const rows = Object.keys(center.read())
    .filter((key) => key.startsWith("access:fail:"))
    .map((key) => center.read()[key]);
  assert.equal(rows.length, LOGIN_MAX_GLOBAL + 1);
  assert.equal(rows.every((row) => row.ip === "unknown"), true);

  // Rotating headers never reached the plan (requestIp returns null), and the
  // same username still locks after five failures.
  for (let i = 0; i < 5; i += 1) {
    await center.submit({ type: "access.signIn", username: "maya", ip: null, verified: false });
  }
  const locked = await center.submit({ type: "access.signIn", username: "maya", ip: null, verified: true, version: 1 });
  assert.equal(locked.result.error, "login_throttled");
  assert.equal(locked.result.reason, "username");
  const auditRows = Object.keys(center.read())
    .filter((key) => key.startsWith("history:audit:"))
    .map((key) => center.read()[key]?.audit)
    .filter(Boolean);
  assert.ok(auditRows.some((row) => row.action === "auth.login_failed"));
});

test("removed usernames answer wrong passwords like unknown ones, count failures and refuse correct passwords", async () => {
  fresh();
  const admin = await createAdmin();
  assert.equal(admin.response.status, 200);
  const maya = await addPerson(admin.cookie, {
    kind: "create",
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
  });
  assert.equal(maya.response.status, 200);
  assert.equal(maya.data.people.length, 1);
  // Get the person's id from the admin list.
  const people = stateForTests().people;
  const mayaPerson = people.find((person) => person.username === "maya.chen");
  const removed = await addPerson(admin.cookie, { kind: "remove", person_id: mayaPerson.id });
  assert.equal(removed.response.status, 200);
  assert.equal(removed.data.people[0].active, false);

  // First sign in Maya so we know the password works, then remove; easier:
  // the temp password from create is still known.
  const temp = maya.data.temp_password;
  const signIn = (username, password, extra = {}) =>
    signInPOST(
      req("/api/auth/sign-in", {
        method: "POST",
        body: { username, password },
        ...extra,
      }),
    );

  const unknownWrong = await signIn("nobody.here", "wrong-password");
  assert.equal(unknownWrong.status, 401);
  const unknownData = await unknownWrong.json();
  assert.equal(unknownData.code, "INVALID_CREDENTIALS");
  assert.equal(unknownData.error, "Wrong username or password.");

  const auditBefore = listAuditForTests().filter((row) => row.action === "auth.login_failed").length;
  const removedWrong = await signIn("maya.chen", "wrong-password");
  assert.equal(removedWrong.status, 401);
  const removedWrongData = await removedWrong.json();
  assert.equal(removedWrongData.code, unknownData.code);
  assert.equal(removedWrongData.error, unknownData.error);
  const auditAfter = listAuditForTests().filter((row) => row.action === "auth.login_failed").length;
  assert.equal(auditAfter, auditBefore + 1);
  assert.equal(
    stateForTests().login_fails.some((row) => row.username === "maya.chen"),
    true,
  );

  // A correct password for a removed person is not a 401 oracle; it reaches
  // the Center refusal only after verification.
  const removedRight = await signIn("maya.chen", temp);
  assert.equal(removedRight.status, 403);
  const removedRightData = await removedRight.json();
  assert.equal(removedRightData.code, "SIGNED_OUT");
  assert.equal(removedRightData.error, "Sign in again.");

  // Five wrong attempts on the removed username lock it with the generic limit.
  for (let i = 0; i < 4; i += 1) {
    const again = await signIn("maya.chen", "wrong-password");
    assert.equal(again.status, 401);
  }
  const locked = await signIn("maya.chen", temp);
  assert.equal(locked.status, 429);
  assert.equal((await locked.json()).code, "LOGIN_THROTTLED");
});

test("first-admin shared password is throttled, audited and locked after five wrong tries", async () => {
  fresh();
  for (let i = 0; i < 5; i += 1) {
    const response = await firstAdminPOST(
      req("/api/auth/first-admin", {
        method: "POST",
        body: {
          setup_password: "wrong-shared-password",
          username: "avery.admin",
          display_name: "Avery Admin",
          password: "admin-pass-1234",
        },
      }),
    );
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, "INVALID_SETUP_PASSWORD");
  }
  const failedAudit = listAuditForTests().filter((row) => row.action === "auth.login_failed");
  assert.ok(failedAudit.length >= 5);
  assert.equal(stateForTests().people.length, 0);

  const locked = await firstAdminPOST(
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
  assert.equal(locked.status, 429);
  const lockedData = await locked.json();
  assert.equal(lockedData.code, "LOGIN_THROTTLED");
  assert.ok(Number(locked.headers.get("retry-after")) > 0);
  assert.equal(stateForTests().people.length, 0);

  // A successful setup clears the setup failures for the next fresh start.
  fresh();
  const created = await createAdmin();
  assert.equal(created.response.status, 200);
  assert.equal(stateForTests().people.length, 1);
  assert.equal(
    stateForTests().login_fails.filter((row) => row.username === "__first_admin__").length,
    0,
  );
});

test("person APIs accept only JSON bodies and refuse cross-origin cookie mutations", async () => {
  fresh();
  const admin = await createAdmin();
  assert.equal(admin.response.status, 200);

  const formSignIn = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      rawBody: "username=avery.admin&password=admin-pass-1234",
    }),
  );
  assert.equal(formSignIn.status, 415);
  assert.equal((await formSignIn.json()).code, "JSON_REQUIRED");
  assert.equal(formSignIn.headers.get("set-cookie"), null);

  const textPlain = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      contentType: "text/plain",
      rawBody: JSON.stringify({ username: "avery.admin", password: "admin-pass-1234" }),
    }),
  );
  assert.equal(textPlain.status, 415);
  assert.equal(textPlain.headers.get("set-cookie"), null);

  const crossOriginSignIn = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      headers: { origin: "http://evil.example" },
      body: { username: "avery.admin", password: "admin-pass-1234" },
    }),
  );
  assert.equal(crossOriginSignIn.status, 403);
  assert.equal((await crossOriginSignIn.json()).code, "CROSS_ORIGIN");
  assert.equal(crossOriginSignIn.headers.get("set-cookie"), null);

  const crossSiteFetch = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
      body: { username: "avery.admin", password: "admin-pass-1234" },
    }),
  );
  assert.equal(crossSiteFetch.status, 403);
  assert.equal(crossSiteFetch.headers.get("set-cookie"), null);

  const sameOriginSignIn = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      headers: {
        origin: "http://127.0.0.1:3100",
        "sec-fetch-site": "same-origin",
      },
      body: { username: "avery.admin", password: "admin-pass-1234" },
    }),
  );
  assert.equal(sameOriginSignIn.status, 200);
  assert.ok(cookieFrom(sameOriginSignIn).startsWith("cc_access_session="));

  // Cookie-mutating people route: cross-origin JSON is refused; same-origin
  // JSON still works.
  const crossOriginPeople = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: admin.cookie,
      headers: { origin: "http://localhost:3189" },
      body: { kind: "create", username: "maya.chen", display_name: "Maya Chen", role: "agent", staff_id: "agt_maya" },
    }),
  );
  assert.equal(crossOriginPeople.status, 403);
  assert.equal((await crossOriginPeople.json()).code, "CROSS_ORIGIN");

  const formPeople = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: admin.cookie,
      contentType: "application/x-www-form-urlencoded",
      rawBody: "kind=create",
    }),
  );
  assert.equal(formPeople.status, 415);

  const sameOriginPeople = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: admin.cookie,
      headers: { origin: "http://127.0.0.1:3100", "sec-fetch-site": "same-origin" },
      body: { kind: "create", username: "maya.chen", display_name: "Maya Chen", role: "agent", staff_id: "agt_maya" },
    }),
  );
  assert.equal(sameOriginPeople.status, 200);
});

test("lock-out is audited once when it begins and unknown sign-in names are never stored", async () => {
  fresh();
  const admin = await createAdmin();
  assert.equal(admin.response.status, 200);
  const maya = await addPerson(admin.cookie, {
    kind: "create",
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
  });
  assert.equal(maya.response.status, 200);
  const signIn = (username, password) =>
    signInPOST(req("/api/auth/sign-in", { method: "POST", body: { username, password } }));

  for (let i = 0; i < 4; i += 1) {
    assert.equal((await signIn("ghost.typed", "wrong-password")).status, 401);
  }
  assert.equal(listAuditForTests().some((row) => row.action === "auth.locked"), false);
  assert.equal((await signIn("ghost.typed", "wrong-password")).status, 401);
  assert.equal((await signIn("ghost.typed", "wrong-password")).status, 429);
  assert.equal((await signIn("ghost.typed", "wrong-password")).status, 429);
  let lockedRows = listAuditForTests().filter((row) => row.action === "auth.locked");
  assert.equal(lockedRows.length, 1);
  assert.equal(lockedRows[0].userId, null);
  assert.equal(lockedRows[0].resource, null);
  assert.equal(JSON.stringify(listAuditForTests()).includes("ghost.typed"), false);

  const mayaPerson = stateForTests().people.find((person) => person.username === "maya.chen");
  for (let i = 0; i < 5; i += 1) {
    assert.equal((await signIn("maya.chen", "wrong-password")).status, 401);
  }
  assert.equal((await signIn("maya.chen", "wrong-password")).status, 429);
  lockedRows = listAuditForTests().filter((row) => row.action === "auth.locked");
  assert.equal(lockedRows.length, 2);
  const mayaLock = lockedRows.find((row) => row.userId === mayaPerson.id);
  assert.ok(mayaLock);
  assert.equal(mayaLock.resource, mayaPerson.id);
  const anonymousFails = listAuditForTests().filter(
    (row) => row.action === "auth.login_failed" && row.userId === null,
  );
  assert.ok(anonymousFails.length >= 5);
  assert.equal(anonymousFails.every((row) => row.resource === null), true);
});
