import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { executeSavedCommand } from "../lib/center/execute.mjs";
import { encodeClientState } from "../lib/client-state.mjs";
import { markResult } from "../lib/center/outbox.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };

async function openCallsCenter(seed = SEED) {
  const store = new MemoryStore({ records: seedCallRecords(seed) });
  let now = 1_700_000_000_000;
  const center = await openCenter({ store, plans: callPlans(), clock: () => now });
  return {
    center,
    store,
    advance(ms = 1000) {
      now += ms;
      return now;
    },
  };
}

function withEnv(t, values) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

function commandRow(params, overrides = {}) {
  const commandId = overrides.commandId ?? "cmd_9";
  return {
    id: commandId,
    seq: 9,
    kind: "command",
    callId: params.sessionId ?? overrides.callId ?? null,
    command: params.type,
    params,
    commandId,
    v: null,
    atMostOnce: false,
    expiresAt: 1_700_000_030_000,
    phase: "sending",
    attempts: 1,
    leaseUntil: 1_700_000_004_000,
    nextAttemptAt: null,
    result: null,
    createdAt: 1_700_000_000_000,
    sentAt: null,
    ...overrides,
  };
}

function onlyCallId(records) {
  const keys = Object.keys(records).filter((key) => key.startsWith("call:"));
  assert.equal(keys.length, 1);
  return keys[0].slice("call:".length);
}

test("saved dial sends the saved params and command id exactly as saved", async () => {
  const { center } = await openCallsCenter();
  await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const callId = onlyCallId(center.read());
  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  const records = center.read();
  const row = records["cmd:cmd_1"];
  assert.equal(row.command, "dial");
  const savedParams = JSON.parse(JSON.stringify(row.params));

  const dials = [];
  const client = {
    async dial(body) {
      dials.push(body);
      return { data: { call_control_id: "agent-cc-live" } };
    },
  };
  const outcome = await executeSavedCommand(row, {
    client,
    settings: { connectionId: "conn_fake", fromNumber: "+12028675300" },
    liveReady: true,
    knownNumbers: [],
  });
  assert.equal(outcome.callControlId, "agent-cc-live");
  assert.equal(dials.length, 1);
  assert.equal(dials[0].command_id, "cmd_1");
  assert.equal(dials[0].connection_id, "conn_fake");
  assert.equal(dials[0].from, "+12028675300");
  assert.equal(dials[0].to, "+14155550101");
  assert.equal(dials[0].client_state, encodeClientState(savedParams.clientState));
  assert.equal(row.params.role, "agent");
  assert.deepEqual(row.params, savedParams);
  // The saved executor never mutates the Center state or the row.
  assert.equal(center.read()[`call:${callId}`].state, "agent_ringing");
  assert.deepEqual(center.read()["cmd:cmd_1"], row);
});

test("saved bridge creates the conference with saved ids, and recordConference keeps it on the call", async () => {
  const { center } = await openCallsCenter();
  await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      call_control_id: "customer-cc-1",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const callId = onlyCallId(center.read());
  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await center.submit({
    type: "call.onAgentAnswered",
    sessionId: callId,
    callControlId: "agent-cc-1",
  });
  const records = center.read();
  const bridgeRow = Object.values(records).find(
    (value) => value?.kind === "command" && value.command === "bridge",
  );
  assert.ok(bridgeRow);
  const call = records[`call:${callId}`];
  const legs = Object.values(records).filter(
    (value) => value?.work_item_id === callId && typeof value?.leg_role === "string",
  );

  const created = [];
  const joined = [];
  const client = {
    async createConference(body) {
      created.push(body);
      return { data: { id: "conf_abc", name: body.name } };
    },
    async joinConference(conferenceId, body) {
      joined.push({ conferenceId, body });
    },
  };
  const outcome = await executeSavedCommand(bridgeRow, {
    client,
    call,
    legs,
    settings: { connectionId: "conn_fake", fromNumber: "+12028675300" },
    knownNumbers: [],
  });
  assert.equal(outcome.bridged, true);
  assert.equal(outcome.conferenceId, "conf_abc");
  assert.deepEqual(outcome.conferenceParticipants, ["agent-cc-1", "customer-cc-1"]);
  assert.equal(created.length, 1);
  assert.equal(created[0].call_control_id, "agent-cc-1");
  assert.equal(created[0].name, `aicc-${callId}`);
  assert.equal(created[0].command_id, bridgeRow.commandId);
  assert.equal(joined.length, 1);
  assert.equal(joined[0].conferenceId, "conf_abc");
  assert.equal(joined[0].body.call_control_id, "customer-cc-1");
  assert.ok(joined[0].body.command_id.startsWith(`${bridgeRow.commandId}:join:`));

  // The save-first flow records the conference on the call through Center.
  await center.submit({
    type: "call.recordConference",
    callId,
    conferenceId: outcome.conferenceId,
    participants: outcome.conferenceParticipants,
  });
  const afterConference = center.read()[`call:${callId}`];
  assert.equal(afterConference.conference_id, "conf_abc");
  assert.deepEqual(afterConference.conference_participants, ["agent-cc-1", "customer-cc-1"]);

  await center.submit({ type: "call.onBridged", sessionId: callId });
  assert.equal(center.read()[`call:${callId}`].state, "bridged");

  // Hold uses the saved conference and returns its id and participants.
  await center.submit({ type: "call.hold", callId });
  const holdRow = Object.values(center.read()).find(
    (value) => value?.kind === "command" && value.command === "hold",
  );
  const conferenceCalls = [];
  const holdClient = {
    async holdConference(conferenceId, ids) {
      conferenceCalls.push({ action: "hold", conferenceId, ids });
    },
    async unholdConference(conferenceId, ids) {
      conferenceCalls.push({ action: "unhold", conferenceId, ids });
    },
    async muteConference(conferenceId, ids) {
      conferenceCalls.push({ action: "mute", conferenceId, ids });
    },
    async unmuteConference(conferenceId, ids) {
      conferenceCalls.push({ action: "unmute", conferenceId, ids });
    },
  };
  const current = center.read();
  const held = await executeSavedCommand(holdRow, {
    client: holdClient,
    call: current[`call:${callId}`],
    legs: Object.values(current).filter(
      (value) => value?.work_item_id === callId && typeof value?.leg_role === "string",
    ),
    settings: current.settings,
    knownNumbers: [],
  });
  assert.equal(held.conference, "hold");
  assert.equal(held.conferenceId, "conf_abc");
  assert.deepEqual(held.conferenceParticipants, ["agent-cc-1", "customer-cc-1"]);
  assert.deepEqual(conferenceCalls.at(-1), {
    action: "hold",
    conferenceId: "conf_abc",
    ids: ["customer-cc-1"],
  });

  await center.submit({ type: "call.confirmControl", callId, control: "hold", ok: true });
  await center.submit({ type: "call.unhold", callId });
  const unholdRow = Object.values(center.read()).find(
    (value) => value?.kind === "command" && value.command === "unhold",
  );
  const unheld = await executeSavedCommand(unholdRow, {
    client: holdClient,
    call: center.read()[`call:${callId}`],
    legs: Object.values(center.read()).filter(
      (value) => value?.work_item_id === callId && typeof value?.leg_role === "string",
    ),
    knownNumbers: [],
  });
  assert.equal(unheld.conference, "unhold");
  assert.deepEqual(conferenceCalls.at(-1), {
    action: "unhold",
    conferenceId: "conf_abc",
    ids: ["customer-cc-1"],
  });
});

test("saved call commands use the saved command id for answer, speak, gather, stream and hangup", async (t) => {
  withEnv(t, {
    SOFTPHONE_RELAY_URL: "wss://relay.example.test",
    SOFTPHONE_RELAY_SECRET: "fake-secret",
  });
  const calls = [];
  const client = {
    async answer(...args) {
      calls.push({ method: "answer", args });
    },
    async speak(...args) {
      calls.push({ method: "speak", args });
    },
    async gatherUsingSpeak(...args) {
      calls.push({ method: "gatherUsingSpeak", args });
    },
    async startStreaming(...args) {
      calls.push({ method: "startStreaming", args });
      return { data: { stream_id: "stream_1" } };
    },
    async hangup(...args) {
      calls.push({ method: "hangup", args });
    },
  };
  const settings = { organizationName: "Fictional Clinic", fromNumber: "+12028675300" };

  await executeSavedCommand(
    commandRow(
      { type: "answer", sessionId: "call_1", callControlId: "cc-1" },
      { commandId: "cmd_11" },
    ),
    { client, settings },
  );
  assert.deepEqual(calls.at(-1), {
    method: "answer",
    args: ["cc-1", { command_id: "cmd_11" }],
  });

  await executeSavedCommand(
    commandRow(
      {
        type: "speak",
        sessionId: "call_1",
        callControlId: "cc-1",
        clientState: { role: "ivr", sessionId: "call_1" },
      },
      { commandId: "cmd_12" },
    ),
    { client, settings },
  );
  assert.equal(calls.at(-1).method, "speak");
  assert.equal(calls.at(-1).args[0], "cc-1");
  assert.match(calls.at(-1).args[1], /Fictional Clinic/);
  assert.equal(calls.at(-1).args[2].command_id, "cmd_12");
  assert.equal(
    calls.at(-1).args[2].client_state,
    encodeClientState({ role: "ivr", sessionId: "call_1" }),
  );

  await executeSavedCommand(
    commandRow(
      {
        type: "gather",
        sessionId: "call_1",
        callControlId: "cc-1",
        attempt: 2,
        valid_digits: "1",
      },
      { commandId: "cmd_13" },
    ),
    { client, settings },
  );
  assert.equal(calls.at(-1).method, "gatherUsingSpeak");
  assert.equal(calls.at(-1).args[0], "cc-1");
  assert.equal(calls.at(-1).args[1].command_id, "cmd_13");
  assert.equal(calls.at(-1).args[1].valid_digits, "1");
  assert.equal(
    calls.at(-1).args[1].client_state,
    encodeClientState({ role: "ivr", sessionId: "call_1", attempt: 2 }),
  );

  const streamOutcome = await executeSavedCommand(
    commandRow(
      {
        type: "stream_start",
        sessionId: "call_1",
        callControlId: "cc-1",
        room: "call_1",
        commandId: "legacy-command-id",
      },
      { commandId: "cmd_14" },
    ),
    { client, settings },
  );
  assert.equal(streamOutcome.streamStarted, true);
  assert.equal(streamOutcome.commandId, "cmd_14");
  assert.equal(streamOutcome.streamId, "stream_1");
  assert.equal(calls.at(-1).method, "startStreaming");
  assert.equal(calls.at(-1).args[0], "cc-1");
  assert.equal(calls.at(-1).args[1].command_id, "cmd_14");
  assert.match(calls.at(-1).args[1].stream_url, /\/v1\/telnyx\/call_1\?/);

  const hung = await executeSavedCommand(
    commandRow(
      { type: "hangup", sessionId: "call_1", callControlId: "cc-1" },
      { commandId: "cmd_15" },
    ),
    { client, settings },
  );
  assert.equal(hung.hungup, true);
  // Hangup accepts a documented command_id, so a retried request is ignored
  // by Telnyx within 60 seconds.
  assert.deepEqual(calls.at(-1), {
    method: "hangup",
    args: ["cc-1", { command_id: "cmd_15" }],
  });
});

test("saved relay rows go out verbatim and warm rows skip ended calls", async (t) => {
  withEnv(t, {
    SOFTPHONE_RELAY_URL: "wss://relay.example.test",
    SOFTPHONE_RELAY_SECRET: "fake-secret",
  });
  const sent = [];
  const send = async (message) => {
    sent.push(message);
  };
  const control = {
    id: "cmd_1",
    seq: 1,
    kind: "relay_control",
    callId: "call_1",
    body: { v: 1234, hold: true, talk: [] },
    command: "relay_control",
    params: null,
    commandId: "cmd_1",
    v: 1234,
    phase: "sending",
  };
  const out = await executeSavedCommand(control, {
    sendRelayControl: send,
    call: { state: "bridged", relay_version: 1234 },
  });
  assert.deepEqual(out, { relay: true, version: 1234 });
  assert.equal(sent.length, 1);
  assert.equal(sent[0].room, "call_1");
  assert.deepEqual(sent[0].body, { v: 1234, hold: true, talk: [] });
  assert.equal(sent[0].body.v, 1234);

  const warm = {
    ...control,
    id: "cmd_2",
    seq: 2,
    kind: "relay_warm",
    command: "relay_warm",
    body: { v: 1235, hold: false, talk: [] },
    v: 1235,
  };
  const warmOut = await executeSavedCommand(warm, {
    sendRelayControl: send,
    call: { state: "agent_ringing", relay_version: 1234 },
  });
  assert.deepEqual(warmOut, { relayWarm: true, version: 1235 });
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1].body, { v: 1235, hold: false, talk: [] });

  for (const call of [
    { state: "ended" },
    { state: "transferred" },
    { state: "bridged", relay_end_sent: true, relay_version: 1235 },
  ]) {
    const skipped = await executeSavedCommand(warm, { sendRelayControl: send, call });
    assert.equal(skipped.relayWarm, false);
  }
  assert.equal(sent.length, 2);

  // A warm failure never fails the command; a control failure does.
  await executeSavedCommand(warm, {
    sendRelayControl: async () => {
      throw Object.assign(new Error("relay down"), { status: 502 });
    },
    call: { state: "agent_ringing" },
  });
  await assert.rejects(
    () =>
      executeSavedCommand(control, {
        sendRelayControl: async () => {
          throw Object.assign(new Error("relay down"), { status: 502 });
        },
      }),
    /relay down/,
  );

  withEnv(t, { SOFTPHONE_RELAY_URL: undefined, SOFTPHONE_RELAY_SECRET: undefined });
  await assert.rejects(
    () => executeSavedCommand(control, { sendRelayControl: send }),
    (error) => error.status === 503 && error.code === "SOFTPHONE_NOT_CONFIGURED",
  );
  const warmOff = await executeSavedCommand(warm, { sendRelayControl: send });
  assert.equal(warmOff.relayWarm, false);
  assert.equal(sent.length, 2);
});

test("saved skipped commands throw COMMAND_SKIPPED, bad rows throw CENTER_BAD_COMMAND and unknown types throw CENTER_UNKNOWN_COMMAND", async () => {
  const client = {};
  await assert.rejects(
    () =>
      executeSavedCommand(
        commandRow({ type: "dtmf", sessionId: "call_1", customerCallControlId: null, digits: "1" }),
        { client },
      ),
    (error) => error.status === 409 && error.code === "COMMAND_SKIPPED" && error.command === "dtmf",
  );
  const holdSkipped = commandRow({
    type: "hold",
    sessionId: "call_1",
    customerCallControlId: "customer-cc-1",
  });
  await assert.rejects(
    () =>
      executeSavedCommand(holdSkipped, {
        client,
        call: { id: "call_1", state: "bridged", conference_id: null },
        legs: [],
      }),
    (error) => error.status === 409 && error.code === "COMMAND_SKIPPED",
  );
  await assert.rejects(
    () => executeSavedCommand({ ...commandRow({ type: "answer" }), params: null }, { client }),
    (error) => error.status === 500 && error.code === "CENTER_BAD_COMMAND",
  );
  const originalError = console.error;
  console.error = () => {};
  try {
    await assert.rejects(
      () =>
        executeSavedCommand(
          commandRow({ type: "something_else", sessionId: "call_1" }),
          { client, settings: {} },
        ),
      (error) =>
        error.code === "CENTER_UNKNOWN_COMMAND" &&
        error.status === 500 &&
        error.terminal === true,
    );
  } finally {
    console.error = originalError;
  }
});

test("saved command without a client is simulated only in explicit demo mode; otherwise it refuses 503 with missing names", async () => {
  const previousKey = process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_API_KEY;
  try {
    const row = commandRow({
      type: "dial",
      sessionId: "call_1",
      role: "agent",
      to: "+12127654321",
      clientState: { role: "agent", sessionId: "call_1" },
    });
    const simulated = await executeSavedCommand(row, {
      settings: { connectionId: "conn_fake", fromNumber: "+12028675300", mode: "demo" },
    });
    assert.deepEqual(simulated, { simulated: true, command: "dial" });

    await assert.rejects(
      () =>
        executeSavedCommand(row, {
          settings: { connectionId: "conn_fake", fromNumber: "+12028675300", mode: "live" },
        }),
      (error) =>
        error.status === 503 &&
        error.code === "CENTER_NOT_CONFIGURED" &&
        error.missing.includes("TELNYX_API_KEY"),
    );
    await assert.rejects(
      () =>
        executeSavedCommand(row, {
          settings: { connectionId: "conn_fake", fromNumber: "+12028675300" },
        }),
      (error) => error.status === 503 && error.missing.includes("TELNYX_API_KEY"),
    );
    await assert.rejects(
      () => executeSavedCommand(row, { settings: { mode: "live" } }),
      (error) =>
        error.status === 503 &&
        error.missing.includes("TELNYX_API_KEY") &&
        error.missing.includes("TELNYX_CONNECTION_ID") &&
        error.missing.includes("TELNYX_FROM_NUMBER"),
    );

    const guardClient = {
      async dial() {
        throw new Error("dial should not run for a blocked staff phone");
      },
      async findPhoneNumber() {
        return { data: [] };
      },
    };
    await assert.rejects(
      () =>
        executeSavedCommand(
          commandRow({
            type: "dial",
            sessionId: "call_1",
            role: "agent",
            to: "+12028675302",
          }),
          {
            client: guardClient,
            settings: { connectionId: "conn_fake", fromNumber: "+12028675300" },
            knownNumbers: [],
            admitTestDestination: async () => [],
          },
        ),
      (error) => error.status === 400 && String(error.code).startsWith("STAFF_PHONE"),
    );
  } finally {
    if (previousKey !== undefined) process.env.TELNYX_API_KEY = previousKey;
  }
});

test("missing live settings refuse with plain-language message and no env names", async () => {
  const previousKey = process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_API_KEY;
  try {
    const row = commandRow({
      type: "dial",
      sessionId: "call_1",
      role: "agent",
      to: "+12127654321",
      clientState: { role: "agent", sessionId: "call_1" },
    });
    await assert.rejects(
      () => executeSavedCommand(row, { settings: { mode: "live" } }),
      (error) =>
        error.status === 503 &&
        error.code === "CENTER_NOT_CONFIGURED" &&
        error.missing.includes("TELNYX_API_KEY") &&
        !String(error.message).includes("TELNYX_") &&
        !String(error.message).toLowerCase().includes("center not configured") &&
        /not set up/i.test(error.message),
    );
  } finally {
    if (previousKey !== undefined) process.env.TELNYX_API_KEY = previousKey;
  }
});

test("outbox classifies a clear refusal as failed and no answer as failed_unknown", () => {
  const row = {
    id: "cmd_1",
    seq: 1,
    kind: "command",
    command: "dial",
    atMostOnce: true,
    phase: "sending",
    attempts: 1,
    expiresAt: 5000,
    nextAttemptAt: null,
  };
  const refused = markResult(
    { ...row },
    { ok: false, unknown: false, error: { status: 400, code: "STAFF_PHONE_SAMPLE" } },
    1000,
  );
  assert.equal(refused.phase, "failed");
  const unknown = markResult(
    { ...row },
    { ok: false, unknown: true, error: { code: "TELNYX_TIMEOUT" } },
    1000,
  );
  assert.equal(unknown.phase, "failed_unknown");
});
