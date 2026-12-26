import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { commandKey } from "../lib/center/outbox.mjs";
import { handleVoiceWebhook, webhookPlans } from "../lib/center/webhooks.mjs";
import { encodeClientState } from "../lib/client-state.mjs";
import { recordingNoticeWaitMs } from "../lib/call-engine.mjs";
import { recordingSettingsPlan } from "../lib/center/recording.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };

async function openCenterWith(settings) {
  const records = seedCallRecords(SEED);
  if (settings) records["recording:settings"] = { ...settings };
  const store = new MemoryStore({ records });
  let now = 1_700_000_000_000;
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...webhookPlans() },
    clock: () => now,
  });
  return { center, store, advance(ms = 1000) { now += ms; return now; } };
}

function onlyCallId(records) {
  return Object.keys(records)
    .filter((key) => key.startsWith("call:"))
    .map((key) => key.slice(5))[0];
}

async function answerInbound(center) {
  await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
      call_control_id: "cc-caller",
    },
  });
  const callId = onlyCallId(center.read());
  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await center.submit({
    type: "call.onAgentAnswered",
    sessionId: callId,
    callControlId: "cc-agent",
  });
  const bridged = await center.submit({ type: "call.onBridged", sessionId: callId });
  return { callId, bridged };
}

test("turn end starts recording once on the caller leg and saves it with the turn", async () => {
  const { center } = await openCenterWith({
    recordCalls: true,
    noticeText: "",
    version: 1,
  });
  const { callId, bridged } = await answerInbound(center);
  assert.equal(bridged.commandIds.length, 1);
  const records = center.read();
  const call = records[`call:${callId}`];
  assert.equal(call.recording.status, "starting");
  assert.equal(call.recording.leg, "cc-caller");
  const row = records[commandKey(bridged.commandIds[0])];
  assert.equal(row.command, "record_start");
  assert.equal(row.params.leg, "cc-caller");
  assert.equal(row.params.format, "wav");
  assert.equal(row.params.channels, "dual");

  // Accepted start and hold are worked out by the same turn comparison only.
  await center.submit({
    type: "call.recordingResult",
    callId,
    command: "record_start",
    ok: true,
  });
  await center.submit({ type: "call.hold", callId });
  const confirmed = await center.submit({
    type: "call.confirmControl",
    callId,
    control: "hold",
    ok: true,
  });
  const held = center.read()[`call:${callId}`];
  assert.equal(held.recording.status, "on");
  assert.equal(held.recording.hold_paused, true);
  assert.equal(confirmed.commandIds.length, 1);
  assert.equal(center.read()[commandKey(confirmed.commandIds[0])].command, "record_pause");
});

test("recording off: an answer turn saves no recording and adds no command", async () => {
  const { center } = await openCenterWith(null);
  const { callId, bridged } = await answerInbound(center);
  const records = center.read();
  assert.equal(records[`call:${callId}`].recording, undefined);
  assert.equal(bridged.commandIds.length, 0);
  assert.equal(
    Object.values(records).some((row) => row?.command === "record_start"),
    false,
  );
});

test("webhook call.recording.error marks the call recording failed and leaves the call alone", async () => {
  const { center } = await openCenterWith({
    recordCalls: true,
    noticeText: "",
    version: 1,
  });
  const { callId } = await answerInbound(center);
  await center.submit({
    type: "call.recordingResult",
    callId,
    command: "record_start",
    ok: true,
  });
  const clientState = encodeClientState({ role: "recording", sessionId: callId });
  const event = {
    data: {
      id: "evt-recording-error-1",
      event_type: "call.recording.error",
      payload: {
        call_leg_id: "call-leg-1",
        call_session_id: "session-1",
        client_state: clientState,
        reason: "Internal server error",
      },
    },
  };
  const first = await handleVoiceWebhook(center, event);
  assert.equal(first.ok, true);
  const records = center.read();
  assert.equal(records[`call:${callId}`].recording.status, "failed");
  assert.equal(records[`call:${callId}`].state, "bridged");
  const again = await handleVoiceWebhook(center, event);
  assert.equal(again.duplicate, true);
  const unknown = await handleVoiceWebhook(center, {
    data: {
      id: "evt-recording-error-2",
      event_type: "call.recording.error",
      payload: { client_state: encodeClientState({ role: "recording", sessionId: "nope" }) },
    },
  });
  assert.equal(unknown.ok, true);
  assert.equal(unknown.ignored, true);
});

test("caller notice plays before any offer, then the answered call records", async () => {
  const noticeText = "This call may be recorded.";
  const { center } = await openCenterWith({
    recordCalls: true,
    noticeText,
    version: 1,
  });
  const enqueued = await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
      call_control_id: "cc-caller",
    },
  });
  const records = center.read();
  const rows = enqueued.commandIds.map((id) => records[commandKey(id)]);
  const speaks = rows.filter((row) => row.command === "speak");
  assert.equal(speaks.length, 1);
  assert.equal(speaks[0].params.callControlId, "cc-caller");
  assert.equal(speaks[0].params.payload, noticeText);
  assert.equal(speaks[0].params.clientState.notice, "recording");
  const call = records[`call:${onlyCallId(records)}`];
  assert.equal(call.recording_notice_state, "playing");
  assert.equal(call.recording_notice_at, new Date(1_700_000_000_000).toISOString());
  assert.equal(call.recording_notice_wait_ms, recordingNoticeWaitMs(noticeText));
  assert.ok(call.recording_notice_pending?.until);
  assert.equal(call.offered_agent_id ?? null, null);
  assert.equal(call.agent_id ?? null, null);

  const callId = call.id;
  const speechId = speaks[0].params.speechId;
  const ended = await center.submit({ type: "call.speakEnded", callId, speechId });
  const afterNotice = center.read()[`call:${callId}`];
  assert.equal(afterNotice.recording_notice_state, "done");
  assert.equal(afterNotice.recording_notice_pending, null);
  assert.ok(afterNotice.offered_agent_id);
  // No recording command until Answer.
  assert.equal(
    ended.commandIds.map((id) => center.read()[commandKey(id)]).some((row) => row.command === "record_start"),
    false,
  );

  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await center.submit({ type: "call.onAgentAnswered", sessionId: callId, callControlId: "cc-agent" });
  const bridged = await center.submit({ type: "call.onBridged", sessionId: callId });
  const answered = center.read()[`call:${callId}`];
  assert.equal(answered.recording.status, "starting");
  assert.equal(answered.recording.leg, "cc-caller");
  assert.equal(
    bridged.commandIds.map((id) => center.read()[commandKey(id)]).some((row) => row.command === "record_start"),
    true,
  );
});

test("caller notice wait follows wording length, fails open, and skips recording", async () => {
  assert.equal(recordingNoticeWaitMs("x".repeat(900)), 40000);
  const noticeText = "This call may be recorded.";
  const { center, advance } = await openCenterWith({
    recordCalls: true,
    noticeText,
    version: 1,
  });
  const enqueued = await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
      call_control_id: "cc-caller",
    },
  });
  const callId = onlyCallId(center.read());
  const wait = recordingNoticeWaitMs(noticeText);
  const earlyAt = advance(wait - 1);
  await center.submit({ type: "call.tick", now: earlyAt });
  assert.equal(center.read()[`call:${callId}`].recording_notice_state, "playing");

  const lateAt = earlyAt + 1;
  const expired = await center.submit({ type: "call.tick", now: lateAt });
  const afterExpire = center.read()[`call:${callId}`];
  assert.equal(afterExpire.recording_notice_state, "failed");
  assert.equal(afterExpire.recording_notice_pending ?? null, null);
  assert.ok(afterExpire.offered_agent_id);
  assert.ok(enqueued.commandIds.length >= 1);
  assert.ok(expired.result?.ok);

  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await center.submit({ type: "call.onAgentAnswered", sessionId: callId, callControlId: "cc-agent" });
  const bridged = await center.submit({ type: "call.onBridged", sessionId: callId });
  const answered = center.read()[`call:${callId}`];
  assert.equal(answered.recording, undefined);
  assert.equal(
    bridged.commandIds.map((id) => center.read()[commandKey(id)]).some((row) => row.command === "record_start"),
    false,
  );
});

test("caller notice is off when empty or when recording is off", async () => {
  const empty = await openCenterWith({ recordCalls: true, noticeText: "   ", version: 1 });
  const enqueuedEmpty = await empty.center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
      call_control_id: "cc-caller",
    },
  });
  assert.equal(
    enqueuedEmpty.commandIds.map((id) => empty.center.read()[commandKey(id)]).some((row) => row.command === "speak"),
    false,
  );
  const emptyCallId = onlyCallId(empty.center.read());
  assert.equal(empty.center.read()[`call:${emptyCallId}`].recording_notice_state, undefined);
  await empty.center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId: emptyCallId });
  await empty.center.submit({
    type: "call.onAgentAnswered",
    sessionId: emptyCallId,
    callControlId: "cc-agent",
  });
  const bridged = await empty.center.submit({ type: "call.onBridged", sessionId: emptyCallId });
  assert.equal(empty.center.read()[`call:${emptyCallId}`].recording.status, "starting");
  assert.equal(
    bridged.commandIds.map((id) => empty.center.read()[commandKey(id)]).some((row) => row.command === "record_start"),
    true,
  );

  const off = await openCenterWith({
    recordCalls: false,
    noticeText: "This call may be recorded.",
    version: 1,
  });
  const enqueuedOff = await off.center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
      call_control_id: "cc-caller",
    },
  });
  assert.equal(
    enqueuedOff.commandIds.map((id) => off.center.read()[commandKey(id)]).some((row) => row.command === "speak"),
    false,
  );
  const offCallId = onlyCallId(off.center.read());
  assert.equal(off.center.read()[`call:${offCallId}`].recording_notice_state, undefined);
});

test("recording.pause/resume: own call only and saved as a staff pause reason", async () => {
  const { center } = await openCenterWith({
    recordCalls: true,
    noticeText: "",
    version: 1,
  });
  const { callId } = await answerInbound(center);
  await center.submit({
    type: "call.recordingResult",
    callId,
    command: "record_start",
    ok: true,
  });
  const refused = await center.submit({
    type: "recording.pause",
    callId,
    actorId: "agt_luis",
    role: "agent",
  });
  assert.equal(refused.result.ok, false);
  assert.equal(refused.result.error, "not_owner");
  assert.equal(center.read()[`call:${callId}`].recording.staff_paused, false);
  assert.equal(refused.commandIds.length, 0);

  const paused = await center.submit({
    type: "recording.pause",
    callId,
    actorId: "agt_maya",
    role: "agent",
  });
  assert.equal(paused.result.ok, true);
  assert.equal(center.read()[`call:${callId}`].recording.staff_paused, true);
  assert.equal(paused.commandIds.length, 1);
  assert.equal(center.read()[commandKey(paused.commandIds[0])].command, "record_pause");
  await center.submit({
    type: "call.recordingResult",
    callId,
    command: "record_pause",
    ok: true,
  });
  assert.equal(center.read()[`call:${callId}`].recording.status, "paused");

  const resumed = await center.submit({
    type: "recording.resume",
    callId,
    actorId: "agt_maya",
    role: "agent",
  });
  assert.equal(resumed.result.ok, true);
  assert.equal(center.read()[`call:${callId}`].recording.staff_paused, false);
  assert.equal(resumed.commandIds.length, 1);
  assert.equal(center.read()[commandKey(resumed.commandIds[0])].command, "record_resume");
});


test("recording settings record changes only on a real change and a switch-on never records the current call", async () => {
  const first = recordingSettingsPlan({}, { recordCalls: true, noticeText: "Recorded." });
  assert.equal(first.changes["recording:settings"].version, 1);
  assert.equal(first.result.changed, true);
  const same = recordingSettingsPlan(first.changes, { recordCalls: true, noticeText: "Recorded." });
  assert.equal(same.changes["recording:settings"].version, 1);
  assert.equal(same.result.changed, false);
  const changed = recordingSettingsPlan(same.changes, { recordCalls: false, noticeText: "" });
  assert.equal(changed.changes["recording:settings"].version, 2);
  assert.equal(changed.result.changed, true);

  const { center } = await openCenterWith(null);
  const { callId, bridged } = await answerInbound(center);
  assert.equal(bridged.commandIds.length, 0);
  assert.equal(center.read()[`call:${callId}`].recording, undefined);
  await center.submit({
    type: "recording.settings",
    recordCalls: true,
    noticeText: "",
  });
  assert.equal(center.read()["recording:settings"].recordCalls, true);
  await center.submit({ type: "call.hold", callId });
  await center.submit({
    type: "call.confirmControl",
    callId,
    control: "hold",
    ok: true,
  });
  assert.equal(center.read()[`call:${callId}`].recording, undefined);
  assert.equal(
    Object.values(center.read()).some((row) => row?.command === "record_start"),
    false,
  );
});
