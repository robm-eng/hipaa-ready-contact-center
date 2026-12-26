// On the live site one database write can take up to 2 s. Record_start leaves
// with the Answer turn and record_pause with the staff press while the
// call_recordings row follows in the due work, never on either path.
import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
for (const name of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_RUNTIME_BINDINGS",
  "CC_RECORDING_BUCKET",
  "CC_RECORDING_REGION",
  "CC_RECORDING_ENDPOINT",
]) {
  delete process.env[name];
}

import { encodeClientState } from "../lib/client-state.mjs";

const { sql } = await import("../lib/db.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openCenter } = await import("../lib/center/center.mjs");
const { callPlans, seedCallRecords } = await import("../lib/center/calls.mjs");
const { commandKey } = await import("../lib/center/outbox.mjs");
const { webhookPlans } = await import("../lib/center/webhooks.mjs");
const { recordingPlans } = await import("../lib/center/recording.mjs");
const { getRecordingRow } = await import("../lib/recording/calls.mjs");
const { handleRecordingSaved } = await import("../lib/recording/files.mjs");
const {
  saveRecordingSettings,
  setRecordingStorageSettingCheckForTests,
} = await import("../lib/recording/settings.mjs");
const { createRecordingDueHook } = await import("../lib/recording/due-hook.mjs");

setRecordingStorageSettingCheckForTests(() => ({ ok: true }));

const BUCKET_ENV = {
  CC_RECORDING_BUCKET: "care-bucket",
  CC_RECORDING_REGION: "us-central-1",
  CC_RECORDING_ENDPOINT: "https://storage.example",
  TELNYX_API_KEY: "test-key",
};

async function openCenterWith(settings) {
  const records = seedCallRecords({ settings: { autoRing: false, softphone: false, mode: "demo" } });
  if (settings) records["recording:settings"] = { ...settings };
  const store = new MemoryStore({ records });
  let now = 1_700_000_000_000;
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...webhookPlans(), ...recordingPlans() },
    clock: () => now,
  });
  return { center, store, clock: () => now };
}

function onlyCallId(records) {
  return Object.keys(records)
    .filter((key) => key.startsWith("call:"))
    .map((key) => key.slice(5))[0];
}

test("record_start leaves with the answer and record_pause with the press while the row follows", async () => {
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
  await saveRecordingSettings(
    { recordCalls: true, transcriptsEnabled: false },
    { env: BUCKET_ENV },
  );
  const { center, clock } = await openCenterWith({
    recordCalls: true,
    noticeText: "",
    version: 1,
  });

  await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
      call_control_id: "cc-late-caller",
    },
  });
  const callId = onlyCallId(center.read());
  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await center.submit({
    type: "call.onAgentAnswered",
    sessionId: callId,
    callControlId: "cc-late-agent",
  });
  const bridged = await center.submit({ type: "call.onBridged", sessionId: callId });
  const records = center.read();
  const startRow = records[commandKey(bridged.commandIds[0])];
  assert.equal(startRow.command, "record_start");
  // No call_recordings row was written on the Answer turn.
  assert.equal((await sql("select id from call_recordings where call_id = $1", [callId])).length, 0);
  await center.submit({
    type: "call.recordingResult",
    callId,
    command: "record_start",
    ok: true,
  });

  const paused = await center.submit({
    type: "recording.pause",
    callId,
    actorId: "agt_maya",
    role: "agent",
  });
  assert.equal(paused.result.ok, true);
  const pauseRows = Object.values(center.read()).filter(
    (row) => row && row.kind === "command" && row.command === "record_pause",
  );
  assert.equal(pauseRows.length, 1);
  assert.equal(pauseRows[0].callId, callId);
  assert.equal(center.read()[`call:${callId}`].recording.status, "on");

  // The due work writes the row beside the call path, keeping the pause wish.
  const hook = createRecordingDueHook({
    submit: (event) => center.submit(event),
    read: () => center.read(),
    env: () => BUCKET_ENV,
    clock,
    minuteMs: Number.MAX_SAFE_INTEGER,
    settingsMs: Number.MAX_SAFE_INTEGER,
  });
  await hook(clock());
  const stored = await getRecordingRow(records[`call:${callId}`].recording.id);
  assert.ok(stored);
  assert.equal(stored.call_id, callId);
  assert.equal(Number(stored.paused_manual), 1);
  assert.equal(stored.client_state, encodeClientState({
    role: "recording",
    sessionId: callId,
    recordingId: records[`call:${callId}`].recording.id,
  }));
});

test("a saved webhook makes a missing recording row instead of losing the file", async () => {
  const recordedId = "rec-hook-missing-1";
  const callId = "call-hook-missing-1";
  const env = {
    CC_RECORDING_BUCKET: "care-bucket",
    CC_RECORDING_REGION: "us-east-1",
    CC_RECORDING_ENDPOINT: "https://s3.example.test",
  };
  const result = await handleRecordingSaved(
    {
      call_leg_id: "leg-hook-missing-1",
      call_session_id: "session-hook-missing-1",
      recording_id: "tx-hook-missing-1",
      client_state: encodeClientState({
        role: "recording",
        sessionId: callId,
        recordingId: recordedId,
      }),
      recording_urls: { wav: `s3://care-bucket/recordings/${callId}.wav` },
      recording_started_at: "2026-12-25T00:00:00.000Z",
      recording_ended_at: "2026-12-25T00:01:00.000Z",
    },
    { env, now: Date.parse("2026-12-25T00:01:01.000Z") },
  );
  assert.equal(result.ok, true);
  assert.equal(result.saved, true);
  const row = await getRecordingRow(recordedId);
  assert.ok(row);
  assert.equal(row.call_id, callId);
  assert.equal(row.status, "completed");
  assert.equal(row.call_leg_id, "leg-hook-missing-1");
});
