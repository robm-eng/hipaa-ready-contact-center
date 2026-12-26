import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { POST as firstAdminPOST } from "../app/api/auth/first-admin/route.js";
import { firstAdminSetupPassword } from "../lib/operator-gate.mjs";
import { resetPeopleForTests, stateForTests } from "../lib/people.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
const BASE = "http://127.0.0.1:3100";
const SITE_PASSWORD = "site-shared-pass";
const COPY_PASSWORD = "copy-setup-pass";
const saved = {
  operator: process.env.CC_OPERATOR_PASSWORD,
  copyPassword: process.env.COPY_SETUP_PASSWORD,
  copyOfLive: process.env.COPY_OF_LIVE,
  copyEnv: ["CENTER_RELAY_URL", "COPY_ALLOWED_NUMBERS", "SOFTPHONE_RELAY_SECRET"].map((k) => [k, process.env[k]]),
};

after(() => {
  for (const [key, value] of [
    ["CC_OPERATOR_PASSWORD", saved.operator],
    ["COPY_SETUP_PASSWORD", saved.copyPassword],
    ["COPY_OF_LIVE", saved.copyOfLive],
    ...saved.copyEnv,
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  resetPeopleForTests();
  process.env.CC_OPERATOR_PASSWORD = SITE_PASSWORD;
  delete process.env.COPY_SETUP_PASSWORD;
  delete process.env.COPY_OF_LIVE;
  delete process.env.CENTER_RELAY_URL;
  delete process.env.COPY_ALLOWED_NUMBERS;
  delete process.env.SOFTPHONE_RELAY_SECRET;
});

function copyEnv() {
  process.env.COPY_OF_LIVE = "1";
  process.env.CENTER_RELAY_URL = "https://copy-relay.example.test";
  process.env.SOFTPHONE_RELAY_SECRET = "test-secret";
  process.env.COPY_ALLOWED_NUMBERS = "+12028675303,+12028675302";
}

function req(body) {
  return new Request(`${BASE}/api/auth/first-admin`, {
    method: "POST",
    headers: { host: "127.0.0.1:3100", "content-type": "application/json" },
    body: JSON.stringify({
      username: "avery.admin",
      display_name: "Avery Admin",
      password: "admin-pass-1234",
      ...body,
    }),
  });
}

test("copy first-admin takes COPY_SETUP_PASSWORD and rejects the shared site password", async () => {
  copyEnv();
  process.env.COPY_SETUP_PASSWORD = COPY_PASSWORD;

  let response = await firstAdminPOST(req({ setup_password: SITE_PASSWORD }));
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, "INVALID_SETUP_PASSWORD");
  assert.equal(stateForTests().people.length, 0);

  response = await firstAdminPOST(req({ setup_password: COPY_PASSWORD }));
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.ok, true);
  assert.equal(data.person.username, "avery.admin");
  assert.equal(data.person.role, "admin");
});

test("copy first-admin does not fall back to the shared site password when COPY_SETUP_PASSWORD is missing", async () => {
  copyEnv();
  const response = await firstAdminPOST(req({ setup_password: SITE_PASSWORD }));
  assert.equal(response.status, 503);
  assert.equal((await response.json()).code, "SETUP_PASSWORD_REQUIRED");
  assert.equal(stateForTests().people.length, 0);
});

test("live first-admin still takes the shared site password and ignores COPY_SETUP_PASSWORD", async () => {
  process.env.COPY_SETUP_PASSWORD = COPY_PASSWORD;

  let response = await firstAdminPOST(req({ setup_password: COPY_PASSWORD }));
  assert.equal(response.status, 401);
  assert.equal((await response.json()).code, "INVALID_SETUP_PASSWORD");
  assert.equal(stateForTests().people.length, 0);

  response = await firstAdminPOST(req({ setup_password: SITE_PASSWORD }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
});

test("firstAdminSetupPassword selects by COPY_OF_LIVE", () => {
  const copy = { COPY_OF_LIVE: "1", COPY_SETUP_PASSWORD: COPY_PASSWORD, CC_OPERATOR_PASSWORD: SITE_PASSWORD };
  assert.equal(firstAdminSetupPassword(copy), COPY_PASSWORD);
  assert.equal(firstAdminSetupPassword({ ...copy, COPY_SETUP_PASSWORD: "" }), "");
  assert.equal(firstAdminSetupPassword({ CC_OPERATOR_PASSWORD: SITE_PASSWORD, COPY_SETUP_PASSWORD: COPY_PASSWORD }), SITE_PASSWORD);
  assert.equal(firstAdminSetupPassword({ COPY_OF_LIVE: "0", CC_OPERATOR_PASSWORD: SITE_PASSWORD, COPY_SETUP_PASSWORD: COPY_PASSWORD }), SITE_PASSWORD);
});
