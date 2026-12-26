// Lock-out cases the release runbook must explain:
// 1. the first admin is made
// 2. the shared password is typed wrong
// 3. an admin forgets their password (another admin resets it)
// 4. the only admin tries to remove themselves
// 5. person login is switched off again
import test, { after } from "node:test";
import assert from "node:assert/strict";
import { GET as bootstrapGET } from "../app/api/auth/bootstrap/route.js";
import { POST as firstAdminPOST } from "../app/api/auth/first-admin/route.js";
import { POST as signInPOST } from "../app/api/auth/sign-in/route.js";
import { GET as meGET } from "../app/api/auth/me/route.js";
import { POST as changePasswordPOST } from "../app/api/auth/change-password/route.js";
import { POST as peoplePOST } from "../app/api/people/route.js";
import {
  resetPeopleForTests,
  stateForTests,
} from "../lib/people.mjs";
import {
  operatorGateDecision,
  passwordMatches,
} from "../lib/operator-gate.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
const BASE = "http://127.0.0.1:3100";
const SETUP_PASSWORD = "test-shared-pass";
const SESSION_SECRET = "lockout-test-session-secret";
const original = {
  password: process.env.CC_OPERATOR_PASSWORD,
  session: process.env.CC_SESSION_SECRET,
  personLogin: process.env.CC_PERSON_LOGIN,
};

after(() => {
  for (const [name, value] of [
    ["CC_OPERATOR_PASSWORD", original.password],
    ["CC_SESSION_SECRET", original.session],
    ["CC_PERSON_LOGIN", original.personLogin],
  ]) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

function fresh() {
  resetPeopleForTests();
  process.env.CC_OPERATOR_PASSWORD = SETUP_PASSWORD;
  process.env.CC_SESSION_SECRET = SESSION_SECRET;
  delete process.env.CC_PERSON_LOGIN;
}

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

async function signIn(username, password) {
  const response = await signInPOST(
    req("/api/auth/sign-in", { method: "POST", body: { username, password } }),
  );
  return { response, data: await response.json(), cookie: cookieFrom(response) };
}

function gate(pathname, { method = "GET", env, host = "127.0.0.1:3100", accept = "text/html" } = {}) {
  const headers = new Map([["host", host], ["accept", accept]]);
  return operatorGateDecision({
    method,
    pathname,
    headers: { get: (name) => headers.get(String(name).toLowerCase()) ?? null },
    env,
  });
}

test("first admin made once, then the shared setup path refuses", async () => {
  fresh();
  let response = await bootstrapGET(req("/api/auth/bootstrap"));
  const bootBefore = await response.json();
  assert.equal(bootBefore.ok, true);
  assert.equal(bootBefore.needs_first_admin, true);
  assert.ok(Array.isArray(bootBefore.lines), "first-admin bootstrap lists lines");

  const first = await createAdmin();
  assert.equal(first.response.status, 200);
  assert.equal(first.data.next, "workspace");
  assert.equal(first.data.person.role, "admin");
  assert.ok(first.cookie.startsWith("cc_access_session="));

  response = await bootstrapGET(req("/api/auth/bootstrap"));
  assert.deepEqual(await response.json(), { ok: true, needs_first_admin: false });

  const again = await createAdmin({
    username: "second.admin",
    display_name: "Second Admin",
    password: "admin-pass-5678",
  });
  assert.equal(again.response.status, 409);
  assert.equal(again.data.code, "ADMIN_EXISTS");
  assert.equal(again.data.error, "An admin already exists. Sign in instead.");
  assert.equal(stateForTests().people.filter((person) => person.role === "admin").length, 1);

  const login = await signIn("avery.admin", "admin-pass-1234");
  assert.equal(login.response.status, 200);
  assert.equal(login.data.next, "workspace");
  response = await meGET(req("/api/auth/me", { cookie: login.cookie }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).person.role, "admin");
});

test("wrong shared password meets the first-admin prompt and locks after five tries", async () => {
  fresh();
  for (let attempt = 1; attempt <= 5; attempt += 1) {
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
    assert.equal(response.status, 401, `attempt ${attempt}`);
    const data = await response.json();
    assert.equal(data.code, "INVALID_SETUP_PASSWORD");
    assert.equal(data.error, "Wrong shared password.");
  }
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
  assert.match(lockedData.error, /Try again in \d+ minutes?\./);
  assert.ok(Number(locked.headers.get("retry-after")) > 0);
  assert.equal(stateForTests().people.length, 0);

  const bootstrap = await bootstrapGET(req("/api/auth/bootstrap"));
  const bootLocked = await bootstrap.json();
  assert.equal(bootLocked.ok, true);
  assert.equal(bootLocked.needs_first_admin, true);
  assert.ok(Array.isArray(bootLocked.lines));
});

test("admin forgets the password: another admin resets it and clears the lock", async () => {
  fresh();
  const avery = await createAdmin();
  assert.equal(avery.response.status, 200);
  const blake = await addPerson(avery.cookie, {
    kind: "create",
    username: "blake.admin",
    display_name: "Blake Admin",
    role: "admin",
  });
  assert.equal(blake.response.status, 200);
  assert.ok(blake.data.temp_password);

  const blakeFirst = await signIn("blake.admin", blake.data.temp_password);
  assert.equal(blakeFirst.response.status, 200);
  assert.equal(blakeFirst.data.next, "change_password");
  let response = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie: blakeFirst.cookie,
      body: { new_password: "blake-chosen-pass-1" },
    }),
  );
  assert.equal(response.status, 200);
  const blakeCookie = blakeFirst.cookie;

  // Avery has forgotten the password. Five wrong tries lock that username.
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const wrong = await signIn("avery.admin", "not-my-password");
    assert.equal(wrong.response.status, 401, `attempt ${attempt}`);
    assert.equal(wrong.data.code, "INVALID_CREDENTIALS");
  }
  const locked = await signIn("avery.admin", "admin-pass-1234");
  assert.equal(locked.response.status, 429);
  assert.equal(locked.data.code, "LOGIN_THROTTLED");
  assert.match(locked.data.error, /Try again in \d+ minutes?\./);

  // Blake, still signed in, resets Avery. The reset revokes Avery's sessions
  // and clears Avery's failed tries; the temporary password is shown once.
  const averyId = avery.data.person.id;
  const reset = await addPerson(blakeCookie, { kind: "reset", person_id: averyId });
  assert.equal(reset.response.status, 200);
  assert.match(reset.data.temp_password, /^[a-z]+-[a-z]+-\d{4}$/);
  const resetPerson = reset.data.people.find((person) => person.id === averyId);
  assert.equal(resetPerson.must_change_password, true);
  assert.equal(resetPerson.active, true);

  response = await meGET(req("/api/auth/me", { cookie: avery.cookie }));
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, "SESSION_REVOKED");

  const oldPassword = await signIn("avery.admin", "admin-pass-1234");
  assert.equal(oldPassword.response.status, 401);
  assert.equal(oldPassword.data.code, "INVALID_CREDENTIALS");

  const temp = await signIn("avery.admin", reset.data.temp_password);
  assert.equal(temp.response.status, 200);
  assert.equal(temp.data.next, "change_password");
  assert.equal(temp.data.person.must_change_password, true);

  response = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie: temp.cookie,
      body: { new_password: "avery-new-pass-1" },
    }),
  );
  assert.equal(response.status, 200);
  const back = await signIn("avery.admin", "avery-new-pass-1");
  assert.equal(back.response.status, 200);
  assert.equal(back.data.next, "workspace");
});

test("the only admin cannot remove or demote themselves", async () => {
  fresh();
  const admin = await createAdmin();
  assert.equal(admin.response.status, 200);

  let attempt = await addPerson(admin.cookie, {
    kind: "remove",
    person_id: admin.data.person.id,
  });
  assert.equal(attempt.response.status, 409);
  assert.equal(attempt.data.code, "SELF_CHANGE_FORBIDDEN");
  assert.equal(attempt.data.error, "Ask another admin to change your own access.");

  attempt = await addPerson(admin.cookie, {
    kind: "role",
    person_id: admin.data.person.id,
    role: "agent",
  });
  assert.equal(attempt.response.status, 409);
  assert.equal(attempt.data.code, "SELF_CHANGE_FORBIDDEN");

  const people = stateForTests().people;
  assert.equal(people.length, 1);
  assert.equal(people[0].role, "admin");
  assert.equal(people[0].active, true);
  const response = await meGET(req("/api/auth/me", { cookie: admin.cookie }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).person.role, "admin");
});

test("person login switched off again returns to the shared password gate and keeps people", async () => {
  fresh();
  const admin = await createAdmin();
  assert.equal(admin.response.status, 200);

  const onEnv = {
    CC_PERSON_LOGIN: "1",
    CC_SESSION_SECRET: SESSION_SECRET,
    CC_OPERATOR_PASSWORD: SETUP_PASSWORD,
  };
  const offEnv = {
    CC_PERSON_LOGIN: "0",
    CC_SESSION_SECRET: SESSION_SECRET,
    CC_OPERATOR_PASSWORD: SETUP_PASSWORD,
  };

  // On: person sign-in gate, old shared-password login/logout disabled.
  assert.equal(gate("/", { env: onEnv }).action, "allow");
  assert.equal(gate("/", { env: onEnv }).reason, "person-login-page");
  for (const pathname of ["/__login", "/__logout", "/api/auth/login", "/api/auth/logout"]) {
    const decision = gate(pathname, { method: pathname.startsWith("/__logout") ? "GET" : "GET", env: onEnv });
    assert.equal(decision.action, "deny", pathname);
    assert.equal(decision.reason, "legacy-disabled", pathname);
  }
  assert.equal(gate("/api/auth/bootstrap", { env: onEnv }).action, "allow");

  // Off: old shared-password gate again, person routes closed.
  assert.equal(gate("/", { env: offEnv }).action, "login");
  assert.equal(gate("/", { env: offEnv }).reason, "login-page");
  assert.equal(gate("/__login", { env: offEnv }).action, "login");
  assert.equal(
    gate("/api/auth/bootstrap", { env: offEnv, accept: "application/json" }).action,
    "deny",
  );
  assert.equal(
    gate("/api/auth/sign-in", { method: "POST", env: offEnv, accept: "application/json" }).action,
    "deny",
  );
  assert.equal(
    gate("/api/people", { env: offEnv, accept: "application/json" }).action,
    "deny",
  );
  assert.equal(passwordMatches(SETUP_PASSWORD, offEnv.CC_OPERATOR_PASSWORD), true);
  assert.equal(passwordMatches("wrong", offEnv.CC_OPERATOR_PASSWORD), false);

  // The same people survive off and back on.
  assert.equal(stateForTests().people.length, 1);
  assert.equal(stateForTests().people[0].username, "avery.admin");
  process.env.CC_PERSON_LOGIN = "0";
  const off = await signIn("avery.admin", "admin-pass-1234");
  assert.equal(off.response.status, 200);
  assert.equal(off.data.next, "workspace");
  delete process.env.CC_PERSON_LOGIN;
  const onAgain = await signIn("avery.admin", "admin-pass-1234");
  assert.equal(onAgain.response.status, 200);
  assert.equal(onAgain.data.next, "workspace");
});
