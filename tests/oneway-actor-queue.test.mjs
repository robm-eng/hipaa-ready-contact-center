import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createRealActors } from "./helpers/center-actor-harness.mjs";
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

test("note 16-17: both alarms due together with 25 history rows waiting never wait on each other", async (t) => {
  const { db, binding } = createDb(t);
  const records = { settings: { autoRing: false, softphone: false, mode: "demo" } };
  for (let i = 1; i <= 25; i += 1) {
    const row = pendingHistoryRecord(`call_hist_${String(i).padStart(2, "0")}`, NOW - 60_000);
    delete row.settings;
    Object.assign(records, row);
  }
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    centerRecords: records,
    extraEnv: { DB: binding },
  });
  t.after(() => world.close());

  assert.equal(world.centerCtx.storage.alarm, NOW + 1_000, "Center alarm due at 1 s");
  await world.senderCtx.storage.setAlarm(NOW + 1_000);
  world.platform.resetCounts();

  await world.platform.runFor(6_000);
  assert.equal(world.deadlock, null, world.deadlock ? String(world.deadlock.message) : "");
  const rows = db.prepare("select call_id from call_history order by call_id").all();
  assert.equal(rows.length, 25, `all 25 waiting history rows were written (got ${rows.length})`);
  assert.equal(world.platform.alarmErrors.length, 0, "no alarm errors");
});

test("note 16 static guard: CenterActor never awaits another actor's stub", () => {
  const source = readFileSync(
    fileURLToPath(new URL("../lib/center/edge/center-actor.ts", import.meta.url)),
    "utf8",
  );
  const start = source.indexOf("export class CenterActor");
  const end = source.indexOf("export class SenderActor");
  assert.ok(start >= 0 && end > start, "CenterActor class found");
  const centerClass = source.slice(start, end);
  assert.doesNotMatch(
    centerClass,
    /\bawait\b[^\n;]*(?:\bstub\b|\.stub\b|idFromName\()/,
    "CenterActor awaits a stub call",
  );
  assert.doesNotMatch(centerClass, /\bhasAlarm\b/, "hasAlarm removed from CenterActor path");
  assert.match(
    centerClass,
    /tellSenderEnsureAlarm\(this\.env\)/,
    "Center alarm tells The Sender to ensure an alarm",
  );
});

test("note 16: harness reports a wait circle with the call names at once", async (t) => {
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    // This test patches in-memory methods on the actor instances.
    evictBetweenCalls: false,
  });
  t.after(() => world.close());

  const error = new Error("circle");
  world.centerActor.core.work = async () => {
    await world.senderActor.hasAlarm();
    return {};
  };
  world.senderActor.hasAlarm = async () => {
    await world.centerActor.work();
    return true;
  };
  // Seed the same wait circle the old alarm path made: center alarm awaits a
  // Sender call while the Sender turn awaits a Center call.
  world.centerActor.core.alarm = async () => ({ nextAt: null });
  const pending = world.centerActor.alarm();
  const sender = world.senderActor.hasAlarm();
  const isCycle = (err) => {
    assert.equal(err.code, "ACTOR_CALL_CYCLE", String(err.message));
    return true;
  };
  await Promise.all([assert.rejects(sender, isCycle), assert.rejects(pending, isCycle)]);
  assert.ok(world.deadlock, "deadlock recorded");
});
