// Hosted supervision sweeper: signals from Center and durable Sender state.
process.env.CC_TRANSFERS = "1";

import test from "node:test";
import assert from "node:assert/strict";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { START_TIMEOUT_MS } from "../lib/supervision.mjs";
import { createRealActors } from "./helpers/center-actor-harness.mjs";

const NOW = 1_700_000_000_000;
const RELEASE = {
  CC_PERSON_LOGIN: "1",
  CC_TRANSFERS: "1",
  CC_BUSY_LINES: "0",
};
const CALL_ID = "call_join_supervision";
const iso = (ms) => new Date(ms).toISOString();

function supervisionRecords(now = NOW) {
  const records = seedCallRecords({
    settings: { softphone: false, autoRing: false, mode: "demo" },
  });
  records[`call:${CALL_ID}`] = {
    id: CALL_ID,
    state: "bridged",
    direction: "inbound",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: iso(now - 5000),
    created_at: iso(now - 5000),
    queue_entered_at: iso(now - 5000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [],
    staff_audio: "telnyx",
    supervision: [
      {
        id: "sv_agt_priya_stale",
        supervisor_id: "agt_priya",
        name: "Priya Shah",
        mode: "listen",
        target_id: null,
        state: "starting",
        started_at: iso(now - START_TIMEOUT_MS - 5000),
        socket: null,
        joined_at: null,
        connected_at: null,
      },
    ],
  };
  return records;
}

function supervisionAsks(world) {
  return world.turnLog.filter(
    (turn) => turn.actor === "center" && turn.method === "ask",
  ).length;
}

function endedRows(records) {
  return Object.values(records).filter(
    (row) =>
      row?.kind === "audit" &&
      String(row?.audit?.action ?? "") === "supervision.ended",
  );
}

test("join hosted supervision: idle Sender wakes do not ask Center for supervision work", async (t) => {
  const world = await createRealActors({ start: NOW, switches: RELEASE });
  t.after(() => world.close());
  await world.centerActor.submit({
    type: "app.bootstrap",
    internal: true,
    records: {
      meta: { schema: 1, outboxSeq: 0, relay: {} },
      settings: { mode: "demo", softphone: false, autoRing: false },
    },
  });
  await world.platform.settle();
  world.resetStats();
  await world.senderActor.kick();
  await world.platform.settle();
  assert.equal(
    supervisionAsks(world),
    0,
    "a Sender wake with no supervision change must not ask Center",
  );
});

test("join hosted supervision: a Center change wakes the sweeper and durable state stops idle asks", async (t) => {
  const world = await createRealActors({ start: NOW, switches: RELEASE });
  t.after(() => world.close());
  await world.centerActor.submit({
    type: "app.bootstrap",
    internal: true,
    records: supervisionRecords(),
  });
  await world.platform.runFor(5000, { maxEvents: 500_000 });
  const after = world.centerActor.core.read();
  assert.deepEqual(after[`call:${CALL_ID}`].supervision, []);
  const ended = endedRows(after);
  assert.equal(ended.length, 1);
  assert.match(ended[0].audit.detail, /reason=failed/);
  const asksAfterReap = supervisionAsks(world);
  assert.ok(asksAfterReap >= 1, "the sweeper asked Center for supervision work");
  assert.ok(asksAfterReap <= 3, `bounded asks after reap: ${asksAfterReap}`);

  // The sweeper state survives Sender eviction and does not ask on idle wakes
  // before its next scheduled sweep (~60 s after the full sweep).
  await world.platform.runFor(30_000, { maxEvents: 500_000 });
  assert.equal(
    supervisionAsks(world),
    asksAfterReap,
    "idle alarms before the next scheduled sweep must not ask Center",
  );
});

test("join hosted supervision: Center startup with saved supervision work wakes the sweeper once", async (t) => {
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    centerRecords: supervisionRecords(),
  });
  t.after(() => world.close());
  await world.platform.runFor(5000, { maxEvents: 500_000 });
  const after = world.centerActor.core.read();
  assert.deepEqual(after[`call:${CALL_ID}`].supervision, []);
  assert.equal(endedRows(after).length, 1);
  assert.ok(supervisionAsks(world) >= 1);
});
