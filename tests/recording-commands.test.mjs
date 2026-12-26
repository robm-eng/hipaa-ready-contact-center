import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { createSender, commandFollowUps } from "../lib/center/sender.mjs";
import {
  addCommands,
  commandKey,
  dueCommands,
  failureFollowUps,
  markResult,
  supersedePendingRecording,
} from "../lib/center/outbox.mjs";
import { executeSavedCommand } from "../lib/center/execute.mjs";
import { applyCallRecording, recordingPlans } from "../lib/center/recording.mjs";
import { toCommandSpec } from "../lib/center/lines.mjs";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";

function quietLogger() {
  return { warn() {}, info() {}, error() {} };
}

function testPlans() {
  return {
    ...recordingPlans(),
    "test.cmd": (state, event) => ({ commands: event.commands ?? [], result: { ok: true } }),
    "test.record": (state, event, now) =>
      applyCallRecording(state, event.callId, event.action ?? event, now),
  };
}

function recordingCall(status = "on", extra = {}) {
  const recording =
    status === null
      ? null
      : {
          status,
          staff_paused: false,
          hold_paused: false,
          wanted: false,
          attempts: 0,
          started_at: status === "on" || status === "paused" ? new Date(1000).toISOString() : null,
          leg: "cc-caller",
          ...extra,
        };
  return {
    "call:c1": {
      id: "c1",
      direction: "inbound",
      state: "bridged",
      connected_at: new Date(1000).toISOString(),
      agent_id: "agt_maya",
      parts: [],
      recording,
    },
    "leg:leg-caller": {
      id: "leg-caller",
      work_item_id: "c1",
      leg_role: "customer",
      call_control_id: "cc-caller",
      state: "answered",
    },
    "recording:settings": { recordCalls: true, noticeText: "", version: 1 },
  };
}

async function openTestCenter(records = {}, nowRef = { value: 1000 }) {
  const store = new MemoryStore({
    records: { meta: { schema: 1, outboxSeq: 0 }, ...records },
  });
  const center = await openCenter({
    store,
    plans: testPlans(),
    clock: () => nowRef.value,
  });
  return { center, store, nowRef };
}

function recordStartSpec(callId = "c1", extra = {}) {
  return toCommandSpec({
    type: "record_start",
    callId,
    leg: "cc-caller",
    commandId: `rec-${callId}-start`,
    params: { format: "wav", channels: "dual", play_beep: false },
    clientState: "eyJyb2xlIjoicmVjb3JkaW5nIn0=",
    ...extra,
  });
}

test("recording result reconciles supervision saved on an ended call", async () => {
  const records = recordingCall();
  const call = records["call:c1"];
  call.state = "ended";
  call.ended_at = new Date(2000).toISOString();
  call.disposition = "Resolved";
  call.supervision = [
    {
      id: "sv_1",
      supervisor_id: "agt_luis",
      name: "Luis Ortega",
      mode: "listen",
      target_id: null,
      state: "active",
      started_at: new Date(500).toISOString(),
      socket: 1,
      joined_at: null,
      connected_at: new Date(500).toISOString(),
    },
  ];
  const { center } = await openTestCenter(records);
  const res = await center.submit({
    id: "rec-res-1",
    type: "call.recordingResult",
    callId: "c1",
    command: "record_stop",
    ok: true,
  });
  assert.equal(res.result.ok, true);
  const after = center.read();
  assert.deepEqual(after["call:c1"].supervision, []);
  const rows = Object.values(after).filter(
    (row) => row?.kind === "audit" && row.audit?.action === "supervision.ended",
  );
  assert.equal(rows.length, 1);
  assert.equal(rows[0].audit.resource, "c1");
  const bodies = Object.values(after).filter(
    (row) => row?.kind === "relay_control" && row.callId === "c1",
  );
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0].body.listen, []);
});

test("outbox: recording commands keep their own command_id and delayMs", () => {
  const state = { meta: { schema: 1, outboxSeq: 0 } };
  const added = addCommands(
    state,
    [
      recordStartSpec(),
      toCommandSpec({
        type: "record_pause",
        callId: "c1",
        leg: "cc-caller",
        commandId: "rec-c1-pause-1",
        delayMs: 1000,
      }),
    ],
    10_000,
  );
  assert.equal(added.commands[0].id, "cmd_1");
  assert.equal(added.commands[0].commandId, "rec-c1-start");
  assert.equal(added.commands[0].atMostOnce, false);
  // A newer wish for the same call supersedes the older not-yet-sent row.
  assert.equal(added.changes[commandKey("cmd_1")].phase, "superseded");
  assert.equal(added.commands[1].id, "cmd_2");
  assert.equal(added.commands[1].commandId, "rec-c1-pause-1");
  assert.equal(added.commands[1].nextAttemptAt, 11_000);
  const saved = { ...state, meta: { schema: 1, outboxSeq: 2 }, ...added.changes };
  assert.deepEqual(dueCommands(saved, 10_500), []);
  assert.deepEqual(
    dueCommands(saved, 11_000).map((row) => row.id),
    ["cmd_2"],
  );
  const manual = supersedePendingRecording(saved, "c1");
  assert.equal(manual[commandKey("cmd_2")].phase, "superseded");
});

test("outbox: a refused recording result says refused, a timed out one says retry", () => {
  const state = { meta: { schema: 1, outboxSeq: 0 } };
  const added = addCommands(state, [recordStartSpec()], 1000);
  const row = added.commands[0];
  const refused = markResult(row, { ok: false, error: "http_422", terminal: true, refused: true }, 1100);
  assert.equal(refused.phase, "failed");
  assert.equal(refused.refused, true);
  assert.deepEqual(failureFollowUps(row, refused), [
    {
      type: "call.recordingResult",
      callId: "c1",
      command: "record_start",
      commandId: "rec-c1-start",
      ok: false,
      refused: true,
      error: "http_422",
      leg: "cc-caller",
    },
  ]);
  const expired = markResult(row, { ok: false, unknown: true, error: "expired" }, 40_000);
  assert.equal(expired.phase, "expired");
  assert.equal(expired.refused, undefined);
  assert.deepEqual(failureFollowUps(row, expired), [
    {
      type: "call.recordingResult",
      callId: "c1",
      command: "record_start",
      commandId: "rec-c1-start",
      ok: false,
      retry: true,
      error: "expired",
      leg: "cc-caller",
    },
  ]);
});

test("answer turn: start is saved with the call recording in one saved turn", async () => {
  const records = {};
  delete records["call:c1"];
  const seeded = recordingCall(null);
  const { center } = await openTestCenter(seeded);
  const before = center.read();
  assert.equal(before["call:c1"].recording, null);
  const result = await center.submit({
    type: "test.record",
    callId: "c1",
    action: { type: "answer", who: "staff", at: 1000, leg: "cc-caller" },
  });
  const after = center.read();
  assert.equal(after["call:c1"].recording.status, "starting");
  assert.equal(after["call:c1"].recording.leg, "cc-caller");
  assert.equal(result.commandIds.length, 1);
  const row = after[commandKey(result.commandIds[0])];
  assert.equal(row.command, "record_start");
  assert.equal(row.commandId, "rec-c1-start");
  assert.equal(row.params.format, "wav");
  assert.equal(row.params.channels, "dual");
  assert.equal(row.params.play_beep, false);
  assert.equal(row.params.leg, "cc-caller");
  assert.equal(row.params.callControlId, "cc-caller");
  assert.equal(row.params.commandId, "rec-c1-start");
  assert.ok(row.params.client_state);
  assert.equal(row.result, null);
});

test("answer turn with recording off saves nothing and adds no command", async () => {
  const seeded = recordingCall(null);
  seeded["recording:settings"] = { recordCalls: false, noticeText: "x", version: 3 };
  const { center, store } = await openTestCenter(seeded);
  const beforeVersion = center.version;
  const result = await center.submit({
    type: "test.record",
    callId: "c1",
    action: { type: "answer", who: "staff", at: 1000, leg: "cc-caller" },
  });
  assert.equal(result.version, beforeVersion);
  assert.equal(result.commandIds.length, 0);
  assert.equal(center.read()["call:c1"].recording, null);
  assert.equal((await store.load()).version, beforeVersion);
});

test("sender: recording goes out after the sound and playback_stop, not before", async () => {
  const { center } = await openTestCenter({
    ...recordingCall("starting"),
    "recording:settings": { recordCalls: false, noticeText: "", version: 1 },
  });
  await center.submit({
    type: "test.cmd",
    commands: [
      { kind: "relay_control", callId: "c1", body: { talk: [], hold: false } },
      {
        kind: "command",
        command: "playback_stop",
        callId: "c1",
        params: { type: "playback_stop", sessionId: "c1", callControlId: "cc-caller" },
      },
      recordStartSpec(),
    ],
  });
  const events = [];
  const sender = createSender({
    center,
    clock: () => 1000,
    timeoutMs: 500,
    logger: quietLogger(),
    execute: async (row) => {
      const name = row.kind === "command" ? row.command : row.kind;
      events.push(`${name}:start`);
      const wait = name === "relay_control" ? 25 : name === "playback_stop" ? 10 : 0;
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      events.push(`${name}:end`);
      if (name === "record_start") return { recorded: true, action: "record_start" };
      if (name === "playback_stop") return { playbackStopped: true };
      return { relay: true };
    },
  });
  const result = await sender.runOnce(1000);
  assert.equal(result.rows, 3);
  assert.ok(events.indexOf("record_start:start") > events.indexOf("relay_control:end"));
  assert.ok(events.indexOf("record_start:start") > events.indexOf("playback_stop:end"));
  const call = center.read()["call:c1"];
  assert.equal(call.recording.status, "on");
  assert.equal(call.recording.started_at, new Date(1000).toISOString());
});

test("sender: accepted record_start marks the call recording on and demo simulates it", async () => {
  const { center } = await openTestCenter({
    ...recordingCall("starting"),
    "recording:settings": { recordCalls: false, noticeText: "", version: 1 },
  });
  await center.submit({ type: "test.cmd", commands: [recordStartSpec()] });
  const sender = createSender({
    center,
    clock: () => 5000,
    timeoutMs: 500,
    logger: quietLogger(),
    execute: async () => ({ recorded: true, action: "record_start" }),
  });
  await sender.runOnce(5000);
  let records = center.read();
  assert.equal(records["call:c1"].recording.status, "on");
  assert.equal(records["call:c1"].recording.started_at, new Date(5000).toISOString());
  assert.equal(Object.keys(records).some((key) => key.startsWith("cmd:")), false);

  const second = await openTestCenter({
    ...recordingCall("starting"),
    "recording:settings": { recordCalls: false, noticeText: "", version: 1 },
  });
  await second.center.submit({ type: "test.cmd", commands: [recordStartSpec()] });
  const demo = createSender({
    center: second.center,
    clock: () => 6000,
    timeoutMs: 500,
    logger: quietLogger(),
    execute: (row) => executeSavedCommand(row, { mode: "demo", settings: { mode: "demo" } }),
  });
  await demo.runOnce(6000);
  records = second.center.read();
  assert.equal(records["call:c1"].recording.status, "on");
  const follow = commandFollowUps(
    { kind: "command", callId: "c1", command: "record_start", params: { type: "record_start", sessionId: "c1" } },
    { simulated: true, command: "record_start" },
  );
  assert.equal(follow[0].type, "call.recordingResult");
  assert.equal(follow[0].ok, true);
  assert.equal(follow[0].simulated, true);
  assert.equal(follow[0].commandId, null);
});

test("sender: a refused pause is tried again at 1 s and 3 s with fresh command ids", async () => {
  const nowRef = { value: 1000 };
  const { center } = await openTestCenter({ ...recordingCall("on") }, nowRef);
  await center.submit({
    type: "test.record",
    callId: "c1",
    action: { type: "hold", held: true, at: 1000 },
  });
  let records = center.read();
  assert.equal(records["call:c1"].recording.hold_paused, true);
  assert.equal(records["call:c1"].recording.wanted, true);
  assert.equal(records["call:c1"].recording.status, "on");
  const commandIds = [];
  const sender = createSender({
    center,
    clock: () => nowRef.value,
    timeoutMs: 500,
    logger: quietLogger(),
    execute: async (row) => {
      commandIds.push(row.commandId);
      throw Object.assign(new Error("refused"), { status: 422, code: "http_422" });
    },
  });
  await sender.runOnce(nowRef.value);
  records = center.read();
  assert.equal(records["call:c1"].recording.status, "on");
  assert.equal(records["call:c1"].recording.attempts, 1);
  let rows = Object.values(records).filter((row) => row?.command === "record_pause");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].nextAttemptAt, 2000);
  const firstRetryId = rows[0].commandId;
  assert.notEqual(firstRetryId, commandIds[0]);

  nowRef.value = 1999;
  await sender.runOnce(nowRef.value);
  assert.equal(commandIds.length, 1);
  assert.deepEqual(await center.due(nowRef.value), []);

  nowRef.value = 2000;
  await sender.runOnce(nowRef.value);
  assert.equal(commandIds.length, 2);
  assert.equal(commandIds[1], firstRetryId);
  records = center.read();
  assert.equal(records["call:c1"].recording.status, "on");
  assert.equal(records["call:c1"].recording.attempts, 2);
  rows = Object.values(records).filter((row) => row?.command === "record_pause");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].nextAttemptAt, 4000);
  assert.notEqual(rows[0].commandId, firstRetryId);

  nowRef.value = 3000;
  await sender.runOnce(nowRef.value);
  assert.equal(commandIds.length, 2);

  nowRef.value = 4000;
  await sender.runOnce(nowRef.value);
  assert.equal(commandIds.length, 3);
  records = center.read();
  assert.equal(records["call:c1"].recording.status, "on");
  assert.equal(records["call:c1"].recording.attempts, 2);
  rows = Object.values(records).filter(
    (row) => row?.command === "record_pause" && row.phase !== "failed",
  );
  assert.equal(rows.length, 0);
  assert.equal(new Set(commandIds).size, 3);
  assert.equal(center.read()["call:c1"].recording.attempts, 2);
  // Third acceptance clears the wish only through the accepted resume path;
  // the refused pause never moved the accepted status.
  assert.equal(center.read()["call:c1"].recording.wanted, true);
});

test("sender: 5xx keeps the same pause row and command_id and does not leave a duplicate", async () => {
  const nowRef = { value: 1000 };
  const { center } = await openTestCenter({ ...recordingCall("on") }, nowRef);
  await center.submit({
    type: "test.record",
    callId: "c1",
    action: { type: "hold", held: true, at: 1000 },
  });
  const seen = [];
  let fail = true;
  const sender = createSender({
    center,
    clock: () => nowRef.value,
    timeoutMs: 500,
    logger: quietLogger(),
    execute: async (row) => {
      seen.push({ id: row.id, commandId: row.commandId });
      if (fail) throw Object.assign(new Error("server error"), { status: 500, code: "http_500" });
      return { recorded: true, action: "record_pause" };
    },
  });
  await sender.runOnce(1000);
  await sender.runOnce(1000);
  let records = center.read();
  assert.equal(records["call:c1"].recording.status, "on");
  const pauseRows = Object.values(records).filter((row) => row?.command === "record_pause");
  assert.equal(pauseRows.length, 1);
  assert.equal(pauseRows[0].phase, "due");
  assert.equal(pauseRows[0].attempts, 2);
  assert.equal(pauseRows[0].commandId, "rec-c1-pause-1000-0-0");
  assert.equal(seen[0].commandId, seen[1].commandId);
  fail = false;
  await sender.runOnce(1000);
  records = center.read();
  assert.equal(records["call:c1"].recording.status, "paused");
  assert.equal(records["call:c1"].recording.attempts, 0);
  assert.equal(seen.length, 3);
  assert.equal(new Set(seen.map((call) => call.commandId)).size, 1);
  assert.equal(new Set(seen.map((call) => call.id)).size, 1);
});

test("center due: an expired record_start marks a starting recording failed", async () => {
  const nowRef = { value: 1000 };
  const { center } = await openTestCenter({
    ...recordingCall("starting"),
    "recording:settings": { recordCalls: false, noticeText: "", version: 1 },
  }, nowRef);
  const submitted = await center.submit({ type: "test.cmd", commands: [recordStartSpec()] });
  assert.equal(submitted.commandIds.length, 1);
  nowRef.value = 31_000;
  const due = await center.due(nowRef.value);
  assert.deepEqual(due, []);
  const records = center.read();
  assert.equal(records["call:c1"].recording.status, "failed");
  assert.equal(records[commandKey(submitted.commandIds[0])], undefined);
});

test("dispatch: record actions send documented bodies and stable command ids", async () => {
  const calls = { start: [], pause: [], resume: [], stop: [] };
  const client = {
    async startRecording(leg, body) {
      calls.start.push({ leg, body });
      return { data: {} };
    },
    async pauseRecording(leg, body) {
      calls.pause.push({ leg, body });
      return { data: {} };
    },
    async resumeRecording(leg, body) {
      calls.resume.push({ leg, body });
      return { data: {} };
    },
    async stopRecording(leg, body) {
      calls.stop.push({ leg, body });
      return { data: {} };
    },
  };
  const makeRow = (type, extra = {}) => ({
    id: "cmd_1",
    kind: "command",
    callId: "c1",
    command: type,
    commandId: extra.commandId ?? "rec-c1-start",
    params: {
      type,
      sessionId: "c1",
      callId: "c1",
      leg: "cc-caller",
      callControlId: "cc-caller",
      ...extra,
    },
  });
  const deps = { client, liveReady: true, settings: {} };
  const started = await executeSavedCommand(makeRow("record_start", { client_state: "c3RhdGU=" }), deps);
  assert.equal(started.recorded, true);
  assert.deepEqual(calls.start, [
    {
      leg: "cc-caller",
      body: {
        format: "wav",
        channels: "dual",
        play_beep: false,
        client_state: "c3RhdGU=",
        command_id: "rec-c1-start",
      },
    },
  ]);
  await executeSavedCommand(
    makeRow("record_pause", { commandId: "rec-c1-pause-1" }),
    deps,
  );
  await executeSavedCommand(
    makeRow("record_resume", { commandId: "rec-c1-resume-1" }),
    deps,
  );
  await executeSavedCommand(
    makeRow("record_stop", { commandId: "rec-c1-stop-1", client_state: "c3RhdGU=" }),
    deps,
  );
  assert.deepEqual(calls.pause[0], {
    leg: "cc-caller",
    body: { command_id: "rec-c1-pause-1" },
  });
  assert.deepEqual(calls.resume[0], {
    leg: "cc-caller",
    body: { command_id: "rec-c1-resume-1" },
  });
  assert.deepEqual(calls.stop[0], {
    leg: "cc-caller",
    body: { command_id: "rec-c1-stop-1", client_state: "c3RhdGU=" },
  });

  const endedClient = {
    async stopRecording() {
      throw Object.assign(new Error("Call has already ended"), { code: "90018", status: 400 });
    },
  };
  const ended = await executeSavedCommand(
    makeRow("record_stop", { commandId: "rec-c1-stop-2" }),
    { client: endedClient, liveReady: true, settings: {} },
  );
  assert.equal(ended.recorded, true);
  assert.equal(ended.alreadyEnded, true);
});

test("telnyx client: custom storage read drops secrets and uses the connection route", async () => {
  const requests = [];
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    baseUrl: "http://127.0.0.1:9998/v2",
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init.method });
      return new Response(
        JSON.stringify({
          data: {
            backend: "s3",
            configuration: {
              bucket: "aic-recordings",
              region: "us-east-1",
              aws_secret_access_key: "super-secret",
            },
          },
          connection_id: "conn-1",
          record_type: "custom_storage_credentials",
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    },
  });
  const answer = await client.getCustomStorageCredentials("conn-1");
  assert.equal(requests[0].method, "GET");
  assert.match(requests[0].url, /\/custom_storage_credentials\/conn-1$/);
  assert.equal(answer.data.backend, "s3");
  assert.deepEqual(answer.data.configuration, { backend: null, bucket: "aic-recordings" });
  assert.equal(JSON.stringify(answer).includes("super-secret"), false);
});

test("telnyx client sends documented recording bodies and recording list/delete routes", async () => {
  const requests = [];
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    baseUrl: "http://127.0.0.1:9999/v2",
    fetchImpl: async (url, init) => {
      requests.push({ url, method: init.method, body: init.body ? JSON.parse(init.body) : null });
      return new Response(JSON.stringify({ data: {} }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  await client.startRecording("cc-1", { command_id: "rec-1-start" });
  assert.equal(requests[0].method, "POST");
  assert.equal(requests[0].url, "http://127.0.0.1:9999/v2/calls/cc-1/actions/record_start");
  assert.equal(requests[0].body.format, "wav");
  assert.equal(requests[0].body.channels, "dual");
  assert.equal(requests[0].body.play_beep, false);
  assert.equal(requests[0].body.command_id, "rec-1-start");
  await client.pauseRecording("cc-1", { command_id: "p-1" });
  await client.resumeRecording("cc-1", { command_id: "r-1" });
  await client.stopRecording("cc-1", { command_id: "s-1" });
  assert.equal(requests[1].body.command_id, "p-1");
  assert.equal(requests[2].body.command_id, "r-1");
  assert.equal(requests[3].body.command_id, "s-1");
  assert.match(requests[1].url, /\/actions\/record_pause$/);
  assert.match(requests[2].url, /\/actions\/record_resume$/);
  assert.match(requests[3].url, /\/actions\/record_stop$/);
  await client.listCallRecordings({ callLegId: "leg-9" });
  assert.equal(requests[4].method, "GET");
  assert.match(requests[4].url, /\/recordings\?filter(%5B|\[)call_leg_id(%5D|\])=leg-9$/);
  await client.deleteCallRecording("rec-9");
  assert.equal(requests[5].method, "DELETE");
  assert.match(requests[5].url, /\/recordings\/rec-9$/);
});
