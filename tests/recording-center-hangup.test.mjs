import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.TELNYX_API_KEY;

const { MemoryStore } = await import("../lib/center/store.mjs");
const { openCenter } = await import("../lib/center/center.mjs");
const { callPlans, seedCallRecords } = await import("../lib/center/calls.mjs");
const { webhookPlans, handleVoiceWebhook } = await import("../lib/center/webhooks.mjs");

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
  await center.submit({ type: "call.onBridged", sessionId: callId });
  await center.submit({
    type: "call.recordingResult",
    callId,
    command: "record_start",
    ok: true,
  });
  assert.equal(center.read()[`call:${callId}`].recording.status, "on");
  return callId;
}

function recordCommands(center) {
  return Object.values(center.read())
    .filter((row) => row && row.kind === "command" && String(row.command).startsWith("record_"))
    .map((row) => row.command);
}

test("caller hangup closes the caller leg and recording leaves on without record_stop", async () => {
  const { center } = await openCenterWith({ recordCalls: true, noticeText: "", version: 1 });
  const callId = await answerInbound(center);

  await center.submit({
    type: "call.hangupReceived",
    callControlId: "cc-caller",
    hangupCause: "normal_clearing",
  });
  const call = center.read()[`call:${callId}`];
  assert.equal(call.state, "ended");
  assert.notEqual(call.recording.status, "on");
  assert.equal(call.recording.status, "ended");
  // Telnyx ends recording with the caller leg; a stop command is only for a
  // leg that may still be open.
  assert.deepEqual(recordCommands(center), ["record_start"]);
});

test("signed call.hangup webhook for the caller also leaves recording on", async () => {
  const { center } = await openCenterWith({ recordCalls: true, noticeText: "", version: 1 });
  const callId = await answerInbound(center);
  const event = {
    data: {
      id: "evt-rec-hangup-1",
      event_type: "call.hangup",
      payload: {
        call_control_id: "cc-caller",
        hangup_cause: "normal_clearing",
        call_leg_id: "leg-rec-1",
        call_session_id: "sess-rec-1",
      },
    },
  };
  await handleVoiceWebhook(center, event);
  const call = center.read()[`call:${callId}`];
  assert.equal(call.state, "ended");
  assert.equal(call.recording.status, "ended");
  assert.deepEqual(recordCommands(center), ["record_start"]);
});
