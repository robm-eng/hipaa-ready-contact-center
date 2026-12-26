import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "window-check.mjs");
const PHONE = "+15555550199";
const OTHER_PHONE = "+15555550188";
const NAME = "Sentinel Person Name";
const NOTE = "Sentinel private draft note";
const LABEL = "Sentinel Route Label";

const SCHEMA = `
create table runtime_calls (
  id text primary key,
  state text not null,
  agent_id text,
  queue_id text,
  data text not null,
  updated_at text not null
);
create table runtime_legs (
  id text primary key,
  work_item_id text not null,
  data text not null,
  updated_at text not null
);
create table runtime_callbacks (
  id text primary key,
  data text not null,
  updated_at text not null
);
create table runtime_config (
  id text primary key,
  data text not null,
  updated_at text not null
);
create table agent_endpoints (
  agent_id text primary key,
  endpoint_type text not null,
  endpoint_value text not null,
  updated_at text not null
);
create table number_routes (
  phone_number text primary key,
  label text not null default '',
  greeting text,
  menu_prompt text,
  queue_map text not null default '{"1":"q_intake"}',
  default_queue text not null default 'q_intake',
  priority integer not null default 0,
  enabled boolean not null default true,
  updated_at text not null
);
create table call_drafts (
  call_id text not null,
  agent_id text not null,
  notes text not null default '',
  outcome text,
  updated_at text not null,
  primary key (call_id, agent_id)
);
create table telnyx_settings (
  id text primary key,
  connection_id text,
  from_number text,
  agent_endpoint text,
  auto_ring boolean not null default true,
  updated_at text not null
);
`;

function makeDb(file) {
  const db = new DatabaseSync(file);
  db.exec(SCHEMA);
  return db;
}

function seedBefore(file) {
  const db = makeDb(file);
  db.prepare("insert into runtime_calls values (?, ?, ?, ?, ?, ?)").run(
    "call_same",
    "ended",
    "agt_maya",
    "q_intake",
    JSON.stringify({ callerNumber: PHONE, callerName: NAME }),
    "2026-12-25T10:00:00.000Z",
  );
  db.prepare("insert into runtime_calls values (?, ?, ?, ?, ?, ?)").run(
    "call_changed",
    "ringing",
    "agt_maya",
    "q_intake",
    JSON.stringify({ callerNumber: OTHER_PHONE, callerName: NAME }),
    "2026-12-25T10:01:00.000Z",
  );
  db.prepare("insert into runtime_legs values (?, ?, ?, ?)").run(
    "leg_same",
    "call_same",
    JSON.stringify({ phone: PHONE }),
    "2026-12-25T10:00:00.000Z",
  );
  db.prepare("insert into runtime_callbacks values (?, ?, ?)").run(
    "cb_same",
    JSON.stringify({ phone: PHONE, name: NAME, status: "completed" }),
    "2026-12-25T10:00:00.000Z",
  );
  db.prepare("insert into call_drafts values (?, ?, ?, ?, ?)").run(
    "call_same",
    "agt_maya",
    NOTE,
    "open",
    "2026-12-25T10:00:00.000Z",
  );
  db.prepare("insert into runtime_config values (?, ?, ?)").run(
    "default",
    JSON.stringify({ secret: NAME }),
    "2026-12-25T10:00:00.000Z",
  );
  db.prepare("insert into telnyx_settings values (?, ?, ?, ?, ?, ?)").run(
    "default",
    "connection_sentinel",
    PHONE,
    OTHER_PHONE,
    1,
    "2026-12-25T10:00:00.000Z",
  );
  db.prepare("insert into agent_endpoints values (?, ?, ?, ?)").run(
    "agt_maya",
    "voice",
    PHONE,
    "2026-12-25T10:00:00.000Z",
  );
  db.prepare("insert into number_routes values (?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
    PHONE,
    LABEL,
    NAME,
    NAME,
    JSON.stringify({ 1: "q_intake" }),
    "q_intake",
    1,
    1,
    "2026-12-25T10:00:00.000Z",
  );
  db.close();
}

function seedAfter(file) {
  seedBefore(file);
  const db = new DatabaseSync(file);
  db.prepare("update runtime_calls set state = ?, updated_at = ? where id = ?").run(
    "talking",
    "2026-12-25T10:02:00.000Z",
    "call_changed",
  );
  db.prepare("insert into runtime_calls values (?, ?, ?, ?, ?, ?)").run(
    "call_gap",
    "ended",
    "agt_maya",
    "q_intake",
    JSON.stringify({ callerNumber: PHONE, callerName: NAME }),
    "2026-12-25T10:05:00.000Z",
  );
  db.prepare("insert into runtime_legs values (?, ?, ?, ?)").run(
    "leg_gap",
    "call_gap",
    JSON.stringify({ phone: PHONE }),
    "2026-12-25T10:05:00.000Z",
  );
  db.prepare("insert into runtime_callbacks values (?, ?, ?)").run(
    "cb_gap",
    JSON.stringify({ phone: PHONE, name: NAME, status: "pending" }),
    "2026-12-25T10:06:00.000Z",
  );
  db.prepare("update call_drafts set notes = ?, updated_at = ? where call_id = ? and agent_id = ?").run(
    `${NOTE} changed`,
    "2026-12-25T10:06:00.000Z",
    "call_same",
    "agt_maya",
  );
  db.prepare("insert into call_drafts values (?, ?, ?, ?, ?)").run(
    "call_gap",
    "agt_maya",
    NOTE,
    null,
    "2026-12-25T10:07:00.000Z",
  );
  db.prepare("update runtime_config set data = ?, updated_at = ? where id = ?").run(
    JSON.stringify({ secret: `${NAME} changed` }),
    "2026-12-25T10:07:00.000Z",
    "default",
  );
  db.prepare("update telnyx_settings set from_number = ?, updated_at = ? where id = ?").run(
    OTHER_PHONE,
    "2026-12-25T10:07:00.000Z",
    "default",
  );
  db.prepare("update agent_endpoints set endpoint_value = ?, updated_at = ? where agent_id = ?").run(
    OTHER_PHONE,
    "2026-12-25T10:08:00.000Z",
    "agt_maya",
  );
  db.prepare("update number_routes set label = ?, updated_at = ? where phone_number = ?").run(
    `${LABEL} changed`,
    "2026-12-25T10:08:00.000Z",
    PHONE,
  );
  db.close();
}

function run(args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    encoding: "utf8",
    timeout: 20000,
  });
}

test("window-check exits 0 with no writes between identical old tables", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "window-check-same-"));
  try {
    const before = path.join(dir, "before.sqlite");
    const after = path.join(dir, "after.sqlite");
    seedBefore(before);
    copyFileSync(before, after);
    const result = run([before, after]);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /no old-site writes between the two exports/i);
    assert.equal(result.stdout.includes(PHONE), false);
    assert.equal(result.stdout.includes(NAME), false);
    assert.equal(result.stdout.includes(NOTE), false);
    assert.equal(result.stdout.includes(LABEL), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("window-check exits 3 with ids and times only, callback call-back line, and no phone numbers or names", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "window-check-gap-"));
  try {
    const before = path.join(dir, "before.sqlite");
    const after = path.join(dir, "after.sqlite");
    seedBefore(before);
    seedAfter(after);
    const result = run([before, after]);
    assert.equal(result.status, 3, result.stderr);
    const out = result.stdout;
    assert.match(out, /1 new, 1 changed, 0 removed\./, "call counts show new and changed calls");
    assert.match(out, /calls \(runtime_calls\): 1 new, 1 changed, 0 removed/);
    assert.match(out, /new call call_gap at 2026-12-25T10:05:00\.000Z/);
    assert.match(out, /changed call call_changed at 2026-12-25T10:02:00\.000Z/);
    assert.match(out, /legs \(runtime_legs\): 1 new, 0 changed, 0 removed/);
    assert.match(out, /new leg leg_gap at 2026-12-25T10:05:00\.000Z/);
    assert.match(out, /callbacks \(runtime_callbacks\): 1 new, 0 changed, 0 removed/);
    assert.match(out, /new callback cb_gap at 2026-12-25T10:06:00\.000Z/);
    assert.match(out, /drafts \(call_drafts\): 1 new, 1 changed, 0 removed/);
    assert.match(out, /changed draft call_same\/agt_maya at 2026-12-25T10:06:00\.000Z/);
    assert.match(out, /new draft call_gap\/agt_maya at 2026-12-25T10:07:00\.000Z/);
    assert.match(out, /config \(runtime_config\): 0 new, 1 changed, 0 removed/);
    assert.match(out, /changed config default at 2026-12-25T10:07:00\.000Z/);
    assert.match(out, /settings \(telnyx_settings\): 0 new, 1 changed, 0 removed/);
    assert.match(out, /staff endpoints \(agent_endpoints\): 0 new, 1 changed, 0 removed/);
    assert.match(out, /number routes \(number_routes\): 0 new, 1 changed, 0 removed/);
    assert.match(
      out,
      /A person must call back: callback cb_gap was asked during the gap at 2026-12-25T10:06:00\.000Z — look it up by id cb_gap\./,
    );
    assert.match(out, /number route [0-9a-f]{12} at 2026-12-25T10:08:00\.000Z/);
    for (const forbidden of [PHONE, OTHER_PHONE, NAME, NOTE, LABEL, "connection_sentinel", "555555"]) {
      assert.equal(out.includes(forbidden), false, `output must not leak ${forbidden}`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("window-check counts removed old rows as writes", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "window-check-removed-"));
  try {
    const before = path.join(dir, "before.sqlite");
    const after = path.join(dir, "after.sqlite");
    seedBefore(before);
    seedBefore(after);
    const db = new DatabaseSync(after);
    db.prepare("delete from runtime_callbacks where id = ?").run("cb_same");
    db.close();
    const result = run([before, after]);
    assert.equal(result.status, 3, result.stderr);
    assert.match(result.stdout, /callbacks \(runtime_callbacks\): 0 new, 0 changed, 1 removed/);
    assert.match(result.stdout, /removed callback cb_same at 2026-12-25T10:00:00\.000Z/);
    assert.equal(result.stdout.includes(PHONE), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("window-check exits 2 on bad arguments or a missing sqlite file", () => {
  const missing = run([]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /two sqlite paths are required/);
  const absent = run(["/nonexistent-before.sqlite", "/nonexistent-after.sqlite"]);
  assert.equal(absent.status, 2);
  assert.match(absent.stderr, /does not exist/);
  const help = run(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node golive\/window-check\.mjs/);
});
