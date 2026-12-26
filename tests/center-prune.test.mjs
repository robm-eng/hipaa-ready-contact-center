import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import { captureEngineRecords } from "../lib/center/engine-turn.mjs";

const SOFT = { settings: { autoRing: true, softphone: true, mode: "demo" } };
const DAY = 24 * 60 * 60 * 1000;

test("center prune: relay entry stays while a row for the call waits, leaves in history, and a later number is higher", async () => {
  const store = new MemoryStore({ records: seedCallRecords(SOFT) });
  let now = 1_700_000_000_000;
  const center = await openCenter({ store, plans: callPlans(), clock: () => now });
  const enqueue = (number) =>
    center.submit({
      type: "call.enqueueInbound",
      input: { caller_number: number, queue_id: "q_intake" },
    });

  await enqueue("+12125550100");
  let records = center.read();
  const callId = Object.keys(records)
    .find((key) => key.startsWith("call:"))
    .slice("call:".length);
  await center.submit({ type: "call.hangup", callId });
  records = center.read();
  const oldV = records.meta.relay[callId];
  assert.ok(Number.isFinite(oldV));
  assert.equal(records[`call:${callId}`], undefined);
  assert.ok(records[`history:${callId}`]);
  const relayRow = Object.values(records).find(
    (row) => row && row.kind === "relay_control" && row.callId === callId,
  );
  assert.ok(relayRow);
  assert.equal(relayRow.phase, "due");

  // Another saving turn while the relay row waits keeps the entry.
  await enqueue("+12125550101");
  records = center.read();
  assert.equal(records.meta.relay[callId], oldV);

  // A done relay row does not free the entry while a hangup row still waits.
  const callRows = Object.values(records).filter(
    (row) => row && String(row.id ?? "").startsWith("cmd_") && row.callId === callId,
  );
  assert.equal(callRows.find((row) => row.kind === "relay_control")?.id, relayRow.id);
  for (const row of callRows) {
    if (row.id !== relayRow.id) continue;
    await center.markResult(row.id, { ok: true, result: { relay: true } }, now);
  }
  await enqueue("+12125550103");
  records = center.read();
  assert.equal(records.meta.relay[callId], oldV);

  // Once every row for the call is sent, the next saving turn removes it.
  for (const row of callRows) {
    if (row.id === relayRow.id) continue;
    await center.markResult(row.id, { ok: true, result: { hangup: true } }, now);
  }
  await enqueue("+12125550102");
  records = center.read();
  assert.equal(records.meta.relay[callId], undefined);
  assert.equal(records.meta.relayFloor, oldV);

  // A later sound body at the same clock never gets a lower number.
  const nextCallId = Object.keys(records)
    .find((key) => key.startsWith("call:"))
    .slice("call:".length);
  await center.submit({ type: "call.hangup", callId: nextCallId });
  records = center.read();
  const nextRow = Object.values(records).find(
    (row) => row && row.kind === "relay_control" && row.callId === nextCallId,
  );
  assert.ok(nextRow);
  assert.ok(nextRow.body.v > oldV, `${nextRow.body.v} must be higher than ${oldV}`);
});

test("center prune: a call moving to history with no waiting row drops its relay entry in the same turn", async () => {
  const engine = createCallEngine({
    settings: { autoRing: false, softphone: false, mode: "demo" },
  });
  const started = engine.enqueueInbound({
    caller_number: "+12125550100",
    queue_id: "q_intake",
  });
  const callId = started.call.id;
  const snap = engine.snapshot({ view: false });
  const call = snap.calls.find((item) => item.id === callId);
  const legs = snap.legs.filter((leg) => leg.work_item_id === callId);
  engine.replaceRecords({
    calls: [
      {
        ...call,
        state: "ended",
        ended_at: new Date(1_700_000_000_000).toISOString(),
        disposition: "Resolved",
      },
    ],
    legs: legs.map((leg) => ({ ...leg, state: "ended" })),
  });
  const records = captureEngineRecords(engine);
  records.settings = { ...(records.settings ?? {}), mode: "demo", softphone: false };
  records.meta = { schema: 1, outboxSeq: 0, relay: { [callId]: 1_700_000_005_000 } };
  const store = new MemoryStore({ records });
  const center = await openCenter({
    store,
    plans: callPlans(),
    clock: () => 1_700_000_000_000,
  });
  await center.submit({ type: "call.tick", now: 1_700_000_000_000 });
  const after = center.read();
  assert.ok(after[`history:${callId}`]);
  assert.equal(after[`call:${callId}`], undefined);
  assert.equal(after.meta.relay[callId], undefined);
  assert.equal(after.meta.relayFloor, 1_700_000_005_000);
});

test("center prune: 2,000 finished calls and 2,000 ended sessions leave live records small", async () => {
  const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
  const iso = (ms) => new Date(ms).toISOString();
  const records = {
    meta: { schema: 1, outboxSeq: 900, relay: {} },
    settings: { autoRing: false, softphone: false, mode: "demo" },
    "call:live": { id: "live", state: "queued" },
  };
  records.meta.relay.live = NOW + 5_000_000;
  records.meta.relay.call_wait = NOW + 6_000_000;
  records["history:call_wait"] = {
    id: "call_wait",
    call: { id: "call_wait", state: "ended" },
    legs: [],
    finishedAt: NOW - 2 * DAY,
  };
  records["cmd:cmd_900"] = {
    id: "cmd_900",
    seq: 900,
    kind: "command",
    command: "speak",
    callId: "call_wait",
    params: { type: "speak", sessionId: "call_wait" },
    phase: "due",
    attempts: 0,
    expiresAt: NOW + 30_000,
  };
  for (let i = 0; i < 2000; i += 1) {
    const id = `call_${i}`;
    records[`history:${id}`] = {
      id,
      call: { id, state: "ended", ended_at: iso(NOW - 2 * DAY) },
      legs: [],
      finishedAt: NOW - 2 * DAY,
    };
    records.meta.relay[id] = NOW + 1_000_000 + i;
    records[`session:old_${i}`] = {
      id: `sess_old_${i}`,
      user_id: "person_1",
      created_at: iso(NOW - 2 * DAY),
      expires_at: iso(NOW - 1.5 * DAY),
      idle_at: iso(NOW - 2 * DAY),
      revoked_at: iso(NOW - DAY - 60_000),
    };
  }
  records["session:ended_exactly_a_day"] = {
    id: "sess_exact",
    user_id: "person_2",
    created_at: iso(NOW - 2 * DAY),
    expires_at: iso(NOW - DAY),
    idle_at: iso(NOW - 2 * DAY),
    revoked_at: iso(NOW - DAY),
  };
  records["session:ended_today"] = {
    id: "sess_keep",
    user_id: "person_3",
    created_at: iso(NOW - DAY + 1),
    expires_at: iso(NOW + 12 * 60 * 60 * 1000),
    idle_at: iso(NOW - 2 * DAY),
    revoked_at: iso(NOW - DAY + 1),
  };
  records["session:expired_long_ago"] = {
    id: "sess_expired",
    user_id: "person_4",
    created_at: iso(NOW - 3 * DAY),
    expires_at: iso(NOW - DAY - 1),
    idle_at: iso(NOW - 3 * DAY),
    revoked_at: null,
  };
  records["session:active"] = {
    id: "sess_active",
    user_id: "person_5",
    created_at: iso(NOW - 1000),
    expires_at: iso(NOW + 12 * 60 * 60 * 1000),
    idle_at: iso(NOW - 1000),
    revoked_at: null,
  };

  const plans = {
    "test.touch": () => ({
      changes: { "touch:1": { id: "1" } },
      keys: ["touch:1"],
      commands: [],
      result: { ok: true },
    }),
    "test.relay": () => ({
      changes: {},
      keys: [],
      commands: [
        { kind: "relay_control", callId: "call_new", body: { talk: [], end: false } },
      ],
      result: { ok: true },
    }),
  };
  const center = await openCenter({
    store: new MemoryStore({ records }),
    plans,
    clock: () => NOW,
  });
  await center.submit({ type: "test.touch" });
  const after = center.read();
  const maxRemoved = NOW + 1_000_000 + 1999;

  assert.equal(after["session:old_0"], undefined);
  assert.equal(after["session:old_1999"], undefined);
  assert.equal(after["session:ended_exactly_a_day"], undefined);
  assert.equal(after["session:expired_long_ago"], undefined);
  assert.ok(after["session:ended_today"]);
  assert.ok(after["session:active"]);
  assert.deepEqual(
    Object.keys(after)
      .filter((key) => key.startsWith("session:"))
      .sort(),
    ["session:active", "session:ended_today"],
  );

  assert.equal(after.meta.relay.call_0, undefined);
  assert.equal(after.meta.relay.call_1999, undefined);
  assert.equal(after.meta.relay.live, NOW + 5_000_000);
  assert.equal(after.meta.relay.call_wait, NOW + 6_000_000);
  assert.equal(after.meta.relayFloor, maxRemoved);
  assert.equal(JSON.stringify(after.meta).length < 400, true);

  const liveKeys = Object.keys(after).filter((key) => !key.startsWith("history:"));
  assert.equal(liveKeys.length < 12, true, `live records grew: ${liveKeys.join(", ")}`);
  assert.ok(after["touch:1"]);

  await center.submit({ type: "test.relay" });
  const withRelay = center.read();
  const row = withRelay["cmd:cmd_901"];
  assert.ok(row);
  assert.ok(
    row.body.v > maxRemoved,
    `later number ${row.body.v} must stay above every removed number (${maxRemoved})`,
  );
  assert.equal(row.body.v, maxRemoved + 1);
});
