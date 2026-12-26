import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.CC_LOCAL_DB_PATH = ":memory:";
process.env.CC_PERSON_LOGIN = "1";
process.env.CC_SESSION_SECRET = "review7-old-faults-secret-0123456789abcdef0123456789";
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;
delete process.env.CC_RECORDING_BUCKET;
delete process.env.CC_RECORDING_REGION;
delete process.env.CC_RECORDING_ENDPOINT;

const { sql } = await import("../lib/db.mjs");
const { ensureRuntime, resetRuntimeForTests, submitEvent, seedCenterRecords } = await import("./helpers/center-harness.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const {
  saveRecordingSettings,
  setRecordingStorageFactoryForTests,
  setRecordingStorageSettingCheckForTests,
} = await import("../lib/recording/settings.mjs");
setRecordingStorageSettingCheckForTests(() => ({ ok: true }));
const { startTestRecording } = await import("./helpers/recording-fixture.mjs");
const { handleRecordingSaved } = await import("../lib/recording/files.mjs");
const { getRecordingRow } = await import("../lib/recording/calls.mjs");
const { POST: pausePOST } = await import("../app/api/recordings/pause/route.js");
const { GET: listGET } = await import("../app/api/recordings/route.js");
const { GET: playbackGET } = await import("../app/api/recordings/[id]/playback/route.js");
const { GET: transcriptGET } = await import("../app/api/recordings/[id]/transcript/route.js");
const { POST: voiceWebhookPOST } = await import("../app/api/telnyx/voice/webhook/route.js");

const keyPair = crypto.generateKeyPairSync("ed25519");
const PUBLIC_KEY = keyPair.publicKey
  .export({ format: "der", type: "spki" })
  .subarray(-32)
  .toString("base64");

const ENV = {
  TELNYX_PUBLIC_KEY: PUBLIC_KEY,
  CC_RECORDING_BUCKET: "care-bucket",
  CC_RECORDING_REGION: "us-central-1",
  CC_RECORDING_ENDPOINT: "https://storage.example",
  TELNYX_API_KEY: "test-key",
};

function signedVoicePost(event) {
  const rawBody = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .sign(null, Buffer.from(`${timestamp}|${rawBody}`), keyPair.privateKey)
    .toString("base64");
  return new Request("http://127.0.0.1:3100/api/telnyx/voice/webhook", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
      "telnyx-timestamp": timestamp,
      "telnyx-signature-ed25519": signature,
    },
    body: rawBody,
  });
}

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

test("review 7 part 1: old faults 5.2-5.4 stay fixed through real routes and a signed hangup webhook", async () => {
  await resetRuntimeForTests();
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
  const previous = {};
  for (const [key, value] of Object.entries(ENV)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    await saveRecordingSettings(
      { recordCalls: true, transcriptsEnabled: false },
      { env: process.env },
    );
    const app = await ensureRuntime({ start: false });
    await seedCenterRecords({ settings: { autoRing: false, softphone: false, mode: "demo" } });
    const submit = (event) => submitEvent(event);
    await submit({ type: "recording.settings", internal: true, recordCalls: true, noticeText: "" });
    await submit({
      type: "call.enqueueInbound",
      input: {
        caller_number: "+12125550100",
        destination_number: "+12028675300",
        queue_id: "q_intake",
        call_control_id: "cc-caller",
      },
    });
    let state = app.center.read();
    const callId = Object.keys(state).find((key) => key.startsWith("call:")).slice(5);
    await submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
    await submit({
      type: "call.onAgentAnswered",
      sessionId: callId,
      callControlId: "cc-agent",
    });
    await submit({ type: "call.onBridged", sessionId: callId });
    await submit({
      type: "call.recordingResult",
      callId,
      command: "record_start",
      ok: true,
    });
    assert.equal(app.center.read()[`call:${callId}`].recording.status, "on");

    // 5.2: pause route works on a Center call and returns the accepted state.
    const maya = await signedInUser({
      username: "review7.pause.maya",
      role: "agent",
      staffId: "agt_maya",
    });
    const paused = await pausePOST(
      new Request("http://127.0.0.1:3100/api/recordings/pause", {
        method: "POST",
        headers: {
          host: "127.0.0.1:3100",
          "content-type": "application/json",
          cookie: maya.cookie,
        },
        body: JSON.stringify({ callId, paused: true }),
      }),
    );
    assert.equal(paused.status, 200);
    const pausedBody = await paused.json();
    assert.equal(pausedBody.accepted, true);
    assert.equal(pausedBody.recording.staff_paused, true);
    assert.equal(pausedBody.recording.status, "on");

    // 5.3: signed caller hangup ends the recording (no lingering "on").
    const hung = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-review7-old-hangup",
          event_type: "call.hangup",
          payload: {
            call_control_id: "cc-caller",
            hangup_cause: "normal_clearing",
            call_leg_id: "leg-review7-caller",
            call_session_id: "sess-review7-caller",
          },
        },
      }),
    );
    assert.equal(hung.status, 200);
    const call = app.center.read()[`call:${callId}`];
    assert.equal(call.state, "ended");
    assert.equal(call.recording.status, "ended");

    // 5.4: expired recording gives the same 410 for transcript and playback,
    // and the list says neither is available.
    await startTestRecording({
      callId: "call-review7-expired",
      customerCallControlId: "cc-review7-expired",
      env: process.env,
    });
    const started = await getRecordingRow(
      (await sql("select id from call_recordings where call_id = $1", ["call-review7-expired"]))[0].id,
    );
    await handleRecordingSaved(
      {
        client_state: started.client_state,
        call_leg_id: "leg-review7-expired",
        call_session_id: "sess-review7-expired",
        recording_started_at: "2026-12-24T10:00:00.000Z",
        recording_ended_at: "2026-12-24T10:00:10.000Z",
        recording_urls: { wav: "s3://care-bucket/recordings/review7-expired.wav" },
      },
      { env: process.env, now: Date.parse("2026-12-24T10:00:12.000Z") },
    );
    const done = await getRecordingRow(started.id);
    const files = new Map([["recordings/review7-expired.wav", Buffer.from("audio")]]);
    setRecordingStorageFactoryForTests(() => memoryStorage(files));
    await sql(
      "update call_recordings set transcript_status = 'ready', transcript_path = $1, expires_at = $2 where id = $3",
      ["transcripts/review7-expired.json", new Date(Date.now() - 60_000).toISOString(), done.id],
    );
    const supervisor = await signedInUser({
      username: "review7.expired.sup",
      role: "supervisor",
      displayName: "review7.expired.sup",
    });
    const req = (url) =>
      new Request(url, { headers: { host: "127.0.0.1:3100", cookie: supervisor.cookie } });
    const playback = await playbackGET(
      req(`http://127.0.0.1:3100/api/recordings/${done.id}/playback`),
      { params: Promise.resolve({ id: done.id }) },
    );
    assert.equal(playback.status, 410);
    const playbackBody = await playback.json();
    const transcript = await transcriptGET(
      req(`http://127.0.0.1:3100/api/recordings/${done.id}/transcript`),
      { params: Promise.resolve({ id: done.id }) },
    );
    assert.equal(transcript.status, 410);
    assert.deepEqual(await transcript.json(), playbackBody);
    const listed = await listGET(req("http://127.0.0.1:3100/api/recordings?callId=call-review7-expired"));
    assert.equal(listed.status, 200);
    const [recording] = (await listed.json()).recordings;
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
