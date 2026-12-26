import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { supervisionPlans } from "../lib/center/supervision.mjs";
import { transferPlans, ownsRelayEvent, relayTransferEvent } from "../lib/center/transfers.mjs";
import { relayEventPlan } from "../lib/center/webhooks.mjs";

process.env.CC_SUPERVISION = "1";

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const CALL_ID = "call_jordan";
const MAYA = "agt_maya";
const LUIS = "agt_luis";

function baseRecords(now = T0) {
  const records = seedCallRecords({ settings: { softphone: true, autoRing: false, mode: "demo" } });
  records[`call:${CALL_ID}`] = {
    id: CALL_ID,
    state: "bridged",
    direction: "inbound",
    agent_id: MAYA,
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
  };
  for (const id of [MAYA, LUIS]) {
    records[`presence:${id}`] = {
      tab: "t1",
      ready: true,
      mic: "granted",
      last_seen_ms: now,
      updated_at: iso(now),
    };
  }
  return records;
}

async function openTransferCenter({ now = T0 } = {}) {
  const store = new MemoryStore({ records: baseRecords(now) });
  let clock = now;
  const center = await openCenter({
    store,
    plans: transferPlans(),
    clock: () => clock,
  });
  return {
    center,
    store,
    get now() { return clock; },
    setNow(value) { clock = value; return clock; },
  };
}

test("transfer.start and answer: saves transfer, owner part, Busy target and relay body", async () => {
  const { center, store } = await openTransferCenter();
  const started = await center.submit({
    id: "evt-start-1",
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
  });
  assert.equal(started.result.ok, true);
  assert.equal(started.result.callId, CALL_ID);
  assert.ok(started.result.events.some((e) => e.type === "transfer.started"));
  const records = center.read();
  const call = records[`call:${CALL_ID}`];
  assert.equal(call.state, "transferring");
  assert.equal(call.transfer.state, "offering");
  assert.equal(call.transfer.to, LUIS);
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].agent_id, MAYA);
  assert.equal(call.parts[0].role, "owner");
  assert.equal(records[`agent:${LUIS}`].status, "Busy");
  const bodies = Object.values(records).filter(
    (row) => row?.kind === "relay_control" && row.callId === CALL_ID,
  );
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].body.hold, true);
  assert.deepEqual(bodies[0].body.talk, []);
  assert.equal(Array.isArray(bodies[0].body.talk), true);
  assert.equal(typeof bodies[0].v, "number");
  assert.equal(records["dedupe:evt-start-1"] !== undefined, true);

  // duplicate id returns the saved result without saving again
  const duplicate = await center.submit({
    id: "evt-start-1",
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
  });
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.version, started.version);

  const transferId = call.transfer.id;
  const answered = await center.submit({
    id: "evt-answer-1",
    type: "transfer.answer",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
    socketConnected: true,
  });
  assert.equal(answered.result.ok, true);
  assert.ok(answered.result.events.some((e) => e.type === "owner_changed"));
  const after = center.read()[`call:${CALL_ID}`];
  assert.equal(after.agent_id, LUIS);
  assert.equal(after.state, "bridged");
  assert.equal(after.transfer.state, "accepting");
  const lastBody = Object.values(center.read())
    .filter((row) => row?.kind === "relay_control" && row.callId === CALL_ID)
    .sort((a, b) => a.seq - b.seq)
    .at(-1);
  assert.equal(lastBody.body.hold, false);
  assert.deepEqual(lastBody.body.talk, [LUIS]);
  const loaded = await store.load();
  assert.equal(loaded.version >= 2, true);
});

test("transfer.userLive hands off: closes sender part with preset and keeps sender on wrap-up", async () => {
  const { center } = await openTransferCenter();
  await center.submit({
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
  });
  const transferId = center.read()[`call:${CALL_ID}`].transfer.id;
  await center.submit({
    type: "transfer.answer",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
    socketConnected: true,
  });
  const live = await center.submit({
    id: "evt-live-1",
    type: "transfer.userLive",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
    v: 7,
  });
  assert.equal(live.result.ok, true);
  const call = center.read()[`call:${CALL_ID}`];
  assert.equal(call.agent_id, LUIS);
  assert.equal(call.transfer, null);
  assert.equal(call.parts.length, 2);
  assert.equal(call.parts[0].agent_id, MAYA);
  assert.equal(call.parts[0].end_reason, "handed_off");
  assert.equal(call.parts[0].preset, "Passed to Luis Ortega");
  assert.equal(call.parts[1].agent_id, LUIS);
  assert.equal(call.parts[1].role, "owner");
  assert.equal(call.parts[1].ended_at, null);
  assert.ok(live.result.events.some((e) => e.type === "transfer.handed_off"));
  assert.equal(center.read()[`agent:${MAYA}`].status, "Busy");
  assert.equal(center.read()[`agent:${LUIS}`].status, "Busy");
});

test("transfer refusal changes nothing and saves no dedupe row", async () => {
  const { center, store } = await openTransferCenter();
  const before = center.version;
  const refused = await center.submit({
    id: "evt-refuse-1",
    type: "transfer.start",
    callId: CALL_ID,
    agentId: LUIS,
    kind: "send_straight",
    target: { kind: "agent", id: MAYA, label: "Maya Chen" },
  });
  assert.deepEqual(refused.result, { ok: false, error: "not_owner" });
  assert.equal(center.version, before);
  const loaded = await store.load();
  assert.equal(loaded.records["dedupe:evt-refuse-1"], undefined);
  assert.equal(loaded.records[`call:${CALL_ID}`].transfer, null);
});

test("ownsRelayEvent is true only for transfer calls or multi-person calls", () => {
  assert.equal(ownsRelayEvent({}, { event: "user_live" }), false);
  assert.equal(ownsRelayEvent({ transfer: { id: "t1" } }, { event: "user_live" }), true);
  assert.equal(ownsRelayEvent({ joining: { agentId: LUIS } }, { event: "user_live" }), true);
  assert.equal(
    ownsRelayEvent(
      { parts: [{ agent_id: MAYA }, { agent_id: LUIS }] },
      { event: "confirm_timeout" },
    ),
    true,
  );
  assert.equal(
    ownsRelayEvent({ parts: [{ agent_id: MAYA }], transfer: null }, { event: "user_live" }),
    false,
  );
  assert.equal(
    ownsRelayEvent(
      { parts: [{ agent_id: MAYA }], transfer: null, gate_staff: [MAYA] },
      { event: "user_live" },
    ),
    true,
    "waiting for the sender to confirm live after going back",
  );
  assert.equal(
    ownsRelayEvent(
      {
        parts: [
          { agent_id: MAYA, role: "owner" },
          { agent_id: LUIS, role: "joined_out_loud" },
        ],
        transfer: null,
      },
      { event: "staff_connected", user: LUIS },
    ),
    false,
    "a joined supervisor is not a second owner on a simple call",
  );
});

function addLeg(records, callId, leg) {
  const id = leg.id ?? `leg_${leg.leg_role ?? "customer"}_${callId}`;
  records[`leg:${id}`] = {
    id,
    work_item_id: callId,
    leg_role: "customer",
    endpoint_type: "phone",
    endpoint_value: "+14155550181",
    state: "active",
    call_control_id: null,
    ...leg,
  };
  return id;
}

function relayRows(records, callId = CALL_ID) {
  return Object.values(records)
    .filter((row) => row?.kind === "relay_control" && row.callId === callId)
    .sort((a, b) => a.seq - b.seq);
}

function lastRelay(records, callId = CALL_ID) {
  return relayRows(records, callId).at(-1) ?? null;
}

function commandRows(records) {
  return Object.values(records)
    .filter((row) => row?.kind === "command")
    .sort((a, b) => a.seq - b.seq);
}

test("bring-in: joins, leaves with preset and Luis saves and is released", async () => {
  const { center } = await openTransferCenter();
  const started = await center.submit({
    id: "bi-start-1",
    type: "transfer.bringIn",
    callId: CALL_ID,
    agentId: MAYA,
    targetId: LUIS,
  });
  assert.equal(started.result.ok, true);
  let records = center.read();
  let call = records[`call:${CALL_ID}`];
  assert.equal(call.transfer.kind, "bring_in");
  assert.equal(call.transfer.state, "offering");
  assert.equal(call.transfer.to, LUIS);
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].ended_at, null);
  assert.equal(records[`agent:${LUIS}`].status, "Busy");
  assert.equal(relayRows(records).length, 0);
  const transferId = call.transfer.id;

  const answered = await center.submit({
    type: "transfer.answer",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
    socketConnected: true,
  });
  assert.equal(answered.result.ok, true);
  records = center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.transfer, null);
  assert.equal(call.joining.agentId, LUIS);
  assert.equal(lastRelay(records).body.hold, false);

  const joined = await center.submit({
    type: "transfer.userLive",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
  });
  assert.equal(joined.result.ok, true);
  records = center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.joining, null);
  assert.equal(call.parts.length, 2);
  assert.equal(call.parts[1].agent_id, LUIS);
  assert.equal(call.parts[1].role, "brought_in");
  assert.equal(call.agent_id, MAYA);

  const left = await center.submit({
    id: "bi-leave-1",
    type: "transfer.leave",
    callId: CALL_ID,
    agentId: LUIS,
  });
  assert.equal(left.result.ok, true);
  records = center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.parts[1].end_reason, "left");
  assert.equal(call.parts[1].preset, "Joined to help");
  assert.equal(call.parts[0].ended_at, null);
  assert.equal(call.agent_id, MAYA);
  const body = lastRelay(records);
  assert.deepEqual(body.body.talk, [MAYA]);
  assert.equal(body.body.hold, false);
  assert.deepEqual(body.body.bye, [{ user: LUIS, reason: "left" }]);
  assert.equal(call.pending_byes, undefined);

  const refused = await center.submit({
    type: "transfer.saveOutcome",
    callId: CALL_ID,
    agentId: MAYA,
    partId: call.parts[1].id,
    outcome: "Resolved",
  });
  assert.deepEqual(refused.result, { ok: false, error: "not_owner" });

  const saved = await center.submit({
    id: "bi-outcome-1",
    type: "transfer.saveOutcome",
    callId: CALL_ID,
    agentId: LUIS,
    partId: call.parts[1].id,
    outcome: "Resolved",
  });
  assert.equal(saved.result.ok, true);
  records = center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.parts[1].outcome, "Resolved");
  assert.equal(call.parts[1].recorded_at !== null, true);
  assert.equal(call.disposition, "Resolved");
  assert.equal(records[`agent:${LUIS}`].status, "Available");
  assert.ok(records[`call:${CALL_ID}`]);
});

test("talk first to Luis: send now, handover, both outcomes and one history line", async () => {
  {
    const seedRecords = baseRecords();
    addLeg(seedRecords, CALL_ID, { call_control_id: "cc-cust-1" });
    const st = new MemoryStore({ records: seedRecords });
    const c2 = await openCenter({ store: st, plans: transferPlans(), clock: () => T0 });
    const start = await c2.submit({
      id: "tf-start-1",
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "talk_first",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
    });
    assert.equal(start.result.ok, true);
    let records = c2.read();
    let call = records[`call:${CALL_ID}`];
    assert.equal(call.transfer.kind, "talk_first");
    assert.equal(call.transfer.state, "offering");
    assert.equal(records[`agent:${LUIS}`].status, "Busy");
    assert.equal(lastRelay(records).body.hold, true);
    const transferId = call.transfer.id;

    const answered = await c2.submit({
      type: "transfer.answer",
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
      socketConnected: true,
    });
    assert.equal(answered.result.ok, true);
    records = c2.read();
    call = records[`call:${CALL_ID}`];
    assert.equal(call.transfer.state, "consulting");
    assert.equal(call.state, "transferring");
    assert.equal(call.agent_id, MAYA);
    assert.deepEqual(lastRelay(records).body.consult, [MAYA, LUIS]);
    assert.equal(lastRelay(records).body.talk.length, 0);

    const sent = await c2.submit({
      id: "tf-send-1",
      type: "transfer.sendNow",
      callId: CALL_ID,
      agentId: MAYA,
      transferId,
    });
    assert.equal(sent.result.ok, true);
    records = c2.read();
    call = records[`call:${CALL_ID}`];
    assert.equal(call.agent_id, LUIS);
    assert.equal(call.state, "bridged");
    assert.equal(call.transfer.state, "consulting");
    assert.deepEqual(lastRelay(records).body.talk, [LUIS]);
    assert.equal(lastRelay(records).body.hold, false);
    assert.deepEqual(lastRelay(records).body.gate, [LUIS]);

    const live = await c2.submit({
      id: "tf-live-1",
      type: "transfer.userLive",
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
      v: 11,
    });
    assert.equal(live.result.ok, true);
    assert.ok(live.result.events.some((e) => e.type === "transfer.handed_off"));
    records = c2.read();
    call = records[`call:${CALL_ID}`];
    assert.equal(call.transfer, null);
    assert.equal(call.agent_id, LUIS);
    assert.equal(call.parts.length, 2);
    assert.equal(call.parts[0].end_reason, "handed_off");
    assert.equal(call.parts[0].preset, "Passed to Luis Ortega");
    assert.equal(call.parts[1].agent_id, LUIS);
    assert.equal(call.parts[1].ended_at, null);
    assert.equal(records[`agent:${MAYA}`].status, "Busy");
    assert.ok(records[`agent:${LUIS}`].status === "Busy");
    // closeBrowser queues a bye for the next body, nothing sent yet.
    assert.deepEqual(call.pending_byes, [{ user: MAYA, reason: "left" }]);
    const seqAfterLive = records.meta.outboxSeq;

    const mayaSaved = await c2.submit({
      id: "tf-out-maya-1",
      type: "transfer.saveOutcome",
      callId: CALL_ID,
      agentId: MAYA,
      partId: call.parts[0].id,
      outcome: "Resolved",
    });
    assert.equal(mayaSaved.result.ok, true);
    records = c2.read();
    call = records[`call:${CALL_ID}`];
    assert.equal(call.parts[0].outcome, "Resolved");
    assert.equal(call.disposition, "Resolved");
    assert.equal(records[`agent:${MAYA}`].status, "Available");
    assert.ok(records[`call:${CALL_ID}`]);
    assert.equal(records.meta.outboxSeq, seqAfterLive);

    const hung = await c2.submit({
      id: "tf-hang-1",
      type: "transfer.hangUp",
      callId: CALL_ID,
      agentId: LUIS,
    });
    assert.equal(hung.result.ok, true);
    records = c2.read();
    call = records[`call:${CALL_ID}`];
    assert.equal(call.state, "ended");
    assert.equal(call.transfer, null);
    const hangups = commandRows(records).filter((row) => row.command === "hangup");
    assert.equal(hangups.length, 1);
    assert.equal(hangups[0].params.callControlId, "cc-cust-1");
    assert.equal(hangups[0].params.role, "customer");
    const endBody = lastRelay(records);
    assert.equal(endBody.body.end, true);
    assert.deepEqual(
      endBody.body.bye.map((entry) => entry.user).sort(),
      [MAYA, LUIS].sort(),
    );
    assert.equal(call.pending_byes, undefined);
    assert.ok(records[`call:${CALL_ID}`]);
    assert.equal(records[`history:${CALL_ID}`], undefined);

    const luisSaved = await c2.submit({
      id: "tf-out-luis-1",
      type: "transfer.saveOutcome",
      callId: CALL_ID,
      agentId: LUIS,
      partId: call.parts[1].id,
      outcome: "Follow up",
    });
    assert.equal(luisSaved.result.ok, true);
    records = c2.read();
    assert.equal(records[`call:${CALL_ID}`], undefined);
    assert.equal(records[`leg:leg_customer_${CALL_ID}`], undefined);
    const historyKeys = Object.keys(records).filter(
      (key) => key.startsWith("history:") && records[key]?.call,
    );
    assert.deepEqual(historyKeys, [`history:${CALL_ID}`]);
    const history = records[`history:${CALL_ID}`];
    assert.equal(history.call.state, "ended");
    assert.equal(history.call.disposition, "Follow up");
    assert.equal(history.call.parts[0].outcome, "Resolved");
    assert.equal(history.call.parts[1].outcome, "Follow up");
    assert.ok(history.events.some((event) => event.type === "part.outcome_saved"));
    assert.ok(history.events.some((event) => event.type === "call.final_result_changed"));
    assert.equal(records[`agent:${LUIS}`].status, "Available");
    // Saved again later: stale, call already in history.
    const again = await c2.submit({
      id: "tf-out-luis-2",
      type: "transfer.saveOutcome",
      callId: CALL_ID,
      agentId: LUIS,
      partId: call.parts[1].id,
      outcome: "Changed",
    });
    assert.equal(again.result.ok, true);
    assert.equal(again.result.ignored, true);
    assert.equal(c2.read()[`history:${CALL_ID}`].call.parts[1].outcome, "Follow up");
  }
});

test("decline, cancel, expiry and go back leave the sender part open", async () => {
  {
    const { center } = await openTransferCenter();
    await center.submit({
      id: "dec-start",
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "send_straight",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
    });
    const transferId = center.read()[`call:${CALL_ID}`].transfer.id;
    const accepted = await center.submit({
      type: "transfer.answer",
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
      socketConnected: false,
    });
    assert.equal(accepted.result.ok, true);
    assert.equal(center.read()[`call:${CALL_ID}`].transfer.state, "accepting");
    assert.equal(center.read()[`call:${CALL_ID}`].agent_id, MAYA);
    const declined = await center.submit({
      id: "dec-1",
      type: "transfer.decline",
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
    });
    assert.equal(declined.result.ok, true);
    const records = center.read();
    const call = records[`call:${CALL_ID}`];
    assert.equal(call.transfer, null);
    assert.equal(call.state, "bridged");
    assert.equal(call.agent_id, MAYA);
    assert.equal(call.parts.length, 1);
    assert.equal(call.parts[0].ended_at, null);
    assert.equal(records[`agent:${LUIS}`].status, "Available");
    assert.ok(declined.result.events.some((e) => e.type === "transfer.ended" && e.reason === "declined"));
    const body = lastRelay(records);
    assert.deepEqual(body.body.talk, [MAYA]);
    assert.equal(body.body.hold, false);
    assert.deepEqual(body.body.gate, [MAYA]);
    assert.deepEqual(body.body.bye, [{ user: LUIS, reason: "left" }]);
    assert.equal(commandRows(records).some((row) => row.command === "speak"), false);
    assert.equal(
      Object.values(records).some((row) => row?.command === "wrap"),
      false,
    );
  }
  {
    const { center, setNow } = await openTransferCenter();
    await center.submit({
      id: "exp-start",
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "send_straight",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
    });
    setNow(T0 + 1000);
    const early = await center.submit({ id: "exp-early", type: "transfer.offerExpired", callId: CALL_ID });
    assert.equal(early.result.ok, false);
    assert.equal(center.read()[`call:${CALL_ID}`].transfer.state, "offering");
    setNow(T0 + 25000);
    const expired = await center.submit({ id: "exp-tick", type: "transfer.tick", callId: CALL_ID });
    assert.equal(expired.result.ok, true);
    assert.ok(expired.result.events.some((e) => e.type === "transfer.ended" && e.reason === "expired"));
    const records = center.read();
    const call = records[`call:${CALL_ID}`];
    assert.equal(call.transfer, null);
    assert.equal(call.agent_id, MAYA);
    assert.equal(records[`agent:${LUIS}`].status, "Available");
    assert.equal(call.parts.length, 1);
    assert.equal(call.parts[0].ended_at, null);
  }
  {
    const { center } = await openTransferCenter();
    await center.submit({
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "send_straight",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
    });
    const transferId = center.read()[`call:${CALL_ID}`].transfer.id;
    const cancelled = await center.submit({
      id: "cancel-1",
      type: "transfer.cancel",
      callId: CALL_ID,
      agentId: MAYA,
      transferId,
    });
    assert.equal(cancelled.result.ok, true);
    const records = center.read();
    const call = records[`call:${CALL_ID}`];
    assert.equal(call.transfer, null);
    assert.equal(call.state, "bridged");
    assert.equal(call.agent_id, MAYA);
    assert.equal(records[`agent:${LUIS}`].status, "Available");
    assert.ok(cancelled.result.events.some((e) => e.type === "transfer.ended" && e.reason === "cancelled"));
    assert.equal(lastRelay(records).body.hold, false);
    assert.equal(lastRelay(records).body.bye, undefined);
  }
  {
    const { center } = await openTransferCenter();
    await center.submit({
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "talk_first",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
    });
    const transferId = center.read()[`call:${CALL_ID}`].transfer.id;
    await center.submit({
      type: "transfer.answer",
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
      socketConnected: true,
    });
    const back = await center.submit({
      id: "goback-1",
      type: "transfer.goBack",
      callId: CALL_ID,
      agentId: MAYA,
      transferId,
    });
    assert.equal(back.result.ok, true);
    const records = center.read();
    const call = records[`call:${CALL_ID}`];
    assert.equal(call.transfer, null);
    assert.equal(call.state, "bridged");
    assert.equal(call.agent_id, MAYA);
    assert.equal(call.parts[0].ended_at, null);
    assert.ok(back.result.events.some((e) => e.type === "transfer.ended" && e.reason === "went_back"));
    const body = lastRelay(records);
    assert.deepEqual(body.body.talk, [MAYA]);
    assert.deepEqual(body.body.gate, [MAYA]);
    assert.deepEqual(body.body.bye, [{ user: LUIS, reason: "left" }]);
    assert.equal(records[`agent:${LUIS}`].status, "Available");
  }
});

test("target connected completes handover and confirm timeout returns the caller", async () => {
  const { center } = await openTransferCenter();
  await center.submit({
    id: "tc-start",
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
  });
  const transferId = center.read()[`call:${CALL_ID}`].transfer.id;
  await center.submit({
    type: "transfer.answer",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
    socketConnected: false,
  });
  const connected = await center.submit({
    id: "tc-1",
    type: "transfer.targetConnected",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
  });
  assert.equal(connected.result.ok, true);
  let records = center.read();
  let call = records[`call:${CALL_ID}`];
  assert.equal(call.agent_id, LUIS);
  assert.equal(call.state, "bridged");
  assert.equal(call.transfer.state, "accepting");
  assert.ok(connected.result.events.some((e) => e.type === "owner_changed" && e.pending === true));
  assert.deepEqual(lastRelay(records).body.talk, [LUIS]);

  const timeout = await center.submit({
    id: "tc-timeout",
    type: "transfer.confirmTimeout",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
    v: 9,
  });
  assert.equal(timeout.result.ok, true);
  records = center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.transfer, null);
  assert.equal(call.agent_id, MAYA);
  assert.equal(call.state, "bridged");
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].ended_at, null);
  const body = lastRelay(records);
  assert.deepEqual(body.body.talk, [MAYA]);
  assert.deepEqual(body.body.gate, [MAYA]);
  assert.deepEqual(body.body.bye, [{ user: LUIS, reason: "not_live" }]);
  assert.ok(
    timeout.result.notices.some((n) => n.to === LUIS && /back with the sender/.test(n.text)),
  );
});

test("outside number: dial command and leg record, answer and first sound, handover, caller end", async () => {
  const { center } = await openTransferCenter();
  const started = await center.submit({
    id: "out-start-1",
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "outside", id: "+14155550199", label: "Dr. Patel" },
  });
  assert.equal(started.result.ok, true);
  let records = center.read();
  let call = records[`call:${CALL_ID}`];
  const legId = call.transfer.outside_leg_id;
  assert.equal(legId, `leg_outside_${CALL_ID}_1`);
  const leg = records[`leg:${legId}`];
  assert.equal(leg.work_item_id, CALL_ID);
  assert.equal(leg.leg_role, "outside");
  assert.equal(leg.endpoint_type, "phone");
  assert.equal(leg.endpoint_value, "+14155550199");
  assert.equal(leg.state, "dialing");
  assert.equal(leg.call_control_id, null);
  const dial = commandRows(records).find((row) => row.command === "dial");
  assert.ok(dial);
  assert.deepEqual(dial.params, {
    type: "dial",
    sessionId: CALL_ID,
    role: "outside",
    to: "+14155550199",
    stream: "@outside",
    timeoutSecs: 30,
    timeLimitSecs: 14000,
    dialId: legId,
    clientState: { sessionId: CALL_ID, role: "outside", legId },
  });
  assert.equal(lastRelay(records).body.hold, true);

  const attached = await center.submit({
    id: "out-cc-1",
    type: "call.attachControlId",
    sessionId: CALL_ID,
    role: "outside",
    callControlId: "cc-out-1",
  });
  assert.equal(attached.result.ok, true);
  assert.equal(center.read()[`leg:${legId}`].call_control_id, "cc-out-1");
  assert.equal(commandRows(center.read()).some((row) => row.command === "hangup"), false);

  const connected = await center.submit({
    id: "out-connected",
    type: "transfer.outsideEvent",
    callId: CALL_ID,
    legId,
    event: "connected",
  });
  assert.equal(connected.result.ok, true);
  assert.equal(center.read()[`call:${CALL_ID}`].transfer.outside_connected, true);

  const answered = await center.submit({
    id: "out-answered",
    type: "transfer.outsideEvent",
    callId: CALL_ID,
    legId,
    event: "answered",
  });
  assert.equal(answered.result.ok, true);
  call = center.read()[`call:${CALL_ID}`];
  assert.equal(call.transfer.outside_answered, true);
  assert.ok(call.transfer.answered_at);

  const sound = await center.submit({
    id: "out-sound",
    type: "transfer.outsideEvent",
    callId: CALL_ID,
    legId,
    event: "first_sound",
  });
  assert.equal(sound.result.ok, true);
  records = center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.transfer.state, "outside_live");
  assert.equal(call.state, "transferred");
  assert.equal(call.agent_id, null);
  assert.deepEqual(lastRelay(records).body.talk, ["@outside"]);
  assert.equal(lastRelay(records).body.hold, false);

  const live = await center.submit({
    id: "out-live",
    type: "transfer.userLive",
    callId: CALL_ID,
    agentId: "@outside",
    transferId: call.transfer.id,
  });
  assert.equal(live.result.ok, true);
  records = center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.transfer.state, "outside_live");
  assert.ok(call.transfer.handed_off_at);
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].end_reason, "outside");
  assert.equal(call.parts[0].preset, "Passed to Dr. Patel");
  assert.equal(records[`agent:${MAYA}`].status, "Busy");
  assert.deepEqual(call.pending_byes, [{ user: MAYA, reason: "left" }]);

  const ended = await center.submit({
    id: "out-caller-end",
    type: "transfer.callerEnded",
    callId: CALL_ID,
  });
  assert.equal(ended.result.ok, true);
  records = center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.state, "ended");
  assert.equal(records[`leg:${legId}`].state, "ended");
  const hangups = commandRows(records).filter((row) => row.command === "hangup");
  assert.ok(hangups.some((row) => row.params.callControlId === "cc-out-1" && row.params.role === "outside"));
  const endBody = lastRelay(records);
  assert.equal(endBody.body.end, true);
  assert.deepEqual(endBody.body.bye, [{ user: MAYA, reason: "left" }]);
  assert.ok(records[`call:${CALL_ID}`], "stays live until Maya saves");

  const saved = await center.submit({
    id: "out-save-maya",
    type: "transfer.saveOutcome",
    callId: CALL_ID,
    agentId: MAYA,
    partId: call.parts[0].id,
    outcome: "Follow up",
  });
  assert.equal(saved.result.ok, true);
  records = center.read();
  assert.equal(records[`call:${CALL_ID}`], undefined);
  assert.equal(records[`history:${CALL_ID}`].call.disposition, "Follow up");
  assert.equal(records[`agent:${MAYA}`].status, "Available");
});

test("outside no sound, no answer and failed leg return the caller to the sender", async () => {
  {
    const { center, setNow } = await openTransferCenter();
    await center.submit({
      id: "ns-start",
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "send_straight",
      target: { kind: "outside", id: "+14155550199", label: "Dr. Patel" },
    });
    const legId = center.read()[`call:${CALL_ID}`].transfer.outside_leg_id;
    await center.submit({
      type: "transfer.outsideEvent",
      callId: CALL_ID,
      legId,
      event: "answered",
    });
    setNow(T0 + 8000);
    const ticked = await center.submit({ id: "ns-tick", type: "transfer.tick", callId: CALL_ID });
    assert.equal(ticked.result.ok, true);
    assert.ok(ticked.result.events.some((e) => e.type === "transfer.ended" && e.reason === "no_sound"));
    const records = center.read();
    const call = records[`call:${CALL_ID}`];
    assert.equal(call.transfer, null);
    assert.equal(call.agent_id, MAYA);
    assert.equal(call.state, "bridged");
    assert.equal(records[`leg:${legId}`].state, "ended");
    assert.equal(commandRows(records).some((row) => row.command === "hangup"), false);
    const body = lastRelay(records);
    assert.deepEqual(body.body.talk, [MAYA]);
    assert.deepEqual(body.body.gate, [MAYA]);
  }
  {
    const { center, setNow } = await openTransferCenter();
    await center.submit({
      id: "na-start",
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "send_straight",
      target: { kind: "outside", id: "+14155550199", label: "Dr. Patel" },
    });
    setNow(T0 + 45000);
    const ticked = await center.submit({ id: "na-tick", type: "transfer.tick", callId: CALL_ID });
    assert.equal(ticked.result.ok, true);
    assert.ok(ticked.result.events.some((e) => e.type === "transfer.ended" && e.reason === "no_answer"));
    const records = center.read();
    const call = records[`call:${CALL_ID}`];
    assert.equal(call.transfer, null);
    assert.equal(call.agent_id, MAYA);
    assert.equal(call.state, "bridged");
    assert.ok(ticked.result.notices.some((n) => n.to === MAYA && /did not answer/.test(n.text)));
  }
  {
    const { center } = await openTransferCenter();
    await center.submit({
      id: "fail-start",
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "talk_first",
      target: { kind: "outside", id: "+14155550199", label: "Dr. Patel" },
    });
    const legId = center.read()[`call:${CALL_ID}`].transfer.outside_leg_id;
    await center.submit({
      type: "call.attachControlId",
      sessionId: CALL_ID,
      role: "outside",
      callControlId: "cc-out-2",
    });
    const failed = await center.submit({
      id: "fail-1",
      type: "transfer.outsideEvent",
      callId: CALL_ID,
      legId,
      event: "failed",
    });
    assert.equal(failed.result.ok, true);
    const records = center.read();
    const call = records[`call:${CALL_ID}`];
    assert.equal(call.transfer, null);
    assert.equal(call.state, "held");
    assert.equal(call.agent_id, MAYA);
    const hangups = commandRows(records).filter((row) => row.command === "hangup");
    assert.equal(hangups.length, 1);
    assert.equal(hangups[0].params.callControlId, "cc-out-2");
    assert.ok(failed.result.events.some((e) => e.type === "transfer.ended" && e.reason === "failed"));
  }
});

test("hang up before the outside leg answers orders hang-up when its control id arrives", async () => {
  const { center } = await openTransferCenter();
  await center.submit({
    id: "late-start",
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "outside", id: "+14155550199", label: "Dr. Patel" },
  });
  const transferId = center.read()[`call:${CALL_ID}`].transfer.id;
  const legId = center.read()[`call:${CALL_ID}`].transfer.outside_leg_id;
  const cancelled = await center.submit({
    id: "late-cancel",
    type: "transfer.cancel",
    callId: CALL_ID,
    agentId: MAYA,
    transferId,
  });
  assert.equal(cancelled.result.ok, true);
  let records = center.read();
  assert.equal(records[`leg:${legId}`].state, "ended");
  assert.equal(commandRows(records).some((row) => row.command === "hangup"), false);

  const attached = await center.submit({
    id: "late-cc",
    type: "call.attachControlId",
    sessionId: CALL_ID,
    role: "outside",
    callControlId: "cc-late-1",
  });
  assert.equal(attached.result.ok, true);
  records = center.read();
  assert.equal(records[`leg:${legId}`].state, "ended");
  assert.equal(records[`leg:${legId}`].call_control_id, "cc-late-1");
  assert.equal(records[`leg:${legId}`].hangup_ordered, true);
  const hangups = commandRows(records).filter((row) => row.command === "hangup");
  assert.equal(hangups.length, 1);
  assert.equal(hangups[0].params.callControlId, "cc-late-1");
  assert.equal(hangups[0].params.role, "outside");

  const duplicate = await center.submit({
    id: "late-cc-2",
    type: "call.attachControlId",
    sessionId: CALL_ID,
    role: "outside",
    callControlId: "cc-late-1",
  });
  assert.equal(duplicate.result.ok, true);
  assert.equal(commandRows(center.read()).filter((row) => row.command === "hangup").length, 1);
});

test("line transfer offers immediately in the same turn and a refusal returns the caller", async () => {
  {
    const { center } = await openTransferCenter();
    const before = center.version;
    const started = await center.submit({
      id: "line-start-1",
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "send_straight",
      target: { kind: "line", id: "q_referral", label: "Billing" },
    });
    assert.equal(started.result.ok, true);
    const records = center.read();
    assert.equal(center.version, before + 1);
    const call = records[`call:${CALL_ID}`];
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.queue_id, "q_referral");
    assert.equal(call.agent_id, LUIS);
    assert.equal(call.offered_agent_id, LUIS);
    assert.equal(call.transfer, null);
    assert.ok((call.avoid_agent_ids ?? []).includes(MAYA));
    assert.equal(call.parts.length, 1);
    assert.equal(call.parts[0].end_reason, "line");
    assert.equal(call.parts[0].preset, "Passed to Billing");
    assert.ok(started.result.events.some((e) => e.type === "call.queued" && e.returned === false));
    assert.ok(started.result.events.some((e) => e.type === "entered_line" && e.lineId === "q_referral"));
    assert.equal(records[`agent:${MAYA}`].status, "Busy");
    assert.equal(records[`agent:${LUIS}`].status, "Busy");
    const body = lastRelay(records);
    assert.equal(body.body.hold, true);
    assert.deepEqual(body.body.bye, [{ user: MAYA, reason: "left" }]);
    assert.equal(call.pending_byes, undefined);

    const saved = await center.submit({
      id: "line-outcome-1",
      type: "transfer.saveOutcome",
      callId: CALL_ID,
      agentId: MAYA,
      partId: call.parts[0].id,
      outcome: "Resolved",
    });
    assert.equal(saved.result.ok, true);
    assert.equal(center.read()[`agent:${MAYA}`].status, "Available");
    const offered = center.read()[`call:${CALL_ID}`];
    assert.equal(offered.state, "agent_ringing");
    assert.equal(offered.agent_id, LUIS);
    assert.equal(offered.queue_id, "q_referral");
  }
  {
    const records = baseRecords();
    records["queue:q_triage"] = { ...records["queue:q_triage"], max_waiting: 0 };
    const store = new MemoryStore({ records });
    const center = await openCenter({
      store,
      plans: transferPlans(),
      clock: () => T0,
    });
    const started = await center.submit({
      id: "line-full-1",
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "send_straight",
      target: { kind: "line", id: "q_triage", label: "Tier 2 Triage" },
    });
    assert.equal(started.result.ok, true);
    const out = center.read();
    const call = out[`call:${CALL_ID}`];
    assert.equal(call.state, "bridged");
    assert.equal(call.queue_id, "q_intake");
    assert.equal(call.transfer, null);
    assert.equal(call.agent_id, MAYA);
    assert.equal(call.parts.length, 1);
    assert.equal(call.parts[0].ended_at, null);
    assert.ok(started.result.events.some((e) => e.type === "transfer.ended" && e.reason === "line_refused"));
    assert.ok(started.result.notices.some((n) => n.to === MAYA));
    const body = lastRelay(out);
    assert.deepEqual(body.body.talk, [MAYA]);
    assert.equal(body.body.hold, false);
  }
});

test("owner lost: take by Luis, return of Maya, second loss and first returner wins", async () => {
  {
    const { center } = await openTransferCenter();
    await center.submit({
      id: "take-start",
      type: "transfer.start",
      callId: CALL_ID,
      agentId: MAYA,
      kind: "talk_first",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
    });
    const transferId = center.read()[`call:${CALL_ID}`].transfer.id;
    await center.submit({
      type: "transfer.answer",
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
      socketConnected: true,
    });
    const lost = await center.submit({
      id: "take-lost",
      type: "transfer.participantLost",
      callId: CALL_ID,
      agentId: MAYA,
    });
    assert.equal(lost.result.ok, true);
    let out = center.read();
    let call = out[`call:${CALL_ID}`];
    assert.equal(call.agent_id, null);
    assert.equal(call.state, "transferring");
    assert.equal(call.transfer.state, "owner_lost");
    assert.ok(call.owner_lost_at);
    assert.equal(call.parts[0].end_reason, "dropped");
    assert.ok(lost.result.notices.some((n) => n.to === LUIS && /Take the caller/.test(n.text)));
    assert.equal(lastRelay(out).body.hold, true);

    const taken = await center.submit({
      id: "take-1",
      type: "transfer.take",
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
    });
    assert.equal(taken.result.ok, true);
    out = center.read();
    call = out[`call:${CALL_ID}`];
    assert.equal(call.transfer, null);
    assert.equal(call.agent_id, LUIS);
    assert.equal(call.state, "bridged");
    assert.equal(call.owner_lost_at, null);
    assert.equal(call.parts.length, 2);
    assert.equal(call.parts[1].agent_id, LUIS);
    assert.equal(call.parts[1].ended_at, null);
    assert.deepEqual(lastRelay(out).body.talk, [LUIS]);
    assert.deepEqual(lastRelay(out).body.gate, [LUIS]);
    assert.equal(call.parts[0].outcome, null);
  }
  {
    const { center } = await openTransferCenter();
    await center.submit({
      id: "bi2-start",
      type: "transfer.bringIn",
      callId: CALL_ID,
      agentId: MAYA,
      targetId: LUIS,
    });
    const transferId = center.read()[`call:${CALL_ID}`].transfer.id;
    await center.submit({
      type: "transfer.answer",
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
      socketConnected: true,
    });
    await center.submit({
      type: "transfer.userLive",
      callId: CALL_ID,
      agentId: LUIS,
      transferId,
    });
    const aLost = await center.submit({
      id: "bi2-a-lost",
      type: "transfer.participantLost",
      callId: CALL_ID,
      agentId: MAYA,
    });
    assert.equal(aLost.result.ok, true);
    let out = center.read();
    let call = out[`call:${CALL_ID}`];
    assert.equal(call.agent_id, LUIS);
    assert.equal(call.parts[0].end_reason, "dropped");
    assert.ok(aLost.result.notices.some((n) => n.to === LUIS && /own the call/.test(n.text)));
    assert.deepEqual(lastRelay(out).body.talk, [LUIS]);

    const aBack = await center.submit({
      id: "bi2-a-back",
      type: "transfer.participantBack",
      callId: CALL_ID,
      agentId: MAYA,
    });
    assert.equal(aBack.result.ok, true);
    assert.ok(aBack.result.notices.some((n) => n.to === MAYA && /Luis Ortega has the caller/.test(n.text)));

    const bLost = await center.submit({
      id: "bi2-b-lost",
      type: "transfer.participantLost",
      callId: CALL_ID,
      agentId: LUIS,
    });
    assert.equal(bLost.result.ok, true);
    out = center.read();
    call = out[`call:${CALL_ID}`];
    assert.equal(call.agent_id, null);
    assert.equal(call.state, "transferring");
    assert.equal(call.owner_lost_kind, "bring_in");
    assert.equal(call.parts.every((p) => p.ended_at !== null && p.end_reason === "dropped"), true);
    assert.equal(lastRelay(out).body.hold, true);
    assert.deepEqual(lastRelay(out).body.talk, []);

    const bBack = await center.submit({
      id: "bi2-b-back",
      type: "transfer.participantBack",
      callId: CALL_ID,
      agentId: LUIS,
    });
    assert.equal(bBack.result.ok, true);
    out = center.read();
    call = out[`call:${CALL_ID}`];
    assert.equal(call.agent_id, LUIS);
    assert.equal(call.state, "bridged");
    assert.equal(call.owner_lost_at, null);
    assert.equal(call.parts.at(-1).agent_id, LUIS);
    assert.equal(call.parts.at(-1).ended_at, null);
    assert.equal(call.bring_in_returners.winner, LUIS);
    assert.deepEqual(call.bring_in_returners.others, [MAYA]);
    assert.ok(bBack.result.events.some((e) => e.type === "bring_in.returned"));

    const lateMaya = await center.submit({
      id: "bi2-a-late",
      type: "transfer.participantBack",
      callId: CALL_ID,
      agentId: MAYA,
    });
    assert.equal(lateMaya.result.ok, true);
    assert.ok(lateMaya.result.notices.some((n) => n.to === MAYA && /has the caller/.test(n.text)));
    assert.equal(center.read()[`call:${CALL_ID}`].agent_id, LUIS);
  }
});

test("both bring-in staff gone for 45 seconds returns the caller to the line", async () => {
  const { center, setNow } = await openTransferCenter();
  await center.submit({
    id: "both-start",
    type: "transfer.bringIn",
    callId: CALL_ID,
    agentId: MAYA,
    targetId: LUIS,
  });
  const transferId = center.read()[`call:${CALL_ID}`].transfer.id;
  await center.submit({
    type: "transfer.answer",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
    socketConnected: true,
  });
  await center.submit({
    type: "transfer.userLive",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
  });
  await center.submit({ id: "both-a", type: "transfer.participantLost", callId: CALL_ID, agentId: MAYA });
  await center.submit({ id: "both-b", type: "transfer.participantLost", callId: CALL_ID, agentId: LUIS });
  let call = center.read()[`call:${CALL_ID}`];
  assert.equal(call.owner_lost_kind, "bring_in");
  assert.equal(call.agent_id, null);

  setNow(T0 + 45000);
  const ticked = await center.submit({ id: "both-tick", type: "transfer.tick", callId: CALL_ID });
  assert.equal(ticked.result.ok, true);
  const out = center.read();
  call = out[`call:${CALL_ID}`];
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_intake");
  assert.equal(call.agent_id, null);
  assert.equal(call.transfer, null);
  assert.equal(call.owner_lost_at, null);
  assert.equal(call.parts.every((p) => p.ended_at !== null), true);
  assert.ok(ticked.result.events.some((e) => e.type === "call.queued" && e.returned === true));
  assert.equal(lastRelay(out).body.hold, true);
});

test("reapOutside ends a long outside call and saves history once", async () => {
  const { center, setNow } = await openTransferCenter();
  await center.submit({
    id: "reap-start",
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "outside", id: "+14155550199", label: "Dr. Patel" },
  });
  let call = center.read()[`call:${CALL_ID}`];
  const transferId = call.transfer.id;
  const legId = call.transfer.outside_leg_id;
  await center.submit({
    type: "call.attachControlId",
    sessionId: CALL_ID,
    role: "outside",
    callControlId: "cc-out-3",
  });
  await center.submit({ type: "transfer.outsideEvent", callId: CALL_ID, legId, event: "answered" });
  await center.submit({ type: "transfer.outsideEvent", callId: CALL_ID, legId, event: "first_sound" });
  await center.submit({
    id: "reap-live",
    type: "transfer.userLive",
    callId: CALL_ID,
    agentId: "@outside",
    transferId,
  });
  call = center.read()[`call:${CALL_ID}`];
  assert.equal(call.state, "transferred");
  setNow(T0 + 14000 * 1000 + 120 * 1000);
  const ticked = await center.submit({ id: "reap-tick", type: "transfer.tick", callId: CALL_ID });
  assert.equal(ticked.result.ok, true);
  assert.ok(ticked.result.events.some((e) => e.type === "outside.reaped"));
  const out = center.read();
  call = out[`call:${CALL_ID}`];
  assert.equal(call.state, "ended");
  assert.equal(out[`leg:${legId}`].state, "ended");
  assert.ok(commandRows(out).some((row) => row.command === "hangup" && row.params.callControlId === "cc-out-3"));
  assert.equal(lastRelay(out).body.end, true);

  const saved = await center.submit({
    id: "reap-save",
    type: "transfer.saveOutcome",
    callId: CALL_ID,
    agentId: MAYA,
    partId: call.parts[0].id,
    outcome: "Resolved",
  });
  assert.equal(saved.result.ok, true);
  const records = center.read();
  assert.equal(records[`call:${CALL_ID}`], undefined);
  assert.equal(records[`history:${CALL_ID}`].call.disposition, "Resolved");
  assert.equal(
    Object.keys(records).filter((key) => key.startsWith("history:") && records[key]?.call).length,
    1,
  );
});

test("relay staff_connected maps to targetConnected only for the offered target", () => {
  const offered = {
    state: "transferring",
    transfer: {
      id: "tr_1",
      target: { kind: "agent", id: LUIS, label: "Luis" },
      state: "offering",
    },
  };
  assert.deepEqual(
    relayTransferEvent({ event: "staff_connected", user: LUIS, room: CALL_ID }, offered),
    { type: "transfer.targetConnected", agentId: LUIS, callId: CALL_ID },
  );
  assert.deepEqual(
    relayTransferEvent({ event: "staff_connected", user: MAYA, room: CALL_ID }, offered),
    { type: "transfer.participantBack", agentId: MAYA, callId: CALL_ID },
  );
  assert.deepEqual(
    relayTransferEvent(
      { event: "staff_connected", user: LUIS, room: CALL_ID },
      { state: "bridged", transfer: null },
    ),
    { type: "transfer.participantBack", agentId: LUIS, callId: CALL_ID },
  );
});

test("relay events reach the Center as one relay.event with the transfer fields", () => {
  assert.deepEqual(
    relayEventPlan({
      id: "relay-1",
      room: CALL_ID,
      event: "staff_connected",
      user: LUIS,
      at: T0,
    }),
    {
      type: "relay.event",
      callId: CALL_ID,
      room: CALL_ID,
      event: "staff_connected",
      user: LUIS,
      userId: LUIS,
      at: T0,
    },
  );
  const live = relayEventPlan({
    id: "relay-2",
    room: CALL_ID,
    event: "user_live",
    user: LUIS,
    transferId: "tr_1",
    v: 4,
  });
  assert.equal(live.type, "relay.event");
  assert.equal(live.user, LUIS);
  assert.equal(live.transferId, "tr_1");
  assert.equal(live.v, 4);
  const sayDone = relayEventPlan({
    id: "relay-3",
    room: CALL_ID,
    event: "say_done",
    say_id: "call-1:say:1",
    reason: "missing",
    clips: ["position_1", "callback_offer"],
    missing: ["callback_offer"],
  });
  assert.equal(sayDone.say_id, "call-1:say:1");
  assert.equal(sayDone.reason, "missing");
  assert.deepEqual(sayDone.clips, ["position_1", "callback_offer"]);
  assert.deepEqual(sayDone.missing, ["callback_offer"]);
  assert.equal(relayEventPlan({ event: "staff_connected", user: LUIS }), null);
});

test("call.hangup closes an open part left by a cancelled transfer and wrap-up reaches history", async () => {
  const records = baseRecords();
  addLeg(records, CALL_ID, { call_control_id: "cc-cust-cancel" });
  const center = await openCenter({
    store: new MemoryStore({ records }),
    plans: callPlans(),
    clock: () => T0,
  });
  await center.submit({
    id: "cancel-hangup-start",
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
  });
  const transferId = center.read()[`call:${CALL_ID}`].transfer.id;
  const cancelled = await center.submit({
    id: "cancel-hangup-cancel",
    type: "transfer.cancel",
    callId: CALL_ID,
    agentId: MAYA,
    transferId,
  });
  assert.equal(cancelled.result.ok, true);
  const openPart = center.read()[`call:${CALL_ID}`].parts[0];
  assert.equal(openPart.ended_at, null, "cancelled transfer left the owner part open");

  const hung = await center.submit({
    id: "cancel-hangup-hangup",
    type: "call.hangup",
    callId: CALL_ID,
    agentId: MAYA,
  });
  assert.equal(hung.result.ok, true);
  const call = center.read()[`call:${CALL_ID}`];
  assert.equal(call.state, "ended");
  assert.equal(call.parts.every((part) => part.ended_at != null && part.outcome == null), true);
  assert.equal(call.parts[0].end_reason, "call_ended");
  assert.ok(
    commandRows(center.read()).some(
      (row) => row.command === "hangup" && row.params.callControlId === "cc-cust-cancel",
    ),
  );

  const saved = await center.submit({
    id: "cancel-hangup-outcome",
    type: "transfer.saveOutcome",
    callId: CALL_ID,
    agentId: MAYA,
    partId: openPart.id,
    outcome: "Resolved",
  });
  assert.equal(saved.result.ok, true);
  const after = center.read();
  assert.equal(after[`call:${CALL_ID}`], undefined);
  assert.equal(after[`history:${CALL_ID}`].call.disposition, "Resolved");
  assert.equal(after[`history:${CALL_ID}`].call.state, "ended");
  assert.equal(after[`agent:${MAYA}`].status, "Available");
});

test("call.hangup on a supervised browser call closes the open part and waits for its outcome", async () => {
  const records = baseRecords();
  addLeg(records, CALL_ID, { call_control_id: "cc-cust-1" });
  records[`call:${CALL_ID}`].parts = [
    {
      id: "part_owner_1",
      seq: 1,
      agent_id: MAYA,
      name: "Maya Chen",
      role: "owner",
      started_at: iso(T0 - 5000),
      ended_at: null,
      end_reason: null,
      preset: null,
      outcome: null,
      recorded_at: null,
      became_owner_at: iso(T0 - 5000),
    },
  ];
  const store = new MemoryStore({ records });
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...supervisionPlans() },
    clock: () => T0,
  });
  const listened = await center.submit({
    type: "supervision.start",
    callId: CALL_ID,
    supervisorId: LUIS,
    actorId: LUIS,
  });
  assert.equal(listened.result.ok, true);
  const connected = await center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "staff_connected",
    user: LUIS,
    userId: LUIS,
    socket: 7,
    at: T0,
  });
  assert.equal(connected.result.ok, true);
  let call = center.read()[`call:${CALL_ID}`];
  assert.equal(call.supervision[0].mode, "listen");
  assert.equal(call.supervision[0].state, "active");
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].ended_at, null);

  const hung = await center.submit({
    id: "hang-supervised-1",
    type: "call.hangup",
    callId: CALL_ID,
    agentId: MAYA,
  });
  assert.equal(hung.result.ok, true);
  call = center.read()[`call:${CALL_ID}`];
  assert.equal(call.state, "ended");
  assert.equal(call.parts[0].ended_at != null, true);
  assert.equal(call.parts[0].end_reason, "call_ended");
  assert.equal(call.parts[0].outcome, null);
  assert.equal(call.disposition, "Not recorded");
  assert.equal(center.read()[`history:${CALL_ID}`], undefined, "waits for the wrap-up outcome");

  const saved = await center.submit({
    id: "hang-supervised-outcome-1",
    type: "transfer.saveOutcome",
    callId: CALL_ID,
    agentId: MAYA,
    partId: call.parts[0].id,
    outcome: "Resolved",
  });
  assert.equal(saved.result.ok, true);
  assert.equal(center.read()[`call:${CALL_ID}`], undefined);
  assert.equal(center.read()[`history:${CALL_ID}`].call.disposition, "Resolved");
});
