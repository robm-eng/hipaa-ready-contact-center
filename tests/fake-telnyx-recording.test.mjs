// The fake Telnyx knows the four recording commands so Center turns and the
// storm can send record_* without a 404. Recording state lives on the call and
// in the fake's recordings map, and a hang-up saves an active recording.
import test from "node:test";
import assert from "node:assert/strict";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import { createFakeTelnyxServer } from "../tools/fake-telnyx/server.mjs";

test("fake Telnyx accepts record_start, pause, resume and stop and keeps recording state", async () => {
  const fake = await createFakeTelnyxServer();
  try {
    const client = createTelnyxClient({
      env: { TELNYX_API_KEY: "test-key" },
      baseUrl: fake.url,
    });
    const call = fake.simulateInboundCall({
      from: "+12127654300",
      to: "+12028675300",
    });
    fake.simulateAnswer(call.call_control_id);

    const started = await client.startRecording(call.call_control_id, {
      client_state: "eyJyb2xlIjoicmVjb3JkaW5nIn0=",
      command_id: "rec-start-1",
    });
    assert.equal(started.data.result, "ok");
    assert.equal(call.recording.status, "recording");
    assert.equal(call.recording.client_state, "eyJyb2xlIjoicmVjb3JkaW5nIn0=");
    assert.equal(call.recording.format, "wav");
    assert.equal(call.recording.channels, "dual");
    assert.equal(fake.recordings.get(call.recording.id), call.recording);
    assert.equal(fake.commands.at(-1).type, "record_start");

    await client.pauseRecording(call.call_control_id, { command_id: "rec-pause-1" });
    assert.equal(call.recording.status, "paused");
    assert.ok(call.recording.paused_at);

    await client.resumeRecording(call.call_control_id, { command_id: "rec-resume-1" });
    assert.equal(call.recording.status, "recording");
    assert.equal(call.recording.paused_at, null);

    await client.stopRecording(call.call_control_id, { command_id: "rec-stop-1" });
    assert.equal(call.recording.status, "stopped");
    assert.ok(call.recording.ended_at);
    assert.match(call.recording.recording_urls.wav, /^s3:\/\/fake-recordings\//);
    assert.equal(fake.recordings.get(call.recording.id).status, "stopped");
    assert.deepEqual(
      fake.commands.slice(-4).map((entry) => entry.type),
      ["record_start", "record_pause", "record_resume", "record_stop"],
    );

    await assert.rejects(
      () => client.pauseRecording(call.call_control_id, { command_id: "rec-pause-2" }),
      (error) => error.status === 422,
    );
  } finally {
    await fake.close();
  }
});

test("fake Telnyx rejects recording an unanswered call and saved on hang-up, ended calls answer 90018", async () => {
  const fake = await createFakeTelnyxServer();
  try {
    const client = createTelnyxClient({
      env: { TELNYX_API_KEY: "test-key" },
      baseUrl: fake.url,
    });
    const ringing = fake.simulateInboundCall({ call_control_id: "cc-rec-ringing" });
    await assert.rejects(
      () => client.startRecording("cc-rec-ringing", { command_id: "rec-ringing-1" }),
      (error) => error.status === 422,
    );
    assert.equal(ringing.recording, null);

    fake.simulateAnswer(ringing.call_control_id);
    await client.startRecording(ringing.call_control_id, { command_id: "rec-ringing-2" });
    const recordingId = ringing.recording.id;
    fake.simulateHangup(ringing.call_control_id);
    assert.equal(ringing.recording.status, "stopped");
    assert.ok(ringing.recording.ended_at);
    assert.equal(fake.recordings.get(recordingId).status, "stopped");

    await assert.rejects(
      () => client.stopRecording(ringing.call_control_id, { command_id: "rec-stop-ended" }),
      (error) => error.status === 422 && String(error.code) === "90018",
    );
  } finally {
    await fake.close();
  }
});
