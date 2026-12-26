// Storm run with the release switches and leftovers from an old import:
// pending and calling callbacks, a call mid-transfer, and finished calls
// waiting for their history rows. History storage fails for the first hour,
// then recovers. The storm budget must stay far below a runaway alarm loop.
import test from "node:test";
import assert from "node:assert/strict";
import { openWorld, STORM_LIMITS } from "./storm/world.mjs";
import { importLegacy } from "../lib/center/import-legacy.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import { callDeadlines } from "../lib/center/tick.mjs";
import { seedCenterRecords } from "./helpers/center-harness.mjs";

const ENV_KEYS = [
  "CC_PERSON_LOGIN",
  "CC_SESSION_SECRET",
  "CC_TRANSFERS",
  "CC_BUSY_LINES",
  "CC_CALLBACKS",
];
const iso = (ms) => new Date(ms).toISOString();

function useReleaseSwitches(t) {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = "storm-release-test-secret";
  process.env.CC_TRANSFERS = "0";
  process.env.CC_BUSY_LINES = "0";
  process.env.CC_CALLBACKS = "0";
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
}

function legacyBatch({ calls = [], legs = [], callbacks = [] }) {
  const entry = (results = []) => ({ results, meta: { changes: 0 } });
  return async () => {
    const out = Array.from({ length: 13 }, () => entry([]));
    out[2] = entry(calls.map((call) => ({ data: JSON.stringify(call) })));
    out[3] = entry(legs.map((leg) => ({ data: JSON.stringify(leg) })));
    out[4] = entry(callbacks.map((callback) => ({ data: JSON.stringify(callback) })));
    return out;
  };
}

function oldCall(now, id) {
  const engine = createCallEngine();
  engine.updateSettings({ autoRing: true, softphone: false, mode: "demo" });
  const created = engine.enqueueInbound({
    caller_number: "+12125550100",
    destination_number: "+12028675300",
    queue_id: "q_intake",
  }).call;
  const snap = engine.snapshot();
  const call = { ...snap.calls.find((row) => row.id === created.id), id };
  const legs = snap.legs
    .filter((leg) => leg.work_item_id === created.id)
    .map((leg, index) => ({ ...leg, id: `${id}_leg_${index}`, work_item_id: id }));
  return { call, legs };
}

test("storm: release switches with imported leftovers and an hour of failing history writes stay inside the budget", async (t) => {
  useReleaseSwitches(t);
  const world = await openWorld({ seed: 41, recording: "off" });
  t.after(() => world.close());
  const now = world.clock.now;

  const finished = oldCall(now, "call_import_finished");
  Object.assign(finished.call, {
    state: "ended",
    agent_id: "agt_maya",
    disposition: "Resolved",
    ended_at: iso(now - 60_000),
    updated_at: iso(now - 60_000),
  });
  for (const leg of finished.legs) {
    leg.state = "ended";
    leg.updated_at = iso(now - 60_000);
  }

  const transferring = oldCall(now, "call_import_transfer");
  Object.assign(transferring.call, {
    state: "transferring",
    agent_id: "agt_maya",
    connected_at: iso(now - 60_000),
    updated_at: iso(now - 5_000),
    transfer: {
      id: "tr_import_1",
      kind: "talk_first",
      target: { kind: "agent", id: "agt_luis", label: "Luis" },
      state: "offering",
      from: "agt_maya",
      to: "agt_luis",
      expires_at: iso(now - 1_000),
    },
  });
  for (const leg of transferring.legs) {
    leg.connected_at = iso(now - 60_000);
    leg.updated_at = iso(now - 5_000);
  }

  const callbacks = [
    {
      id: "cb_import_pending",
      phone: "+14155550181",
      name: "Jordan Alvarez",
      reason: "Asked for a callback",
      status: "pending",
      queue_id: "q_intake",
      skill: "intake",
      created_at: iso(now - 300_000),
      updated_at: iso(now - 300_000),
    },
    {
      id: "cb_import_calling",
      phone: "+14155550182",
      name: "Riley Nguyen",
      reason: "Asked for a callback",
      status: "calling",
      source_call_id: "call_gone_old",
      call_id: "call_also_gone",
      agent_id: "agt_maya",
      queue_id: "q_intake",
      skill: "intake",
      created_at: iso(now - 300_000),
      updated_at: iso(now - 200_000),
    },
  ];

  const imported = await importLegacy(now, {
    batch: legacyBatch({
      calls: [finished.call, transferring.call],
      legs: [...finished.legs, ...transferring.legs],
      callbacks,
    }),
    env: process.env,
  });
  assert.equal(imported["history:call_import_finished"]?.id, "call_import_finished");
  assert.equal(imported["call:call_import_transfer"]?.state, "transferring");
  assert.equal(imported["callback:cb_import_pending"]?.status, "pending");
  const leftovers = {};
  for (const [key, value] of Object.entries(imported)) {
    if (/^(call|leg|callback|history|presence:grace)/.test(key)) leftovers[key] = value;
  }
  await seedCenterRecords(leftovers);
  world.knownCallIds.add("call_import_finished");
  world.knownCallIds.add("call_import_transfer");

  const store = world.app.historyStore;
  const realWrite = store.write.bind(store);
  const failUntil = now + 60 * 60 * 1000;
  let historyFailures = 0;
  store.write = async (entries) => {
    if (world.clock.now < failUntil) {
      historyFailures += 1;
      throw new Error("storm history storage unavailable");
    }
    return realWrite(entries);
  };
  t.after(() => {
    store.write = realWrite;
  });

  // Expired old transfer is cleared on the first tick with transfers off.
  await world.tick();
  let records = await world.read();
  assert.equal(records["call:call_import_transfer"]?.transfer ?? null, null);
  assert.equal(
    callDeadlines(records, world.clock.now).some((item) => item.kind === "callback_due"),
    false,
    "busy lines off leaves the imported pending callback without a deadline",
  );

  for (let chunk = 0; chunk < 7; chunk += 1) {
    await world.drain({ minutes: 10 });
    records = await world.read();
    const ended = Object.keys(records).filter(
      (key) =>
        key.startsWith("call:") &&
        records[key]?.state === "ended" &&
        !records[key]?.disposition,
    );
    for (const key of ended) {
      const result = await world.submit({
        type: "call.dispose",
        callId: key.slice("call:".length),
        disposition: "Resolved",
        agentId: "agt_maya",
      });
      assert.notEqual(result?.ok, false, `dispose failed: ${JSON.stringify(result?.error ?? null)}`);
      await world.pump();
    }
  }

  assert.ok(historyFailures > 0, "history writes failed during the first hour");
  const history = await world.history();
  assert.deepEqual(
    history.map((entry) => entry.id).sort(),
    ["call_import_finished", "call_import_transfer"],
    "history rows were written once storage recovered",
  );
  records = await world.read();
  assert.deepEqual(
    Object.keys(records).filter((key) => /^(call|leg|history):/.test(key)),
    [],
    "no call, leg or pending history record is left",
  );
  assert.equal(records["callback:cb_import_pending"]?.status, "pending");
  assert.notEqual(records["callback:cb_import_calling"]?.status, "pending");
  assert.deepEqual(callDeadlines(records, world.clock.now), []);
  assert.equal(
    world.stormCounts().length > 0,
    true,
    "alarms and Sender runs were counted per day",
  );
  for (const day of world.stormCounts()) {
    assert.ok(day.alarms > 0 && day.alarms <= STORM_LIMITS.alarmsPerDay);
    assert.ok(day.senderRuns > 0 && day.senderRuns <= STORM_LIMITS.senderRunsPerDay);
  }
  world.assertStormLimits();
});
