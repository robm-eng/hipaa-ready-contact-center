import test, { after } from "node:test";
import assert from "node:assert/strict";
import { POST as firstAdminPOST } from "../app/api/auth/first-admin/route.js";
import { POST as signInPOST } from "../app/api/auth/sign-in/route.js";
import { POST as changePasswordPOST } from "../app/api/auth/change-password/route.js";
import { POST as peoplePOST } from "../app/api/people/route.js";
import { GET as meGET } from "../app/api/auth/me/route.js";
import { GET as rolesGET, POST as rolesPOST } from "../app/api/roles/route.js";
import { resetPeopleForTests } from "../lib/people.mjs";
import { PERMISSION_CHOICES } from "../lib/roles.mjs";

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

const grantsOf = (...keys) => [
  ...new Set(
    keys.flatMap((key) => PERMISSION_CHOICES.find((choice) => choice.key === key)?.grants ?? [key]),
  ),
];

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
  return { cookie: cookieFrom(response), data };
}

async function addPerson(adminCookie, body) {
  const response = await peoplePOST(req("/api/people", { method: "POST", cookie: adminCookie, body }));
  const data = await response.json();
  assertNoSecrets(data, `people ${body.kind} reply`);
  return { response, data };
}

async function addAndSignIn(adminCookie, body, newPassword) {
  const added = await addPerson(adminCookie, body);
  assert.equal(added.response.status, 200, JSON.stringify(added.data));
  const temp = added.data.temp_password;
  const signIn = await signInPOST(
    req("/api/auth/sign-in", { method: "POST", body: { username: body.username, password: temp } }),
  );
  assert.equal(signIn.status, 200);
  const cookie = cookieFrom(signIn);
  const changed = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie,
      body: { new_password: newPassword },
    }),
  );
  assert.equal(changed.status, 200);
  return { cookie: cookieFrom(changed) || cookie, person: added.data.people.find((p) => p.username === body.username) };
}

test("roles API: admin lists starting roles and permission choices; other roles are refused", async () => {
  fresh();
  const admin = await createAdmin();
  const maya = await addAndSignIn(
    admin.cookie,
    { kind: "create", username: "maya.chen", display_name: "Maya Chen", role: "agent", staff_id: "agt_maya" },
    "maya-new-pass-1",
  );

  let response = await rolesGET(req("/api/roles", { cookie: admin.cookie }));
  assert.equal(response.status, 200);
  const data = await response.json();
  assertNoSecrets(data, "roles GET");
  assert.equal(data.ok, true);
  assert.deepEqual(data.roles.map((role) => [role.id, role.name, role.built_in, role.version]), [
    ["agent", "Agent", true, 0],
    ["supervisor", "Supervisor", true, 0],
    ["admin", "Admin", true, 0],
  ]);
  assert.equal(data.roles.find((role) => role.id === "admin").permissions.length, 27);
  assert.equal(data.roles.find((role) => role.id === "agent").permissions.includes("roles:manage"), false);
  assert.equal(data.permission_choices.length, PERMISSION_CHOICES.length);
  assert.equal(admin.data.role_name, "Admin");
  assert.equal(admin.data.permissions.length, 27);
  const mayaMe = await meGET(req("/api/auth/me", { cookie: maya.cookie }));
  assert.equal(mayaMe.status, 200);
  const mayaMeData = await mayaMe.json();
  assert.equal(mayaMeData.role_name, "Agent");
  assert.ok(Array.isArray(mayaMeData.permissions));
  assert.ok(mayaMeData.permissions.includes("call:own"));
  assert.equal(mayaMeData.permissions.includes("roles:manage"), false);
  for (let index = 0; index < PERMISSION_CHOICES.length; index += 1) {
    const choice = data.permission_choices[index];
    for (const field of ["key", "label", "group", "grants", "needs"]) {
      assert.deepEqual(choice[field], PERMISSION_CHOICES[index][field], `${choice.key} ${field}`);
    }
  }

  response = await rolesGET(req("/api/roles", { cookie: maya.cookie }));
  assert.equal(response.status, 403);
  let denied = await response.json();
  assert.equal(denied.code, "FORBIDDEN");
  assert.match(denied.error, /permission/i);

  response = await rolesGET(req("/api/roles"));
  assert.equal(response.status, 401);

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: maya.cookie,
      body: { kind: "create", name: "Nope", permissions: grantsOf("calls.take") },
    }),
  );
  assert.equal(response.status, 403);
  denied = await response.json();
  assert.equal(denied.code, "FORBIDDEN");

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      body: { kind: "create", name: "Nope", permissions: grantsOf("calls.take") },
    }),
  );
  assert.equal(response.status, 401);
});

test("roles API: create, change, stale version, needs, admin locked, put back, delete and in-use names", async () => {
  fresh();
  const admin = await createAdmin();

  let response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "create", name: "Billing", permissions: grantsOf("calls.take", "calls.see_all") },
    }),
  );
  let data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assertNoSecrets(data, "create role");
  assert.equal(data.ok, true);
  const billingId = data.role.id;
  assert.match(billingId, /^role_billing_[a-f0-9]+$/);
  assert.equal(data.role.name, "Billing");
  assert.equal(data.role.built_in, false);
  assert.equal(data.role.version, 1);
  assert.deepEqual(data.role.permissions, [
    "call:own",
    "agent:own",
    "outcome:own",
    "state:full",
    "recording:control",
    "callbacks:work",
  ]);
  assert.deepEqual(data.roles.map((role) => role.id), ["agent", "supervisor", "admin", billingId]);

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "create", name: "Billing", permissions: grantsOf("calls.take") },
    }),
  );
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "NAME_TAKEN");

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "create", name: "Listener", permissions: grantsOf("calls.listen") },
    }),
  );
  assert.equal(response.status, 400);
  data = await response.json();
  assert.equal(data.code, "MISSING_NEED");

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "create", name: "Unknown", permissions: ["make:up"] },
    }),
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, "UNKNOWN_PERMISSION");

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "create", name: "Almost Admin", permissions: ["roles:manage"] },
    }),
  );
  assert.equal(response.status, 400);
  assert.equal((await response.json()).code, "PERMISSION_NOT_ALLOWED");

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "change", role_id: "admin", target_version: 0, permissions: ["call:own"] },
    }),
  );
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "ADMIN_LOCKED");

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: {
        kind: "change",
        role_id: "supervisor",
        target_version: 0,
        name: "Floor Lead",
        permissions: grantsOf("calls.take", "calls.see_all"),
      },
    }),
  );
  data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.role.version, 1);
  assert.equal(data.role.name, "Floor Lead");
  assert.equal(data.role.permissions.includes("call:listen"), false);
  for (const texting of ["texting:read", "texting:send", "texting:assign", "texting:consent"]) {
    assert.ok(data.role.permissions.includes(texting), texting);
  }

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "change", role_id: "supervisor", target_version: 0, permissions: grantsOf("calls.take") },
    }),
  );
  assert.equal(response.status, 409);
  data = await response.json();
  assert.equal(data.code, "CHANGE_STALE");
  assert.equal(data.error, "That role changed. Reload and try again.");

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "change", role_id: "supervisor", permissions: grantsOf("calls.take") },
    }),
  );
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "CHANGE_STALE");

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "put_back", role_id: "supervisor", target_version: 1 },
    }),
  );
  data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.role.version, 2);
  assert.equal(data.role.name, "Supervisor");
  assert.ok(data.role.permissions.includes("call:listen"));
  assert.ok(data.role.permissions.includes("texting:send"));

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "delete", role_id: "agent", target_version: 0 },
    }),
  );
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "BUILT_IN_NOT_DELETABLE");

  const added = await addPerson(admin.cookie, {
    kind: "create",
    username: "ana.billing",
    display_name: "Ana Billing",
    role: billingId,
    staff_id: "agt_maya",
  });
  assert.equal(added.response.status, 200, JSON.stringify(added.data));
  const ana = added.data.people.find((row) => row.username === "ana.billing");

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "delete", role_id: billingId, target_version: 1 },
    }),
  );
  assert.equal(response.status, 409);
  data = await response.json();
  assert.equal(data.code, "ROLE_IN_USE");
  assert.deepEqual(data.people, ["Ana Billing"]);
  assert.match(data.error, /Ana Billing/);
  assert.equal(data.error.includes("role_in_use"), false);

  response = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "remove", person_id: ana.id },
    }),
  );
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "delete", role_id: billingId, target_version: 1 },
    }),
  );
  data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.deleted, billingId);
  assert.deepEqual(data.roles.map((role) => role.id), ["agent", "supervisor", "admin"]);

  response = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "restore", person_id: ana.id },
    }),
  );
  assert.equal(response.status, 400);
  data = await response.json();
  assert.equal(data.code, "ROLE_REQUIRED");
  assert.equal(data.error, "Choose a role for this person.");

  response = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "restore", person_id: ana.id, role: "agent" },
    }),
  );
  data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.people.find((row) => row.id === ana.id).role, "agent");
});

test("roles API: deleted role ids never come back and browser body.id is ignored", async () => {
  fresh();
  const admin = await createAdmin();
  let response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: {
        kind: "create",
        name: "Front Desk",
        id: "role_front_desk",
        permissions: grantsOf("calls.take"),
      },
    }),
  );
  let data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  const firstId = data.role.id;
  assert.notEqual(firstId, "role_front_desk");
  assert.match(firstId, /^role_/);

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: { kind: "delete", role_id: firstId, target_version: 1 },
    }),
  );
  assert.equal(response.status, 200, JSON.stringify(await response.clone().json()));

  response = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: {
        kind: "create",
        name: "Front Desk",
        id: firstId,
        permissions: grantsOf("calls.take"),
      },
    }),
  );
  data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.notEqual(data.role.id, firstId);
  assert.match(data.role.id, /^role_/);
});

test("roles API: names must be strings with letters, no controls and up to 60 characters", async () => {
  fresh();
  const admin = await createAdmin();
  const post = (body) =>
    rolesPOST(req("/api/roles", { method: "POST", cookie: admin.cookie, body }));
  const refused = async (body, status, code) => {
    const response = await post(body);
    const data = await response.json();
    assert.equal(response.status, status, JSON.stringify(data));
    assert.equal(data.code, code, JSON.stringify(data));
  };
  await refused({ kind: "create", name: "", permissions: grantsOf("calls.take") }, 400, "NAME_REQUIRED");
  await refused({ kind: "create", name: "   ", permissions: grantsOf("calls.take") }, 400, "NAME_REQUIRED");
  await refused({ kind: "create", name: ["Team Lead"], permissions: grantsOf("calls.take") }, 400, "NAME_REQUIRED");
  await refused({ kind: "create", name: 42, permissions: grantsOf("calls.take") }, 400, "NAME_REQUIRED");
  await refused({ kind: "create", name: "A".repeat(61), permissions: grantsOf("calls.take") }, 400, "NAME_TOO_LONG");
  await refused({ kind: "create", name: "Line\nBreak", permissions: grantsOf("calls.take") }, 400, "NAME_INVALID");
  await refused({ kind: "create", name: "Tab\tName", permissions: grantsOf("calls.take") }, 400, "NAME_INVALID");
  await refused({ kind: "create", name: "+15551234567", permissions: grantsOf("calls.take") }, 400, "NAME_INVALID");

  const accents = `${"é".repeat(30)}${"e\u0301".repeat(15)}`;
  assert.equal([...accents].length, 60);
  let response = await post({
    kind: "create",
    name: `  ${accents}  `,
    permissions: grantsOf("calls.take"),
  });
  let data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.role.name, accents);
  const roleId = data.role.id;

  response = await post({
    kind: "change",
    role_id: roleId,
    target_version: 1,
    name: "Bad\u200BName",
    permissions: grantsOf("calls.take"),
  });
  data = await response.json();
  assert.equal(response.status, 400);
  assert.equal(data.code, "NAME_INVALID");
  await refused(
    {
      kind: "change",
      role_id: roleId,
      target_version: 1,
      name: "B".repeat(61),
      permissions: grantsOf("calls.take"),
    },
    400,
    "NAME_TOO_LONG",
  );
  await refused(
    {
      kind: "change",
      role_id: roleId,
      target_version: 1,
      name: { first: "Floor" },
      permissions: grantsOf("calls.take"),
    },
    400,
    "NAME_REQUIRED",
  );
  response = await post({
    kind: "change",
    role_id: roleId,
    target_version: 1,
    name: "Claims: Desk to Go",
    permissions: grantsOf("calls.take"),
  });
  data = await response.json();
  assert.equal(response.status, 200, JSON.stringify(data));
  assert.equal(data.role.name, "Claims: Desk to Go");
  assert.equal(data.role.version, 2);
});
