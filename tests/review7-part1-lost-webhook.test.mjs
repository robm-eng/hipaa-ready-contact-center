import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
process.env.CC_PERSON_LOGIN = "0";
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;
delete process.env.CC_RECORDING_BUCKET;
delete process.env.CC_RECORDING_REGION;
delete process.env.CC_RECORDING_ENDPOINT;

const { sql } = await import("../lib/db.mjs");
const { ensureRuntime, resetRuntimeForTests } = await import("./helpers/center-harness.mjs");
const {
  saveRecordingSettings,
  setRecordingStorageSettingCheckForTests,
} = await import("../lib/recording/settings.mjs");
setRecordingStorageSettingCheckForTests(() => ({ ok: true }));
const { getRecordingRow } = await import("../lib/recording/calls.mjs");
const { createRecordingDueHook } = await import("../lib/recording/due-hook.mjs");
const { runRecordingMinuteTick, LOST_WEBHOOK_GRACE_MS } = await import(
  "../lib/recording/minute-job.mjs"
);

const BUCKET_ENV = {
  CC_RECORDING_BUCKET: "care-bucket",
  CC_RECORDING_REGION: "us-central-1",
  CC_RECORDING_ENDPOINT: "https://storage.example",
  TELNYX_API_KEY: "test-key",
};

test("review 7 part 1: a real Center call whose saved webhook was lost asks Telnyx after grace and recovers the file", async () => {
  await resetRuntimeForTests();
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
  const previous = {};
  for (const [key, value] of Object.entries(BUCKET_ENV)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    await saveRecordingSettings(
      { recordCalls: true, transcriptsEnabled: false },
      { env: process.env },
    );
    const app = await ensureRuntime({ start: false });
    await app.submit({ type: "recording.settings", internal: true, recordCalls: true, noticeText: "" });
    await app.submit({
      type: "call.enqueueInbound",
      input: {
        caller_number: "+12125550100",
        destination_number: "+12028675300",
        queue_id: "q_intake",
        call_control_id: "cc-review7-lost",
      },
    });
    let state = app.center.read();
    const callId = Object.keys(state).find((key) => key.startsWith("call:")).slice(5);
    await app.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
    await app.submit({
      type: "call.onAgentAnswered",
      sessionId: callId,
      callControlId: "cc-review7-agent",
    });
    await app.submit({ type: "call.onBridged", sessionId: callId });
    await app.submit({
      type: "call.recordingResult",
      callId,
      command: "record_start",
      ok: true,
    });
    const call = app.center.read()[`call:${callId}`];
    assert.equal(call.recording.status, "on");
    const recordingId = call.recording.id;

    const now = 1_700_000_000_000;
    const hook = createRecordingDueHook({
      submit: (event) => app.center.submit(event),
      read: () => app.center.read(),
      env: () => process.env,
      clock: () => now,
      minuteMs: Number.MAX_SAFE_INTEGER,
      settingsMs: Number.MAX_SAFE_INTEGER,
    });
    await hook(now);
    await app.submit({
      type: "call.hangupReceived",
      callControlId: "cc-review7-lost",
      hangupCause: "normal_clearing",
    });
    const endedAt = now + 1000;
    await hook(endedAt);
    const before = await getRecordingRow(recordingId);
    assert.ok(before.call_ended_at, "due work records the ended call on the row");

    const client = {
      calls: { list: [] },
      async listCallRecordings(query) {
        this.calls.list.push(query);
        return {
          data: [
            {
              id: "telnyx-rec-review7-lost",
              status: "completed",
              download_urls: { wav: "s3://care-bucket/lost/review7.wav" },
              recording_started_at: new Date(now + 10_000).toISOString(),
              recording_ended_at: new Date(endedAt).toISOString(),
            },
          ],
        };
      },
    };
    await runRecordingMinuteTick({
      now: endedAt + LOST_WEBHOOK_GRACE_MS + 1000,
      env: process.env,
      client,
    });
    assert.equal(client.calls.list.length, 1, "the minute job asks Telnyx for the lost file");
    const after = await getRecordingRow(recordingId);
    assert.equal(after.status, "completed");
    assert.equal(after.bucket_path, "lost/review7.wav");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
