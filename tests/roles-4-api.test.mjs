import test, { after } from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
process.env.CC_PERSON_LOGIN = "1";
process.env.CC_SESSION_SECRET = "roles-4-api-test-secret";

const { POST: firstAdminPOST } = await import("../app/api/auth/first-admin/route.js");
const { POST: signInPOST } = await import("../app/api/auth/sign-in/route.js");
const { POST: changePasswordPOST } = await import("../app/api/auth/change-password/route.js");
const { GET: meGET } = await import("../app/api/auth/me/route.js");
const { GET: peopleGET, POST: peoplePOST } = await import("../app/api/people/route.js");
const { GET: rolesGET, POST: rolesPOST } = await import("../app/api/roles/route.js");
const { GET: linesStaffGET, POST: linesStaffPOST } = await import(
  "../app/api/lines/staff/route.js"
);
const { GET: auditGET } = await import("../app/api/audit/route.js");
const { PERMISSION_CHOICES } = await import("../lib/roles.mjs");
const { listAuditForTests, resetPeopleForTests } = await import("../lib/people.mjs");

const BASE = "http://127.0.0.1:3100";
const SETUP_PASSWORD = "roles4-shared-pass";
const saved = {
  operatorPassword: process.env.CC_OPERATOR_PASSWORD,
  personLogin: process.env.CC_PERSON_LOGIN,
  sessionSecret: process.env.CC_SESSION_SECRET,
};

after(() => {
  resetPeopleForTests();
  for (const [key, value] of [
    ["CC_OPERATOR_PASSWORD", saved.operatorPassword],
    ["CC_PERSON_LOGIN", saved.personLogin],
    ["CC_SESSION_SECRET", saved.sessionSecret],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function fresh() {
  resetPeopleForTests();
  process.env.CC_OPERATOR_PASSWORD = SETUP_PASSWORD;
}

function req(path, { method = "GET", cookie, body } = {}) {
  const headers = { host: "127.0.0.1:3100" };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookieFrom(response) {
  return (response.headers.get("set-cookie") || "").split(";")[0];
}

const grantsOf = (...keys) => [
  ...new Set(
    keys.flatMap((key) => PERMISSION_CHOICES.find((choice) => choice.key === key)?.grants ?? [key]),
  ),
];

async function json(response) {
  return response.json().catch(() => ({}));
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
  const data = await json(response);
  assert.equal(response.status, 200, JSON.stringify(data));
  return { cookie: cookieFrom(response), person: data.person };
}

async function postJson(path, cookie, body) {
  const response = await fetchResponse(path, { method: "POST", cookie, body });
  return { ...response, data: await json(response.response) };
}
async function fetchResponse(path, options) {
  const response = await (
    path === "/api/people"
      ? options.method === "POST"
        ? peoplePOST(req(path, options))
        : peopleGET(req(path, options))
      : path === "/api/roles"
        ? options.method === "POST"
          ? rolesPOST(req(path, options))
          : rolesGET(req(path, options))
        : path === "/api/lines/staff"
          ? options.method === "POST"
            ? linesStaffPOST(req(path, options))
            : linesStaffGET(req(path, options))
          : path === "/api/audit"
            ? auditGET(req(path, options))
            : (() => {
                throw new Error(`unrouted ${path}`);
              })()
  );
  return { response };
}

async function addAndSignIn(adminCookie, body, newPassword = "person-pass-1234") {
  const added = await postJson("/api/people", adminCookie, body);
  assert.equal(added.response.status, 200, JSON.stringify(added.data));
  const signedIn = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      body: { username: body.username, password: added.data.temp_password },
    }),
  );
  let signedData = await json(signedIn);
  assert.equal(signedIn.status, 200, JSON.stringify(signedData));
  let cookie = cookieFrom(signedIn);
  const changed = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie,
      body: { new_password: newPassword },
    }),
  );
  assert.equal(changed.status, 200, await changed.text());
  cookie = cookieFrom(changed) || cookie;
  const person = added.data.people.find((row) => row.username === body.username);
  return { cookie, added: added.data, person };
}

test("C2/C3 API: rename keeps sign-in, updates staff profile, logs user.renamed, and refuses bad input", async () => {
  fresh();
  const admin = await createAdmin();
  const roleCreated = await postJson("/api/roles", admin.cookie, {
    kind: "create",
    name: "Front desk lead",
    permissions: grantsOf("calls.take", "calls.see_all", "calls.listen"),
  });
  assert.equal(roleCreated.response.status, 200, JSON.stringify(roleCreated.data));
  const roleId = roleCreated.data.role.id;

  const dana = await addAndSignIn(
    admin.cookie,
    {
      kind: "create",
      username: "dana.frontdesk",
      display_name: "Dana Frontdesk",
      role: roleId,
      takes_calls: true,
      profile: "new",
      line_ids: ["q_intake", "q_referral"],
    },
    "dana-pass-1234",
  );
  const danaId = dana.person.id;
  const listBefore = await json(await peopleGET(req("/api/people", { cookie: admin.cookie })));
  const danaBefore = listBefore.people.find((person) => person.id === danaId);
  const danaVersion = danaBefore.version;
  assert.ok(danaVersion >= 1);

  // Dana has no users:manage: both C2 and C3 writes are refused by the server.
  let attempt = await postJson("/api/people", dana.cookie, {
    kind: "rename",
    person_id: danaId,
    person_version: danaVersion,
    display_name: "Dana Self",
    username: "dana.self",
  });
  assert.equal(attempt.response.status, 403);
  assert.equal(attempt.data.code, "FORBIDDEN");
  attempt = await postJson("/api/lines/staff", dana.cookie, {
    updates: [{ key: "nope", line_ids: [] }],
  });
  assert.equal(attempt.response.status, 403);
  let response = await linesStaffGET(req("/api/lines/staff", { cookie: dana.cookie }));
  assert.equal(response.status, 403);
  response = await peopleGET(req("/api/people", { cookie: dana.cookie }));
  assert.equal(response.status, 403);
  response = await rolesGET(req("/api/roles", { cookie: dana.cookie }));
  assert.equal(response.status, 403);
  response = await auditGET(req("/api/audit", { cookie: dana.cookie }));
  assert.equal(response.status, 403);

  // Admin rename: unique username, seen version, name and profile updated,
  // Dana's existing sign-in stays alive.
  attempt = await postJson("/api/people", admin.cookie, {
    kind: "rename",
    person_id: danaId,
    person_version: danaVersion - 1,
    display_name: "Dana Reed",
    username: "dana.reed",
  });
  assert.equal(attempt.response.status, 409);
  assert.equal(attempt.data.code, "CHANGE_STALE");

  attempt = await postJson("/api/people", admin.cookie, {
    kind: "rename",
    person_id: danaId,
    person_version: danaVersion,
    display_name: "Dana Reed",
    username: "avery.admin",
  });
  assert.equal(attempt.response.status, 409);
  assert.equal(attempt.data.code, "USERNAME_TAKEN");

  attempt = await postJson("/api/people", admin.cookie, {
    kind: "rename",
    person_id: danaId,
    person_version: danaVersion,
    display_name: "Dana Reed",
    username: "Dana Bad!",
  });
  assert.equal(attempt.response.status, 400);
  assert.equal(attempt.data.code, "INVALID_USERNAME");

  attempt = await postJson("/api/people", admin.cookie, {
    kind: "rename",
    person_id: danaId,
    person_version: danaVersion,
    display_name: "Dana Reed",
    username: "dana.reed",
  });
  assert.equal(attempt.response.status, 200, JSON.stringify(attempt.data));
  const renamed = attempt.data.people.find((person) => person.id === danaId);
  assert.equal(renamed.display_name, "Dana Reed");
  assert.equal(renamed.username, "dana.reed");
  assert.equal(renamed.version, danaVersion + 1);
  const profile = attempt.data.profiles.find(
    (row) => row.linked_person?.id === danaId,
  );
  assert.ok(profile, "linked profile present");
  assert.equal(profile.display_name, "Dana Reed");

  const stillMe = await meGET(req("/api/auth/me", { cookie: dana.cookie }));
  assert.equal(stillMe.status, 200);
  const me = await json(stillMe);
  assert.equal(me.person?.display_name, "Dana Reed");
  assert.equal(me.role_name, "Front desk lead");

  // Old username no longer signs in; the new one does.
  const oldSignIn = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      body: { username: "dana.frontdesk", password: "dana-pass-1234" },
    }),
  );
  assert.equal(oldSignIn.status, 401);
  const newSignIn = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      body: { username: "dana.reed", password: "dana-pass-1234" },
    }),
  );
  assert.equal(newSignIn.status, 200);

  // Supervisor can read/write who answers which line, but cannot rename people.
  const lu = await addAndSignIn(
    admin.cookie,
    {
      kind: "create",
      username: "luis.supervisor",
      display_name: "Luis Supervisor",
      role: "supervisor",
      takes_calls: false,
      profile: "none",
    },
    "luis-pass-1234",
  );
  attempt = await postJson("/api/people", lu.cookie, {
    kind: "rename",
    person_id: danaId,
    person_version: renamed.version,
    display_name: "Nope",
    username: "nope.user",
  });
  assert.equal(attempt.response.status, 403);
  response = await peopleGET(req("/api/people", { cookie: lu.cookie }));
  assert.equal(response.status, 403);

  response = await linesStaffGET(req("/api/lines/staff", { cookie: lu.cookie }));
  assert.equal(response.status, 200, await response.clone().text());
  const staffView = await json(response);
  assert.ok(staffView.people.length >= 1);
  assert.ok(staffView.lines.some((line) => line.name === "Tier 2 Triage"));
  const bodyText = JSON.stringify(staffView);
  assert.equal(bodyText.includes("dana.reed"), false, "no username leaked");
  assert.equal(bodyText.includes("agt_"), false, "no staff id leaked");
  assert.equal(bodyText.includes("role"), false, "no role leaked");
  assert.equal(bodyText.includes("permission"), false, "no access leaked");
  const row = staffView.people.find((person) => person.name === "Dana Reed");
  assert.ok(row, "Dana present by display name");
  assert.deepEqual([...row.line_ids].sort(), ["q_intake", "q_referral"]);

  const stale = await postJson("/api/lines/staff", lu.cookie, {
    updates: [
      {
        key: row.key,
        line_ids: ["q_triage"],
        started_line_ids: ["q_intake"],
      },
    ],
  });
  assert.equal(stale.response.status, 409);
  assert.equal(stale.data.code, "CHANGE_STALE");
  assert.equal(stale.data.error, "Someone else changed this. Load it again.");
  const unchanged = await json(await linesStaffGET(req("/api/lines/staff", { cookie: lu.cookie })));
  assert.deepEqual(
    [...unchanged.people.find((person) => person.key === row.key).line_ids].sort(),
    ["q_intake", "q_referral"],
  );

  const updated = await postJson("/api/lines/staff", lu.cookie, {
    updates: [
      {
        key: row.key,
        line_ids: ["q_triage"],
        started_line_ids: ["q_referral", "q_intake"],
      },
    ],
  });
  assert.equal(updated.response.status, 200, JSON.stringify(updated.data));
  const afterRow = updated.data.people.find((person) => person.key === row.key);
  assert.deepEqual(afterRow.line_ids, ["q_triage"]);

  // Profile skills now follow the new line for the next call.
  const adminList = await json(await peopleGET(req("/api/people", { cookie: admin.cookie })));
  const danaProfile = adminList.profiles.find((p) => p.linked_person?.id === danaId);
  assert.deepEqual(danaProfile.skills.map((skill) => skill.skill), ["triage"]);

  // An agent session is refused both C2 and C3.
  const maya = await addAndSignIn(
    admin.cookie,
    {
      kind: "create",
      username: "maya.agent",
      display_name: "Maya Agent",
      role: "agent",
      takes_calls: true,
      profile: "new",
      line_ids: ["q_intake"],
    },
    "maya-pass-1234",
  );
  response = await linesStaffGET(req("/api/lines/staff", { cookie: maya.cookie }));
  assert.equal(response.status, 403);
  attempt = await postJson("/api/lines/staff", maya.cookie, {
    updates: [{ key: "whatever", line_ids: [] }],
  });
  assert.equal(attempt.response.status, 403);
  attempt = await postJson("/api/people", maya.cookie, {
    kind: "rename",
    person_id: danaId,
    person_version: renamed.version,
    display_name: "Nope",
    username: "nope.user",
  });
  assert.equal(attempt.response.status, 403);

  // Last admin cannot be moved or removed, even by themselves.
  attempt = await postJson("/api/people", admin.cookie, {
    kind: "role",
    person_id: admin.person.id,
    role: "agent",
  });
  assert.equal(attempt.response.status, 409);
  assert.equal(attempt.data.code, "SELF_CHANGE_FORBIDDEN");
  attempt = await postJson("/api/people", admin.cookie, {
    kind: "remove",
    person_id: admin.person.id,
  });
  assert.equal(attempt.response.status, 409);
  assert.equal(attempt.data.code, "SELF_CHANGE_FORBIDDEN");

  const actions = listAuditForTests().map((event) => event.action);
  assert.ok(actions.includes("user.renamed"), "user.renamed audited");
  assert.ok(actions.includes("lines.staff_changed"), "lines.staff_changed audited");
  const audit = await fetchResponse("/api/audit", { cookie: admin.cookie });
  assert.equal(audit.response.status, 200);
  const auditData = await json(audit.response);
  const sentences = (auditData.entries || []).map((entry) => entry.sentence);
  assert.ok(
    sentences.includes(
      "Changed Dana Frontdesk's name to Dana Reed and username from dana.frontdesk to dana.reed",
    ),
    `rename sentence in ${JSON.stringify(sentences.slice(0, 8))}`,
  );
  assert.ok(
    sentences.includes(
      "Changed Dana Reed's lines: added Tier 2 Triage; removed General Support, Billing",
    ),
    `lines staff sentence in ${JSON.stringify(sentences.slice(0, 8))}`,
  );
  const firstAdminRow = (auditData.entries || []).find(
    (entry) =>
      entry.action === "user.created" && entry.sentence === "Added Avery Admin as an Admin",
  );
  assert.ok(firstAdminRow, "first admin row present");
  assert.equal(firstAdminRow.personName, "Avery Admin");
});
