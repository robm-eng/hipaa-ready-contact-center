import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KEYS = path.join(HERE, "keys.mjs");

function fakeCli(t, { names = [], failAdd = false, echoOnFail = false } = {}) {
  const dir = mkdtempSync(path.join(os.tmpdir(), "golive-keys-"));
  const log = path.join(dir, "calls.log");
  const namesFile = path.join(dir, "names.json");
  writeFileSync(namesFile, JSON.stringify(names));
  const script = path.join(dir, "fake-edge.mjs");
  writeFileSync(script, `#!/usr/bin/env node
import fs from "node:fs";
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(args) + "\\n");
const namesFile = ${JSON.stringify(namesFile)};
const current = JSON.parse(fs.readFileSync(namesFile, "utf8"));
if (args[0] === "secrets" && args[1] === "list") {
  process.stdout.write("SECRET ID                              SECRET NAME          CREATED AT            UPDATED AT\\n");
  process.stdout.write("------------                           ----------------     -----------------     -----------------\\n");
  for (const name of current) process.stdout.write("1f4cafea-21ce-4e2b-9740-17d971c3d892   " + name + "   Jun 12, 2026, 09:41   Jun 12, 2026, 09:41\\n");
  process.exit(0);
}
if (args[0] === "secrets" && args[1] === "add") {
  const name = args[2];
  const value = args[3];
  if (${failAdd ? "true" : "false"}) {
    process.stderr.write("failed to add " + name + " " + (${echoOnFail ? "true" : "false"} ? value : "") + "\\n");
    process.exit(1);
  }
  current.push(name);
  fs.writeFileSync(namesFile, JSON.stringify(current));
  process.stdout.write("Secret '" + name + "' added successfully\\n");
  process.exit(0);
}
process.exit(2);
`);
  chmodSync(script, 0o755);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const calls = () => readFileSync(log, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  return { script, calls, log };
}

function run(args, env) {
  return spawnSync(process.execPath, [KEYS, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...env },
    input: "",
  });
}

test("dry run stores both 48-character secrets and prints only names", (t) => {
  const fake = fakeCli(t);
  const res = run(["--dry-run"], { TELNYX_EDGE_BIN: fake.script });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /CENTER_SECRET/);
  assert.match(res.stdout, /CC_SESSION_SECRET/);
  assert.doesNotMatch(res.stdout + res.stderr, /[A-Za-z0-9]{48}/);
  const calls = fake.calls();
  const adds = calls.filter((c) => c[0] === "secrets" && c[1] === "add");
  assert.equal(adds.length, 2);
  assert.deepEqual(adds.map((c) => c[2]), ["CENTER_SECRET", "CC_SESSION_SECRET"]);
  for (const add of adds) assert.equal(add[3].length, 48);
  assert.notEqual(adds[0][3], adds[1][3]);
});

test("refuses when either name already exists and adds nothing", (t) => {
  const fake = fakeCli(t, { names: ["CENTER_SECRET"] });
  const res = run(["--dry-run"], { TELNYX_EDGE_BIN: fake.script });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /CENTER_SECRET/);
  assert.doesNotMatch(res.stdout + res.stderr, /[A-Za-z0-9]{48}/);
  assert.equal(fake.calls().filter((c) => c[1] === "add").length, 0);
});

test("--check only reads and says which names are present", (t) => {
  let fake = fakeCli(t, { names: [] });
  let res = run(["--check"], { TELNYX_EDGE_BIN: fake.script });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /CENTER_SECRET: missing/);
  assert.equal(fake.calls().filter((c) => c[1] === "add").length, 0);
  fake = fakeCli(t, { names: ["CENTER_SECRET", "CC_SESSION_SECRET"] });
  res = run(["--check"], { TELNYX_EDGE_BIN: fake.script });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /CENTER_SECRET: present/);
  assert.match(res.stdout, /CC_SESSION_SECRET: present/);
  assert.equal(fake.calls().filter((c) => c[1] === "add").length, 0);
});

test("a failed add never prints a secret value even if the command echoes it", (t) => {
  const fake = fakeCli(t, { failAdd: true, echoOnFail: true });
  const res = run(["--dry-run"], { TELNYX_EDGE_BIN: fake.script });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /CENTER_SECRET/);
  assert.doesNotMatch(res.stdout + res.stderr, /[A-Za-z0-9]{48}/);
});

test("real mode refuses a non-terminal run before calling the CLI", (t) => {
  const fake = fakeCli(t);
  const res = run([], { TELNYX_EDGE_BIN: fake.script });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /TTY/);
  assert.throws(() => readFileSync(fake.log, "utf8"));
});
