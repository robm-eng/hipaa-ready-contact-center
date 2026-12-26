import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import {
  handleSoftphoneRelayEvent,
  handleVoiceWebhook,
  webhookPlans,
} from "../lib/center/webhooks.mjs";
import { unsentCommands } from "../lib/center/outbox.mjs";
import { encodeClientState } from "../lib/client-state.mjs";
import { signRelayRequest } from "../lib/softphone.mjs";
import { logger } from "../lib/logger.mjs";

const RELAY_SECRET = "center-webhook-test-secret";
const ENV_KEYS = ["SOFTPHONE_RELAY_URL", "SOFTPHONE_RELAY_SECRET", "SOFTPHONE"];

function voiceEvent(id, eventType, payload) {
  return { data: { id, event_type: eventType, payload } };
}

async function startCenter(options = {}) {
  const settings = {
    autoRing: options.autoRing ?? true,
    softphone: options.softphone ?? false,
    mode: "live",
    connectionId: "conn_center_webhook",
    fromNumber: "+12025550111",
    requireAcceptance: options.requireAcceptance ?? true,
  };
  const store = new MemoryStore({ records: seedCallRecords({ settings }) });
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...webhookPlans() },
  });
  return { center, store };
}

function callCommandIds(records) {
  return unsentCommands(records).map((row) => row.id);
}

function withRelayEnv(t) {
  const saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });
  return {
    enable() {
      process.env.SOFTPHONE_RELAY_URL = "ws://127.0.0.1:9/relay";
      process.env.SOFTPHONE_RELAY_SECRET = RELAY_SECRET;
    },
    clear() {
      for (const key of ENV_KEYS) delete process.env[key];
    },
  };
}

function signedRelayRequest(event) {
  const rawBody = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  return {
    rawBody,
    timestamp,
    signature: signRelayRequest({ secret: RELAY_SECRET, timestamp, rawBody })["x-cc-sig"],
  };
}

test("voice webhook: invalid event, ignored noise, and inbound call.initiated save one turn", async () => {
  const { center } = await startCenter();
  assert.deepEqual(await handleVoiceWebhook(center, { data: {} }), {
    ok: false,
    status: 400,
    error: "invalid_event",
  });

  const before = center.read();
  const versionBefore = center.version;
  const noise = await handleVoiceWebhook(
    center,
    voiceEvent("evt-noise-1", "conference.floor.changed", { call_control_id: "cc-n" }),
  );
  assert.equal(noise.ok, true);
  assert.equal(noise.ignored, "conference.floor.changed");
  assert.deepEqual(center.read(), before);

  const noopEnded = await handleVoiceWebhook(
    center,
    voiceEvent("evt-noop-1", "call.speak.ended", { call_control_id: "cc-missing" }),
  );
  assert.equal(noopEnded.ok, true);
  assert.equal(center.version, versionBefore);
  assert.deepEqual(center.read(), before);

  const event = voiceEvent("evt-in-1", "call.initiated", {
    call_control_id: "cc-in-1",
    direction: "incoming",
    from: "+12025550181",
    to: "+12025550111",
  });
  const first = await handleVoiceWebhook(center, event);
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  const call = center.read()[`call:${first.sessionId}`];
  assert.equal(call.state, "ivr");
  assert.ok(!call.ivr_prompted, "the menu waits for call.answered");
  assert.equal(call.caller_number, "+12025550181");
  const commands = unsentCommands(center.read());
  assert.equal(commands.some((row) => row.command === "answer"), true);
  assert.equal(commands.some((row) => row.command === "gather"), false);
  const countAfterFirst = commands.length;
  const dedupe = center.read()["dedupe:evt-in-1"];
  assert.ok(dedupe, "handled webhook saves its dedupe record in the same turn");
  assert.equal(dedupe.version, center.version);

  const second = await handleVoiceWebhook(center, event);
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true);
  assert.equal(unsentCommands(center.read()).length, countAfterFirst);
  assert.equal(
    Object.keys(center.read()).filter((key) => key.startsWith(`call:`)).length,
    1,
  );

  const answered = await handleVoiceWebhook(
    center,
    voiceEvent("evt-in-1-answered", "call.answered", { call_control_id: "cc-in-1" }),
  );
  assert.equal(answered.ok, true);
  const prompted = center.read()[`call:${first.sessionId}`];
  assert.equal(prompted.ivr_prompted, true);
  assert.equal(
    unsentCommands(center.read()).some((row) => row.command === "gather"),
    true,
  );
});

test("voice webhook: a failed attempt is retryable, then the same id is a duplicate", async () => {
  const { center } = await startCenter();
  const event = voiceEvent("evt-retry-1", "call.speak.ended", {
    call_control_id: "cc-missing",
  });
  const failed = await handleVoiceWebhook(center, event, {
    hooks: {
      afterStore() {
        throw new Error("simulated_processing_failure");
      },
    },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 500);
  assert.equal(
    Object.keys(center.read()).some((key) => key.startsWith("call:")),
    false,
  );
  const retry = await handleVoiceWebhook(center, event);
  assert.equal(retry.ok, true);
  assert.notEqual(retry.duplicate, true);
});

test("voice webhook: a failed attempt logs code, event type and call id, never caller data", async (t) => {
  const { center } = await startCenter();
  const calls = [];
  const originalError = logger.error;
  logger.error = (message, fields) => {
    calls.push({ message, fields });
    return {};
  };
  t.after(() => {
    logger.error = originalError;
  });
  const event = voiceEvent("evt-log-1", "call.initiated", {
    call_control_id: "cc-log-1",
    direction: "incoming",
    from: "+12025550999",
    to: "+12025550111",
  });
  const failed = await handleVoiceWebhook(center, event, {
    hooks: {
      afterStore() {
        const error = new Error("simulated caller +12025550999 failed");
        error.code = "CENTER_STORE_UNAVAILABLE";
        throw error;
      },
    },
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.status, 500);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].fields.code, "CENTER_STORE_UNAVAILABLE");
  assert.equal(calls[0].fields.eventType, "call.initiated");
  assert.equal(calls[0].fields.callId, "cc-log-1");
  assert.equal(JSON.stringify(calls[0].fields).includes("+12025550999"), false);
});

test("voice webhook: gather and DTMF route the IVR, and option 4 creates a callback", async () => {
  const { center } = await startCenter();
  const callInit = await handleVoiceWebhook(
    center,
    voiceEvent("evt-ivr-init", "call.initiated", {
      call_control_id: "cc-ivr-1",
      direction: "incoming",
      from: "+12025550182",
      to: "+12025550111",
    }),
  );
  const callId = callInit.sessionId;

  const gather = await handleVoiceWebhook(
    center,
    voiceEvent("evt-ivr-gather", "call.gather.ended", {
      call_control_id: "cc-ivr-1",
      digits: "4",
      status: "valid",
    }),
  );
  assert.equal(gather.ok, true);
  let records = center.read();
  let call = records[`call:${callId}`];
  assert.ok(call, "option 4 keeps the call live for the closing clips");
  assert.equal(call.state, "queued");
  assert.equal(call.close_after_clips, true);
  assert.equal(call.disposition, "Callback requested");
  const callbackKey = Object.keys(records).find((key) => key.startsWith("callback:"));
  assert.ok(callbackKey);
  assert.equal(records[callbackKey].status, "pending");
  assert.equal(records[callbackKey].phone, "+12025550182");
  assert.equal(records[callbackKey].source, "caller_id");
  assert.equal(
    unsentCommands(records).some(
      (row) =>
        row.kind === "relay_control" &&
        Array.isArray(row.body?.say) &&
        row.body.say.includes("callback_confirm"),
    ),
    true,
  );
  await center.submit({
    type: "relay.event",
    id: "evt-ivr-say-done",
    callId,
    event: "say_done",
    reason: "ended",
  });
  records = center.read();
  assert.equal(records[`call:${callId}`], undefined);
  assert.ok(records[`history:${callId}`]);
  assert.equal(records[`history:${callId}`].call.disposition, "Callback requested");
});

test("voice webhook: leg initiated duplicate guard, machine detection, hangup and build answers", async () => {
  const { center } = await startCenter();
  const initiated = await handleVoiceWebhook(
    center,
    voiceEvent("evt-agent-init", "call.initiated", {
      call_control_id: "cc-cust-2",
      direction: "incoming",
      from: "+12025550183",
      to: "+12025550111",
    }),
  );
  const callId = initiated.sessionId;
  await handleVoiceWebhook(
    center,
    voiceEvent("evt-agent-gather", "call.gather.ended", {
      call_control_id: "cc-cust-2",
      digits: "1",
      status: "valid",
    }),
  );
  let call = center.read()[`call:${callId}`];
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");

  const legEvent = voiceEvent("evt-agent-leg", "call.initiated", {
    call_control_id: "cc-agent-2",
    direction: "outgoing",
    client_state: encodeClientState({ role: "agent", sessionId: callId }),
  });
  const leg = await handleVoiceWebhook(center, legEvent);
  assert.equal(leg.ok, true);
  const agentLeg = Object.values(center.read()).find(
    (value) => value?.work_item_id === callId && value?.leg_role === "agent",
  );
  assert.equal(agentLeg.call_control_id, "cc-agent-2");
  // A new event id for an already attached control id is still a duplicate.
  const legAgain = await handleVoiceWebhook(center, {
    data: { ...legEvent.data, id: "evt-agent-leg-2" },
  });
  assert.equal(legAgain.duplicate, true);

  const answered = await handleVoiceWebhook(
    center,
    voiceEvent("evt-agent-answered", "call.answered", {
      call_control_id: "cc-agent-2",
      client_state: encodeClientState({ role: "agent", sessionId: callId }),
    }),
  );
  assert.equal(answered.ok, true);
  assert.equal(answered.awaitingAcceptance, true);
  call = center.read()[`call:${callId}`];
  assert.equal(call.state, "agent_answered");
  assert.equal(call.acceptance_required, true);
  assert.equal(
    unsentCommands(center.read()).some(
      (row) => row.command === "speak" && /Press 1/.test(row.params?.payload ?? ""),
    ),
    true,
  );

  const amd = await handleVoiceWebhook(
    center,
    voiceEvent("evt-agent-amd", "call.machine.detection.ended", {
      call_control_id: "cc-agent-2",
      result: "human",
    }),
  );
  assert.equal(amd.ok, true);
  assert.equal(amd.accepted, true);
  call = center.read()[`call:${callId}`];
  assert.equal(call.acceptance_required, false);
  assert.equal(call.state, "bridged");

  const hangup = await handleVoiceWebhook(
    center,
    voiceEvent("evt-cust-hangup", "call.hangup", {
      call_control_id: "cc-cust-2",
      hangup_cause: "normal_clearing",
    }),
  );
  assert.equal(hangup.ok, true);
  const after = center.read();
  assert.equal(after[`call:${callId}`]?.state, "ended");
});

test("relay webhook: config, signature, parse errors and one duplicate-safe Center event", async (t) => {
  const env = withRelayEnv(t);
  const { center } = await startCenter({ softphone: true, autoRing: true });
  env.clear();
  await assert.rejects(
    () => handleSoftphoneRelayEvent(center, { rawBody: "{}" }),
    (error) => error.status === 503 && error.code === "SOFTPHONE_NOT_CONFIGURED",
  );
  env.enable();
  const badSig = signedRelayRequest({ id: "relay-bad", room: "room-1", event: "telnyx_connected" });
  await assert.rejects(
    () =>
      handleSoftphoneRelayEvent(center, {
        ...badSig,
        signature: "deadbeef",
      }),
    (error) => error.status === 401 && error.code === "INVALID_SIGNATURE",
  );
  const badBody = signedRelayRequest("not-an-object");
  await assert.rejects(
    () => handleSoftphoneRelayEvent(center, { ...signedRelayRequest({}), rawBody: "not json", signature: badBody.signature }),
    (error) => error.status === 400 && error.code === "INVALID_RELAY_EVENT",
  );

  await center.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "epoch-1", seq: 1 },
    now: Date.now(),
  });
  const initiated = await handleVoiceWebhook(
    center,
    voiceEvent("evt-relay-init", "call.initiated", {
      call_control_id: "cc-relay-1",
      direction: "incoming",
      from: "+12025550184",
      to: "+12025550111",
    }),
  );
  const callId = initiated.sessionId;
  await handleVoiceWebhook(
    center,
    voiceEvent("evt-relay-gather", "call.gather.ended", {
      call_control_id: "cc-relay-1",
      digits: "1",
      status: "valid",
    }),
  );
  let call = center.read()[`call:${callId}`];
  assert.equal(call.state, "agent_ringing");
  await handleVoiceWebhook(
    center,
    voiceEvent("evt-relay-speak-end", "call.speak.ended", {
      call_control_id: "cc-relay-1",
      client_state: encodeClientState({
        role: "speak",
        sessionId: callId,
        speechId: call.caller_speech.id,
      }),
    }),
  );
  call = center.read()[`call:${callId}`];
  assert.equal(call.stream_state, "starting");
  const relayControls = () =>
    unsentCommands(center.read()).filter((row) => row.kind === "relay_control");
  assert.equal(relayControls().length, 1, "line entry holds the caller before the offer is answered");
  assert.equal(relayControls()[0].body?.hold, true);

  const relayEvent = {
    id: "relay-evt-1",
    room: callId,
    event: "telnyx_connected",
    user: null,
    at: Date.now(),
  };
  const first = await handleSoftphoneRelayEvent(center, signedRelayRequest(relayEvent));
  assert.deepEqual(first, { ok: true, duplicate: false });
  call = center.read()[`call:${callId}`];
  assert.equal(call.stream_state, "started");
  assert.equal(relayControls().length, 2, "the connected relay receives the held line body");

  const second = await handleSoftphoneRelayEvent(center, signedRelayRequest(relayEvent));
  assert.deepEqual(second, { ok: true, duplicate: true });
  assert.equal(relayControls().length, 2);
  assert.equal(center.read()[`call:${callId}`].stream_state, "started");
});

test("relay webhook: signed say_done and dtmf reach the lines rules over HTTP", async (t) => {
  const env = withRelayEnv(t);
  env.enable();
  const { center } = await startCenter({ softphone: false, autoRing: true });

  // Caller picks 4 in the menu: callback saved and the closing clip plays.
  const first = await handleVoiceWebhook(
    center,
    voiceEvent("evt-relay-line-init-1", "call.initiated", {
      call_control_id: "cc-relay-line-1",
      direction: "incoming",
      from: "+12025550185",
      to: "+12025550111",
    }),
  );
  const closingCallId = first.sessionId;
  await handleVoiceWebhook(
    center,
    voiceEvent("evt-relay-line-gather-1", "call.gather.ended", {
      call_control_id: "cc-relay-line-1",
      digits: "4",
      status: "valid",
    }),
  );
  let closingCall = center.read()[`call:${closingCallId}`];
  assert.equal(closingCall.close_after_clips, true);
  assert.equal(closingCall.say_active, true);
  const sayDone = await handleSoftphoneRelayEvent(
    center,
    signedRelayRequest({
      id: "relay-line-say-done-1",
      room: closingCallId,
      event: "say_done",
      reason: "ended",
      user: null,
      at: Date.now(),
    }),
  );
  assert.deepEqual(sayDone, { ok: true, duplicate: false });
  assert.equal(center.read()[`call:${closingCallId}`], undefined);
  const closingHistory = center.read()[`history:${closingCallId}`];
  assert.ok(closingHistory, "say_done from the relay ends the closing call");
  assert.equal(closingHistory.call.disposition, "Callback requested");

  // Second caller enters the line, then presses 4 on the relay to ask for a callback.
  for (const agentId of ["agt_maya", "agt_luis", "agt_priya"]) {
    await center.submit({ type: "call.setAgentStatus", agentId, status: "Away" });
  }
  const second = await handleVoiceWebhook(
    center,
    voiceEvent("evt-relay-line-init-2", "call.initiated", {
      call_control_id: "cc-relay-line-2",
      direction: "incoming",
      from: "+12025550186",
      to: "+12025550111",
    }),
  );
  const queuedCallId = second.sessionId;
  await handleVoiceWebhook(
    center,
    voiceEvent("evt-relay-line-gather-2", "call.gather.ended", {
      call_control_id: "cc-relay-line-2",
      digits: "1",
      status: "valid",
    }),
  );
  const queued = center.read()[`call:${queuedCallId}`];
  assert.equal(queued.state, "queued");
  const dtmf = await handleSoftphoneRelayEvent(
    center,
    signedRelayRequest({
      id: "relay-line-dtmf-1",
      room: queuedCallId,
      event: "dtmf",
      digit: "4",
      user: null,
      at: Date.now(),
    }),
  );
  assert.deepEqual(dtmf, { ok: true, duplicate: false });
  const callback = Object.values(center.read()).find(
    (value) => value?.phone === "+12025550186" && value?.status === "pending",
  );
  assert.ok(callback, "relay dtmf 4 creates the callback through lines");
  assert.equal(center.read()[`call:${queuedCallId}`].close_after_clips, true);
});
