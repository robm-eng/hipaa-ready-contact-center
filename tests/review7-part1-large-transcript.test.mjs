import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
process.env.CC_PERSON_LOGIN = "1";
process.env.CC_SESSION_SECRET = "review7-large-transcript-secret-0123456789abcdef";
delete process.env.TELNYX_API_KEY;
delete process.env.CC_RECORDING_BUCKET;
delete process.env.CC_RECORDING_REGION;
delete process.env.CC_RECORDING_ENDPOINT;

const { sql } = await import("../lib/db.mjs");
const {
  saveRecordingSettings,
  setRecordingStorageFactoryForTests,
  setRecordingStorageSettingCheckForTests,
} = await import("../lib/recording/settings.mjs");
setRecordingStorageSettingCheckForTests(() => ({ ok: true }));
const { handleRecordingSaved } = await import("../lib/recording/files.mjs");
const { getRecordingRow } = await import("../lib/recording/calls.mjs");
const { startTestRecording } = await import("./helpers/recording-fixture.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { GET: transcriptGET } = await import("../app/api/recordings/[id]/transcript/route.js");

function memoryStorage(files) {
  return {
    async read(path, { start = 0, end } = {}) {
      return files.get(path).subarray(start, end);
    },
    async size(path) {
      return files.get(path)?.length ?? null;
    },
    async exists(path) {
      return files.has(path);
    },
    async delete(path) {
      files.delete(path);
    },
    async save(path, body) {
      files.set(path, Buffer.from(body));
    },
  };
}

test("review 7 part 1: a valid saved transcript larger than 2 MB is readable through the route", async () => {
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
  const env = {
    CC_RECORDING_BUCKET: "care-bucket",
    CC_RECORDING_REGION: "us-central-1",
    CC_RECORDING_ENDPOINT: "https://storage.example",
    TELNYX_API_KEY: "test-key",
  };
  const previous = {};
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    await saveRecordingSettings(
      { recordCalls: true, transcriptsEnabled: true },
      { env: process.env },
    );
    await startTestRecording({
      callId: "call-review7-large-transcript",
      customerCallControlId: "cc-review7-large-transcript",
      env: process.env,
    });
    const started = await getRecordingRow(
      (await sql("select id from call_recordings where call_id = $1", [
        "call-review7-large-transcript",
      ]))[0].id,
    );
    const now = Date.now();
    await handleRecordingSaved(
      {
        client_state: started.client_state,
        call_leg_id: "leg-review7-large-transcript",
        call_session_id: "sess-review7-large-transcript",
        recording_started_at: new Date(now - 120_000).toISOString(),
        recording_ended_at: new Date(now - 60_000).toISOString(),
        recording_urls: { wav: "s3://care-bucket/recordings/review7-large.wav" },
      },
      { env: process.env, now },
    );
    const done = await getRecordingRow(started.id);
    const turns = [
      { start: 0, end: 60, speaker: "caller", text: "a".repeat(2 * 1024 * 1024 + 100) },
      { start: 60, end: 61, speaker: "staff", text: "Last turn present" },
    ];
    const transcriptBody = Buffer.from(
      JSON.stringify({ version: 1, engine: "deepgram/nova-3-medical", seconds: 61, turns }),
    );
    const files = new Map([[done.transcript_path, transcriptBody]]);
    setRecordingStorageFactoryForTests(() => memoryStorage(files));
    await sql(
      "update call_recordings set transcript_status = 'ready' where id = $1",
      [done.id],
    );
    const supervisor = await signedInUser({
      username: "review7.large.sup",
      role: "supervisor",
      displayName: "review7.large.sup",
    });
    const response = await transcriptGET(
      new Request(`http://127.0.0.1:3100/api/recordings/${done.id}/transcript`, {
        headers: { host: "127.0.0.1:3100", cookie: supervisor.cookie },
      }),
      { params: Promise.resolve({ id: done.id }) },
    );
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.transcript.turns.length, 2);
    assert.equal(body.transcript.turns[1].text, "Last turn present");
  } finally {
    setRecordingStorageFactoryForTests(null);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
