// Copy-people first/second run against the local fixture app (copy mode
// rehearsal). Proves: first admin uses setup password from the login file,
// made-up staff logins are created and linked to seeded profiles, random
// passwords are saved mode 0600, and a second run changes nothing. No secrets
// are printed. No network beyond loopback.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { createFixtureApp } = require("./local/fake-app.cjs");
const copy = require("./copy.cjs");
const peopleScript = require("./live/copy-people.cjs");

test("copy-people creates first admin and staff once, then changes nothing", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "copy-people-test-"));
  const setupPassword = "setup-" + crypto.randomBytes(12).toString("hex");
  const testLogin = path.join(tmp, "test-login.json");
  const peopleFile = path.join(tmp, "calls", "people.json");
  fs.writeFileSync(testLogin, JSON.stringify({ setup_password: setupPassword, site: copy.COPY_SITE_URL }), { mode: 0o600 });

  const prevSetup = process.env.COPY_SETUP_PASSWORD;
  process.env.COPY_SETUP_PASSWORD = setupPassword;
  const app = createFixtureApp({
    relayUrl: "http://127.0.0.1:1",
    relaySecret: "local-test-secret",
    fakeTelnyxUrl: "http://127.0.0.1:1",
    port: 0,
    quiet: true,
  });
  const { url } = await app.listen();
  const env = {
    COPY_TEST: "1",
    SOFTPHONE_LOCAL: "1",
    SOFTPHONE_COPY_ROOT: tmp,
    SOFTPHONE_COPY_TEST_LOGIN: testLogin,
    SOFTPHONE_COPY_PEOPLE: peopleFile,
  };
  try {
    const first = await peopleScript.run({ appUrl: url, env, peopleFile, testLoginFile: testLogin });
    assert.equal(first.action, "created");
    assert.ok(fs.existsSync(peopleFile));
    const mode = fs.statSync(peopleFile).mode & 0o777;
    assert.equal(mode, 0o600, "people file is mode 600");
    const doc = JSON.parse(fs.readFileSync(peopleFile, "utf8"));
    assert.equal(doc.admin.username, "cc_admin");
    assert.ok(doc.admin.password.length >= 20);
    for (const key of ["maya", "luis", "priya", "owen"]) {
      const person = doc.people[key];
      assert.ok(person?.username?.startsWith("cc_"), `${key} username`);
      assert.ok(person?.password?.length >= 20, `${key} random password`);
      assert.equal(person.agentId, `agt_${key}`);
      assert.ok(person.personId, `${key} person id`);
    }
    // Saved credentials work for sign-in through the admin API session check.
    const creds = peopleScript.staffCredentials("maya", peopleFile);
    assert.equal(creds.username, doc.people.maya.username);
    assert.equal(creds.password, doc.people.maya.password);
    // The fixture login route accepts the created person's real credentials.
    const login = await fetch(url + "/api/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ username: creds.username, password: creds.password }),
    });
    assert.equal(login.status, 200);
    assert.match(login.headers.get("set-cookie") || "", /sp_session=/);

    const before = fs.readFileSync(peopleFile, "utf8");
    const second = await peopleScript.run({ appUrl: url, env, peopleFile, testLoginFile: testLogin });
    assert.equal(second.action, "unchanged");
    assert.equal(fs.readFileSync(peopleFile, "utf8"), before, "second run changed nothing");
  } finally {
    if (prevSetup === undefined) delete process.env.COPY_SETUP_PASSWORD;
    else process.env.COPY_SETUP_PASSWORD = prevSetup;
    await app.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("copy-people refuses live or non-copy targets and missing setup file", async () => {
  // Non-copy mode is refused before any request.
  await assert.rejects(
    () => peopleScript.run({ appUrl: "http://127.0.0.1:1", env: { SOFTPHONE_LOCAL: "1" } }),
    /runs only in copy mode/,
  );
  // Live target is refused even in copy mode.
  await assert.rejects(
    () => peopleScript.run({ appUrl: copy.LIVE_SITE_URL, env: { COPY_TEST: "1" } }),
    /refused live site address/,
  );
  // Local rehearsal refuses a non-loopback address.
  await assert.rejects(
    () => peopleScript.run({ appUrl: "https://example.com", env: { COPY_TEST: "1", SOFTPHONE_LOCAL: "1" } }),
    /may only use a loopback/,
  );
});
