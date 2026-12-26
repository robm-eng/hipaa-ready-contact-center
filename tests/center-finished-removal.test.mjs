import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans } from "../lib/center/calls.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import {
  captureEngineRecords,
  engineFromCallRecords,
} from "../lib/center/engine-turn.mjs";
import { historyPlans } from "../lib/history/plans.mjs";
import { answerQuestion } from "../lib/center/questions.mjs";

const NOW = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();

function seedRecords() {
  const engine = createCallEngine({
    settings: { autoRing: false, softphone: false, mode: "demo" },
  });
  const done = engine.enqueueInbound({
    caller_number: "+12125550100",
    queue_id: "q_intake",
  });
  const live = engine.enqueueInbound({
    caller_number: "+12125550101",
    queue_id: "q_intake",
  });
  const finishedId = done.call.id;
  const liveId = live.call.id;
  const snap = engine.snapshot({ view: false });
  const finished = snap.calls.find((call) => call.id === finishedId);
  const legs = snap.legs.filter((leg) => leg.work_item_id === finishedId);
  engine.replaceRecords({
    calls: snap.calls.map((call) =>
      call.id === finishedId
        ? {
            ...call,
            state: "ended",
            connected_at: iso(NOW - 50_000),
            ended_at: iso(NOW),
            disposition: "Resolved",
          }
        : call,
    ),
    legs: snap.legs.map((leg) =>
      leg.work_item_id === finishedId ? { ...leg, state: "ended" } : leg,
    ),
  });
  const records = captureEngineRecords(engine);
  records.settings = {
    ...(records.settings ?? {}),
    mode: "demo",
    softphone: false,
    autoRing: false,
  };
  records.meta = { schema: 1, outboxSeq: 0, relay: {} };
  const finishedLegId = legs[0].id;
  const liveLeg = snap.legs.find((leg) => leg.work_item_id === liveId);
  return {
    records,
    finishedId,
    finishedLegId,
    liveId,
    liveLegId: liveLeg?.id,
    finished,
  };
}

test("step 4: engineFromCallRecords skips finished calls and their legs, keeps wrap-up and orphan legs", () => {
  const { records, finishedId, finishedLegId, liveId, liveLegId } = seedRecords();
  records["call:c_wrap"] = {
    id: "c_wrap",
    direction: "inbound",
    state: "ended",
    connected_at: iso(NOW - 40_000),
    ended_at: iso(NOW),
  };
  records["leg:leg_orphan"] = {
    id: "leg_orphan",
    work_item_id: "call_missing",
    state: "connected",
    leg_role: "customer",
  };
  const engine = engineFromCallRecords(records);
  const snap = engine.snapshot({ view: false });
  const callIds = snap.calls.map((call) => call.id);
  assert.ok(!callIds.includes(finishedId), "finished call is not hydrated");
  assert.ok(callIds.includes(liveId), "live call stays");
  assert.ok(callIds.includes("c_wrap"), "wrap-up call stays until disposition");
  const legIds = snap.legs.map((leg) => leg.id);
  assert.ok(!legIds.includes(finishedLegId), "finished call leg is not hydrated");
  assert.ok(liveLegId ? legIds.includes(liveLegId) : true, "live leg stays");
  assert.ok(legIds.includes("leg_orphan"), "live orphan leg stays");
});

test("step 4: moving a finished call to history replaces a pre-existing history row without keeping call or legs", async () => {
  const { records, finishedId, finishedLegId, liveId } = seedRecords();
  const existing = {
    id: finishedId,
    call: { id: finishedId, state: "ended", disposition: "Saved" },
    legs: [],
    finishedAt: NOW - 9_000,
    marker: "keep",
  };
  records[`history:${finishedId}`] = existing;
  const store = new MemoryStore({ records });
  const center = await openCenter({ store, plans: callPlans(), clock: () => NOW });
  await center.submit({ type: "call.tick", now: NOW });
  const after = center.read();
  assert.equal(after[`call:${finishedId}`], undefined);
  assert.equal(after[`leg:${finishedLegId}`], undefined);
  assert.deepEqual(after[`history:${finishedId}`], existing);
  assert.ok(after[`call:${liveId}`]);
});

test("step 4: moving a finished call with no history row creates one and removes the live records", async () => {
  const { records, finishedId, finishedLegId, liveId } = seedRecords();
  const store = new MemoryStore({ records });
  const center = await openCenter({ store, plans: callPlans(), clock: () => NOW });
  await center.submit({ type: "call.tick", now: NOW });
  const after = center.read();
  assert.equal(after[`call:${finishedId}`], undefined);
  assert.equal(after[`leg:${finishedLegId}`], undefined);
  const row = after[`history:${finishedId}`];
  assert.ok(row);
  assert.equal(row.id, finishedId);
  assert.equal(row.call.id, finishedId);
  assert.equal(row.finishedAt, NOW);
  assert.deepEqual(row.legs.map((leg) => leg.id), [finishedLegId]);
  assert.ok(after[`call:${liveId}`]);
});

test("step 4: history.written removes history row plus finished call and legs, leaving active calls alone", () => {
  const finishedCall = (id, part) => ({
    id,
    state: "ended",
    disposition: "Resolved",
    parts: [
      {
        id: `${id}_part`,
        ended_at: iso(NOW),
        outcome: part?.outcome ?? "Resolved",
      },
    ],
  });
  const state = {
    "call:c_done": finishedCall("c_done"),
    "leg:l_done": { id: "l_done", work_item_id: "c_done", state: "ended" },
    "history:c_done": { id: "c_done", finishedAt: 111, call: {}, legs: [] },
    "call:c_done2": finishedCall("c_done2"),
    "leg:l_done2": { id: "l_done2", work_item_id: "c_done2", state: "ended" },
    "history:c_done2": { id: "c_done2", finishedAt: 222, call: {}, legs: [] },
    "call:c_live": { id: "c_live", state: "bridged", disposition: null },
    "leg:l_live": { id: "l_live", work_item_id: "c_live", state: "bridged" },
    "call:c_other": finishedCall("c_other"),
    "history:c_other": { id: "c_other", finishedAt: 333, call: {}, legs: [] },
  };
  const plan = historyPlans()["history.written"];
  const result = plan(state, {
    written: [
      { id: "c_done", finishedAt: 111 },
      { id: "c_done2", finishedAt: 222 },
    ],
  });
  assert.equal(result.result.removed, 2);
  for (const key of [
    "history:c_done",
    "call:c_done",
    "leg:l_done",
    "history:c_done2",
    "call:c_done2",
    "leg:l_done2",
  ]) {
    assert.equal(result.changes[key], null, `${key} must be removed`);
  }
  for (const key of [
    "call:c_live",
    "leg:l_live",
    "call:c_other",
    "history:c_other",
  ]) {
    assert.equal(key in result.changes, false, `${key} must stay`);
  }
});

test("step 4: after Center removal the site copy still answers finished state from history", async () => {
  const { records, finishedId, finishedLegId, liveId } = seedRecords();
  const store = new MemoryStore({ records });
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...historyPlans() },
    clock: () => NOW,
  });
  await center.submit({ type: "call.tick", now: NOW });
  const moved = center.read();
  const pendingRow = moved[`history:${finishedId}`];
  assert.ok(pendingRow);
  const rows = new Map([[finishedId, JSON.parse(JSON.stringify(pendingRow))]]);
  const historyStore = {
    async read(ids) {
      return ids
        .map((id) => rows.get(id))
        .filter(Boolean)
        .map((entry) => JSON.parse(JSON.stringify(entry)));
    },
    async readAll() {
      return [...rows.values()].map((entry) => JSON.parse(JSON.stringify(entry)));
    },
  };
  await center.submit({
    type: "history.written",
    written: [{ id: finishedId, finishedAt: pendingRow.finishedAt }],
  });
  const finalRecords = center.read();
  assert.equal(finalRecords[`call:${finishedId}`], undefined);
  assert.equal(finalRecords[`leg:${finishedLegId}`], undefined);
  assert.equal(finalRecords[`history:${finishedId}`], undefined);
  assert.ok(finalRecords[`call:${liveId}`]);

  const copyRecords = center.records();
  const siteCenter = {
    get version() {
      return center.version;
    },
    read() {
      return copyRecords;
    },
    records() {
      return copyRecords;
    },
    submit() {
      throw new Error("read-only copy");
    },
    subscribe() {
      return () => {};
    },
  };
  const siteCtx = {
    center: siteCenter,
    historyStore,
    switches: () => ({}),
    clock: () => NOW,
  };
  const finished = await answerQuestion(siteCtx, "finishedState", {
    viewer: { role: "admin" },
  });
  assert.ok(finished.calls.some((call) => call.id === finishedId));
  assert.ok(finished.legs.some((leg) => leg.id === finishedLegId));

  const withHistory = await answerQuestion(siteCtx, "snapshotWithHistory", {
    viewer: { role: "admin" },
  });
  assert.ok(withHistory.calls.some((call) => call.id === finishedId));
  assert.ok(withHistory.calls.some((call) => call.id === liveId));

  const state = await answerQuestion(siteCtx, "state", {
    viewer: { role: "admin" },
    light: true,
  });
  assert.equal(state.version, center.version);
  assert.ok(state.snapshot.calls.some((call) => call.id === liveId));
});
