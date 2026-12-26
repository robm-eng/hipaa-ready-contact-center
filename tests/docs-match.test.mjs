import test from "node:test";
import assert from "node:assert/strict";
import { createFakeTelnyxServer } from "../tools/fake-telnyx/server.mjs";
import { executeSavedCommand } from "../lib/center/execute.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { handleVoiceWebhook, mapWebhook, webhookPlans } from "../lib/center/webhooks.mjs";
import { encodeClientState } from "../lib/client-state.mjs";

function voiceEvent(id, eventType, payload) {
  return { data: { id, event_type: eventType, payload } };
}

async function startCenter() {
  const settings = {
    autoRing: true,
    softphone: true,
    mode: "live",
    connectionId: "conn_docs",
    fromNumber: "+12025550111",
    requireAcceptance: true,
  };
  const store = new MemoryStore({ records: seedCallRecords({ settings }) });
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...webhookPlans() },
  });
  return { center, store };
}

test("fake Telnyx: call.answered matches docs and AMD is its own documented event", async () => {
  const fake = await createFakeTelnyxServer();
  try {
    const created = await (
      await fetch(`${fake.origin}/v2/calls`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          connection_id: "conn_fake",
          to: "+12025550123",
          from: "+12025559000",
          answering_machine_detection: "detect",
        }),
      })
    ).json();
    const cc = created.data.call_control_id;
    fake.drainWebhooks();
    fake.simulateAnswer(cc, { machineDetectionResult: "human" });
    const events = fake.drainWebhooks();
    const answered = events.find((event) => event.data.event_type === "call.answered");
    assert.ok(answered, "call.answered is emitted");
    // https://developers.telnyx.com/api-reference/callbacks/call-answered
    assert.equal("machine_detection_result" in answered.data.payload, false);
    assert.equal("machine_detection" in answered.data.payload, false);
    // https://developers.telnyx.com/api-reference/callbacks/call-machine-detection-ended
    const amd = events.find(
      (event) => event.data.event_type === "call.machine.detection.ended",
    );
    assert.ok(amd, "AMD result is a separate documented webhook");
    assert.equal(amd.data.payload.result, "human");
    assert.equal(amd.data.payload.call_control_id, cc);

    const inbound = fake.simulateInboundCall();
    fake.drainWebhooks();
    fake.simulateAnswer(inbound.call_control_id, { machineDetectionResult: null });
    const plain = fake.drainWebhooks();
    assert.deepEqual(
      plain.map((event) => event.data.event_type),
      ["call.answered"],
    );
  } finally {
    await fake.close();
  }
});

test("fake Telnyx: hangup ignores undocumented cause fields; bridged and speak.ended payloads match docs", async () => {
  const fake = await createFakeTelnyxServer();
  try {
    const post = (cc, action, body) =>
      fetch(`${fake.origin}/v2/calls/${cc}/actions/${action}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    fake.simulateInboundCall({ call_control_id: "cc-docs-a" });
    fake.simulateInboundCall({ call_control_id: "cc-docs-b" });
    fake.drainWebhooks();
    await post("cc-docs-a", "bridge", { call_control_id: "cc-docs-b" });
    const bridged = fake
      .drainWebhooks()
      .find((event) => event.data.event_type === "call.bridged");
    assert.ok(bridged, "call.bridged is emitted");
    // https://developers.telnyx.com/api-reference/callbacks/call-bridged
    assert.equal("bridge_id" in bridged.data.payload, false);

    await post("cc-docs-a", "speak", {
      payload: "hello",
      voice: "female",
      command_id: "cmd-speak-docs-1",
      client_state: null,
    });
    const speakEnded = fake
      .drainWebhooks()
      .find((event) => event.data.event_type === "call.speak.ended");
    assert.ok(speakEnded, "call.speak.ended is emitted");
    // https://developers.telnyx.com/api-reference/callbacks/call-speak-ended
    assert.equal("command_id" in speakEnded.data.payload, false);

    // https://developers.telnyx.com/api-reference/call-control/hangup-call
    // The hangup request has client_state, command_id, custom_headers, reason.
    // It has no hangup_cause or cause field.
    await post("cc-docs-a", "hangup", {
      hangup_cause: "user_busy",
      cause: "user_busy",
      command_id: "cmd-hangup-docs-1",
    });
    const hangup = fake
      .drainWebhooks()
      .find((event) => event.data.event_type === "call.hangup");
    assert.ok(hangup, "call.hangup is emitted");
    assert.equal(hangup.data.payload.hangup_cause, "normal_clearing");
  } finally {
    await fake.close();
  }
});

test("saved commands: dial forwards documented timeout fields; dtmf/hangup/stream stop send command_id", async () => {
  const bodies = {};
  const client = {
    async dial(body) {
      bodies.dial = body;
      return { data: { call_control_id: "cc-dial-docs" } };
    },
    async sendDtmf(cc, digits, body) {
      bodies.send_dtmf = { cc, digits, body };
      return {};
    },
    async hangup(cc, body) {
      bodies.hangup = { cc, body };
      return {};
    },
    async stopStreaming(cc, body) {
      bodies.streaming_stop = { cc, body };
      return {};
    },
    async playbackStop(cc, body) {
      bodies.playback_stop = { cc, body };
      return {};
    },
    async findPhoneNumber() {
      return { data: [] };
    },
  };
  const settings = { connectionId: "conn_docs", fromNumber: "+12025559000" };
  const rowFor = (params, id) => ({
    id,
    seq: 1,
    kind: "command",
    callId: params.sessionId ?? null,
    command: params.type,
    params,
    commandId: id,
    v: null,
    atMostOnce: false,
    expiresAt: Date.now() + 30000,
    phase: "sending",
    attempts: 1,
    leaseUntil: Date.now() + 4000,
    nextAttemptAt: null,
    result: null,
    createdAt: Date.now(),
    sentAt: null,
  });
  const deps = { client, settings, liveReady: true, knownNumbers: [] };
  // https://developers.telnyx.com/api-reference/call-commands/dial-call
  await executeSavedCommand(
    rowFor(
      {
        type: "dial",
        sessionId: "call-docs",
        role: "agent",
        to: "+12127654321",
        timeoutSecs: 45,
        timeLimitSecs: 600,
        clientState: { role: "agent", sessionId: "call-docs" },
      },
      "cmd_docs_dial",
    ),
    deps,
  );
  assert.equal(bodies.dial.timeout_secs, 45);
  assert.equal(bodies.dial.time_limit_secs, 600);

  // command_id is a documented field on send_dtmf, hangup, streaming_stop and
  // playback_stop so a retried request is ignored by Telnyx within 60 seconds.
  await executeSavedCommand(
    rowFor(
      {
        type: "dtmf",
        sessionId: "call-docs",
        customerCallControlId: "cc-cust-docs",
        digits: "3",
      },
      "cmd_docs_dtmf",
    ),
    deps,
  );
  assert.equal(bodies.send_dtmf.body?.command_id, "cmd_docs_dtmf");
  assert.equal(bodies.send_dtmf.digits, "3");

  await executeSavedCommand(
    rowFor(
      { type: "hangup", sessionId: "call-docs", callControlId: "cc-hang-docs" },
      "cmd_docs_hangup",
    ),
    deps,
  );
  assert.equal(bodies.hangup.body?.command_id, "cmd_docs_hangup");

  await executeSavedCommand(
    rowFor(
      { type: "stream_stop", sessionId: "call-docs", callControlId: "cc-stop-docs" },
      "cmd_docs_stream_stop",
    ),
    deps,
  );
  assert.equal(bodies.streaming_stop.body?.command_id, "cmd_docs_stream_stop");

  await executeSavedCommand(
    rowFor(
      { type: "playback_stop", sessionId: "call-docs", callControlId: "cc-play-docs" },
      "cmd_docs_playback_stop",
    ),
    deps,
  );
  assert.equal(bodies.playback_stop.body?.command_id, "cmd_docs_playback_stop");
});

test("voice webhook mapping: answered ignores undocumented machine fields; streaming.failed uses failure_reason", async () => {
  const { center } = await startCenter();
  const initiated = await handleVoiceWebhook(
    center,
    voiceEvent("evt-docs-init", "call.initiated", {
      call_control_id: "cc-docs-cust",
      direction: "incoming",
      from: "+12025550183",
      to: "+12025550111",
    }),
  );
  const callId = initiated.sessionId;
  await handleVoiceWebhook(
    center,
    voiceEvent("evt-docs-gather", "call.gather.ended", {
      call_control_id: "cc-docs-cust",
      digits: "1",
      status: "valid",
    }),
  );
  await handleVoiceWebhook(
    center,
    voiceEvent("evt-docs-leg", "call.initiated", {
      call_control_id: "cc-docs-agent",
      direction: "outgoing",
      client_state: encodeClientState({ role: "agent", sessionId: callId }),
    }),
  );
  await handleVoiceWebhook(
    center,
    voiceEvent("evt-docs-answer", "call.answered", {
      call_control_id: "cc-docs-agent",
      machine_detection_result: "human",
      client_state: encodeClientState({ role: "agent", sessionId: callId }),
    }),
  );
  const call = center.read()[`call:${callId}`];
  assert.equal(call.acceptance_required, true);

  const mapped = mapWebhook(
    {
      data: {
        id: "evt-docs-stream-failed",
        event_type: "streaming.failed",
        payload: {
          call_control_id: "cc-docs-cust",
          failure_reason: "connection_failed",
          reason: "undocumented_reason",
          error: "undocumented_error",
          stream_id: "stream-docs",
        },
      },
    },
    center,
  );
  assert.equal(mapped?.type, "call.browserStreamFailed");
  assert.equal(mapped?.reason, "connection_failed");
});

test("voice webhook mapping drops undocumented fallbacks and deliberately ignores streaming.stopped", async () => {
  const { center } = await startCenter();
  const initiated = await handleVoiceWebhook(
    center,
    voiceEvent("evt-dec-init", "call.initiated", {
      call_control_id: "cc-dec-cust",
      direction: "incoming",
      from: "+12025550184",
      to: "+12025550111",
    }),
  );
  const callId = initiated.sessionId;

  // https://developers.telnyx.com/api-reference/callbacks/call-dtmf-received
  // The documented field is digit; a payload with only digits has no digit.
  const digitsOnly = mapWebhook(
    {
      data: {
        id: "evt-dec-dtmf-digits",
        event_type: "call.dtmf.received",
        payload: { call_control_id: "cc-dec-cust", digits: "9" },
      },
    },
    center,
  );
  assert.equal(digitsOnly?.type, "call.dtmfReceived");
  assert.equal(digitsOnly?.digits, "");
  const documentedDtmf = mapWebhook(
    {
      data: {
        id: "evt-dec-dtmf-digit",
        event_type: "call.dtmf.received",
        payload: { call_control_id: "cc-dec-cust", digit: "7", digits: "9" },
      },
    },
    center,
  );
  assert.equal(documentedDtmf?.digits, "7");

  // https://developers.telnyx.com/api-reference/callbacks/call-gather-ended
  // The documented field is digits; the singular digit fallback is dropped.
  const singularGather = mapWebhook(
    {
      data: {
        id: "evt-dec-gather-digit",
        event_type: "call.gather.ended",
        payload: { call_control_id: "cc-dec-cust", status: "valid", digit: "5" },
      },
    },
    center,
  );
  assert.equal(singularGather?.type, "call.gatherEnded");
  assert.equal(singularGather?.digits, "");

  // https://developers.telnyx.com/api-reference/callbacks/call-speak-ended
  // Speech id comes only from the documented client_state; payload.command_id is dropped.
  const commandIdOnly = mapWebhook(
    {
      data: {
        id: "evt-dec-speak-command",
        event_type: "call.speak.ended",
        payload: { call_control_id: "cc-dec-cust", status: "completed", command_id: "sp-undoc" },
      },
    },
    center,
  );
  assert.equal(commandIdOnly, null);
  const clientStateSpeak = mapWebhook(
    {
      data: {
        id: "evt-dec-speak-client",
        event_type: "call.speak.ended",
        payload: {
          call_control_id: "cc-dec-cust",
          status: "completed",
          client_state: encodeClientState({ role: "speak", sessionId: callId, speechId: "sp-doc" }),
        },
      },
    },
    center,
  );
  assert.equal(clientStateSpeak?.type, "call.speakEnded");
  assert.equal(clientStateSpeak?.speechId, "sp-doc");

  // https://developers.telnyx.com/api-reference/callbacks/call-streaming-failed
  // Only failure_reason is documented; reason/error fallbacks are dropped.
  const failed = mapWebhook(
    {
      data: {
        id: "evt-dec-stream-failed",
        event_type: "streaming.failed",
        payload: {
          call_control_id: "cc-dec-cust",
          reason: "undocumented_reason",
          error: "undocumented_error",
        },
      },
    },
    center,
  );
  assert.equal(failed?.type, "call.browserStreamFailed");
  assert.equal(failed?.reason, "stream_failed");

  // https://developers.telnyx.com/docs/voice/programmable-voice/media-streaming
  // streaming.stopped is dropped because relay ends on the stop frame/WS close first.
  const version = center.version;
  const stopped = await handleVoiceWebhook(
    center,
    voiceEvent("evt-dec-stopped", "streaming.stopped", {
      call_control_id: "cc-dec-cust",
      stream_url: "wss://relay.example.test/relay",
    }),
  );
  assert.deepEqual(stopped, { ok: true, ignored: "streaming.stopped" });
  assert.equal(center.version, version);
});
