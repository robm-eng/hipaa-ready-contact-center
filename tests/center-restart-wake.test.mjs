import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createRealActors } from "./helpers/center-actor-harness.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { createSqliteBinding } from "../scripts/changeover-db.mjs";

const NOW = 1_700_000_000_000;
const RELEASE = { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" };
const MIGRATIONS = [
  "001_init.sql",
  "007_platform.sql",
  "013_center_store.sql",
  "014_call_history.sql",
  "015_audit_history.sql",
  "016_recording.sql",
  "030_reports.sql",
  "031_changeover_requests.sql",
  "032_changeover_clear.sql",
];

function createDb(t) {
  const db = new DatabaseSync(":memory:");
  db.function("now", () => new Date(Date.now()).toISOString());
  for (const file of MIGRATIONS) {
    db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  t.after(() => db.close());
  return { db, binding: createSqliteBinding(db) };
}

function seedSourceRecord(db, key, value) {
  db.prepare("insert into center_records (key, value) values (?, ?)").run(
    key,
    JSON.stringify(value),
  );
  db.prepare("update center_version set version = 1 where id = 'main'").run();
}

function insertRequest(db, id, kind, at) {
  db.prepare(
    "insert into changeover_requests (id, kind, created_at, state) values (?, ?, ?, 'open')",
  ).run(id, kind, new Date(at).toISOString());
}

function readRequest(db, id) {
  return db
    .prepare("select id, kind, state, error, finished_at from changeover_requests where id = ?")
    .get(id);
}

function pendingHistoryRecord(id, finishedAt) {
  const at = new Date(finishedAt).toISOString();
  return {
    settings: { autoRing: false, softphone: false, mode: "demo" },
    [`history:${id}`]: {
      id,
      finishedAt,
      call: {
        id,
        direction: "inbound",
        state: "ended",
        queue_id: "q_intake",
        agent_id: "agt_maya",
        caller_number: "+14155550181",
        caller_label: "Jordan Alvarez",
        contact_id: "con_jordan",
        created_at: new Date(finishedAt - 60_000).toISOString(),
        ended_at: at,
        disposition: "Resolved",
      },
      legs: [
        {
          id: `leg_${id}`,
          work_item_id: id,
          call_control_id: "cc_hist_restart",
          leg_role: "customer",
          state: "ended",
        },
      ],
    },
  };
}

test("note 7: restart with only a DB binding completes an import request put in 10 s later within 20 s", async (t) => {
  const { db, binding } = createDb(t);
  seedSourceRecord(db, "settings", { mode: "demo", softphone: false });
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    extraEnv: { DB: binding },
  });
  t.after(() => world.close());

  assert.equal(
    world.centerCtx.storage.alarm,
    NOW + 1_000,
    "a restart with a DB binding arms the first changeover look at now + 1 s",
  );
  await world.platform.runFor(10_000);
  insertRequest(db, "chg_import_restart", "import", NOW + 10_000);
  const insertedAt = world.platform.now;
  await world.platform.runFor(20_000);
  const row = readRequest(db, "chg_import_restart");
  assert.equal(row.state, "done", JSON.stringify(row));
  assert.ok(
    Date.parse(row.finished_at) - insertedAt <= 20_000,
    `import finished ${Date.parse(row.finished_at) - insertedAt} ms after the request`,
  );
  assert.equal(world.platform.alarmErrors.length, 0, "no alarm errors");
});

test("note 7: restart with one history row and an unarmed Sender writes the row", async (t) => {
  const { db, binding } = createDb(t);
  const records = pendingHistoryRecord("call_hist_restart", NOW - 60_000);
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    centerRecords: records,
    extraEnv: { DB: binding },
  });
  t.after(() => world.close());

  assert.equal(world.senderCtx.storage.alarm, null, "the Sender starts without an alarm");
  assert.equal(
    world.centerCtx.storage.alarm,
    NOW + 1_000,
    "the Center start alarm sees the waiting history row",
  );
  await world.platform.runFor(10_000);
  assert.ok(world.senderKicks.length >= 1, "the Center alarm woke the unarmed Sender");
  const rows = db.prepare("select call_id from call_history order by call_id").all();
  assert.deepEqual(
    rows.map((row) => row.call_id),
    ["call_hist_restart"],
    "the history row was written to the database",
  );
  const work = await world.centerActor.work(world.platform.now);
  assert.equal(work.hasHistory, false, "the pending history record was removed from Center");
  assert.equal(world.platform.alarmErrors.length, 0, "no alarm errors");
});

test("note 7: after a call ends, an export request completes within 20 s in the first hour and within 5 min 20 s later", async (t) => {
  const { db, binding } = createDb(t);
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    extraEnv: { DB: binding },
  });
  t.after(() => world.close());

  const records = seedCallRecords({
    settings: { mode: "demo", softphone: false, autoRing: false },
  });
  await world.centerActor.submit({ type: "app.bootstrap", internal: true, records });
  await world.platform.runFor(1_000);
  const firstLook = world.platform.alarmDeliveries.find(
    (entry) => entry.actor === "center" && entry.at === NOW + 1_000,
  );
  assert.ok(firstLook, "the first changeover look fired");
  assert.ok(firstLook.earlyMs >= 0 && firstLook.earlyMs <= 400, "alarm fires at most 400 ms early");
  assert.equal(
    world.centerCtx.storage.alarm,
    firstLook.now + 15_000,
    "the first changeover look sets the next look 15 s later",
  );

  const inbound = await world.centerActor.submit({
    type: "call.inboundInitiated",
    internal: true,
    callControlId: "cc-call-export",
    from: "+12125550100",
    to: "+12028675300",
  });
  const callId = inbound?.result?.sessionId;
  assert.ok(callId, "the call started");
  await world.platform.runFor(1_000);
  const ended = await world.centerActor.submit({
    type: "call.hangupReceived",
    internal: true,
    callControlId: "cc-call-export",
    hangupCause: "normal_clearing",
    clientState: { role: "customer", sessionId: callId },
  });
  assert.equal(ended?.result?.ok, true, "the call ended");

  insertRequest(db, "chg_export_first", "export", world.platform.now);
  const firstInserted = world.platform.now;
  await world.platform.runFor(20_000);
  const first = readRequest(db, "chg_export_first");
  assert.equal(first.state, "done", JSON.stringify(first));
  const firstWait = Date.parse(first.finished_at) - firstInserted;
  assert.ok(firstWait <= 20_000, `first-hour export took ${firstWait} ms`);

  // More than an hour of quiet after the last request row: idle looks slow to
  // 5 minutes. A new export request still finishes within 5 min 20 s.
  await world.platform.runFor(3_700_000);
  insertRequest(db, "chg_export_late", "export", world.platform.now);
  const lateInserted = world.platform.now;
  await world.platform.runFor(320_000);
  const late = readRequest(db, "chg_export_late");
  assert.equal(late.state, "done", JSON.stringify(late));
  const lateWait = Date.parse(late.finished_at) - lateInserted;
  assert.ok(lateWait <= 320_000, `late export after an idle hour took ${lateWait} ms`);
  assert.equal(world.platform.alarmErrors.length, 0, "no alarm errors");
});
