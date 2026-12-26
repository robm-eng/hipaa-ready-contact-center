import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.TELNYX_API_KEY;
delete process.env.CC_RECORDING_BUCKET;
delete process.env.CC_RECORDING_REGION;
delete process.env.CC_RECORDING_ENDPOINT;

const { sql } = await import("../lib/db.mjs");
const { ensureRuntime, resetRuntimeForTests } = await import("./helpers/center-harness.mjs");
const { encodeClientState } = await import("../lib/client-state.mjs");
const { POST: voiceWebhookPOST } = await import("../app/api/telnyx/voice/webhook/route.js");

const keyPair = crypto.generateKeyPairSync("ed25519");
const PUBLIC_KEY = keyPair.publicKey
  .export({ format: "der", type: "spki" })
  .subarray(-32)
  .toString("base64");

function signedPost(event) {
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

test("review 7 part 1: signed saved webhook before a row creates the recording row through the real route", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  await sql("delete from call_recordings");
  const previous = {};
  const env = {
    TELNYX_PUBLIC_KEY: PUBLIC_KEY,
    CC_RECORDING_BUCKET: "care-bucket",
    CC_RECORDING_REGION: "us-central-1",
    CC_RECORDING_ENDPOINT: "https://storage.example",
  };
  for (const [key, value] of Object.entries(env)) {
    previous[key] = process.env[key];
    process.env[key] = value;
  }
  try {
    const clientState = encodeClientState({
      role: "recording",
      sessionId: "call-review7-before-row",
      recordingId: "rec_review7_before_row",
    });
    const res = await voiceWebhookPOST(
      signedPost({
        data: {
          id: "evt-review7-saved-before-row",
          event_type: "call.recording.saved",
          payload: {
            client_state: clientState,
            call_leg_id: "leg-review7-before-row",
            call_session_id: "sess-review7-before-row",
            recording_started_at: "2026-12-24T10:00:00.000Z",
            recording_ended_at: "2026-12-24T10:00:05.000Z",
            recording_urls: { wav: "s3://care-bucket/recordings/review7.wav" },
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.verification, "enforced");
    const rows = await sql("select * from call_recordings where id = $1", [
      "rec_review7_before_row",
    ]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].call_id, "call-review7-before-row");
    assert.equal(rows[0].status, "completed");
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
