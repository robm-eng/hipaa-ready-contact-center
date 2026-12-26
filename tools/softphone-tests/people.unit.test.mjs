// SOFTPHONE_PEOPLE_FILE loader checks: outside-repo path, mode 0600, flat
// shape, complete made-up entries, identity override, no secret leakage, and
// copy/local runs unchanged. No real secrets or network.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const people = require("./people.cjs");
const config = require("./config.cjs");

const SECRET_USER = "made_up_user_9182";
const SECRET_PASS = "Made-Up-Pass-7731-do-not-print";
const SECRET_AGENT = "agt_live_made_up_4410";
const SECRET_NAME = "Made Up Person 5512";

function writePersonFile(dir, { mode = 0o600, doc = null, raw = null } = {}) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, "people.json");
  const body =
    raw != null
      ? raw
      : JSON.stringify(
          doc || {
            maya: { username: SECRET_USER, password: SECRET_PASS, agentId: SECRET_AGENT, name: SECRET_NAME },
          },
          null,
          2,
        );
  fs.writeFileSync(file, body, { mode });
  fs.chmodSync(file, mode);
  return file;
}

test("people file unset returns null and is not used for copy or local runs", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sp-people-unset-"));
  try {
    const file = writePersonFile(tmp);
    assert.equal(people.loadPeopleFile({ env: {} }), null);
    assert.equal(people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: "" } }), null);
    assert.equal(people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: "   " } }), null);
    assert.equal(people.peopleFileFromEnv({}), "");
    const env = { SOFTPHONE_PEOPLE_FILE: file };
    assert.equal(people.shouldUsePeopleFile({ live: true, copy: false, env }), true);
    assert.equal(people.shouldUsePeopleFile({ live: true, copy: true, env }), false, "copy unchanged");
    assert.equal(people.shouldUsePeopleFile({ live: false, copy: false, env }), false, "local/non-live unchanged");
    assert.equal(people.shouldUsePeopleFile({ live: true, copy: false, env: { ...env, SOFTPHONE_LOCAL: "1" } }), false, "local rehearsal unchanged");
    assert.equal(
      people.shouldUsePeopleFile({ live: true, copy: false, env: { ...env, SOFTPHONE_FAKE_TELNYX_URL: "http://127.0.0.1:1" } }),
      false,
      "local fake Telnyx unchanged",
    );
    assert.equal(people.shouldUsePeopleFile({ live: true, copy: false, env: {} }), false, "no file set unchanged");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("valid people file loads made-up login and overrides agentId and name", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sp-people-valid-"));
  const logs = [];
  const origLog = console.log;
  const origError = console.error;
  console.log = (...args) => logs.push(["log", args]);
  console.error = (...args) => logs.push(["error", args]);
  try {
    const file = writePersonFile(tmp);
    const loaded = people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: file }, staffKey: "maya" });
    assert.deepEqual(loaded, {
      username: SECRET_USER,
      password: SECRET_PASS,
      agentId: SECRET_AGENT,
      name: SECRET_NAME,
    });
    const effective = people.effectiveStaffInfo("maya", config.STAFF.maya, loaded);
    assert.equal(effective.agentId, SECRET_AGENT, "agentId from file");
    assert.equal(effective.name, SECRET_NAME, "name from file");
    assert.equal(effective.username, SECRET_USER, "username from file");
    assert.equal(effective.marker, config.STAFF.maya.marker, "test marker stays");
    assert.equal(effective.voice, config.STAFF.maya.voice, "test voice stays");
    assert.equal(effective.firstName, config.STAFF.maya.firstName);
    assert.equal(people.effectiveStaffInfo("maya", config.STAFF.maya, null), config.STAFF.maya, "no file keeps defaults");
    assert.equal(logs.length, 0, "loading printed nothing");
  } finally {
    console.log = origLog;
    console.error = origError;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("people file refuses paths inside the repo and loose permissions", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sp-people-refuse-"));
  try {
    const fakeRepo = path.join(tmp, "repo");
    const inside = writePersonFile(path.join(fakeRepo, "tools"), { mode: 0o600 });
    assert.throws(
      () => people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: inside }, staffKey: "maya", repoRoot: fakeRepo }),
      /outside the repo/,
    );
    const realRepoFile = path.join(people.REPO_ROOT, "golive", "RUNBOOK.md");
    assert.ok(fs.existsSync(realRepoFile), "repo file fixture exists");
    assert.throws(
      () => people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: realRepoFile }, staffKey: "maya" }),
      /outside the repo/,
      "default repo root refuses a path under the real repo too",
    );
    // A symlink outside the repo that points inside is also refused.
    const linkDir = path.join(tmp, "link");
    fs.mkdirSync(linkDir, { mode: 0o700 });
    const link = path.join(linkDir, "people-link.json");
    fs.symlinkSync(inside, link);
    assert.throws(
      () => people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: link }, staffKey: "maya", repoRoot: fakeRepo }),
      /outside the repo/,
    );
    for (const mode of [0o644, 0o640, 0o604, 0o660, 0o700]) {
      const loose = writePersonFile(path.join(tmp, "loose-" + mode.toString(8)), { mode });
      assert.throws(
        () => people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: loose }, staffKey: "maya" }),
        /mode 600/,
        `mode ${mode.toString(8)} refused`,
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("people file refuses missing, malformed, wrapped, incomplete, or missing-person files without leaking values", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sp-people-bad-"));
  try {
    const missing = path.join(tmp, "nope.json");
    assert.throws(
      () => people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: missing }, staffKey: "maya" }),
      /missing or unreadable/,
    );
    const notJson = writePersonFile(path.join(tmp, "not-json"), { raw: `{"maya": "${SECRET_PASS}"` });
    assert.throws(
      () => people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: notJson }, staffKey: "maya" }),
      (error) => /not valid JSON/.test(error.message) && !error.message.includes(SECRET_PASS),
    );
    const wrapped = writePersonFile(path.join(tmp, "wrapped"), {
      doc: { people: { maya: { username: SECRET_USER, password: SECRET_PASS, agentId: SECRET_AGENT, name: SECRET_NAME } } },
    });
    assert.throws(
      () => people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: wrapped }, staffKey: "maya" }),
      (error) => /flat object/.test(error.message) && !error.message.includes(SECRET_PASS) && !error.message.includes(SECRET_USER),
    );
    const incomplete = writePersonFile(path.join(tmp, "incomplete"), {
      doc: { maya: { username: SECRET_USER, password: SECRET_PASS, agentId: SECRET_AGENT } },
    });
    assert.throws(
      () => people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: incomplete }, staffKey: "maya" }),
      (error) =>
        /missing name/.test(error.message) &&
        !error.message.includes(SECRET_PASS) &&
        !error.message.includes(SECRET_USER) &&
        !error.message.includes(SECRET_AGENT),
    );
    const wrongPerson = writePersonFile(path.join(tmp, "wrong-person"));
    assert.throws(
      () => people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: wrongPerson }, staffKey: "luis" }),
      (error) =>
        /no entry for luis/.test(error.message) &&
        !error.message.includes(SECRET_PASS) &&
        !error.message.includes(SECRET_USER) &&
        !error.message.includes(SECRET_AGENT) &&
        !error.message.includes(SECRET_NAME),
    );
    const badField = writePersonFile(path.join(tmp, "bad-field"), {
      doc: { maya: { username: 12345, password: SECRET_PASS, agentId: SECRET_AGENT, name: SECRET_NAME } },
    });
    assert.throws(
      () => people.loadPeopleFile({ env: { SOFTPHONE_PEOPLE_FILE: badField }, staffKey: "maya" }),
      (error) =>
        /missing username/.test(error.message) &&
        !error.message.includes(SECRET_PASS) &&
        !error.message.includes(SECRET_AGENT) &&
        !error.message.includes(SECRET_NAME),
    );
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
