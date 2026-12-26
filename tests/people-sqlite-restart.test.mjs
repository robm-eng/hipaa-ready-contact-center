import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

const root = process.cwd();
const SETUP = "sqlite-restart-shared-pass";
const SECRET = "sqlite-restart-session-secret";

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
  const dir = mkdtempSync(path.join(tmpdir(), "aie-people-sqlite-"));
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
`;

const WRITE_CHILD = `
import { POST as firstAdminPOST } from "./app/api/auth/first-admin/route.js";
import { POST as peoplePOST } from "./app/api/people/route.js";
import { POST as signInPOST } from "./app/api/auth/sign-in/route.js";
import { POST as changePasswordPOST } from "./app/api/auth/change-password/route.js";
import { openApp, closeApp } from "./lib/center/app.mjs";
import { ensurePeopleReady, listAuditForTests, stateForTests } from "./lib/people.mjs";
${REQ_PRELUDE}
const setup = process.env.CC_OPERATOR_PASSWORD;
const adminRes = await firstAdminPOST(req("/api/auth/first-admin", {
  method: "POST",
  body: { setup_password: setup, username: "avery.admin", display_name: "Avery Admin", password: "admin-pass-1234" },
}));
if (adminRes.status !== 200) throw new Error("first-admin " + adminRes.status + " " + (await adminRes.text()));
const adminCookie = cookieFrom(adminRes);
const adminData = await adminRes.json();
const addRes = await peoplePOST(req("/api/people", {
  method: "POST",
  cookie: adminCookie,
  body: { kind: "create", username: "maya.chen", display_name: "Maya Chen", role: "agent", staff_id: "agt_maya" },
}));
if (addRes.status !== 200) throw new Error("people create " + addRes.status + " " + (await addRes.text()));
const addData = await addRes.json();
const maya = addData.people.find((row) => row.username === "maya.chen");
const signRes = await signInPOST(req("/api/auth/sign-in", {
  method: "POST",
  body: { username: "maya.chen", password: addData.temp_password },
}));
if (signRes.status !== 200) throw new Error("sign-in " + signRes.status + " " + (await signRes.text()));
const mayaCookie = cookieFrom(signRes);
const changeRes = await changePasswordPOST(req("/api/auth/change-password", {
  method: "POST",
  cookie: mayaCookie,
  body: { new_password: "maya-new-pass-1" },
}));
if (changeRes.status !== 200) throw new Error("change-password " + changeRes.status + " " + (await changeRes.text()));
await ensurePeopleReady();
const app = await openApp();
await app.historyWriter.runOnce();
const pendingAudit = Object.keys(app.center.read()).filter((key) => key.startsWith("history:audit:")).length;
const state = stateForTests();
const audits = listAuditForTests().map((row) => row.action);
await closeApp();
process.stdout.write(JSON.stringify({
  adminCookie,
  mayaCookie,
  adminId: adminData.person.id,
  mayaId: maya.id,
  people: state.people.length,
  sessions: state.sessions.length,
  pendingAudit,
  audits,
}) + "\\n");
`;

const READ_CHILD = `
import { GET as meGET } from "./app/api/auth/me/route.js";
import { GET as peopleGET } from "./app/api/people/route.js";
import { POST as signInPOST } from "./app/api/auth/sign-in/route.js";
import { openApp, closeApp } from "./lib/center/app.mjs";
import { ensurePeopleReady, listAuditForTests, stateForTests } from "./lib/people.mjs";
${REQ_PRELUDE}
const adminCookie = process.env.RESTART_ADMIN_COOKIE;
const mayaCookie = process.env.RESTART_MAYA_COOKIE;
await ensurePeopleReady();
const app = await openApp();
const pendingAudit = Object.keys(app.center.read()).filter((key) => key.startsWith("history:audit:")).length;
const audits = listAuditForTests().map((row) => row.action);
const meAdmin = await meGET(req("/api/auth/me", { cookie: adminCookie }));
const meAdminData = await meAdmin.json();
const meMaya = await meGET(req("/api/auth/me", { cookie: mayaCookie }));
const meMayaData = await meMaya.json();
const people = await peopleGET(req("/api/people", { cookie: adminCookie }));
const peopleData = await people.json();
const signIn = await signInPOST(req("/api/auth/sign-in", {
  method: "POST",
  body: { username: "maya.chen", password: "maya-new-pass-1" },
}));
const signInData = await signIn.json();
const state = stateForTests();
await closeApp();
process.stdout.write(JSON.stringify({
  pendingAudit,
  audits,
  meAdminStatus: meAdmin.status,
  meAdminData,
  meMayaStatus: meMaya.status,
  meMayaData,
  peopleStatus: people.status,
  peopleNames: (peopleData.people || []).map((row) => row.username),
  signInStatus: signIn.status,
  signInNext: signInData.next,
  peopleCount: state.people.length,
  sessionCount: state.sessions.length,
}) + "\\n");
`;

test("people, sessions, password and drained audit rows survive a restart on SqliteStore", async () => {
  await withTempDb(async (file) => {
    const baseEnv = {
      CC_LOCAL_DB_PATH: file,
      CC_PERSON_LOGIN: "1",
      CC_SESSION_SECRET: SECRET,
      CC_OPERATOR_PASSWORD: SETUP,
    };
    delete baseEnv.TELNYX_API_KEY;
    const first = await runChildJson(WRITE_CHILD, baseEnv);
    assert.equal(first.people, 2);
    assert.ok(first.sessions >= 2);
    assert.equal(first.pendingAudit, 0);
    assert.ok(first.audits.includes("user.created"));
    assert.ok(first.audits.includes("auth.login"));
    assert.ok(first.audits.includes("user.password_changed"));

    const second = await runChildJson(READ_CHILD, {
      ...baseEnv,
      RESTART_ADMIN_COOKIE: first.adminCookie,
      RESTART_MAYA_COOKIE: first.mayaCookie,
    });
    assert.equal(second.pendingAudit, 0, "audit rows were drained to audit_log before restart");
    assert.equal(second.peopleCount, 2);
    assert.ok(second.sessionCount >= 1);
    assert.equal(second.audits.filter((action) => action === "user.created").length, 2);
    assert.ok(second.audits.includes("auth.login"));
    assert.ok(second.audits.includes("user.password_changed"));

    assert.equal(second.meAdminStatus, 200);
    assert.equal(second.meAdminData.signed_in, true);
    assert.equal(second.meAdminData.person.username, "avery.admin");
    assert.equal(second.meAdminData.person.role, "admin");

    assert.equal(second.meMayaStatus, 200);
    assert.equal(second.meMayaData.signed_in, true);
    assert.equal(second.meMayaData.person.username, "maya.chen");
    assert.equal(second.meMayaData.person.must_change_password, false);

    assert.equal(second.peopleStatus, 200);
    assert.deepEqual([...second.peopleNames].sort(), ["avery.admin", "maya.chen"]);
    assert.equal(second.signInStatus, 200);
    assert.equal(second.signInNext, "workspace");
  });
});
