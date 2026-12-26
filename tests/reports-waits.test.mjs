import test from "node:test";
import assert from "node:assert/strict";
import { reconcileCallWaits } from "../lib/history/waits.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { transferPlans } from "../lib/center/transfers.mjs";

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const NAMES = { q_intake: "General Support", q_triage: "Tier 2 Triage" };
const lineName = (id) => NAMES[id] ?? null;

function waiting(extra = {}) {
  return {
    id: "call_1",
    direction: "inbound",
    state: "queued",
    queue_id: "q_intake",
    queue_entered_at: iso(T0),
    created_at: iso(T0),
    connected_at: null,
    agent_id: null,
    callback_id: null,
    ...extra,
  };
}

test("waits: queued caller answered ends the wait when first live with the person", () => {
  const before = waiting();
  const after = {
    ...before,
    state: "bridged",
    agent_id: "agt_maya",
    connected_at: iso(T0 + 18000),
  };
  const next = reconcileCallWaits(before, after, T0 + 18000, lineName);
  assert.deepEqual(next.waits, [
    {
      line_id: "q_intake",
      line_name: "General Support",
      entered_at: iso(T0),
      ended_at: iso(T0 + 18000),
      how: "answered",
    },
  ]);
});

test("waits: ringing and a declined offer keep the same wait; automatic greeting does not answer", () => {
  const queued = waiting();
  const ringing = reconcileCallWaits(
    queued,
    { ...queued, state: "agent_ringing", agent_id: "agt_luis", offered_agent_id: "agt_luis" },
    T0 + 5000,
    lineName,
  );
  assert.deepEqual(ringing.waits, [
    {
      line_id: "q_intake",
      line_name: "General Support",
      entered_at: iso(T0),
      ended_at: null,
      how: null,
    },
  ]);
  const greeting = reconcileCallWaits(
    ringing,
    { ...ringing, state: "agent_answered", connected_at: iso(T0 + 9000) },
    T0 + 9000,
    lineName,
  );
  assert.equal(greeting, null, "agent prompt is not a person live with the caller");
  const answered = reconcileCallWaits(
    ringing,
    { ...ringing, state: "bridged", connected_at: iso(T0 + 15000) },
    T0 + 15000,
    lineName,
  );
  assert.equal(answered.waits.length, 1);
  assert.equal(answered.waits[0].how, "answered");
  assert.equal(answered.waits[0].ended_at, iso(T0 + 15000));
});

test("waits: moving to another line closes moved_on and starts a new wait", () => {
  const before = waiting();
  const movedAt = T0 + 600000;
  const moved = {
    ...before,
    queue_id: "q_triage",
    queue_entered_at: iso(movedAt),
    wait_entered_at: iso(movedAt),
  };
  const first = reconcileCallWaits(before, moved, movedAt, lineName);
  assert.deepEqual(first.waits, [
    {
      line_id: "q_intake",
      line_name: "General Support",
      entered_at: iso(T0),
      ended_at: iso(movedAt),
      how: "moved_on",
    },
    {
      line_id: "q_triage",
      line_name: "Tier 2 Triage",
      entered_at: iso(movedAt),
      ended_at: null,
      how: null,
    },
  ]);
  const answered = reconcileCallWaits(
    first,
    { ...first, state: "bridged", agent_id: "agt_priya", connected_at: iso(movedAt + 20000) },
    movedAt + 20000,
    lineName,
  );
  assert.equal(answered.waits.length, 2);
  assert.equal(answered.waits[1].how, "answered");
  assert.equal(answered.waits[1].ended_at, iso(movedAt + 20000));
});

test("waits: caller hangup while waiting is abandoned at call end", () => {
  const before = waiting();
  const after = { ...before, state: "ended", ended_at: iso(T0 + 40000) };
  const next = reconcileCallWaits(before, after, T0 + 40000, lineName);
  assert.deepEqual(next.waits, [
    {
      line_id: "q_intake",
      line_name: "General Support",
      entered_at: iso(T0),
      ended_at: iso(T0 + 40000),
      how: "abandoned",
    },
  ]);
});

test("waits: asking for a callback closes the wait as callback_asked", () => {
  const before = waiting();
  const after = {
    ...before,
    queue_id: null,
    callback_id: "cb_1",
    disposition: "Callback requested",
    updated_at: iso(T0 + 12000),
  };
  const next = reconcileCallWaits(before, after, T0 + 12000, lineName);
  assert.deepEqual(next.waits, [
    {
      line_id: "q_intake",
      line_name: "General Support",
      entered_at: iso(T0),
      ended_at: iso(T0 + 12000),
      how: "callback_asked",
    },
  ]);
  const ended = reconcileCallWaits(
    next,
    { ...next, state: "ended", ended_at: iso(T0 + 25000) },
    T0 + 25000,
    lineName,
  );
  assert.equal(ended, null, "the wait already closed when the callback was asked");
});

test("waits: a transferred caller sent back to a line starts a new wait", () => {
  const answeredWait = {
    line_id: "q_intake",
    line_name: "General Support",
    entered_at: iso(T0),
    ended_at: iso(T0 + 10000),
    how: "answered",
  };
  const before = waiting({
    state: "bridged",
    agent_id: "agt_maya",
    connected_at: iso(T0 + 10000),
    waits: [answeredWait],
  });
  const returnedAt = T0 + 300000;
  const returned = {
    ...before,
    state: "queued",
    agent_id: null,
    queue_id: "q_triage",
    line_id: "q_triage",
    wait_entered_at: iso(returnedAt),
  };
  const next = reconcileCallWaits(before, returned, returnedAt, lineName);
  assert.equal(next.waits.length, 2);
  assert.deepEqual(next.waits[0], answeredWait);
  assert.deepEqual(next.waits[1], {
    line_id: "q_triage",
    line_name: "Tier 2 Triage",
    entered_at: iso(returnedAt),
    ended_at: null,
    how: null,
  });
  const liveAt = returnedAt + 20000;
  const answered = reconcileCallWaits(
    returned,
    { ...returned, state: "bridged", agent_id: "agt_priya" },
    liveAt,
    lineName,
  );
  assert.equal(answered.waits.length, 2);
  assert.equal(answered.waits[1].how, "answered");
  assert.equal(answered.waits[1].ended_at, iso(liveAt), "old connected_at is not the new person live time");
});

test("waits: legacy calls without waits keep fallback; old waiting call gains its wait", () => {
  const legacyLive = waiting({ state: "bridged", connected_at: iso(T0 + 10000), agent_id: "agt_maya" });
  assert.equal(
    reconcileCallWaits(legacyLive, { ...legacyLive, state: "ended", ended_at: iso(T0 + 60000) }, T0 + 60000, lineName),
    null,
  );
  const legacyQueued = waiting();
  const answered = reconcileCallWaits(
    legacyQueued,
    { ...legacyQueued, state: "bridged", agent_id: "agt_maya", connected_at: iso(T0 + 5000) },
    T0 + 5000,
    lineName,
  );
  assert.equal(answered.waits.length, 1);
  assert.equal(answered.waits[0].how, "answered");
  assert.equal(answered.waits[0].ended_at, iso(T0 + 5000));
  const legacyOffered = waiting({ offered_agent_id: "agt_maya" });
  const captured = reconcileCallWaits(waiting(), legacyOffered, T0, lineName);
  assert.equal(captured.waits.length, 1);
  assert.equal(captured.waits[0].ended_at, null);
  const withWait = { ...legacyOffered, waits: captured.waits };
  assert.equal(
    reconcileCallWaits(withWait, { ...withWait, offered_agent_id: "agt_priya" }, T0 + 1, lineName),
    null,
  );
});

test("waits: malformed waits never throw", () => {
  const before = waiting({ waits: "broken" });
  const after = { ...before, state: "ended", ended_at: iso(T0 + 5000) };
  const next = reconcileCallWaits(before, after, T0 + 5000, lineName);
  assert.equal(next.waits[0].how, "abandoned");
  assert.doesNotThrow(() => reconcileCallWaits(null, { waits: [null, 3, "x"] }, T0, null));
  assert.doesNotThrow(() => reconcileCallWaits({ waits: [{ ended_at: null }] }, { state: "ended" }, NaN, lineName));
  const throwing = () => {
    throw new Error("line lookup failed");
  };
  const start = waiting();
  const live = { ...start, state: "bridged", agent_id: "agt_maya", connected_at: iso(T0 + 5000) };
  const closed = reconcileCallWaits(start, live, T0 + 5000, throwing);
  assert.equal(closed.waits[0].how, "answered");
  assert.equal(closed.waits[0].line_name, null);
});

async function openCallsCenter() {
  const records = seedCallRecords({ settings: { autoRing: false, softphone: false, mode: "demo" } });
  const store = new MemoryStore({ records });
  let clock = Date.now();
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...transferPlans() },
    clock: () => clock,
  });
  return {
    center,
    advance(ms) {
      clock += ms;
      return clock;
    },
  };
}

function onlyCallId(records) {
  const keys = Object.keys(records).filter((key) => key.startsWith("call:"));
  assert.equal(keys.length, 1);
  return keys[0].slice("call:".length);
}

test("waits: center saves waits inside the call record, no extra record or save", async () => {
  const { center } = await openCallsCenter();
  await center.submit({
    type: "call.enqueueInbound",
    input: { caller_number: "+12125550100", queue_id: "q_intake" },
  });
  const callId = onlyCallId(center.read());
  const live = center.read()[`call:${callId}`];
  assert.equal(live.waits.length, 1);
  assert.equal(live.waits[0].line_id, "q_intake");
  assert.equal(live.waits[0].line_name, "General Support");
  assert.equal(live.waits[0].ended_at, null);
  assert.equal(Object.keys(center.read()).some((key) => key.startsWith("wait")), false);

  await center.submit({
    type: "call.answerQueued",
    agentId: "agt_maya",
    callId,
  });
  await center.submit({
    type: "call.onAgentAnswered",
    sessionId: callId,
    callControlId: "agent-cc-wait-1",
  });
  await center.submit({ type: "call.onBridged", sessionId: callId });
  const bridged = center.read()[`call:${callId}`];
  assert.equal(bridged.waits.length, 1);
  assert.equal(bridged.waits[0].how, "answered");
  assert.equal(bridged.waits[0].ended_at, bridged.connected_at);

  await center.submit({ type: "call.hangup", callId });
  await center.submit({
    type: "call.dispose",
    callId,
    disposition: "Resolved",
    notes: "done",
  });
  const history = center.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.waits.length, 1);
  assert.equal(history.call.waits[0].how, "answered");
  assert.equal(history.call.waits[0].ended_at, bridged.connected_at);
});

test("waits: call ended in the same turn it moves to history keeps its final wait", async () => {
  const { center } = await openCallsCenter();
  await center.submit({
    type: "call.enqueueInbound",
    input: { caller_number: "+12125550101", queue_id: "q_triage" },
  });
  const callId = onlyCallId(center.read());
  await center.submit({ type: "call.hangup", callId });
  const records = center.read();
  assert.equal(records[`call:${callId}`], undefined);
  const history = records[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.waits.length, 1);
  assert.equal(history.call.waits[0].line_id, "q_triage");
  assert.equal(history.call.waits[0].line_name, "Tier 2 Triage");
  assert.equal(history.call.waits[0].how, "abandoned");
  assert.equal(history.call.waits[0].ended_at, history.call.ended_at);
});

test("waits: works with busy lines and transfers on or off", async () => {
  const saved = {
    transfers: process.env.CC_TRANSFERS,
    busy: process.env.CC_BUSY_LINES,
  };
  try {
    for (const transfers of ["0", "1"]) {
      for (const busy of ["0", "1"]) {
        process.env.CC_TRANSFERS = transfers;
        process.env.CC_BUSY_LINES = busy;
        const { center } = await openCallsCenter();
        const started = await center.submit({
          id: `wait-in-${transfers}-${busy}`,
          type: "call.inboundInitiated",
          callControlId: `cc-wait-${transfers}-${busy}`,
          from: "+12125550102",
          to: "+12028675300",
        });
        const callId = started.result.sessionId;
        await center.submit({
          id: `wait-route-${transfers}-${busy}`,
          type: "call.routeIvr",
          callId,
          digits: "1",
          options: { attempt: 0 },
        });
        const queued = center.read()[`call:${callId}`];
        assert.equal(queued.state, "queued", `busy ${busy} transfers ${transfers}`);
        assert.equal(queued.waits.length, 1);
        assert.equal(queued.waits[0].line_id, "q_intake");
        assert.equal(queued.waits[0].line_name, "General Support");
        await center.submit({ type: "call.hangup", callId });
        const history = center.read()[`history:${callId}`];
        assert.ok(history, `history for busy ${busy} transfers ${transfers}`);
        assert.equal(history.call.waits.length, 1);
        assert.equal(history.call.waits[0].how, "abandoned");
      }
    }
  } finally {
    if (saved.transfers === undefined) delete process.env.CC_TRANSFERS;
    else process.env.CC_TRANSFERS = saved.transfers;
    if (saved.busy === undefined) delete process.env.CC_BUSY_LINES;
    else process.env.CC_BUSY_LINES = saved.busy;
  }
});
