import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.TELNYX_API_KEY;
delete process.env.CC_RECORDING_BUCKET;
delete process.env.CC_RECORDING_REGION;
delete process.env.CC_RECORDING_ENDPOINT;

const { sql } = await import("../lib/db.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openCenter } = await import("../lib/center/center.mjs");
const { callPlans, seedCallRecords } = await import("../lib/center/calls.mjs");
const { commandKey } = await import("../lib/center/outbox.mjs");
const { webhookPlans } = await import("../lib/center/webhooks.mjs");
const { decodeClientState, encodeClientState } = await import("../lib/client-state.mjs");
const {
  saveRecordingSettings,
  setRecordingStorageSettingCheckForTests,
} = await import("../lib/recording/settings.mjs");
setRecordingStorageSettingCheckForTests(() => ({ ok: true }));
const { createRecordingDueHook } = await import("../lib/recording/due-hook.mjs");
const { handleRecordingSaved } = await import("../lib/recording/files.mjs");

const BUCKET_ENV = {
  CC_RECORDING_BUCKET: "care-bucket",
  CC_RECORDING_REGION: "us-central-1",
  CC_RECORDING_ENDPOINT: "https://storage.example",
  TELNYX_API_KEY: "test-key",
};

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
  return { center, store, now: () => now };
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

test("answer turn mints recording id on call and command; due work writes row; saved webhook completes it", async () => {
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
  await saveRecordingSettings(
    { recordCalls: true, transcriptsEnabled: false },
    { env: BUCKET_ENV },
  );
  const { center, now } = await openCenterWith({
    recordCalls: true,
    noticeText: "",
    version: 1,
  });
  const { callId, bridged } = await answerInbound(center);
  const records = center.read();
  const call = records[`call:${callId}`];
  assert.equal(call.recording.status, "starting");
  assert.match(String(call.recording.id ?? ""), /^rec_/);
  const row = records[commandKey(bridged.commandIds[0])];
  assert.equal(row.command, "record_start");
  assert.equal(row.params.recordingId, call.recording.id);
  const state = decodeClientState(row.params.client_state);
  assert.equal(state.recordingId, call.recording.id);
  assert.equal(state.sessionId, callId);

  const hook = createRecordingDueHook({
    submit: (event) => center.submit(event),
    read: () => center.read(),
    env: () => BUCKET_ENV,
    clock: now,
    minuteMs: Number.MAX_SAFE_INTEGER,
    settingsMs: Number.MAX_SAFE_INTEGER,
  });
  await hook(now());
  const stored = await sql("select * from call_recordings where call_id = $1", [callId]);
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, call.recording.id);
  assert.equal(stored[0].status, "starting");

  await center.submit({
    type: "call.recordingResult",
    callId,
    command: "record_start",
    ok: true,
  });
  assert.equal(center.read()[`call:${callId}`].recording.id, call.recording.id);
  assert.equal(center.read()[`call:${callId}`].recording.status, "on");

  const saved = await handleRecordingSaved(
    {
      client_state: row.params.client_state,
      call_leg_id: "leg-caller-saved",
      call_session_id: "sess-caller-saved",
      recording_started_at: "2026-12-24T10:00:00.000Z",
      recording_ended_at: "2026-12-24T10:00:10.000Z",
      recording_urls: { wav: "s3://care-bucket/recordings/x.wav" },
    },
    { env: BUCKET_ENV, now: now() + 20_000 },
  );
  assert.notEqual(saved.reason, "unknown_recording");
  assert.equal(saved.saved, true);
  const completed = await sql("select * from call_recordings where id = $1", [call.recording.id]);
  assert.equal(completed[0].status, "completed");
  assert.equal(completed[0].bucket_path, "recordings/x.wav");
});

test("saved webhook arriving before the row creates the row from its client_state", async () => {
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
  const clientState = encodeClientState({
    role: "recording",
    sessionId: "call-before-row",
    recordingId: "rec_before_row",
  });
  const saved = await handleRecordingSaved(
    {
      client_state: clientState,
      call_leg_id: "leg-before-row",
      call_session_id: "sess-before-row",
      recording_started_at: "2026-12-24T10:00:00.000Z",
      recording_ended_at: "2026-12-24T10:00:05.000Z",
      recording_urls: { wav: "s3://care-bucket/recordings/before.wav" },
    },
    { env: BUCKET_ENV, now: 1_700_000_000_000 },
  );
  assert.notEqual(saved.reason, "unknown_recording");
  assert.equal(saved.saved, true);
  const rows = await sql("select * from call_recordings where id = $1", ["rec_before_row"]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].call_id, "call-before-row");
  assert.equal(rows[0].status, "completed");
});
