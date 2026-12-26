import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import {
  CALL_EVENT_TYPES,
  callPlans,
  seedCallRecords,
} from "../lib/center/calls.mjs";
import { DEFAULT_EXPIRY_MS, EXPIRY_MS } from "../lib/center/outbox.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import { QUEUES } from "../lib/seed-data.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };

async function openCallsCenter({ seed = SEED, clock } = {}) {
  const store = new MemoryStore({ records: seedCallRecords(seed) });
  let now = Date.now();
  const center = await openCenter({
    store,
    plans: callPlans(),
    clock: clock ?? (() => now),
  });
  return {
    center,
    store,
    now: clock ?? (() => now),
    advance(ms = 1000) {
      now += ms;
      return now;
    },
  };
}

function onlyCallId(records) {
  const keys = Object.keys(records).filter((key) => key.startsWith("call:"));
  assert.equal(keys.length, 1);
  return keys[0].slice("call:".length);
}

function commandRows(records) {
  return Object.keys(records)
    .filter((key) => key.startsWith("cmd:"))
    .map((key) => records[key]);
}

test("calls: seed records cover the engine groups and a read event saves nothing", async () => {
  const { center, store } = await openCallsCenter();
  const seeded = await store.load();
  assert.ok(seeded.records["agent:agt_maya"]);
  assert.ok(seeded.records["queue:q_intake"]);
  assert.ok(Array.isArray(seeded.records.dispositions));
  assert.equal(seeded.records.settings.autoRing, false);

  const read = await center.submit({ id: "read-1", type: "call.getAgent", agentId: "agt_maya" });
  assert.equal(read.result.id, "agt_maya");
  assert.equal(read.version, 0);
  assert.equal(center.version, 0);
  const after = await store.load();
  assert.equal(after.version, 0);
  assert.equal(after.records["dedupe:read-1"], undefined);
  assert.equal(CALL_EVENT_TYPES.includes("call.getAgent"), true);
});

test("calls: inbound answer saves dial command with engine params, expiry and stable ids", async () => {
  const { center, now } = await openCallsCenter();
  await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const callId = onlyCallId(center.read());
  const answered = await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  assert.deepEqual(answered.commandIds, ["cmd_1"]);

  const records = center.read();
  const row = records["cmd:cmd_1"];
  assert.equal(row.commandId, "cmd_1");
  assert.equal(row.kind, "command");
  assert.equal(row.command, "dial");
  assert.equal(row.callId, callId);
  assert.equal(row.atMostOnce, true);
  assert.equal(row.params.type, "dial");
  assert.equal(row.params.role, "agent");
  assert.equal(row.params.sessionId, callId);
  assert.equal(row.params.to, "+14155550101");
  assert.equal(row.expiresAt, now() + EXPIRY_MS.dial);
  assert.equal(records[`call:${callId}`].state, "agent_ringing");
  assert.equal(records["agent:agt_maya"].status, "Busy");

  const bridged = await center.submit({
    type: "call.onAgentAnswered",
    sessionId: callId,
    callControlId: "agent-cc-1",
  });
  assert.deepEqual(bridged.commandIds, ["cmd_2"]);
  const bridge = center.read()["cmd:cmd_2"];
  assert.equal(bridge.command, "bridge");
  assert.equal(bridge.atMostOnce, false);
  assert.equal(bridge.params.type, "bridge");
  assert.equal(bridge.params.agentCallControlId, "agent-cc-1");
  assert.equal(bridge.expiresAt, now() + DEFAULT_EXPIRY_MS);
});

test("calls: finished call leaves live state into a history row in the same turn", async () => {
  const { center, now } = await openCallsCenter();
  await center.submit({
    type: "call.enqueueInbound",
    input: { caller_number: "+12125550100", queue_id: "q_intake" },
  });
  const callId = onlyCallId(center.read());
  const at = now();
  const hung = await center.submit({ type: "call.hangup", callId });
  assert.equal(hung.version, 2);

  let records = center.read();
  assert.equal(records[`call:${callId}`], undefined);
  assert.equal(
    Object.keys(records).some((key) => key.startsWith("leg:")),
    false,
  );
  const history = records[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.id, callId);
  assert.equal(history.call.state, "ended");
  assert.equal(history.call.disposition, null);
  assert.equal(history.legs.length, 1);
  assert.equal(history.legs[0].state, "ended");
  assert.equal(history.finishedAt, at);

  // A connected call stays through wrap-up and leaves only after dispose.
  await center.submit({
    type: "call.enqueueInbound",
    input: { caller_number: "+12125550101", queue_id: "q_intake" },
  });
  records = center.read();
  const second = Object.keys(records)
    .filter((key) => key.startsWith("call:"))
    .map((key) => key.slice(5))
    .find((id) => id !== callId);
  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId: second });
  await center.submit({ type: "call.onAgentAnswered", sessionId: second, callControlId: "cc-2" });
  await center.submit({ type: "call.onBridged", sessionId: second });
  await center.submit({ type: "call.hangup", callId: second });
  records = center.read();
  assert.equal(records[`call:${second}`].state, "ended");
  assert.equal(records[`history:${second}`], undefined);
  assert.equal(records["agent:agt_maya"].status, "Busy");

  await center.submit({
    type: "call.dispose",
    callId: second,
    disposition: "Resolved",
    notes: "done",
  });
  records = center.read();
  assert.equal(records[`call:${second}`], undefined);
  assert.equal(records[`history:${second}`].call.disposition, "Resolved");
  assert.equal(records[`history:${second}`].legs.every((leg) => leg.state === "ended"), true);
  assert.equal(records["agent:agt_maya"].status, "Available");
});

test("calls: browser hold, unhold and mute save relay bodies and never a conference command", async () => {
  const { center, now } = await openCallsCenter({
    seed: { settings: { autoRing: true, softphone: true, mode: "demo" } },
  });
  await center.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
    now: Date.now(),
  });
  assert.equal(center.read()["presence:agt_maya"].ready, true);

  await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  let records = center.read();
  const callId = onlyCallId(records);
  assert.equal(records[`call:${callId}`].state, "agent_ringing");
  assert.equal(records[`call:${callId}`].staff_audio, "browser");
  const rows = commandRows(records);
  const warm = rows.find((row) => row.kind === "relay_warm");
  assert.ok(warm);
  assert.equal(warm.body.v, records[`call:${callId}`].relay_version);
  assert.equal(records.meta.relay[callId], warm.body.v);

  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  records = center.read();
  const rowsAfterAnswer = commandRows(records).sort((a, b) => a.seq - b.seq);
  const answerControl = rowsAfterAnswer
    .filter((row) => row.kind === "relay_control")
    .at(-1);
  assert.ok(answerControl);
  assert.deepEqual(answerControl.body.talk, ["agt_maya"]);
  assert.equal(answerControl.body.hold, false);
  assert.equal(answerControl.body.v, records[`call:${callId}`].relay_version);
  assert.equal(records.meta.relay[callId], answerControl.body.v);
  assert.equal(records["cmd:cmd_1"].phase, "superseded");
  const streamStart = rowsAfterAnswer.find(
    (row) => row.kind === "command" && row.command === "stream_start",
  );
  assert.ok(streamStart);
  assert.equal(streamStart.expiresAt, now() + EXPIRY_MS.stream_start);

  await center.submit({ type: "call.onStreamStarted", callId });
  assert.equal(center.read()[`call:${callId}`].state, "bridged");

  await center.submit({ type: "call.hold", callId });
  records = center.read();
  const held = commandRows(records).filter((row) => row.kind === "relay_control").at(-1);
  assert.equal(held.body.hold, true);
  assert.deepEqual(held.body.talk, []);
  assert.equal(
    commandRows(records).some((row) => row.command === "hold" || row.command === "unhold"),
    false,
  );
  // Browser Hold is confirmed in the same turn, so the hand-sent confirm below
  // is a harmless no-op (kept here to prove old callers still work).
  assert.equal(records[`call:${callId}`].state, "held");
  await center.submit({ type: "call.confirmControl", callId, control: "hold", ok: true });
  assert.equal(center.read()[`call:${callId}`].state, "held");

  await center.submit({ type: "call.unhold", callId });
  records = center.read();
  const resumed = commandRows(records).filter((row) => row.kind === "relay_control").at(-1);
  assert.equal(resumed.body.hold, false);
  assert.deepEqual(resumed.body.talk, ["agt_maya"]);
  assert.equal(records[`call:${callId}`].state, "bridged");
  await center.submit({ type: "call.confirmControl", callId, control: "unhold", ok: true });

  assert.equal(held.control, "hold");
  assert.equal(resumed.control, "unhold");

  // Count only still-pending rows: a no-op confirm no longer triggers the old
  // prune of the superseded warm row, which may happen on the mute save now.
  const beforeMute = commandRows(center.read()).filter((row) => row.phase === "due").length;
  await center.submit({ type: "call.mute", callId, muted: true });
  records = center.read();
  assert.equal(
    commandRows(records).filter((row) => row.phase === "due").length,
    beforeMute,
  );
  assert.equal(records[`call:${callId}`].muted, true);
  assert.equal(records[`call:${callId}`].muted_pending, null);
  assert.equal(records[`call:${callId}`].control_state.mute, "confirmed");
});

test("calls: inbound call.initiated composite answers, prompts once, and keeps caller speech across turns", async () => {
  const { center } = await openCallsCenter();
  const first = await center.submit({
    id: "evt-init-1",
    type: "call.inboundInitiated",
    callControlId: "cc-in-1",
    from: "+12125550100",
    to: "+12028675300",
  });
  let records = center.read();
  const callKey = Object.keys(records).find((key) => key.startsWith("call:"));
  const callId = callKey.slice("call:".length);
  assert.equal(first.result.sessionId, callId);
  const call = records[callKey];
  assert.equal(call.state, "ivr");
  assert.ok(!call.ivr_prompted);
  assert.equal(call.ivr_answered, true);
  const customerLeg = Object.values(records).find(
    (value) => value?.work_item_id === callId && value?.leg_role === "customer",
  );
  assert.equal(customerLeg.call_control_id, "cc-in-1");

  const rows = commandRows(records).sort((a, b) => a.seq - b.seq);
  assert.deepEqual(
    rows.map((row) => row.command),
    ["answer"],
  );
  assert.equal(rows[0].params.type, "answer");
  assert.equal(rows[0].params.callControlId, "cc-in-1");
  assert.equal(rows[0].params.sessionId, callId);

  // The menu starts only when Telnyx confirms call.answered.
  const answered = await center.submit({
    id: "evt-answered-1",
    type: "call.inboundAnswered",
    sessionId: callId,
    callControlId: "cc-in-1",
  });
  records = center.read();
  const prompted = records[callKey];
  assert.equal(prompted.ivr_prompted, true);
  assert.deepEqual(prompted.caller_speech, {
    state: "active",
    id: `${callId}:gather:0`,
    kind: "gather",
    seq: 1,
  });
  const allRows = commandRows(records).sort((a, b) => a.seq - b.seq);
  assert.deepEqual(
    allRows.map((row) => row.command),
    ["answer", "gather"],
  );
  assert.equal(allRows[1].params.type, "gather");
  assert.equal(allRows[1].params.callControlId, "cc-in-1");
  assert.equal(allRows[1].params.sessionId, callId);
  assert.equal(allRows[1].params.attempt, 0);
  assert.match(allRows[1].params.payload, /Press 1/);
  assert.ok(answered.commandIds.length >= 1);

  // A repeated call.initiated webhook writes nothing and saves no second prompt.
  const repeat = await center.submit({
    id: "evt-init-2",
    type: "call.inboundInitiated",
    callControlId: "cc-in-1",
    from: "+12125550100",
    to: "+12028675300",
  });
  assert.equal(repeat.result.duplicate, true);
  assert.equal(repeat.commandIds.length, 0);
  assert.equal(repeat.version, answered.version);
  assert.equal(commandRows(center.read()).length, 2);

  // Speech ended must stick across Center turns so the ring stream can start.
  const ended = await center.submit({
    id: "evt-speech-end",
    type: "call.noteCallerSpeechEnded",
    callId,
    speechId: `${callId}:gather:0`,
  });
  assert.equal(ended.result.changed, true);
  assert.equal(center.read()[`call:${callId}`].caller_speech.state, "none");
  await center.submit({ type: "call.setAgentStatus", agentId: "agt_luis", status: "Away" });
  assert.equal(center.read()[`call:${callId}`].caller_speech.state, "none");
});

test("calls: routing to a line opens one caller stream before the phone rings and speech end never starts a second", async () => {
  const { center, now } = await openCallsCenter({
    seed: { settings: { autoRing: true, softphone: true, mode: "demo" } },
  });
  const at = now();
  await center.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
    now: at,
  });
  await center.submit({
    id: "evt-b-init",
    type: "call.inboundInitiated",
    callControlId: "cc-b-1",
    from: "+12125550100",
    to: "+12028675300",
  });
  const callId = Object.keys(center.read()).find((key) => key.startsWith("call:")).slice(5);
  await center.submit({
    id: "evt-b-answered",
    type: "call.inboundAnswered",
    sessionId: callId,
    callControlId: "cc-b-1",
  });
  const gatherSpeech = center.read()[`call:${callId}`].caller_speech;
  assert.equal(gatherSpeech.state, "active");
  await center.submit({ type: "call.routeIvr", callId, digits: "1", options: { attempt: 0 } });
  let call = center.read()[`call:${callId}`];
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.stream_state, "starting");
  assert.equal(call.stream_line, true);
  assert.equal(call.caller_speech.state, "none");
  const streamRows = commandRows(center.read()).filter((row) => row.command === "stream_start");
  assert.equal(streamRows.length, 1);
  assert.equal(streamRows[0].params.callControlId, "cc-b-1");

  const ended = await center.submit({
    id: "evt-b-speak-end",
    type: "call.noteCallerSpeechEnded",
    callId,
    speechId: gatherSpeech.id,
  });
  call = center.read()[`call:${callId}`];
  assert.equal(call.stream_state, "starting");
  assert.equal(
    commandRows(center.read()).filter((row) => row.command === "stream_start").length,
    1,
    "speech end on a call with a live line stream never starts a second stream",
  );
  assert.ok(ended);
});

test("calls: callback events create and start the callback through saved records", async () => {
  const { center } = await openCallsCenter();
  const created = await center.submit({
    type: "callbacks:create",
    phone: "+12125550100",
    name: "Fictional Caller",
    reason: "Callback requested",
    lineId: "q_intake",
  });
  assert.equal(created.result.callback.status, "pending");
  const cbKey = Object.keys(center.read()).find((key) => key.startsWith("callback:"));
  assert.ok(cbKey);
  const callbackId = cbKey.slice("callback:".length);

  const started = await center.submit({
    type: "callbacks:claim",
    callbackId,
    agentId: "agt_maya",
  });
  assert.equal(started.commandIds.length, 1);
  const row = center.read()["cmd:cmd_1"];
  assert.equal(row.command, "dial");
  assert.equal(row.params.role, "agent");
  assert.equal(row.params.to, "+14155550101");
  const callId = Object.keys(center.read()).find((key) => key.startsWith("call:")).slice(5);
  assert.equal(center.read()[`call:${callId}`].callback_id, callbackId);
  assert.equal(center.read()[cbKey].status, "calling");
});

test("calls: callbacks:retry reopens and claims a failed row in one turn, refusal changes nothing", async () => {
  const stamp = new Date(Date.now() - 60000).toISOString();
  const failed = {
    id: "cb_failed_retry",
    phone: "+12125550144",
    name: "Fictional Failed",
    reason: "Callback requested",
    queue_id: "q_intake",
    skill: "intake",
    source: "staff",
    source_call_id: null,
    status: "failed",
    call_id: null,
    agent_id: null,
    disposition: null,
    last_error: "no_answer",
    waiting_since: stamp,
    order_since: null,
    next_try_at: null,
    attempts: 3,
    asked_count: 2,
    claimed_at: null,
    offered_agent_id: null,
    offer_expires_at: null,
    skipped_agent_ids: [],
    skipped_until: null,
    created_at: stamp,
    updated_at: stamp,
    started_at: stamp,
    ended_at: stamp,
  };
  const records = seedCallRecords(SEED);
  records[`callback:${failed.id}`] = failed;
  const store = new MemoryStore({ records });
  const now = Date.now();
  const center = await openCenter({ store, plans: callPlans(), clock: () => now });

  await assert.rejects(
    () =>
      center.submit({
        type: "callbacks:retry",
        callbackId: failed.id,
        agentId: "agt_owen",
      }),
    (error) => error.code === "CENTER_REFUSED" && error.status === 409,
  );
  assert.equal(center.version, 0);
  assert.equal(center.read()[`callback:${failed.id}`].status, "failed");
  assert.equal(center.read()[`callback:${failed.id}`].attempts, 3);

  const retried = await center.submit({
    type: "callbacks:retry",
    callbackId: failed.id,
    agentId: "agt_maya",
  });
  assert.equal(retried.version, 1);
  const callback = center.read()[`callback:${failed.id}`];
  assert.equal(callback.status, "calling");
  assert.equal(callback.agent_id, "agt_maya");
  assert.equal(callback.attempts, 1);
  assert.equal(center.read()["agent:agt_maya"].status, "Busy");
  assert.deepEqual(
    (retried.result.events ?? []).map((event) => event.type),
    ["callback_reopened", "callback_claimed"],
  );
  const dial = Object.entries(center.read()).find(([key]) => key.startsWith("cmd:"));
  assert.ok(dial);
  assert.equal(dial[1].command, "dial");
  assert.equal(dial[1].params.role, "agent");
  assert.equal(dial[1].params.to, "+14155550101");
  const callbackCall = Object.entries(center.read()).find(
    ([key, value]) => key.startsWith("call:") && value?.callback_id === failed.id,
  );
  assert.ok(callbackCall, "retry starts a callback call record");
});

test("calls: a turn with 30 live calls stays bounded and quick", async (t) => {
  const { center, advance } = await openCallsCenter();
  for (let index = 0; index < 30; index += 1) {
    advance(10);
    const result = await center.submit({
      type: "call.enqueueInbound",
      input: {
        caller_number: `+1212555${String(1000 + index)}`,
        destination_number: "+12028675300",
        queue_id: "q_intake",
      },
    });
    assert.equal(result.duplicate, false);
  }
  const records = center.read();
  assert.equal(Object.keys(records).filter((key) => key.startsWith("call:")).length, 30);
  assert.equal(Object.keys(records).filter((key) => key.startsWith("leg:")).length, 30);

  advance(1000);
  const started = performance.now();
  const result = await center.submit({
    type: "call.setAgentStatus",
    agentId: "agt_owen",
    status: "Away",
  });
  const elapsedMs = performance.now() - started;
  assert.equal(result.version, 31);
  assert.equal(center.read()["agent:agt_owen"].status, "Away");
  assert.equal(Object.keys(center.read()).filter((key) => key.startsWith("call:")).length, 30);

  const bytes = Buffer.byteLength(JSON.stringify(center.read()));
  t.diagnostic(`30 live calls: turn ${elapsedMs.toFixed(2)} ms, state ${bytes} bytes`);
  assert.ok(elapsedMs < 500, `turn with 30 live calls took ${elapsedMs} ms`);
  assert.ok(bytes < 400_000, `state with 30 live calls was ${bytes} bytes`);
});

test("calls: relay and webhook DTMF for the same digit within 1.2 s count once, a later press acts", async () => {
  const { center, advance } = await openCallsCenter({
    seed: { settings: { autoRing: false, softphone: true, mode: "demo" } },
  });
  const started = await center.submit({
    id: "dtmf-in-1",
    type: "call.inboundInitiated",
    callControlId: "cc-in-lines",
    from: "+12125550100",
    to: "+12028675300",
  });
  const callId = started.result.sessionId;
  await center.submit({
    id: "dtmf-route-1",
    type: "call.routeIvr",
    callId,
    digits: "1",
    options: { attempt: 0 },
  });
  let call = center.read()[`call:${callId}`];
  assert.equal(call.state, "queued");
  assert.equal(call.line_id, "q_intake");

  await center.submit({
    id: "dtmf-relay-1",
    type: "relay.event",
    callId,
    event: "dtmf",
    digit: "1",
  });
  call = center.read()[`call:${callId}`];
  const callbackKey = Object.keys(center.read()).find((key) => key.startsWith("callback:"));
  assert.ok(callbackKey, "first relay key 1 saves a callback");
  assert.equal(center.read()[callbackKey].asked_count, 1);
  assert.equal(call.disposition, "Callback requested");
  assert.deepEqual(call.last_caller_dtmf, {
    digit: "1",
    at: Date.parse(call.updated_at) || call.last_caller_dtmf.at,
    source: "relay",
  });
  const versionAfterRelay = center.version;

  // The same key arriving from the phone webhook right after the relay copy is
  // one press, not a duplicate request.
  const repeated = await center.submit({
    id: "dtmf-webhook-1",
    type: "call.dtmfReceived",
    callControlId: "cc-in-lines",
    digits: "1",
  });
  assert.equal(repeated.duplicate, false);
  assert.equal(repeated.commandIds.length, 0);
  call = center.read()[`call:${callId}`];
  assert.equal(center.read()[callbackKey].asked_count, 1);
  assert.equal(call.last_caller_dtmf.source, "relay");
  assert.equal(center.version, versionAfterRelay);

  advance(1201);
  await center.submit({
    id: "dtmf-webhook-2",
    type: "call.dtmfReceived",
    callControlId: "cc-in-lines",
    digits: "1",
  });
  call = center.read()[`call:${callId}`];
  assert.equal(call.last_caller_dtmf.source, "webhook");
  assert.equal(center.read()[callbackKey].asked_count, 2);
  assert.equal(call.close_after_clips, true);
  const sayRows = commandRows(center.read())
    .filter((row) => row.kind === "relay_control" && Array.isArray(row.body?.say))
    .sort((a, b) => a.seq - b.seq);
  assert.deepEqual(sayRows.at(-1).body.say, ["callback_already", "closing"]);
});

test("calls: two people pressing call back at once dial once and the other gets already taken", async () => {
  const { center } = await openCallsCenter();
  await center.submit({
    id: "two-cb-create",
    type: "callbacks:create",
    phone: "+12125550100",
    name: "Fictional Caller",
    reason: "Callback requested",
    lineId: "q_intake",
  });
  const callbackKey = Object.keys(center.read()).find((key) => key.startsWith("callback:"));
  const callbackId = callbackKey.slice("callback:".length);

  const settled = await Promise.allSettled([
    center.submit({ id: "two-cb-maya", type: "callbacks:claim", callbackId, agentId: "agt_maya" }),
    center.submit({ id: "two-cb-luis", type: "callbacks:claim", callbackId, agentId: "agt_luis" }),
  ]);
  const fulfilled = settled.filter((item) => item.status === "fulfilled");
  const rejected = settled.filter((item) => item.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.status, 409);
  assert.equal(rejected[0].reason.code, "CENTER_REFUSED");
  assert.equal(rejected[0].reason.message, "already calling");

  const records = center.read();
  const callback = records[callbackKey];
  assert.equal(callback.status, "calling");
  assert.equal(callback.attempts, 1);
  const winner = callback.agent_id;
  const loser = winner === "agt_maya" ? "agt_luis" : "agt_maya";
  assert.equal(records[`agent:${winner}`].status, "Busy");
  assert.equal(records[`agent:${loser}`].status, "Available");
  const calls = Object.values(records).filter((value) => value?.callback_id === callbackId);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].agent_id, winner);
  const dials = commandRows(records).filter((row) => row.command === "dial");
  assert.equal(dials.length, 1);
  assert.equal(dials[0].params.to, records[`agent:${winner}`].endpoint_value);
  assert.equal(dials[0].params.role, "agent");
});

test("calls: two staff pressing Answer on one offered browser call answer once and the other is refused", async () => {
  const seed = { settings: { autoRing: true, softphone: true, mode: "demo" } };
  const store = new MemoryStore({ records: seedCallRecords(seed) });
  const center = await openCenter({ store, plans: callPlans() });
  for (const agentId of ["agt_maya", "agt_luis"]) {
    await center.submit({
      type: "call.setBrowserPresence",
      agentId,
      patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
      now: Date.now(),
    });
  }
  await center.submit({
    id: "race-enqueue",
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const callId = onlyCallId(center.read());
  const offered = center.read()[`call:${callId}`];
  assert.equal(offered.state, "agent_ringing");
  const winner = offered.agent_id;
  const loser = winner === "agt_maya" ? "agt_luis" : "agt_maya";

  const settled = await Promise.allSettled([
    center.submit({ id: "race-answer-maya", type: "call.answerQueued", agentId: "agt_maya", callId }),
    center.submit({ id: "race-answer-luis", type: "call.answerQueued", agentId: "agt_luis", callId }),
  ]);
  const fulfilled = settled.filter((item) => item.status === "fulfilled");
  const rejected = settled.filter((item) => item.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.status, 409);

  const records = center.read();
  const call = records[`call:${callId}`];
  assert.equal(call.agent_id, winner);
  assert.equal(call.state, "agent_answered");
  assert.equal(records[`agent:${winner}`].status, "Busy");
  assert.equal(records[`agent:${loser}`].status, "Available");
  const streamStarts = commandRows(records).filter(
    (row) => row.command === "stream_start",
  );
  assert.equal(streamStarts.length, 1);
});

function loadDayRecords({ waiting = 200, staff = 30, nowMs = Date.now() } = {}) {
  const agents = Array.from({ length: staff }, (_, index) => ({
    id: `agt_load_${String(index + 1).padStart(2, "0")}`,
    display_name: `Staff ${index + 1}`,
    role_label: "Intake Coordinator",
    skills: [{ skill: "intake", proficiency: 5 }],
    status: "Available",
    signed_in: true,
    browser_present: true,
    endpoint_type: "browser",
    endpoint_value: null,
    pstn_endpoint: null,
    sip_endpoint: null,
  }));
  const settings = {
    autoRing: true,
    softphone: true,
    mode: "live",
    fromNumber: "+12028675300",
  };
  const probe = createCallEngine({ settings, agents, queues: QUEUES });
  for (let index = 0; index < waiting; index += 1) {
    probe.enqueueInbound({
      caller_number: `+1212555${String(1000 + index).padStart(4, "0")}`,
      destination_number: "+12028675300",
      queue_id: "q_intake",
      queue_entered_at: new Date(nowMs).toISOString(),
    });
  }
  const snap = probe.snapshot();
  const records = seedCallRecords({
    settings,
    agents,
    queues: QUEUES,
    calls: snap.calls,
    legs: snap.legs,
  });
  for (const agent of agents) {
    records[`presence:${agent.id}`] = {
      tab: "tab-1",
      ready: true,
      mic: "granted",
      epoch: "epoch-1",
      seq: 1,
      last_seen_ms: nowMs,
      updated_at: new Date(nowMs).toISOString(),
    };
  }
  return records;
}

class CountingStore {
  constructor(records) {
    this.inner = new MemoryStore({ records });
    this.loads = [];
    this.commits = [];
  }
  async load() {
    const loaded = await this.inner.load();
    this.loads.push(Object.keys(loaded.records).length);
    return loaded;
  }
  async commit(changed, options) {
    this.commits.push(Object.keys(changed).length);
    return this.inner.commit(changed, options);
  }
}

// Counts the stored record keys an Answer plan reads and the engine keys it
// reports as changed. Reads are the live state the engine is rebuilt from.
function countingAnswerPlans(counter) {
  return Object.fromEntries(
    Object.entries(callPlans()).map(([type, plan]) => [
      type,
      type === "call.answerQueued"
        ? (state, event, now) => {
            const read = new Set();
            const watched = new Proxy(state, {
              get(target, key, receiver) {
                if (typeof key === "string" && Object.hasOwn(target, key)) read.add(key);
                return Reflect.get(target, key, receiver);
              },
              has(target, key) {
                if (typeof key === "string" && Object.hasOwn(target, key)) read.add(key);
                return Reflect.has(target, key);
              },
            });
            const outcome = plan(watched, event, now);
            counter.reads = read.size;
            counter.planWrites = outcome.keys?.length ?? 0;
            return outcome;
          }
        : plan,
    ]),
  );
}

async function answerPressWork(waiting, nowMs) {
  const store = new CountingStore(loadDayRecords({ waiting, staff: 30, nowMs }));
  const counter = { reads: 0, planWrites: 0 };
  const center = await openCenter({
    store,
    plans: countingAnswerPlans(counter),
    clock: () => nowMs,
  });
  await center.submit({ id: `work-offer-${waiting}`, type: "call.tick", now: nowMs });
  const records = center.read();
  const ringing = Object.values(records).filter((value) => value?.state === "agent_ringing");
  assert.equal(ringing.length, Math.min(waiting, 30));
  assert.equal(
    Object.values(records).filter((value) => value?.state === "queued").length,
    Math.max(0, waiting - 30),
  );

  const presses = [];
  const times = [];
  for (let index = 0; index < 20; index += 1) {
    const target = ringing[index];
    const agentId = target.agent_id ?? target.offered_agent_id;
    const liveBefore = Object.keys(center.read()).length;
    const loadsBefore = store.loads.length;
    const commitsBefore = store.commits.length;
    const started = performance.now();
    const turn = await center.submit({
      id: `work-answer-${waiting}-${index}`,
      type: "call.answerQueued",
      agentId,
      callId: target.id,
    });
    times.push(performance.now() - started);
    presses.push({
      targetId: target.id,
      agentId,
      liveBefore,
      reads: counter.reads,
      planWrites: counter.planWrites,
      storeReads: store.loads.slice(loadsBefore).reduce((sum, n) => sum + n, 0),
      storeWrites: store.commits.slice(commitsBefore).reduce((sum, n) => sum + n, 0),
      commands: turn.commandIds.length,
    });
  }
  const after = center.read();
  for (const press of presses) {
    assert.equal(after[`call:${press.targetId}`].state, "agent_answered");
    assert.equal(after[`agent:${press.agentId}`].status, "Busy");
  }
  assert.equal(
    Object.values(after).filter((value) => value?.state === "agent_ringing").length,
    Math.min(waiting, 30) - 20,
  );
  const sorted = [...times].sort((a, b) => a - b);
  return {
    presses,
    medianMs: (sorted[9] + sorted[10]) / 2,
    maxMs: sorted[19],
  };
}

test("calls: an Answer press reads each live record once and writes the same records at 20 and 200 waiting callers", async (t) => {
  const nowMs = Date.now();
  const small = await answerPressWork(20, nowMs);
  const large = await answerPressWork(200, nowMs);

  for (const [label, run] of [
    ["20 waiting", small],
    ["200 waiting", large],
  ]) {
    for (const press of run.presses) {
      assert.equal(
        press.reads,
        press.liveBefore,
        `${label}: the press reads each live record once, no more`,
      );
      assert.equal(press.storeReads, 0, `${label}: reads come from memory, not the store`);
      assert.equal(press.planWrites, 3, `${label}: engine changed records`);
      assert.ok(
        press.storeWrites <= 10,
        `${label}: Answer press wrote ${press.storeWrites} records`,
      );
      assert.equal(press.commands, 2, `${label}: commands saved`);
    }
  }

  // Writes stay flat as the line fills. Reads grow only with the live records
  // themselves: each extra waiting caller adds its call and legs (at most 3
  // live records read per press), never a growing write set.
  const smallMaxWrites = Math.max(...small.presses.map((press) => press.storeWrites));
  const largeMaxWrites = Math.max(...large.presses.map((press) => press.storeWrites));
  assert.ok(
    largeMaxWrites <= smallMaxWrites,
    `writes grew from ${smallMaxWrites} at 20 waiting to ${largeMaxWrites} at 200`,
  );
  const extraLive = large.presses[0].liveBefore - small.presses[0].liveBefore;
  const extraReads = large.presses[0].reads - small.presses[0].reads;
  assert.equal(extraReads, extraLive, "the press reads exactly the live records");
  assert.ok(
    extraReads <= (200 - 20) * 3,
    `${extraReads} extra reads for ${200 - 20} extra waiting callers`,
  );

  // Printed information only: the Mac can be busy, so this is not a benchmark.
  // The limit is a very wide guard against runaway work.
  t.diagnostic(
    `20 waiting: Answer press middle ${small.medianMs.toFixed(2)} ms (max ${small.maxMs.toFixed(2)} ms), reads ${small.presses[0].reads}, writes ${small.presses[0].storeWrites}; 200 waiting: middle ${large.medianMs.toFixed(2)} ms (max ${large.maxMs.toFixed(2)} ms), reads ${large.presses[0].reads}, writes ${large.presses[0].storeWrites}`,
  );
  for (const [label, run] of [
    ["20 waiting", small],
    ["200 waiting", large],
  ]) {
    assert.ok(
      run.medianMs < 5000,
      `${label}: middle Answer press took ${run.medianMs.toFixed(2)} ms (runaway limit 5000 ms)`,
    );
  }
});

test("calls: a 200-caller day through the Center offers each caller once and serves everyone", async (t) => {
  const nowMs = Date.now();
  const store = new MemoryStore({ records: loadDayRecords({ nowMs }) });
  const center = await openCenter({ store, plans: callPlans(), clock: Date.now });
  await center.submit({ id: "day-serve-offer", type: "call.tick", now: nowMs });

  const offeredOnce = new Set();
  let sequence = 0;
  while (true) {
    const records = center.read();
    const liveCalls = Object.entries(records)
      .filter(([key]) => key.startsWith("call:"))
      .map(([, value]) => value);
    if (liveCalls.length === 0) break;
    const offered = liveCalls.filter((call) => call.state === "agent_ringing");
    const queued = liveCalls.filter((call) => call.state === "queued");
    assert.ok(offered.length <= 30, `${offered.length} offers exceeds 30 staff`);
    assert.ok(offered.length > 0, `nobody offered with ${liveCalls.length} live and ${queued.length} waiting`);
    const busyAgents = new Set();
    for (const call of liveCalls) {
      if (["agent_ringing", "agent_answered", "bridged", "held"].includes(call.state)) {
        const agentId = call.agent_id ?? call.offered_agent_id;
        assert.ok(agentId, "an offered or active call has a staff person");
        assert.equal(busyAgents.has(agentId), false, `agent ${agentId} holds two live calls`);
        busyAgents.add(agentId);
      }
    }
    const target = offered[0];
    assert.equal(offeredOnce.has(target.id), false, "a caller was not offered twice");
    offeredOnce.add(target.id);
    const agentId = target.agent_id ?? target.offered_agent_id;
    await center.submit({
      id: `day-serve-answer-${sequence}`,
      type: "call.answerQueued",
      agentId,
      callId: target.id,
    });
    await center.submit({
      id: `day-serve-stream-${sequence}`,
      type: "call.onStreamStarted",
      callId: target.id,
    });
    await center.submit({
      id: `day-serve-hangup-${sequence}`,
      type: "call.hangup",
      callId: target.id,
      options: { actor: "staff" },
    });
    await center.submit({
      id: `day-serve-dispose-${sequence}`,
      type: "call.dispose",
      callId: target.id,
      disposition: "Resolved",
    });
    sequence += 1;
  }
  const records = center.read();
  const history = Object.keys(records).filter((key) => key.startsWith("history:"));
  assert.equal(history.length, 200);
  assert.equal(offeredOnce.size, 200);
  assert.equal(Object.keys(records).filter((key) => key.startsWith("call:")).length, 0);
  assert.equal(Object.keys(records).filter((key) => key.startsWith("callback:")).length, 0);
  const agents = Object.values(records).filter((value) => value?.id?.startsWith("agt_load_"));
  assert.equal(agents.length, 30);
  for (const agent of agents) assert.equal(agent.status, "Available");
  t.diagnostic(`200-caller day: ${sequence} callers served, history ${history.length}, commands ${Object.keys(records).filter((key) => key.startsWith("cmd:")).length}`);
});
