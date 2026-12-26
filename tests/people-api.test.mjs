import test, { after } from "node:test";
import assert from "node:assert/strict";
import { GET as bootstrapGET } from "../app/api/auth/bootstrap/route.js";
import { POST as firstAdminPOST } from "../app/api/auth/first-admin/route.js";
import { POST as signInPOST } from "../app/api/auth/sign-in/route.js";
import { POST as signOutPOST } from "../app/api/auth/sign-out/route.js";
import { GET as meGET } from "../app/api/auth/me/route.js";
import { POST as unlockPOST } from "../app/api/auth/unlock/route.js";
import { POST as changePasswordPOST } from "../app/api/auth/change-password/route.js";
import { GET as peopleGET, POST as peoplePOST } from "../app/api/people/route.js";
import {
  listAuditForTests,
  resetPeopleForTests,
  setSessionExpiresForTests,
  setSessionIdleForTests,
  setStaffStateForTests,
  stateForTests,
} from "../lib/people.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
const BASE = "http://127.0.0.1:3100";
const SETUP_PASSWORD = "test-shared-pass";
const originalSetupPassword = process.env.CC_OPERATOR_PASSWORD;

after(() => {
  if (originalSetupPassword === undefined) delete process.env.CC_OPERATOR_PASSWORD;
  else process.env.CC_OPERATOR_PASSWORD = originalSetupPassword;
});

function fresh() {
  resetPeopleForTests();
  process.env.CC_OPERATOR_PASSWORD = SETUP_PASSWORD;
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

function assertNoSecrets(value, label) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  assert.equal(text.includes("password_hash"), false, `${label} leaked password_hash`);
  assert.equal(text.includes("password_salt"), false, `${label} leaked password_salt`);
}

async function createAdmin(overrides = {}) {
  const body = {
    setup_password: SETUP_PASSWORD,
    username: "avery.admin",
    display_name: "Avery Admin",
    password: "admin-pass-1234",
    ...overrides,
  };
  const response = await firstAdminPOST(
    req("/api/auth/first-admin", { method: "POST", body }),
  );
  const data = await response.json();
  assertNoSecrets(data, "first-admin reply");
  return { response, data, cookie: cookieFrom(response) };
}

async function addPerson(adminCookie, body) {
  const response = await peoplePOST(req("/api/people", { method: "POST", cookie: adminCookie, body }));
  const data = await response.json();
  assertNoSecrets(data, `people ${body.kind} reply`);
  return { response, data };
}

async function signIn(username, password) {
  const response = await signInPOST(
    req("/api/auth/sign-in", { method: "POST", body: { username, password } }),
  );
  const data = await response.json();
  assertNoSecrets(data, "sign-in reply");
  return { response, data, cookie: cookieFrom(response) };
}

test("bootstrap is empty first, first admin needs the shared password, and no seeded password exists", async () => {
  fresh();
  let response = await bootstrapGET(req("/api/auth/bootstrap"));
  assert.equal(response.status, 200);
  let boot = await response.json();
  assert.equal(boot.ok, true);
  assert.equal(boot.needs_first_admin, true);
  assert.deepEqual(
    boot.lines.map((line) => line.name),
    ["Billing", "General Support", "Tier 2 Triage"],
  );

  response = await firstAdminPOST(
    req("/api/auth/first-admin", {
      method: "POST",
      body: {
        setup_password: "wrong",
        username: "avery.admin",
        display_name: "Avery Admin",
        password: "admin-pass-1234",
      },
    }),
  );
  assert.equal(response.status, 401);
  let data = await response.json();
  assert.equal(data.code, "INVALID_SETUP_PASSWORD");
  assert.equal(data.error, "Wrong shared password.");

  response = await firstAdminPOST(
    req("/api/auth/first-admin", {
      method: "POST",
      body: {
        setup_password: SETUP_PASSWORD,
        username: "avery.admin",
        display_name: "Avery Admin",
        password: "short",
      },
    }),
  );
  assert.equal(response.status, 400);
  data = await response.json();
  assert.equal(data.code, "INVALID_PASSWORD");
  assert.match(data.error, /at least 8 characters/);
  assert.equal(stateForTests().people.length, 0);

  const first = await createAdmin();
  assert.equal(first.response.status, 200);
  assert.equal(first.data.ok, true);
  assert.equal(first.data.next, "workspace");
  assert.equal(first.data.person.username, "avery.admin");
  assert.equal(first.data.person.role, "admin");
  assert.equal(first.data.person.active, true);
  assert.equal(first.data.person.must_change_password, false);
  assert.ok(first.cookie.startsWith("cc_access_session="));
  const setCookie = first.response.headers.get("set-cookie");
  assert.match(setCookie, /HttpOnly/);
  assert.match(setCookie, /SameSite=Lax/);
  assert.match(setCookie, /Path=\//);
  assert.equal(setCookie.includes("cc_operator_session"), false);
  assert.match(setCookie, /Max-Age=43200/);
  const stored = stateForTests().people[0];
  assert.ok(stored.password_hash);
  assert.ok(stored.password_salt);
  assert.equal(stored.password_hash.includes("admin-pass-1234"), false);

  response = await bootstrapGET(req("/api/auth/bootstrap"));
  assert.deepEqual(await response.json(), { ok: true, needs_first_admin: false });
  response = await firstAdminPOST(
    req("/api/auth/first-admin", {
      method: "POST",
      body: {
        setup_password: SETUP_PASSWORD,
        username: "second.admin",
        display_name: "Second Admin",
        password: "admin-pass-5678",
      },
    }),
  );
  assert.equal(response.status, 409);
  data = await response.json();
  assert.equal(data.code, "ADMIN_EXISTS");
  assert.equal(data.error, "An admin already exists. Sign in instead.");

  fresh();
  delete process.env.CC_OPERATOR_PASSWORD;
  response = await firstAdminPOST(
    req("/api/auth/first-admin", {
      method: "POST",
      body: {
        setup_password: "",
        username: "avery.admin",
        display_name: "Avery Admin",
        password: "admin-pass-1234",
      },
    }),
  );
  assert.equal(response.status, 503);
  data = await response.json();
  assert.equal(data.code, "SETUP_PASSWORD_REQUIRED");
  assert.equal(stateForTests().people.length, 0);
});

test("sign-in, forced first password change, and revocation of other sessions", async () => {
  fresh();
  const admin = await createAdmin();
  assert.equal(admin.response.status, 200);

  const created = await addPerson(admin.cookie, {
    kind: "create",
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
  });
  assert.equal(created.response.status, 200);
  assert.equal(created.data.ok, true);
  assert.match(created.data.temp_password, /^[a-z]+-[a-z]+-\d{4}$/);
  assert.equal(created.data.people.length, 1);
  assert.equal(created.data.people[0].username, "maya.chen");
  assert.equal(created.data.people[0].must_change_password, true);
  assert.equal(created.data.people[0].active, true);
  const tempPassword = created.data.temp_password;
  const mayaStored = stateForTests().people.find((person) => person.username === "maya.chen");
  assert.ok(mayaStored.password_hash.length > 20);
  assert.equal(created.data.temp_password, tempPassword);

  let attempt = await signIn("maya.chen", "wrong-password");
  assert.equal(attempt.response.status, 401);
  assert.equal(attempt.data.code, "INVALID_CREDENTIALS");
  assert.equal(attempt.data.error, "Wrong username or password.");

  const first = await signIn("maya.chen", tempPassword);
  assert.equal(first.response.status, 200);
  assert.equal(first.data.next, "change_password");
  assert.equal(first.data.person.username, "maya.chen");
  assert.equal(first.data.person.role, "agent");
  assert.ok(first.cookie.startsWith("cc_access_session="));
  assert.match(first.response.headers.get("set-cookie"), /Max-Age=43200/);
  const second = await signIn("maya.chen", tempPassword);
  assert.equal(second.response.status, 200);
  assert.notEqual(first.cookie, second.cookie);

  let response = await meGET(req("/api/auth/me", { cookie: first.cookie }));
  assert.equal(response.status, 200);
  let data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.signed_in, true);
  assert.equal(data.locked, false);
  assert.equal(data.must_change_password, true);
  assert.equal(data.person.username, "maya.chen");
  assertNoSecrets(data, "me reply");

  response = await peopleGET(req("/api/people", { cookie: first.cookie }));
  assert.equal(response.status, 403);

  response = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie: first.cookie,
      body: { new_password: "short" },
    }),
  );
  assert.equal(response.status, 400);
  data = await response.json();
  assert.equal(data.code, "INVALID_PASSWORD");
  assert.match(data.error, /at least 8 characters/);

  response = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie: first.cookie,
      body: { new_password: "maya-new-pass-1" },
    }),
  );
  assert.equal(response.status, 200);
  data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.next, "workspace");
  assert.equal(data.person.must_change_password, false);
  assertNoSecrets(data, "change-password reply");

  response = await meGET(req("/api/auth/me", { cookie: second.cookie }));
  assert.equal(response.status, 401);
  data = await response.json();
  assert.equal(data.code, "SESSION_REVOKED");
  assert.equal(data.error, "Access reset. Sign in again.");

  response = await meGET(req("/api/auth/me", { cookie: first.cookie }));
  assert.equal(response.status, 200);
  data = await response.json();
  assert.equal(data.must_change_password, false);
  assert.equal(data.person.username, "maya.chen");

  attempt = await signIn("maya.chen", tempPassword);
  assert.equal(attempt.response.status, 401);
  attempt = await signIn("maya.chen", "maya-new-pass-1");
  assert.equal(attempt.response.status, 200);
  assert.equal(attempt.data.next, "workspace");
});

test("People add, role change, reset, remove and restore keep admin rules and hide secrets", async () => {
  fresh();
  // Keep the list's live work flags independent of the seeded engine, which
  // marks Maya Available by default.
  setStaffStateForTests("agt_maya", { status: "Away" });
  const admin = await createAdmin();
  const maya = await addPerson(admin.cookie, {
    kind: "create",
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
  });
  assert.equal(maya.response.status, 200);
  const luis = await addPerson(admin.cookie, {
    kind: "create",
    username: "luis.ortega",
    display_name: "Luis Ortega",
    role: "supervisor",
    staff_id: "agt_luis",
  });
  assert.equal(luis.response.status, 200);

  let attempt = await addPerson(admin.cookie, {
    kind: "create",
    username: "maya.chen",
    display_name: "Maya Again",
    role: "agent",
    staff_id: "agt_other",
  });
  assert.equal(attempt.response.status, 409);
  assert.equal(attempt.data.code, "USERNAME_TAKEN");
  assert.equal(attempt.data.error, "That username is already in use.");

  attempt = await addPerson(admin.cookie, {
    kind: "create",
    username: "owen.blake",
    display_name: "Owen Blake",
    role: "agent",
    profile: "new",
  });
  assert.equal(attempt.response.status, 400);
  assert.equal(attempt.data.code, "LINES_REQUIRED");
  assert.equal(attempt.data.error, "Choose at least one line.");

  attempt = await addPerson(admin.cookie, {
    kind: "create",
    username: "owen.blake",
    display_name: "Owen Blake",
    role: "agent",
    profile: "new",
    line_ids: ["q_intake", "q_referral"],
  });
  assert.equal(attempt.response.status, 200);
  assert.equal(attempt.data.ok, true);
  const owen = attempt.data.people[0];
  assert.equal(owen.staff_id, "agt_owen_blake");
  assert.equal(attempt.data.profiles.some((profile) => profile.id === owen.staff_id), true);
  const owenProfile = attempt.data.profiles.find((profile) => profile.id === owen.staff_id);
  assert.equal(owenProfile.display_name, "Owen Blake");
  assert.equal(owenProfile.status, "Offline");
  assert.deepEqual(
    owenProfile.skills.map((entry) => entry.skill).sort(),
    ["intake", "referral"],
  );
  assert.equal(owenProfile.linked_person.id, owen.id);
  assert.equal(attempt.data.lines.length, 3);

  attempt = await addPerson(admin.cookie, {
    kind: "create",
    username: "owen.blake",
    display_name: "Owen Blake",
    role: "boss",
    staff_id: "agt_owen",
  });
  assert.equal(attempt.response.status, 400);
  assert.equal(attempt.data.code, "INVALID_ROLE");

  attempt = await addPerson(admin.cookie, { kind: "explode" });
  assert.equal(attempt.response.status, 400);
  assert.equal(attempt.data.code, "UNKNOWN_CHANGE");

  let response = await peopleGET(req("/api/people", { cookie: admin.cookie }));
  assert.equal(response.status, 200);
  let data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.people.length, 4);
  const listedMaya = data.people.find((person) => person.username === "maya.chen");
  assert.equal(listedMaya.must_change_password, true);
  assert.equal(listedMaya.display_name, "Maya Chen");
  assert.deepEqual(listedMaya.work, {
    on_call: null,
    offered: false,
    wrap_up: false,
    available: false,
  });
  assertNoSecrets(data, "people list");

  const mayaSession = await signIn("maya.chen", maya.data.temp_password);
  assert.equal(mayaSession.response.status, 200);
  const luisSession = await signIn("luis.ortega", luis.data.temp_password);
  assert.equal(luisSession.response.status, 200);
  for (const [label, cookie] of [
    ["agent", mayaSession.cookie],
    ["supervisor", luisSession.cookie],
  ]) {
    response = await peopleGET(req("/api/people", { cookie }));
    assert.equal(response.status, 403, `${label} GET`);
    assert.equal((await response.json()).code, "FORBIDDEN");
    attempt = await addPerson(cookie, {
      kind: "create",
      username: "priya.shah",
      display_name: "Priya Shah",
      role: "agent",
      staff_id: "agt_priya",
    });
    assert.equal(attempt.response.status, 403, `${label} POST`);
    assert.equal(attempt.data.error, "You do not have permission to manage people.");
  }
  response = await peopleGET(req("/api/people"));
  assert.equal(response.status, 401);

  attempt = await addPerson(admin.cookie, {
    kind: "reset",
    person_id: listedMaya.id,
  });
  assert.equal(attempt.response.status, 200);
  assert.match(attempt.data.temp_password, /^[a-z]+-[a-z]+-\d{4}$/);
  assert.equal(attempt.data.people[0].must_change_password, true);
  assert.equal(attempt.data.reset_staff_ids[0], "agt_maya");
  response = await meGET(req("/api/auth/me", { cookie: mayaSession.cookie }));
  assert.equal(response.status, 401);
  data = await response.json();
  assert.equal(data.code, "SESSION_REVOKED");
  assert.equal(data.error, "Access reset. Sign in again.");

  const luisId = luis.data.people[0].id;
  attempt = await addPerson(admin.cookie, {
    kind: "role",
    person_id: luisId,
    role: "agent",
  });
  assert.equal(attempt.response.status, 200);
  assert.equal(attempt.data.people[0].role, "agent");
  assert.deepEqual(attempt.data.dropped_supervision_ids, ["agt_luis"]);

  attempt = await addPerson(admin.cookie, {
    kind: "role",
    person_id: admin.data.person.id,
    role: "agent",
  });
  assert.equal(attempt.response.status, 409);
  assert.equal(attempt.data.code, "SELF_CHANGE_FORBIDDEN");
  assert.equal(attempt.data.error, "Ask another admin to change your own access.");

  attempt = await addPerson(admin.cookie, {
    kind: "role",
    person_id: luisId,
    role: "owner",
  });
  assert.equal(attempt.response.status, 400);
  assert.equal(attempt.data.code, "INVALID_ROLE");

  const resetMayaSession = await signIn("maya.chen", (await addPerson(admin.cookie, {
    kind: "reset",
    person_id: listedMaya.id,
  })).data.temp_password);
  assert.equal(resetMayaSession.response.status, 200);

  attempt = await addPerson(admin.cookie, {
    kind: "remove",
    person_id: listedMaya.id,
  });
  assert.equal(attempt.response.status, 200);
  assert.equal(attempt.data.people[0].active, false);
  assert.deepEqual(attempt.data.removed_staff_ids, ["agt_maya"]);
  response = await meGET(req("/api/auth/me", { cookie: resetMayaSession.cookie }));
  assert.equal(response.status, 401);
  data = await response.json();
  assert.equal(data.code, "ACCESS_ENDED");
  assert.equal(data.error, "Access ended. Your access was removed.");

  attempt = await addPerson(admin.cookie, {
    kind: "remove",
    person_id: listedMaya.id,
  });
  assert.equal(attempt.response.status, 409);
  assert.equal(attempt.data.code, "ALREADY_REMOVED");

  attempt = await addPerson(admin.cookie, {
    kind: "restore",
    person_id: listedMaya.id,
  });
  assert.equal(attempt.response.status, 200);
  assert.match(attempt.data.temp_password, /^[a-z]+-[a-z]+-\d{4}$/);
  assert.equal(attempt.data.people[0].active, true);
  assert.equal(attempt.data.people[0].must_change_password, true);
  const restored = await signIn("maya.chen", attempt.data.temp_password);
  assert.equal(restored.response.status, 200);
  assert.equal(restored.data.next, "change_password");

  attempt = await addPerson(admin.cookie, {
    kind: "restore",
    person_id: listedMaya.id,
  });
  assert.equal(attempt.response.status, 409);
  assert.equal(attempt.data.code, "ALREADY_ACTIVE");

  attempt = await addPerson(admin.cookie, {
    kind: "remove",
    person_id: admin.data.person.id,
  });
  assert.equal(attempt.response.status, 409);
  assert.equal(attempt.data.code, "SELF_CHANGE_FORBIDDEN");

  attempt = await addPerson(admin.cookie, {
    kind: "remove",
    person_id: "person_missing",
  });
  assert.equal(attempt.response.status, 404);
  assert.equal(attempt.data.code, "NOT_FOUND");
  assert.equal(attempt.data.error, "That person was not found.");

  const actions = listAuditForTests().map((event) => event.action);
  for (const expected of [
    "user.created",
    "user.reset",
    "user.role_changed",
    "user.removed",
    "user.restored",
  ]) {
    assert.ok(actions.includes(expected), `missing audit ${expected}`);
  }
});

test("first admin can take calls at setup and gets a profile in the same save", async () => {
  fresh();
  const missing = await createAdmin({ takes_calls: true });
  assert.equal(missing.response.status, 400);
  assert.equal(missing.data.code, "LINES_REQUIRED");
  assert.equal(missing.data.error, "Choose at least one line.");
  fresh();
  const admin = await createAdmin({ takes_calls: true, line_ids: ["q_intake", "q_triage"] });
  assert.equal(admin.response.status, 200);
  assert.equal(admin.data.person.staff_id, "agt_avery_admin");
  const response = await peopleGET(req("/api/people", { cookie: admin.cookie }));
  assert.equal(response.status, 200);
  const data = await response.json();
  const profile = data.profiles.find((row) => row.id === "agt_avery_admin");
  assert.ok(profile);
  assert.equal(profile.display_name, "Avery Admin");
  assert.equal(profile.status, "Offline");
  assert.deepEqual(
    profile.skills.map((entry) => entry.skill).sort(),
    ["intake", "triage"],
  );
  assert.equal(profile.linked_person.name, "Avery Admin");
});

test("profiles link once, lines edit later, removal keeps the profile and allows relinking", async () => {
  fresh();
  const admin = await createAdmin();
  const owen = await addPerson(admin.cookie, {
    kind: "create",
    username: "owen.blake",
    display_name: "Owen Blake",
    role: "agent",
    profile: "new",
    line_ids: ["q_intake", "q_referral"],
  });
  assert.equal(owen.response.status, 200);

  const linked = await addPerson(admin.cookie, {
    kind: "create",
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "supervisor",
    takes_calls: true,
    profile: "existing",
    staff_id: "agt_maya",
    line_ids: ["q_referral"],
  });
  assert.equal(linked.response.status, 200);
  const mayaPerson = linked.data.people[0];
  assert.equal(mayaPerson.staff_id, "agt_maya");
  const mayaProfile = linked.data.profiles.find((row) => row.id === "agt_maya");
  assert.equal(mayaProfile.linked_person.id, mayaPerson.id);
  assert.deepEqual(mayaProfile.skills.map((entry) => entry.skill), ["referral"]);

  const taken = await addPerson(admin.cookie, {
    kind: "create",
    username: "other.maya",
    display_name: "Other Maya",
    role: "agent",
    profile: "existing",
    staff_id: "agt_maya",
    line_ids: ["q_intake"],
  });
  assert.equal(taken.response.status, 409);
  assert.equal(taken.data.code, "PROFILE_TAKEN");
  assert.equal(taken.data.error, "That staff profile already has a login.");

  const roleTaken = await addPerson(admin.cookie, {
    kind: "role",
    person_id: owen.data.people[0].id,
    role: "agent",
    profile: "existing",
    staff_id: "agt_maya",
    line_ids: ["q_intake"],
  });
  assert.equal(roleTaken.response.status, 409);
  assert.equal(roleTaken.data.code, "PROFILE_TAKEN");
  assert.equal(roleTaken.data.error, "That staff profile already has a login.");

  const missingProfile = await addPerson(admin.cookie, {
    kind: "create",
    username: "ghost.user",
    display_name: "Ghost User",
    role: "agent",
    profile: "existing",
    staff_id: "agt_missing",
    line_ids: ["q_intake"],
  });
  assert.equal(missingProfile.response.status, 400);
  assert.equal(missingProfile.data.code, "PROFILE_NOT_FOUND");

  const lines = await addPerson(admin.cookie, {
    kind: "lines",
    person_id: mayaPerson.id,
    line_ids: ["q_intake", "q_triage"],
  });
  assert.equal(lines.response.status, 200);
  assert.equal(lines.data.people[0].staff_id, "agt_maya");
  assert.deepEqual(
    lines.data.profiles
      .find((row) => row.id === "agt_maya")
      .skills.map((entry) => entry.skill)
      .sort(),
    ["intake", "triage"],
  );
  const emptyLines = await addPerson(admin.cookie, {
    kind: "lines",
    person_id: mayaPerson.id,
    line_ids: [],
  });
  assert.equal(emptyLines.response.status, 400);
  assert.equal(emptyLines.data.code, "LINES_REQUIRED");

  const removed = await addPerson(admin.cookie, {
    kind: "remove",
    person_id: mayaPerson.id,
  });
  assert.equal(removed.response.status, 200);
  assert.deepEqual(removed.data.removed_staff_ids, ["agt_maya"]);
  assert.equal(removed.data.profiles.some((row) => row.id === "agt_maya"), true);
  const keptProfile = removed.data.profiles.find((row) => row.id === "agt_maya");
  assert.equal(keptProfile.status, "Offline");
  assert.equal(keptProfile.linked_person, null);

  const relinked = await addPerson(admin.cookie, {
    kind: "create",
    username: "maya.again",
    display_name: "Maya Again",
    role: "agent",
    profile: "existing",
    staff_id: "agt_maya",
    line_ids: ["q_intake"],
  });
  assert.equal(relinked.response.status, 200);
  assert.equal(relinked.data.people[0].staff_id, "agt_maya");
  assert.equal(
    relinked.data.profiles.find((row) => row.id === "agt_maya").linked_person.id,
    relinked.data.people[0].id,
  );

  const removedAgain = await addPerson(admin.cookie, {
    kind: "remove",
    person_id: relinked.data.people[0].id,
  });
  assert.equal(removedAgain.response.status, 200);
  const restored = await addPerson(admin.cookie, {
    kind: "restore",
    person_id: relinked.data.people[0].id,
    role: "agent",
    profile: "existing",
    staff_id: "agt_maya",
    line_ids: ["q_intake"],
  });
  assert.equal(restored.response.status, 200);
  assert.equal(restored.data.people[0].active, true);
  assert.equal(restored.data.people[0].staff_id, "agt_maya");

  const blocker = await addPerson(admin.cookie, {
    kind: "create",
    username: "blocker.user",
    display_name: "Blocker User",
    role: "agent",
    profile: "new",
    line_ids: ["q_intake"],
  });
  assert.equal(blocker.response.status, 200);
  const blockerId = blocker.data.people[0].id;
  const blockerStaff = blocker.data.people[0].staff_id;
  await addPerson(admin.cookie, { kind: "remove", person_id: restored.data.people[0].id });
  const blockedRestore = await addPerson(admin.cookie, {
    kind: "restore",
    person_id: restored.data.people[0].id,
    staff_id: blockerStaff,
  });
  assert.equal(blockedRestore.response.status, 409);
  assert.equal(blockedRestore.data.code, "PROFILE_TAKEN");
  await addPerson(admin.cookie, { kind: "remove", person_id: blockerId });
  const allowedRestore = await addPerson(admin.cookie, {
    kind: "restore",
    person_id: restored.data.people[0].id,
    staff_id: blockerStaff,
  });
  assert.equal(allowedRestore.response.status, 200);
  assert.equal(allowedRestore.data.people[0].staff_id, blockerStaff);
});

test("five wrong passwords lock only that username for 15 minutes and reset clears it", async () => {
  fresh();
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
  for (let i = 0; i < 5; i += 1) {
    const wrong = await signIn("maya.chen", "wrong-password");
    assert.equal(wrong.response.status, 401);
    assert.equal(wrong.data.error, "Wrong username or password.");
  }
  let attempt = await signIn("maya.chen", maya.data.temp_password);
  assert.equal(attempt.response.status, 429);
  assert.equal(attempt.data.code, "LOGIN_THROTTLED");
  assert.equal(attempt.data.error, "Too many wrong passwords. Try again in 15 minutes.");
  assert.ok(attempt.data.retry_after_seconds > 0 && attempt.data.retry_after_seconds <= 900);
  assert.equal(
    attempt.response.headers.get("retry-after"),
    String(attempt.data.retry_after_seconds),
  );

  const other = await signIn("luis.ortega", luis.data.temp_password);
  assert.equal(other.response.status, 200);
  assert.equal(other.data.next, "change_password");

  const reset = await addPerson(admin.cookie, {
    kind: "reset",
    person_id: maya.data.people[0].id,
  });
  assert.equal(reset.response.status, 200);
  const login = await signIn("maya.chen", reset.data.temp_password);
  assert.equal(login.response.status, 200);

  await signOutPOST(req("/api/auth/sign-out", { method: "POST", cookie: login.cookie }));
  for (let i = 0; i < 4; i += 1) {
    await signIn("maya.chen", "wrong-password");
  }
  await signIn("luis.ortega", "wrong-password");
  const cleared = await signIn("maya.chen", reset.data.temp_password);
  assert.equal(cleared.response.status, 200);
  const remaining = stateForTests().login_fails;
  assert.ok(remaining.length >= 1);
  assert.equal(remaining.every((row) => row.username === "luis.ortega"), true);
});

test("lock, unlock, idle protection, ending soon and expired sessions", async () => {
  fresh();
  // The running engine seeds Maya as Available, which never locks. Start this
  // lock check in a lockable state; the states below test protection again.
  setStaffStateForTests("agt_maya", { status: "Away" });
  const admin = await createAdmin();
  const maya = await addPerson(admin.cookie, {
    kind: "create",
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
  });
  const first = await signIn("maya.chen", maya.data.temp_password);
  let response = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie: first.cookie,
      body: { new_password: "maya-new-pass-1" },
    }),
  );
  assert.equal(response.status, 200);
  const cookie = first.cookie;
  const sessionId = stateForTests().sessions.find(
    (session) => session.user_id === maya.data.people[0].id && !session.revoked_at,
  ).id;
  const oldIdle = new Date(Date.now() - 16 * 60 * 1000).toISOString();
  setSessionIdleForTests(sessionId, oldIdle);

  response = await meGET(req("/api/auth/me", { cookie }));
  assert.equal(response.status, 200);
  let data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.signed_in, true);
  assert.equal(data.locked, true);
  assert.equal("person" in data, false);
  const lockedText = JSON.stringify(data).toLowerCase();
  assert.equal(lockedText.includes("maya"), false);
  assert.equal(lockedText.includes("chen"), false);

  response = await meGET(req("/api/auth/me?touch=1", { cookie }));
  data = await response.json();
  assert.equal(data.locked, true);
  assert.equal(
    stateForTests().sessions.find((session) => session.id === sessionId).idle_at,
    oldIdle,
  );

  response = await unlockPOST(
    req("/api/auth/unlock", { method: "POST", cookie, body: { password: "wrong" } }),
  );
  assert.equal(response.status, 401);
  data = await response.json();
  assert.equal(data.code, "INVALID_CREDENTIALS");
  assert.equal(data.error, "Wrong password.");

  response = await unlockPOST(
    req("/api/auth/unlock", { method: "POST", cookie, body: { password: "maya-new-pass-1" } }),
  );
  assert.equal(response.status, 200);
  data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.locked, false);
  assert.equal(data.signed_in, true);
  assert.equal(data.person.username, "maya.chen");
  assert.equal(data.must_change_password, false);
  assert.equal(
    stateForTests().sessions.find((session) => session.id === sessionId).idle_at !== oldIdle,
    true,
  );

  setSessionIdleForTests(sessionId, oldIdle);
  setStaffStateForTests("agt_maya", { status: "Available" });
  data = await (await meGET(req("/api/auth/me", { cookie }))).json();
  assert.equal(data.locked, false);
  assert.equal(data.person.username, "maya.chen");

  setStaffStateForTests("agt_maya", { status: "Break" });
  data = await (await meGET(req("/api/auth/me", { cookie }))).json();
  assert.equal(data.locked, true);

  for (const protectedState of [
    { status: "Away", offered: true },
    { status: "Away", liveCall: true },
    { status: "Away", wrapUp: true },
  ]) {
    setSessionIdleForTests(sessionId, oldIdle);
    setStaffStateForTests("agt_maya", protectedState);
    data = await (await meGET(req("/api/auth/me", { cookie }))).json();
    assert.equal(data.locked, false, JSON.stringify(protectedState));
  }
  setStaffStateForTests("agt_maya", null);
  setSessionIdleForTests(sessionId, Date.now());

  setSessionExpiresForTests(sessionId, Date.now() + 2 * 60 * 1000);
  response = await meGET(req("/api/auth/me", { cookie }));
  data = await response.json();
  assert.equal(response.status, 200);
  assert.equal(data.ending_soon, true);
  assert.equal(data.locked, false);

  setSessionExpiresForTests(sessionId, Date.now() + 10 * 60 * 1000);
  data = await (await meGET(req("/api/auth/me", { cookie }))).json();
  assert.equal(data.ending_soon, false);

  setSessionExpiresForTests(sessionId, Date.now() - 1000);
  response = await meGET(req("/api/auth/me", { cookie }));
  assert.equal(response.status, 401);
  data = await response.json();
  assert.equal(data.code, "SESSION_EXPIRED");
  assert.equal(data.error, "Your session ended. Sign in again.");

  response = await meGET(req("/api/auth/me"));
  assert.equal(response.status, 401);
  data = await response.json();
  assert.equal(data.code, "SIGNED_OUT");
  assert.equal(data.error, "Sign in to continue.");

  response = await signOutPOST(
    req("/api/auth/sign-out", { method: "POST", cookie: admin.cookie }),
  );
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true });
  assert.match(response.headers.get("set-cookie"), /Max-Age=0/);
  response = await meGET(req("/api/auth/me", { cookie: admin.cookie }));
  assert.equal(response.status, 401);
});

test("unlock lock-out is audited once when the lock begins", async () => {
  fresh();
  setStaffStateForTests("agt_maya", { status: "Away" });
  const admin = await createAdmin();
  const maya = await addPerson(admin.cookie, {
    kind: "create",
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
  });
  const first = await signIn("maya.chen", maya.data.temp_password);
  assert.equal(first.response.status, 200);
  let response = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie: first.cookie,
      body: { new_password: "maya-new-pass-1" },
    }),
  );
  assert.equal(response.status, 200);
  const person = stateForTests().people.find((row) => row.username === "maya.chen");
  const sessionId = stateForTests().sessions.find(
    (session) => session.user_id === person.id && !session.revoked_at,
  ).id;
  setSessionIdleForTests(sessionId, new Date(Date.now() - 16 * 60 * 1000).toISOString());
  for (let i = 0; i < 5; i += 1) {
    response = await unlockPOST(
      req("/api/auth/unlock", { method: "POST", cookie: first.cookie, body: { password: "wrong" } }),
    );
    assert.equal(response.status, 401);
  }
  assert.equal(listAuditForTests().filter((row) => row.action === "auth.locked").length, 1);
  response = await unlockPOST(
    req("/api/auth/unlock", {
      method: "POST",
      cookie: first.cookie,
      body: { password: "maya-new-pass-1" },
    }),
  );
  assert.equal(response.status, 429);
  const lockedRows = listAuditForTests().filter((row) => row.action === "auth.locked");
  assert.equal(lockedRows.length, 1);
  assert.equal(lockedRows[0].userId, person.id);
  assert.equal(lockedRows[0].resource, person.id);
});
