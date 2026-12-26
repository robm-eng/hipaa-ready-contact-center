import test, { after } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { POST as firstAdminPOST } from "../app/api/auth/first-admin/route.js";
import { POST as signInPOST } from "../app/api/auth/sign-in/route.js";
import { GET as meGET } from "../app/api/auth/me/route.js";
import { POST as changePasswordPOST } from "../app/api/auth/change-password/route.js";
import { POST as peoplePOST } from "../app/api/people/route.js";
import {
  listAuditForTests,
  resetPeopleForTests,
  setStaffStateForTests,
  stateForTests,
} from "../lib/people.mjs";
import { testStaffOverride } from "../lib/center/test-support.mjs";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const jsxRuntime = require("react/jsx-runtime");

process.env.CC_LOCAL_DB_PATH = ":memory:";
const BASE = "http://127.0.0.1:3100";
const SETUP_PASSWORD = "test-shared-pass";
const saved = {
  personLogin: process.env.CC_PERSON_LOGIN,
  sessionSecret: process.env.CC_SESSION_SECRET,
  operatorPassword: process.env.CC_OPERATOR_PASSWORD,
};

after(() => {
  for (const [key, value] of [
    ["CC_PERSON_LOGIN", saved.personLogin],
    ["CC_SESSION_SECRET", saved.sessionSecret],
    ["CC_OPERATOR_PASSWORD", saved.operatorPassword],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function fresh() {
  resetPeopleForTests();
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = "own-password-test-secret";
  process.env.CC_OPERATOR_PASSWORD = SETUP_PASSWORD;
}

function req(urlPath, { method = "GET", cookie, body } = {}) {
  const headers = { host: "127.0.0.1:3100", "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  return new Request(`${BASE}${urlPath}`, {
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

async function seed() {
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
  const admin = { cookie: cookieFrom(adminResponse) };
  const created = await peoplePOST(
    req("/api/people", {
      method: "POST",
      cookie: admin.cookie,
      body: {
        kind: "create",
        username: "maya.chen",
        display_name: "Maya Chen",
        role: "agent",
        staff_id: "agt_maya",
      },
    }),
  );
  const createdBody = await created.json();
  assert.equal(created.status, 200);
  const temp = createdBody.temp_password;
  const firstSignIn = await signInPOST(
    req("/api/auth/sign-in", { method: "POST", body: { username: "maya.chen", password: temp } }),
  );
  assert.equal(firstSignIn.status, 200);
  const firstCookie = cookieFrom(firstSignIn);
  // First sign-in still changes without a current password.
  const firstChange = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie: firstCookie,
      body: { new_password: "maya-own-pass-1" },
    }),
  );
  assert.equal(firstChange.status, 200);
  const secondSignIn = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      body: { username: "maya.chen", password: "maya-own-pass-1" },
    }),
  );
  assert.equal(secondSignIn.status, 200);
  const secondCookie = cookieFrom(secondSignIn);
  const person = stateForTests().people.find((row) => row.username === "maya.chen");
  return { admin, firstCookie, secondCookie, person };
}

test("wrong current password is refused, counted, and locks like sign-in", async () => {
  fresh();
  const { firstCookie, person } = await seed();
  setStaffStateForTests("agt_maya", { liveCall: true });
  const hashBefore = person.password_hash;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const response = await changePasswordPOST(
      req("/api/auth/change-password", {
        method: "POST",
        cookie: firstCookie,
        body: { current_password: "wrong-password", new_password: "maya-own-pass-2" },
      }),
    );
    const data = await response.json();
    assert.equal(response.status, 401, `attempt ${attempt + 1}: ${JSON.stringify(data)}`);
    assert.equal(data.code, "INVALID_CREDENTIALS");
    assert.equal(data.error, "Wrong current password.");
    assertNoSecrets(data, "wrong current password reply");
  }
  const afterFive = stateForTests().people.find((row) => row.username === "maya.chen");
  assert.equal(afterFive.password_hash, hashBefore);
  const audits = listAuditForTests();
  assert.ok(
    audits.filter((row) => row.action === "auth.login_failed").length >= 5,
    "wrong current password is written to the audit history like a failed sign-in",
  );
  const me = await meGET(req("/api/auth/me", { cookie: firstCookie }));
  assert.equal(me.status, 200);
  assert.equal((await me.json()).person.username, "maya.chen");
  assert.deepEqual(testStaffOverride("agt_maya"), { liveCall: true });
  const lockAudits = audits.filter((row) => row.action === "auth.locked");
  assert.equal(lockAudits.length, 1);
  assert.equal(lockAudits[0].userId, person.id);
  assert.equal(lockAudits[0].resource, person.id);
  assert.equal(
    audits.some((row) => row.action === "user.password_changed"),
    true,
    "the first sign-in change is still recorded",
  );
  const changedCountBefore = audits.filter((row) => row.action === "user.password_changed").length;

  // The sixth try is locked even with the correct current password.
  const locked = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie: firstCookie,
      body: { current_password: "maya-own-pass-1", new_password: "maya-own-pass-2" },
    }),
  );
  assert.equal(locked.status, 429);
  const lockedData = await locked.json();
  assert.equal(lockedData.code, "LOGIN_THROTTLED");
  assert.ok(Number(locked.headers.get("retry-after")) > 0);
  assert.equal(
    listAuditForTests().filter((row) => row.action === "user.password_changed").length,
    changedCountBefore,
  );
  assert.equal(listAuditForTests().filter((row) => row.action === "auth.locked").length, 1);

  // The same lock covers normal sign-in too.
  const signIn = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      body: { username: "maya.chen", password: "maya-own-pass-1" },
    }),
  );
  assert.equal(signIn.status, 429);
  assert.equal((await signIn.json()).code, "LOGIN_THROTTLED");
});

test("a correct current password changes it, keeps this session, ends other sessions, and leaves a live call alone", async () => {
  fresh();
  const { firstCookie, secondCookie, person } = await seed();
  setStaffStateForTests("agt_maya", { liveCall: true });
  const changed = await changePasswordPOST(
    req("/api/auth/change-password", {
      method: "POST",
      cookie: firstCookie,
      body: { current_password: "maya-own-pass-1", new_password: "maya-own-pass-2" },
    }),
  );
  const changedData = await changed.json();
  assert.equal(changed.status, 200, JSON.stringify(changedData));
  assert.equal(changedData.ok, true);
  assert.equal(changedData.next, "workspace");
  assertNoSecrets(changedData, "change password reply");

  const current = await meGET(req("/api/auth/me", { cookie: firstCookie }));
  assert.equal(current.status, 200, JSON.stringify(await current.clone().json()));
  assert.equal((await current.json()).person.username, "maya.chen");

  const mayaSessions = stateForTests().sessions.filter((row) => row.user_id === person.id);
  assert.equal(mayaSessions.length, 2);
  assert.equal(mayaSessions.filter((row) => !row.revoked_at).length, 1);
  assert.equal(mayaSessions.filter((row) => row.revoked_at).length, 1);
  assert.deepEqual(testStaffOverride("agt_maya"), { liveCall: true });

  // A revoked session on the other device cannot get back in once the call
  // is over (during a live call the finishing screen still works).
  const other = await meGET(req("/api/auth/me", { cookie: secondCookie }));
  assert.equal((await other.json()).finishing, true);
  setStaffStateForTests("agt_maya", null);
  const otherAfter = await meGET(req("/api/auth/me", { cookie: secondCookie }));
  assert.equal(otherAfter.status, 401);
  assert.equal((await otherAfter.json()).code, "SESSION_REVOKED");

  const oldPassword = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      body: { username: "maya.chen", password: "maya-own-pass-1" },
    }),
  );
  assert.equal(oldPassword.status, 401);
  const newPassword = await signInPOST(
    req("/api/auth/sign-in", {
      method: "POST",
      body: { username: "maya.chen", password: "maya-own-pass-2" },
    }),
  );
  assert.equal(newPassword.status, 200);
  const audits = listAuditForTests();
  assert.ok(audits.some((row) => row.action === "user.password_changed" && row.detail.includes("own password")));

  // The change-password route never touches the call engine or runtime.
  const route = readFileSync("app/api/auth/change-password/route.js", "utf8");
  assert.equal(route.includes("call-engine"), false);
  assert.equal(route.includes("runtime.mjs"), false);
  assert.equal(route.includes("center/app.mjs"), false);
});

test("Change password sits next to Sign out and opens a current/new/again dialog", () => {
  const workspace = readFileSync("components/workspace/Workspace.jsx", "utf8");
  assert.match(workspace, /import OwnPassword from "\.\.\/access\/OwnPassword"/);
  assert.match(workspace, /Change password/);
  assert.match(workspace, /Sign out/);
  assert.match(workspace, /Change password[\s\S]{0,600}Sign out/);
  assert.match(workspace, /<OwnPassword/);

  const source = readFileSync("components/access/OwnPassword.jsx", "utf8");
  assert.match(source, /\/api\/auth\/change-password/);
  assert.match(source, /current_password/);
  assert.match(source, /new_password/);
  assert.match(source, /role="dialog"/);
  assert.match(source, /aria-modal="true"/);

  function compile(file) {
    const text = readFileSync(file, "utf8");
    return swc.transformSync(text, {
      filename: file,
      jsc: {
        parser: { syntax: "ecmascript", jsx: true },
        target: "es2022",
        transform: { react: { runtime: "automatic" } },
      },
      module: { type: "commonjs" },
    }).code;
  }
  const cache = new Map();
  function load(file) {
    if (cache.has(file)) return cache.get(file).exports;
    if (file.endsWith(".css")) return {};
    const module = { exports: {} };
    cache.set(file, module);
    const localRequire = (id) => {
      if (id === "react") return React;
      if (id === "react/jsx-runtime") return jsxRuntime;
      if (id.startsWith(".")) {
        const base = path.resolve(path.dirname(file), id);
        for (const candidate of [base, base + ".jsx", base + ".mjs", base + ".js", base + ".css"]) {
          if (existsSync(candidate) && statSync(candidate).isFile()) return load(candidate);
        }
      }
      return require(id);
    };
    new Function("require", "module", "exports", compile(file))(localRequire, module, module.exports);
    return module.exports;
  }
  const own = load(path.join(root, "components/access/OwnPassword.jsx"));
  const OwnPassword = own.default;
  const wrong = own.ownPasswordReply(401, {
    code: "INVALID_CREDENTIALS",
    error: "Wrong current password.",
  });
  assert.deepEqual(wrong, {
    ended: false,
    error: "Wrong current password.",
    clearCurrent: true,
  });
  for (const code of ["ACCESS_ENDED", "SIGNED_OUT", "SESSION_REVOKED", "SESSION_EXPIRED"]) {
    assert.equal(own.ownPasswordReply(401, { code, error: "x" }).ended, true, code);
  }
  assert.equal(
    own.ownPasswordReply(401, { code: "ACCESS_ENDED", error: "Access ended." }).error,
    "Access ended.",
  );
  assert.equal(
    own.ownPasswordReply(429, {
      code: "LOGIN_THROTTLED",
      error: "Too many sign-in attempts. Try again later.",
    }).ended,
    false,
  );
  const markup = renderToStaticMarkup(React.createElement(OwnPassword, { onClose: () => {} }));
  for (const label of ["Current password", "New password", "New password again", "Save password", "Cancel"]) {
    assert.ok(markup.includes(label), `dialog has ${label}`);
  }
  assert.ok(markup.includes('name="current_password"'));
  assert.ok(markup.includes('name="new_password"'));
  assert.ok(markup.includes('name="confirm_password"'));
  assert.equal((markup.match(/type="password"/g) || []).length, 3);
});
