// Role records, versions and permissions survive a restart on SqliteStore:
// create a made-up role, change built-in roles, assign the made-up role, then
// reopen the database in a second process and check roles, /api/auth/me,
// audit log and stale-version refusal.
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = process.cwd();
const SETUP = "roles-restart-shared-pass";
const SECRET = "roles-restart-session-secret";

function runChild(script, env) {
  const merged = { ...process.env, ...env };
  delete merged.TELNYX_API_KEY;
  delete merged.TELNYX_PUBLIC_KEY;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: root,
    env: merged,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const exited = new Promise((resolve) => {
    child.on("exit", (code, signal) => resolve({ code, signal }));
  });
  return { exited, output: () => ({ stdout, stderr }) };
}

async function runChildJson(script, env) {
  const run = runChild(script, env);
  const exit = await run.exited;
  const out = run.output();
  assert.equal(exit.code, 0, `child exit ${JSON.stringify(exit)} ${JSON.stringify(out)}`);
  const line = out.stdout.trim().split("\n").filter(Boolean).pop();
  assert.ok(line, `no child output: ${JSON.stringify(out)}`);
  return JSON.parse(line);
}

function withTempDb(run) {
  const dir = mkdtempSync(path.join(tmpdir(), "aie-roles-sqlite-"));
  const file = path.join(dir, "center.sqlite");
  return Promise.resolve()
    .then(() => run(file))
    .finally(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    });
}

const REQ_PRELUDE = `
const BASE = "http://127.0.0.1:3100";
function req(path, { method = "GET", cookie, body } = {}) {
  const headers = { host: "127.0.0.1:3100", "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  return new Request(BASE + path, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
function cookieFrom(response) {
  return (response.headers.get("set-cookie") || "").split(";")[0];
}
async function readJson(response) {
  const text = await response.text();
  try { return JSON.parse(text); } catch { return { raw: text }; }
}
`;

const WRITE_CHILD = `
import { POST as firstAdminPOST } from "./app/api/auth/first-admin/route.js";
import { POST as peoplePOST } from "./app/api/people/route.js";
import { POST as signInPOST } from "./app/api/auth/sign-in/route.js";
import { POST as changePasswordPOST } from "./app/api/auth/change-password/route.js";
import { GET as meGET } from "./app/api/auth/me/route.js";
import { POST as rolesPOST } from "./app/api/roles/route.js";
import { openApp, closeApp } from "./lib/center/app.mjs";
import { ensurePeopleReady } from "./lib/people.mjs";
${REQ_PRELUDE}
const setup = process.env.CC_OPERATOR_PASSWORD;
const adminRes = await firstAdminPOST(req("/api/auth/first-admin", {
  method: "POST",
  body: { setup_password: setup, username: "avery.admin", display_name: "Avery Admin", password: "admin-pass-1234" },
}));
if (adminRes.status !== 200) throw new Error("first-admin " + adminRes.status + " " + (await adminRes.text()));
const adminCookie = cookieFrom(adminRes);
const adminData = await readJson(adminRes);
const addRes = await peoplePOST(req("/api/people", {
  method: "POST",
  cookie: adminCookie,
  body: { kind: "create", username: "maya.chen", display_name: "Maya Chen", role: "agent", staff_id: "agt_maya" },
}));
if (addRes.status !== 200) throw new Error("people create " + addRes.status + " " + (await addRes.text()));
const addData = await readJson(addRes);
const maya = addData.people.find((row) => row.username === "maya.chen");
const signRes = await signInPOST(req("/api/auth/sign-in", {
  method: "POST",
  body: { username: "maya.chen", password: addData.temp_password },
}));
if (signRes.status !== 200) throw new Error("sign-in " + signRes.status + " " + (await signRes.text()));
const mayaCookie = cookieFrom(signRes);
const signData = await readJson(signRes);
const changeRes = await changePasswordPOST(req("/api/auth/change-password", {
  method: "POST",
  cookie: mayaCookie,
  body: { new_password: "maya-new-pass-1" },
}));
if (changeRes.status !== 200) throw new Error("change-password " + changeRes.status + " " + (await changeRes.text()));
const changeData = await readJson(changeRes);
const grants = (...keys) => [...new Set(keys.flatMap((key) => ({
  "calls.take": ["call:own", "agent:own", "outcome:own", "callbacks:work", "recording:control"],
  "calls.see_all": ["state:full"],
  "calls.listen": ["call:listen"],
  "setup.settings": ["settings:write"],
}[key] || [])))];
const createRes = await rolesPOST(req("/api/roles", {
  method: "POST",
  cookie: adminCookie,
  body: { kind: "create", name: "Billing", permissions: grants("calls.take", "calls.see_all") },
}));
if (createRes.status !== 200) throw new Error("create role " + createRes.status + " " + (await createRes.text()));
const created = await readJson(createRes);
const changeRoleRes = await rolesPOST(req("/api/roles", {
  method: "POST",
  cookie: adminCookie,
  body: {
    kind: "change",
    role_id: "supervisor",
    target_version: 0,
    name: "Floor Lead",
    permissions: grants("calls.take", "calls.see_all", "calls.listen"),
  },
}));
if (changeRoleRes.status !== 200) throw new Error("change role " + changeRoleRes.status + " " + (await changeRoleRes.text()));
const changeRoleData = await readJson(changeRoleRes);
const changeAgentRes = await rolesPOST(req("/api/roles", {
  method: "POST",
  cookie: adminCookie,
  body: { kind: "change", role_id: "agent", target_version: 0, permissions: grants("calls.take") },
}));
if (changeAgentRes.status !== 200) throw new Error("change agent " + changeAgentRes.status + " " + (await changeAgentRes.text()));
const setRoleRes = await peoplePOST(req("/api/people", {
  method: "POST",
  cookie: adminCookie,
  body: { kind: "role", person_id: maya.id, role: created.role.id },
}));
if (setRoleRes.status !== 200) throw new Error("set role " + setRoleRes.status + " " + (await setRoleRes.text()));
const meBefore = await meGET(req("/api/auth/me", { cookie: mayaCookie }));
const meBeforeData = await readJson(meBefore);
const app = await openApp();
await app.historyWriter.runOnce();
await closeApp();
process.stdout.write(JSON.stringify({
  adminCookie,
  mayaCookie,
  roleId: created.role.id,
  adminRoleName: adminData.role_name,
  adminPermissionCount: (adminData.permissions || []).length,
  signRoleName: signData.role_name,
  changeRoleName: changeData.role_name,
  meBeforeStatus: meBefore.status,
  meBeforeData,
  supervisorRole: changeRoleData.role,
}) + "\\n");
`;

const READ_CHILD = `
import { GET as meGET } from "./app/api/auth/me/route.js";
import { GET as rolesGET, POST as rolesPOST } from "./app/api/roles/route.js";
import { openApp, closeApp } from "./lib/center/app.mjs";
import { ensurePeopleReady, listAuditForTests } from "./lib/people.mjs";
${REQ_PRELUDE}
const adminCookie = process.env.RESTART_ADMIN_COOKIE;
const roleId = process.env.RESTART_ROLE_ID;
const mayaCookie = process.env.RESTART_MAYA_COOKIE;
await ensurePeopleReady();
const app = await openApp();
const centerRoles = Object.keys(app.center.read()).filter((key) => key.startsWith("role:")).sort();
const rolesRes = await rolesGET(req("/api/roles", { cookie: adminCookie }));
const rolesData = await readJson(rolesRes);
const meAdmin = await meGET(req("/api/auth/me", { cookie: adminCookie }));
const meAdminData = await readJson(meAdmin);
const meMaya = await meGET(req("/api/auth/me", { cookie: mayaCookie }));
const meMayaData = await readJson(meMaya);
const audits = listAuditForTests().map((row) => row.action);
const staleRes = await rolesPOST(req("/api/roles", {
  method: "POST",
  cookie: adminCookie,
  body: { kind: "change", role_id: roleId, target_version: 0, name: "Billing Team" },
}));
const staleData = await readJson(staleRes);
const nextRes = await rolesPOST(req("/api/roles", {
  method: "POST",
  cookie: adminCookie,
  body: {
    kind: "change",
    role_id: roleId,
    target_version: 1,
    name: "Billing Team",
    permissions: ["call:own", "agent:own", "outcome:own", "state:full", "recording:control", "callbacks:work"],
  },
}));
const nextData = await readJson(nextRes);
const meAfter = await meGET(req("/api/auth/me", { cookie: mayaCookie }));
const meAfterData = await readJson(meAfter);
await closeApp();
process.stdout.write(JSON.stringify({
  centerRoles,
  rolesStatus: rolesRes.status,
  roles: rolesData.roles,
  meAdminStatus: meAdmin.status,
  meAdminRoleName: meAdminData.role_name,
  meAdminPermissionCount: (meAdminData.permissions || []).length,
  meMayaStatus: meMaya.status,
  meMayaData,
  audits,
  staleStatus: staleRes.status,
  staleData,
  nextStatus: nextRes.status,
  nextRole: nextData.role,
  meAfterStatus: meAfter.status,
  meAfterRoleName: meAfterData.role_name,
}) + "\\n");
`;

test("roles, versions and permissions survive a restart on SqliteStore", async () => {
  await withTempDb(async (file) => {
    const baseEnv = {
      CC_LOCAL_DB_PATH: file,
      CC_PERSON_LOGIN: "1",
      CC_SESSION_SECRET: SECRET,
      CC_OPERATOR_PASSWORD: SETUP,
      CC_TRANSFERS: "1",
      CC_BUSY_LINES: "1",
    };
    delete baseEnv.TELNYX_API_KEY;
    const first = await runChildJson(WRITE_CHILD, baseEnv);
    assert.match(first.roleId, /^role_billing_[a-f0-9]+$/);
    assert.equal(first.adminRoleName, "Admin");
    assert.equal(first.adminPermissionCount, 27);
    assert.equal(first.signRoleName, "Agent");
    assert.equal(first.changeRoleName, "Agent");
    assert.equal(first.supervisorRole.name, "Floor Lead");
    assert.equal(first.supervisorRole.version, 1);
    assert.equal(first.meBeforeStatus, 200);
    assert.equal(first.meBeforeData.role_name, "Billing");
    assert.ok(first.meBeforeData.permissions.includes("state:full"));
    assert.ok(first.meBeforeData.permissions.includes("call:own"));
    assert.equal(first.meBeforeData.permissions.includes("call:listen"), false);

    const second = await runChildJson(READ_CHILD, {
      ...baseEnv,
      RESTART_ADMIN_COOKIE: first.adminCookie,
      RESTART_MAYA_COOKIE: first.mayaCookie,
      RESTART_ROLE_ID: first.roleId,
    });
    assert.deepEqual(second.centerRoles, [
      "role:agent",
      `role:${first.roleId}`,
      "role:supervisor",
    ]);
    assert.equal(second.rolesStatus, 200);
    const byId = Object.fromEntries(second.roles.map((role) => [role.id, role]));
    assert.equal(byId[first.roleId].name, "Billing");
    assert.equal(byId[first.roleId].built_in, false);
    assert.equal(byId[first.roleId].version, 1);
    assert.deepEqual(byId[first.roleId].permissions, [
      "call:own",
      "agent:own",
      "outcome:own",
      "state:full",
      "recording:control",
      "callbacks:work",
    ]);
    assert.equal(byId.supervisor.name, "Floor Lead");
    assert.equal(byId.supervisor.version, 1);
    assert.ok(byId.supervisor.permissions.includes("call:listen"));
    assert.equal(byId.agent.version, 1);
    assert.equal(byId.agent.permissions.includes("call:transfer_outside"), false);
    assert.ok(byId.agent.permissions.includes("texting:send"));
    assert.equal(byId.agent.permissions.includes("state:full"), false);

    assert.equal(second.meAdminStatus, 200);
    assert.equal(second.meAdminRoleName, "Admin");
    assert.equal(second.meAdminPermissionCount, 27);
    assert.equal(second.meMayaStatus, 200);
    assert.equal(second.meMayaData.person.role, first.roleId);
    assert.equal(second.meMayaData.role_name, "Billing");
    assert.ok(second.meMayaData.permissions.includes("state:full"));

    assert.ok(second.audits.includes("role.created"));
    assert.ok(second.audits.includes("role.changed"));

    assert.equal(second.staleStatus, 409);
    assert.equal(second.staleData.code, "CHANGE_STALE");
    assert.equal(second.nextStatus, 200);
    assert.equal(second.nextRole.name, "Billing Team");
    assert.equal(second.nextRole.version, 2);
    assert.equal(second.meAfterStatus, 200);
    assert.equal(second.meAfterRoleName, "Billing Team");
  });
});
