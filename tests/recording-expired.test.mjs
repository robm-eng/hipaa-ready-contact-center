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
  setRecordingStorageFactoryForTests,
  setRecordingStorageSettingCheckForTests,
} = await import("../lib/recording/settings.mjs");
setRecordingStorageSettingCheckForTests(() => ({ ok: true }));
const { handleRecordingSaved } = await import("../lib/recording/files.mjs");
const { getRecordingRow } = await import("../lib/recording/calls.mjs");
const { startTestRecording } = await import("./helpers/recording-fixture.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { GET: listGET } = await import("../app/api/recordings/route.js");
const { GET: playbackGET } = await import("../app/api/recordings/[id]/playback/route.js");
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

test("expired recording gives no transcript, is not playable, and returns the same 410 as playback", async () => {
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
    await saveRecordingSettings({ recordCalls: true, transcriptsEnabled: true }, { env: process.env });
    await startTestRecording({
      callId: "call-expired-1",
      customerCallControlId: "cc-expired-1",
      env: process.env,
    });
    const started = await getRecordingRow(
      (await sql("select id from call_recordings where call_id = $1", ["call-expired-1"]))[0].id,
    );
    await handleRecordingSaved(
      {
        client_state: started.client_state,
        call_leg_id: "leg-expired-1",
        call_session_id: "sess-expired-1",
        recording_started_at: "2026-12-24T10:00:00.000Z",
        recording_ended_at: "2026-12-24T10:00:10.000Z",
        recording_urls: { wav: "s3://care-bucket/recordings/expired-1.wav" },
      },
      { env: process.env, now: Date.parse("2026-12-24T10:00:12.000Z") },
    );
    const done = await getRecordingRow(started.id);
    assert.equal(done.status, "completed");
    const transcriptFile = Buffer.from(
      JSON.stringify({
        version: 1,
        engine: "omi-health/omi-med-stt-v1",
        seconds: 10,
        turns: [{ start: 0, end: 1, speaker: "caller", text: "Expired words" }],
      }),
    );
    const files = new Map([
      ["recordings/expired-1.wav", Buffer.from("audio")],
      [done.transcript_path, transcriptFile],
    ]);
    setRecordingStorageFactoryForTests(() => memoryStorage(files));
    await sql(
      "update call_recordings set transcript_status = 'ready', expires_at = $1 where id = $2",
      [new Date(Date.now() - 60_000).toISOString(), done.id],
    );
    const supervisor = await signedInUser({
      username: "rec.expired.sup",
      role: "supervisor",
      displayName: "rec.expired.sup",
    });
    const req = (url) =>
      new Request(url, {
        headers: { host: "127.0.0.1:3100", cookie: supervisor.cookie },
      });

    const playback = await playbackGET(
      req(`http://127.0.0.1:3100/api/recordings/${done.id}/playback`),
      { params: Promise.resolve({ id: done.id }) },
    );
    assert.equal(playback.status, 410);
    const playbackBody = await playback.json();
    assert.equal(playbackBody.error, "This recording has expired.");

    const transcript = await transcriptGET(
      req(`http://127.0.0.1:3100/api/recordings/${done.id}/transcript`),
      { params: Promise.resolve({ id: done.id }) },
    );
    assert.equal(transcript.status, 410);
    assert.deepEqual(await transcript.json(), playbackBody);

    const listed = await listGET(req("http://127.0.0.1:3100/api/recordings?callId=call-expired-1"));
    assert.equal(listed.status, 200);
    const [recording] = (await listed.json()).recordings;
    assert.equal(recording.id, done.id);
    assert.equal(recording.playable, false);
    assert.equal(recording.transcript_available, false);
  } finally {
    setRecordingStorageFactoryForTests(null);
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
