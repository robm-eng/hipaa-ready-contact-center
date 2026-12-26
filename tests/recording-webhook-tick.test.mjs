import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.TELNYX_API_KEY;
delete process.env.CC_RECORDING_BUCKET;
delete process.env.CC_RECORDING_REGION;
delete process.env.CC_RECORDING_ENDPOINT;

const { sql } = await import("../lib/db.mjs");
const {
  saveRecordingSettings,
  getRecordingSettings,
  setRecordingStorageSettingCheckForTests,
} = await import("../lib/recording/settings.mjs");
// The Telnyx storage-setting on-switch check has its own suite; these tests
// cover the rest of the recording behaviour.
setRecordingStorageSettingCheckForTests(() => ({ ok: true }));
const { recordingForCall } = await import("../lib/recording/calls.mjs");
const { startTestRecording } = await import("./helpers/recording-fixture.mjs");
const { runRecordingMinuteTick } = await import("../lib/recording/minute-job.mjs");
const { handleVoiceWebhook, resetRuntimeForTests } = await import(
  "./helpers/center-harness.mjs"
);

const BUCKET_ENV = {
  CC_RECORDING_BUCKET: "care-bucket",
  CC_RECORDING_REGION: "us-central-1",
  CC_RECORDING_ENDPOINT: "https://storage.example",
  TELNYX_API_KEY: "test-key",
};

function withEnv(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    });
}

function voiceEvent(id, eventType, payload) {
  return { data: { id, event_type: eventType, payload } };
}

function savedPayload(row, wav = "s3://care-bucket/recordings/leg-1.wav") {
  return {
    client_state: row.client_state,
    call_leg_id: "leg-w1",
    call_session_id: "sess-w1",
    recording_started_at: "2026-12-24T10:00:00.000Z",
    recording_ended_at: "2026-12-24T10:00:42.000Z",
    recording_urls: { wav, mp3: "https://example.invalid/rec.mp3" },
  };
}

async function startRow(callId) {
  await withEnv(BUCKET_ENV, async () => {
    await startTestRecording({
      callId,
      customerCallControlId: `cc-${callId}`,
      env: process.env,
    });
  });
  const rows = await sql("select * from call_recordings where call_id = $1", [callId]);
  return rows[0];
}

test("voice webhook routes recording saved/error to recordings without logging noise rows", async () => {
  await resetRuntimeForTests();
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
  await sql("delete from webhook_events");
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings(
      { recordCalls: true, transcriptsEnabled: true },
      { env: process.env },
    );

    // Unknown recording: acknowledged, harmless, no noise row.
    const unknown = await handleVoiceWebhook(
      voiceEvent("evt-rec-unknown", "call.recording.saved", {}),
    );
    assert.equal(unknown.ok, true);
    assert.equal(unknown.ignored, true);
    assert.equal((await sql("select * from webhook_events")).length, 0);

    // Saved event stores only the bucket path.
    const row = await startRow("call-web-saved");
    const saved = await handleVoiceWebhook(
      voiceEvent("evt-rec-saved-1", "call.recording.saved", savedPayload(row)),
    );
    assert.equal(saved.ok, true);
    assert.equal(saved.saved, true);
    assert.equal((await recordingForCall("call-web-saved")).status, "completed");
    const stored = (await sql("select * from call_recordings where id = $1", [row.id]))[0];
    assert.equal(stored.bucket_path, "recordings/leg-1.wav");
    assert.equal(JSON.stringify(stored).includes("example.invalid"), false);

    // Replayed saved event and late error are harmless.
    const replay = await handleVoiceWebhook(
      voiceEvent("evt-rec-saved-1", "call.recording.saved", savedPayload(row)),
    );
    assert.equal(replay.ok, true);
    assert.equal(replay.duplicate ?? replay.saved, true);
    const lateError = await handleVoiceWebhook(
      voiceEvent("evt-rec-late-error", "call.recording.error", {
        client_state: row.client_state,
        reason: "Internal server error",
      }),
    );
    assert.equal(lateError.ok, true);
    assert.equal(lateError.ignored, "already_saved");
    assert.equal((await recordingForCall("call-web-saved")).status, "completed");

    // Error before saved marks failed, then a later saved becomes completed.
    const orderRow = await startRow("call-web-order");
    const errorFirst = await handleVoiceWebhook(
      voiceEvent("evt-rec-order-error", "call.recording.error", {
        client_state: orderRow.client_state,
        reason: "Failed to authorize with storage using custom credentials",
      }),
    );
    assert.equal(errorFirst.failed, true);
    assert.match(errorFirst.reason, /refused the upload/i);
    assert.equal((await recordingForCall("call-web-order")).status, "failed");
    const savedAfter = await handleVoiceWebhook(
      voiceEvent(
        "evt-rec-order-saved",
        "call.recording.saved",
        savedPayload(orderRow, "s3://care-bucket/late/order.wav"),
      ),
    );
    assert.equal(savedAfter.saved, true);
    assert.equal((await recordingForCall("call-web-order")).status, "completed");

    // A saved file outside our bucket is failed, turns recording off and
    // leaves the plain admin warning. Placed last because recording stays off.
    const foreignRow = await startRow("call-web-foreign");
    const foreign = await handleVoiceWebhook(
      voiceEvent(
        "evt-rec-foreign",
        "call.recording.saved",
        savedPayload(foreignRow, "s3://other-bucket/recordings/leg-2.wav"),
      ),
    );
    assert.equal(foreign.failed, true);
    assert.equal(foreign.recordingDisabled, true);
    const foreignShape = await recordingForCall("call-web-foreign");
    assert.equal(foreignShape.status, "failed");
    assert.match(foreignShape.failure_reason, /configured bucket/i);
    assert.match(foreignShape.failure_reason, /turned off/i);
    assert.equal(foreignShape.playable, false);
    assert.equal((await getRecordingSettings(process.env)).recordCalls, false);
    const nextStart = await startTestRecording({
      callId: "call-web-after-foreign",
      customerCallControlId: "cc-after-foreign",
      env: process.env,
    });
    assert.equal(nextStart.skipped, true);
    assert.equal(nextStart.reason, "recording_off");

    assert.equal((await sql("select * from webhook_events")).length, 0);
  });
});

// Replaced the old 2-minute grace assertion: point 9 now asks Telnyx after
// the grace time and only fails a lost recording after 15 minutes when
// Telnyx has nothing. The fake-client lookup path is covered in
// recording-store.test.mjs.
test("every-minute recording job fails a lost recording only after 15 minutes with nothing from Telnyx", async () => {
  await resetRuntimeForTests();
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
  const t0 = Date.now() - 16 * 60 * 1000;
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    await startTestRecording({
      callId: "call-job-lost",
      customerCallControlId: "cc-job-lost",
      callLegId: "leg-job-lost",
      env: process.env,
      now: t0,
    });
  });
  await sql(
    "update call_recordings set call_ended_at = $1, expires_at = $2 where call_id = 'call-job-lost'",
    [new Date(t0 + 5000).toISOString(), new Date(Date.now() + 86400 * 1000).toISOString()],
  );
  await withEnv({ ...BUCKET_ENV, TELNYX_API_KEY: undefined }, async () => {
    const stats = await runRecordingMinuteTick({ now: Date.now() });
    assert.equal(stats.lost_marked, 1);
    const shape = await recordingForCall("call-job-lost");
    assert.equal(shape.status, "failed");
    assert.match(shape.failure_reason, /never arrived/i);
  });
});
