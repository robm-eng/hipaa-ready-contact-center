import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.TELNYX_API_KEY;
delete process.env.CC_RECORDING_BUCKET;
delete process.env.CC_RECORDING_REGION;
delete process.env.CC_RECORDING_ENDPOINT;

const { sql } = await import("../lib/db.mjs");
const { decodeClientState } = await import("../lib/client-state.mjs");
const {
  DEFAULT_NOTICE_TEXT,
  getRecordingSettings,
  saveRecordingSettings,
  recordingConfig,
  setRecordingStorageSettingCheckForTests,
  shapeRecordingSettings,
} = await import("../lib/recording/settings.mjs");
// The Telnyx storage-setting on-switch check has its own suite; these tests
// cover the rest of the recording behaviour.
setRecordingStorageSettingCheckForTests(() => ({ ok: true }));
const { recordingForCall } = await import("../lib/recording/calls.mjs");
const { startTestRecording } = await import("./helpers/recording-fixture.mjs");
const {
  getTranscriptForRecording,
  whatHappensWhenUploadRefused,
  translateRecordingError,
  handleRecordingWebhook,
  handleRecordingSaved,
  handleRecordingError,
  deleteRecordingRecord,
  savedPathFromPayload,
} = await import("../lib/recording/files.mjs");
const {
  runRecordingMinuteTick,
  runRecordingRetention,
  LOST_WEBHOOK_GRACE_MS,
  LOST_WEBHOOK_GIVE_UP_MS,
  LOST_LOOKUP_GIVE_UP_MS,
  UNENDED_RECORDING_STALE_MS,
} = await import("../lib/recording/minute-job.mjs");

function memoryStorage(initial = {}) {
  const files = new Map(Object.entries(initial));
  return {
    files,
    async read(path, { start = 0, end } = {}) {
      const buf = files.get(path);
      if (!buf) throw Object.assign(new Error("not found"), { status: 404 });
      const stop = end === undefined ? buf.length : Math.min(end, buf.length);
      return buf.subarray(Math.max(0, start), Math.max(start, stop));
    },
    async save(path, body) {
      const buf = Buffer.isBuffer(body) ? body : Buffer.from(body);
      files.set(path, buf);
      return buf.length;
    },
    async size(path) {
      return files.has(path) ? files.get(path).length : null;
    },
    async exists(path) {
      return files.has(path);
    },
    async delete(path) {
      files.delete(path);
    },
  };
}

function fakeClient({ failStart = false, failPause = false, recordings = [] } = {}) {
  const calls = { start: [], stop: [], pause: [], resume: [], deleteTelnyx: [], list: [] };
  return {
    calls,
    async startRecording(controlId, body) {
      calls.start.push({ controlId, body });
      if (failStart) throw Object.assign(new Error("refused"), { status: 422 });
      return { data: { result: "ok" } };
    },
    async stopRecording(controlId, body) {
      calls.stop.push({ controlId, body });
      return { data: {} };
    },
    async pauseRecording(controlId, body) {
      calls.pause.push({ controlId, body });
      if (failPause) throw Object.assign(new Error("refused"), { status: 500 });
      return { data: {} };
    },
    async resumeRecording(controlId, body) {
      calls.resume.push({ controlId, body });
      return { data: {} };
    },
    async listCallRecordings(filter) {
      calls.list.push(filter);
      return { data: recordings };
    },
    async deleteCallRecording(id) {
      calls.deleteTelnyx.push(id);
      return { data: {} };
    },
  };
}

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

async function clean() {
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
}

async function enableRecording(extra = {}) {
  await withEnv(BUCKET_ENV, () =>
    saveRecordingSettings({ recordCalls: true, ...extra }, { actor: { id: "admin", role: "admin" } }),
  );
}

async function startSavedCall(callId = "call-1", { transport = "s3", env = BUCKET_ENV, now = 1_700_000_000_000 } = {}) {
  const client = fakeClient();
  await withEnv(env, () =>
    startTestRecording({ callId, customerCallControlId: "cc-cust-1", now, env }),
  );
  const row = await sql("select * from call_recordings where call_id = $1", [callId]);
  const payload = {
    client_state: row[0].client_state,
    recording_id: "telnyx-rec-1",
    call_leg_id: "leg-1",
    call_session_id: "sess-1",
    recording_started_at: new Date(now).toISOString(),
    recording_ended_at: new Date(now + 42_000).toISOString(),
    recording_urls: {
      wav: transport === "s3" ? `s3://care-bucket/folder/2026-12-24/leg-1.wav` : "https://example.test/rec.wav",
    },
  };
  const saved = await handleRecordingSaved(payload, { env, now: now + 50_000, client });
  return { row: row[0], payload, saved, client };
}

test("migration stores metadata only and recording settings default off", async () => {
  await clean();
  const cols = (await sql("pragma table_info(call_recordings)")).map((c) => c.name);
  assert.ok(cols.includes("bucket_path"));
  assert.ok(cols.includes("transcript_path"));
  assert.ok(cols.includes("transcript_status"));
  assert.ok(cols.includes("deleted_by"));
  assert.equal(cols.includes("media_ciphertext"), false);
  assert.equal(cols.includes("mp3_data"), false);
  assert.equal(cols.some((name) => /transcript_text|turns/.test(name)), false);
  const settings = await getRecordingSettings({});
  assert.equal(settings.recordCalls, false);
  assert.equal(settings.noticeEnabled, false);
  assert.equal(settings.noticeText, DEFAULT_NOTICE_TEXT);
  assert.equal(settings.transcriptsEnabled, false);
  assert.equal(settings.retentionDays, 30);
  assert.equal(settings.bucketConfigured, false);
});

test("settings cannot enable recording without a bucket and save cleanly with one", async () => {
  await clean();
  await assert.rejects(
    () => saveRecordingSettings({ recordCalls: true }, { env: {} }),
    (error) => error.code === "RECORDING_BUCKET_MISSING" && error.status === 409,
  );
  await withEnv(BUCKET_ENV, async () => {
    const saved = await saveRecordingSettings(
      {
        recordCalls: true,
        noticeEnabled: true,
        noticeText: "  Calls are recorded for care.  ",
        transcriptsEnabled: true,
        retentionDays: 14,
      },
      { actor: { id: "admin", role: "admin" }, env: process.env },
    );
    assert.equal(saved.recordCalls, true);
    assert.equal(saved.noticeEnabled, true);
    assert.equal(saved.noticeText, "Calls are recorded for care.");
    assert.equal(saved.transcriptsEnabled, true);
    assert.equal(saved.retentionDays, 14);
    assert.equal(saved.bucketConfigured, true);
    const loaded = await getRecordingSettings(process.env);
    assert.equal(loaded.recordCalls, true);
    assert.equal(loaded.retentionDays, 14);
    await assert.rejects(
      () => saveRecordingSettings({ retentionDays: 0 }, { env: process.env }),
      (error) => error.code === "RECORDING_RETENTION_INVALID",
    );
    const audit = await sql("select action from audit_log where action = 'recording.settings'");
    assert.ok(audit.length >= 1);
  });
});

test("start failure marks failed with a plain reason and never throws", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    const result = await startTestRecording({
      callId: "call-fail",
      customerCallControlId: "cc-cust-1",
      failStart: true,
      env: process.env,
    });
    assert.equal(result.ok, false);
    assert.equal(result.failed, true);
    assert.equal(result.recording.status, "failed");
    assert.match(result.recording.failure_reason, /not affected/i);
    assert.equal(result.recording.live_label, "Not recorded");
    assert.ok(result.recording.expires_at, "failed row gets an expiry");
    assert.ok(Date.parse(result.recording.expires_at) > Date.now());
  });
});

// Pause/Resume state and command decisions live in the pure Center recording
// rules (covered by recording-call-rules.test.mjs and recording-center-turn.test.mjs);
// the row tests here cover webhooks, the minute job, retention and deletion.
test("paused recording rows stay protected from delete", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    const client = fakeClient();
    const started = await startTestRecording({
      callId: "call-row-paused",
      customerCallControlId: "cc-row-paused",
      env: process.env,
    });
    await sql(
      "update call_recordings set status = 'paused', paused_manual = 1 where id = $1",
      [started.recording.id],
    );
    await assert.rejects(
      () => deleteRecordingRecord(started.recording.id, { client, env: process.env }),
      (error) => error.status === 409 && error.code === "RECORDING_STILL_RECORDING",
    );
  });
});

test("webhooks save only our bucket path, reject other links, and handle duplicates/order", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true, transcriptsEnabled: true }, { env: process.env });
    // A fresh expiry: expired rows are not playable even before the minute sweep.
    const { row, payload, saved } = await startSavedCall("call-saved", { now: Date.now() - 120_000 });
    assert.equal(saved.saved, true);
    assert.equal(saved.recording.status, "completed");
    assert.equal(saved.recording.playable, true);
    assert.equal(saved.recording.transcript_status, "pending");
    const dbRow = (await sql("select * from call_recordings where id = $1", [row.id]))[0];
    assert.equal(dbRow.bucket_path, "folder/2026-12-24/leg-1.wav");
    assert.equal(dbRow.recording_id, "telnyx-rec-1");
    assert.equal(dbRow.transcript_path, `transcripts/${row.id}.json`);
    assert.equal(dbRow.bucket_path.includes("s3://"), false);
    assert.equal(JSON.stringify(dbRow).includes("https://"), false);

    // Duplicate saved webhook is harmless.
    const dup = await handleRecordingSaved(payload, { env: process.env });
    assert.equal(dup.duplicate, true);

    // Error arriving after saved never overwrites a saved recording.
    const lateError = await handleRecordingError(
      { client_state: payload.client_state, reason: "Internal server error" },
      { env: process.env },
    );
    assert.equal(lateError.ignored, "already_saved");
    assert.equal((await recordingForCall("call-saved")).status, "completed");

    // Foreign link: delete only our recording_id at Telnyx, fail it, turn
    // recording off and keep the link out of the row.
    const bad = await startSavedCall("call-foreign", { transport: "http" });
    assert.equal(bad.saved.failed, true);
    assert.equal(bad.saved.recordingDisabled, true);
    assert.match(bad.saved.recording.failure_reason, /configured bucket/i);
    assert.match(bad.saved.recording.failure_reason, /turned off/i);
    assert.deepEqual(bad.client.calls.deleteTelnyx, ["telnyx-rec-1"]);
    assert.equal(bad.client.calls.list.length, 0);
    assert.equal((await recordingForCall("call-foreign")).playable, false);
    const badRow = (await sql("select * from call_recordings where call_id = 'call-foreign'"))[0];
    assert.equal(badRow.bucket_path, null);
    assert.ok(badRow.expires_at, "refused saved link failure gets an expiry");
    assert.equal((await getRecordingSettings(process.env)).recordCalls, false);
    // Turn recording back on for the rest of this test.
    await saveRecordingSettings({ recordCalls: true }, { env: process.env });

    // Wrong bucket name in s3 link is rejected too.
    const wrong = savedPathFromPayload({ recording_urls: { wav: "s3://someone-else/path.wav" } }, BUCKET_ENV);
    assert.equal(wrong.ok, false);

    // Error before saved marks failed plain, then a later saved wins (out of order).
    const client = fakeClient();
    await startTestRecording({ callId: "call-order", customerCallControlId: "cc-west", client, env: process.env });
    const rowOrder = (await sql("select * from call_recordings where call_id = 'call-order'"))[0];
    const err = await handleRecordingError(
      { client_state: rowOrder.client_state, reason: "Failed to authorize with storage using custom credentials" },
      { env: process.env },
    );
    assert.equal(err.failed, true);
    assert.match(err.reason, /refused the upload/i);
    assert.equal((await recordingForCall("call-order")).status, "failed");
    assert.ok((await recordingForCall("call-order")).expires_at, "error webhook failure gets an expiry");
    const savedLater = await handleRecordingSaved(
      {
        ...payload,
        client_state: rowOrder.client_state,
        recording_urls: { wav: "s3://care-bucket/late/path" },
      },
      { env: process.env },
    );
    assert.equal(savedLater.saved, true);
    assert.equal((await recordingForCall("call-order")).status, "completed");
  });
});

test("lost webhook asks Telnyx after grace, recovers a completed file and fails only after 15 minutes", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    const t0 = 1_700_000_000_000;
    const started = await startTestRecording({
      callId: "call-lost",
      customerCallControlId: "cc-lost",
      callLegId: "leg-lost",
      client: fakeClient(),
      env: process.env,
      now: t0,
    });
    assert.equal(started.ok, true);
    const row = (await sql("select * from call_recordings where call_id = 'call-lost'"))[0];
    assert.equal(row.call_leg_id, "leg-lost");
    await sql("update call_recordings set call_ended_at = $1 where id = $2", [
      new Date(t0 + 1000).toISOString(),
      row.id,
    ]);

    // Inside the grace time no Telnyx ask is made.
    const earlyClient = fakeClient({ recordings: [] });
    const early = await runRecordingMinuteTick({
      now: t0 + 1000 + LOST_WEBHOOK_GRACE_MS - 1000,
      env: process.env,
      client: earlyClient,
    });
    assert.equal(early.lost_marked, 0);
    assert.equal(earlyClient.calls.list.length, 0);

    // After grace, Telnyx lists a completed recording for our leg:
    // download_urls.wav is treated exactly like the saved webhook.
    const recoveredClient = fakeClient({
      recordings: [
        {
          id: "telnyx-rec-lost",
          call_leg_id: "leg-lost",
          status: "completed",
          download_urls: { wav: "s3://care-bucket/lost/leg-lost.wav" },
          recording_started_at: new Date(t0).toISOString(),
          recording_ended_at: new Date(t0 + 1000).toISOString(),
          duration_millis: 1000,
        },
      ],
    });
    const recovered = await runRecordingMinuteTick({
      now: t0 + 1000 + LOST_WEBHOOK_GRACE_MS + 1000,
      env: process.env,
      client: recoveredClient,
    });
    assert.deepEqual(recoveredClient.calls.list[0], { callLegId: "leg-lost" });
    assert.equal(recovered.lost_recovered, 1);
    assert.equal(recovered.lost_marked, 0);
    assert.equal((await recordingForCall("call-lost")).status, "completed");
    const stored = (await sql("select * from call_recordings where id = $1", [row.id]))[0];
    assert.equal(stored.bucket_path, "lost/leg-lost.wav");

    // Telnyx has nothing: wait until 15 minutes after the call ended, then fail.
    const t1 = t0 + 10_000_000;
    await startTestRecording({
      callId: "call-missing",
      customerCallControlId: "cc-missing",
      callLegId: "leg-missing",
      client: fakeClient(),
      env: process.env,
      now: t1,
    });
    await sql("update call_recordings set call_ended_at = $1 where call_id = 'call-missing'", [
      new Date(t1).toISOString(),
    ]);
    const emptyClient = fakeClient({ recordings: [] });
    const atTen = await runRecordingMinuteTick({
      now: t1 + 10 * 60 * 1000,
      env: process.env,
      client: emptyClient,
    });
    assert.equal(atTen.lost_marked, 0);
    assert.equal((await recordingForCall("call-missing")).status, "recording");
    const atFifteen = await runRecordingMinuteTick({
      now: t1 + LOST_WEBHOOK_GIVE_UP_MS + 1000,
      env: process.env,
      client: emptyClient,
    });
    assert.equal(atFifteen.lost_marked, 1);
    const failed = await recordingForCall("call-missing");
    assert.equal(failed.status, "failed");
    assert.match(failed.failure_reason, /never arrived/i);
    assert.ok(failed.expires_at, "lost recording failure gets an expiry");
  });
});

test("rows still starting, recording or paused 13 hours after creation are treated as ended", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    const t0 = 1_700_000_000_000;
    const callIds = ["call-stale-starting", "call-stale-recording", "call-stale-paused"];
    for (const callId of callIds) {
      const started = await startTestRecording({
        callId,
        customerCallControlId: `cc-${callId}`,
        callLegId: `leg-${callId}`,
        client: fakeClient(),
        env: process.env,
        now: t0,
      });
      assert.equal(started.ok, true);
    }
    await sql("update call_recordings set status = 'starting' where call_id = 'call-stale-starting'");
    await sql("update call_recordings set status = 'paused' where call_id = 'call-stale-paused'");
    const rowsBefore = await sql("select * from call_recordings order by call_id");
    assert.ok(rowsBefore.every((row) => row.call_ended_at == null));

    // One second short of 13 hours nothing changes.
    await runRecordingMinuteTick({
      now: t0 + UNENDED_RECORDING_STALE_MS - 1000,
      env: process.env,
      client: fakeClient({ recordings: [] }),
    });
    let rows = await sql("select * from call_recordings order by call_id");
    assert.ok(rows.every((row) => row.call_ended_at == null));

    // 13 hours after creation is treated as the call ending.
    const endedAt = new Date(t0 + UNENDED_RECORDING_STALE_MS).toISOString();
    await runRecordingMinuteTick({
      now: t0 + UNENDED_RECORDING_STALE_MS + 1000,
      env: process.env,
      client: fakeClient({ recordings: [] }),
    });
    rows = await sql("select * from call_recordings order by call_id");
    assert.ok(rows.every((row) => row.call_ended_at === endedAt));

    // Then the normal lost-file path applies: ask Telnyx after grace, fail
    // after 15 minutes when Telnyx has nothing.
    const lookupClient = fakeClient({ recordings: [] });
    await runRecordingMinuteTick({
      now: t0 + UNENDED_RECORDING_STALE_MS + LOST_WEBHOOK_GRACE_MS + 1000,
      env: process.env,
      client: lookupClient,
    });
    assert.equal(lookupClient.calls.list.length, callIds.length);
    const failedTick = await runRecordingMinuteTick({
      now: t0 + UNENDED_RECORDING_STALE_MS + LOST_WEBHOOK_GIVE_UP_MS + 1000,
      env: process.env,
      client: lookupClient,
    });
    assert.equal(failedTick.lost_marked, callIds.length);
    for (const callId of callIds) {
      const shape = await recordingForCall(callId);
      assert.equal(shape.status, "failed");
      assert.match(shape.failure_reason, /never arrived/i);
    }
  });
});

test("lost recording lookup failures stop after 24 hours and mark the recording failed", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    const t0 = 1_700_000_000_000;
    const started = await startTestRecording({
      callId: "call-lookup-fail",
      customerCallControlId: "cc-lookup-fail",
      callLegId: "leg-lookup-fail",
      client: fakeClient(),
      env: process.env,
      now: t0,
    });
    assert.equal(started.ok, true);
    const endedAt = t0 + 1000;
    await sql("update call_recordings set call_ended_at = $1 where call_id = 'call-lookup-fail'", [
      new Date(endedAt).toISOString(),
    ]);
    const list = [];
    const failingClient = {
      ...fakeClient(),
      async listCallRecordings(filter) {
        list.push(filter);
        throw Object.assign(new Error("unavailable"), { status: 503, code: "service_unavailable" });
      },
    };

    const first = await runRecordingMinuteTick({
      now: endedAt + LOST_WEBHOOK_GRACE_MS + 1000,
      env: process.env,
      client: failingClient,
    });
    assert.equal(first.lost_marked, 0);
    assert.equal(list.length, 1);
    assert.equal((await recordingForCall("call-lookup-fail")).status, "recording");

    const beforeDay = await runRecordingMinuteTick({
      now: endedAt + LOST_LOOKUP_GIVE_UP_MS - 1000,
      env: process.env,
      client: failingClient,
    });
    assert.equal(beforeDay.lost_marked, 0);
    assert.equal(list.length, 2);
    assert.equal((await recordingForCall("call-lookup-fail")).status, "recording");

    const afterDay = await runRecordingMinuteTick({
      now: endedAt + LOST_LOOKUP_GIVE_UP_MS + 1000,
      env: process.env,
      client: failingClient,
    });
    assert.equal(afterDay.lost_marked, 1);
    const failed = await recordingForCall("call-lookup-fail");
    assert.equal(failed.status, "failed");
    assert.match(failed.failure_reason, /could not be checked/i);
    assert.ok(failed.expires_at);
    assert.equal(failed.transcript_status, "none");

    // Once failed it is never asked about again.
    const askedAtDay = list.length;
    await runRecordingMinuteTick({
      now: endedAt + LOST_LOOKUP_GIVE_UP_MS + 5 * 60 * 1000,
      env: process.env,
      client: failingClient,
    });
    assert.equal(list.length, askedAtDay);
    assert.equal((await recordingForCall("call-lookup-fail")).status, "failed");
  });
});

test("delete and expiry remove audio, transcript and Telnyx entry and prove the file is gone", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true, transcriptsEnabled: true }, { env: process.env });
    const { row } = await startSavedCall("call-del");
    const transcriptPath = `transcripts/${row.id}.json`;
    const workPlan = `${transcriptPath}.work/deepgram_nova-3-medical/plan.json`;
    const workChunk = `${transcriptPath}.work/deepgram_nova-3-medical/chunks/0000.json`;
    const workIndex = `${transcriptPath}.work/index.json`;
    const storage = memoryStorage({
      "folder/2026-12-24/leg-1.wav": Buffer.from("audio"),
      [transcriptPath]: Buffer.from(JSON.stringify({ version: 1, engine: "fake", seconds: 42, turns: [] })),
      [workIndex]: Buffer.from(JSON.stringify({ version: 1, transcriptPath, files: [workPlan, workChunk] })),
      [workPlan]: Buffer.from("{}"),
      [workChunk]: Buffer.from("{}"),
    });
    const client = fakeClient({
      recordings: [
        { id: "telnyx-rec-1", call_leg_id: "leg-1", status: "completed" },
        { id: "telnyx-other-leg", call_leg_id: "leg-other", status: "completed" },
        { id: "telnyx-no-leg", status: "completed" },
      ],
    });
    const deleted = await deleteRecordingRecord(row.id, {
      actor: { id: "admin-1", role: "admin" },
      reason: "requested",
      storage,
      client,
      env: process.env,
    });
    assert.equal(deleted.status, "deleted");
    assert.equal(deleted.file_deleted, true);
    assert.equal(deleted.telnyx_deleted, true);
    assert.equal(deleted.deleted_by, "admin-1");
    assert.equal(storage.files.size, 0);
    assert.deepEqual(client.calls.list, [{ callLegId: "leg-1" }]);
    assert.deepEqual(client.calls.deleteTelnyx, ["telnyx-rec-1"]);

    // Expiry runs the same proof path.
    const second = await startSavedCall("call-exp");
    const storage2 = memoryStorage({ "folder/2026-12-24/leg-1.wav": Buffer.from("audio") });
    await sql("update call_recordings set expires_at = $1 where id = $2", ["2020-01-01T00:00:00.000Z", second.row.id]);
    const tick = await runRecordingMinuteTick({
      now: Date.now(),
      env: process.env,
      storage: storage2,
      client: fakeClient(),
    });
    assert.equal(tick.expired_deleted, 1);
    assert.equal(storage2.files.size, 0);
    const expired = await recordingForCall("call-exp");
    assert.equal(expired.status, "deleted");
    assert.equal(expired.file_deleted, true);
  });
});

test("delete is refused while recording and a missing Telnyx entry counts as gone", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    const client = fakeClient();
    const started = await startTestRecording({
      callId: "call-live",
      customerCallControlId: "cc-live",
      callLegId: "leg-live",
      client,
      env: process.env,
    });
    await assert.rejects(
      () => deleteRecordingRecord(started.recording.id, { client, env: process.env }),
      (error) => error.status === 409 && error.code === "RECORDING_STILL_RECORDING",
    );
    await sql(
      "update call_recordings set status = 'paused', paused_manual = 1 where call_id = 'call-live'",
    );
    await assert.rejects(
      () => deleteRecordingRecord(started.recording.id, { client, env: process.env }),
      (error) => error.status === 409 && error.code === "RECORDING_STILL_RECORDING",
    );

    const { row } = await startSavedCall("call-gone");
    const storage = memoryStorage({ "folder/2026-12-24/leg-1.wav": Buffer.from("audio") });
    const missingClient = {
      async listCallRecordings() {
        return { data: [] };
      },
      async deleteCallRecording() {
        throw Object.assign(new Error("not found"), { status: 404 });
      },
    };
    const deleted = await deleteRecordingRecord(row.id, {
      storage,
      client: missingClient,
      env: process.env,
    });
    assert.equal(deleted.status, "deleted");
    assert.equal(deleted.telnyx_deleted, true);
    assert.equal(storage.files.size, 0);
  });
});

test("retention only expires and the minute job claims each row before working", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true, transcriptsEnabled: true }, { env: process.env });
    const t0 = 1_700_000_000_000;
    const now = t0 + 20 * 60 * 1000;
    const client = fakeClient({ recordings: [] });

    // Expired completed recording: retention deletes it.
    const expired = await startSavedCall("call-ret-exp", { now: t0 });
    const storage = memoryStorage({
      "folder/2026-12-24/leg-1.wav": Buffer.from("audio"),
    });
    await sql("update call_recordings set expires_at = $1 where id = $2", [
      new Date(t0).toISOString(),
      expired.row.id,
    ]);

    // Lost-webhook recording: retention must not mark it failed.
    const lostStart = await startTestRecording({
      callId: "call-ret-lost",
      customerCallControlId: "cc-ret-lost",
      callLegId: "leg-ret-lost",
      client,
      env: process.env,
      now: t0,
    });
    await sql("update call_recordings set call_ended_at = $1 where id = $2", [
      new Date(t0).toISOString(),
      lostStart.recording.id,
    ]);

    // Pending transcript: retention must not advance it.
    const pending = await startSavedCall("call-ret-tr", { now: t0 });
    await sql(
      "update call_recordings set bucket_path = $1, transcript_path = $2, transcript_status = 'pending', expires_at = $3 where id = $4",
      ["folder/pending.wav", `transcripts/${pending.row.id}.json`, new Date(now + 86400 * 1000).toISOString(), pending.row.id],
    );

    const retention = await runRecordingRetention(now, {
      env: process.env,
      storage,
      client,
    });
    assert.equal(retention.deleted, 1);
    assert.equal(storage.files.size, 0);
    assert.equal((await recordingForCall("call-ret-exp")).status, "deleted");
    assert.equal((await recordingForCall("call-ret-lost")).status, "recording");
    const pendingAfter = (await sql("select * from call_recordings where id = $1", [pending.row.id]))[0];
    assert.equal(pendingAfter.transcript_status, "pending");

    // A fresh pending recording: a pre-claimed row is skipped, then processed.
    const row = (await sql("select * from call_recordings where id = $1", [pending.row.id]))[0];
    const transcriptStorage = memoryStorage({ "folder/pending.wav": Buffer.from("audio") });
    const future = new Date(now + 60 * 1000).toISOString();
    await sql("update call_recordings set claimed_until = $1 where id = $2", [future, row.id]);
    let calls = 0;
    const transcribeNext = async () => {
      calls += 1;
      return { done: false };
    };
    await runRecordingMinuteTick({
      now,
      env: process.env,
      storage: transcriptStorage,
      client,
      transcribe: async () => ({ text: "ok" }),
      transcribeNext,
    });
    assert.equal(calls, 0);
    await sql("update call_recordings set claimed_until = null where id = $1", [row.id]);

    // Two ticks at once: only one claims and works the row.
    const slowNext = async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 30));
      return { done: false };
    };
    const [tickA, tickB] = await Promise.all([
      runRecordingMinuteTick({
        now,
        env: process.env,
        storage: transcriptStorage,
        client,
        transcribe: async () => ({ text: "ok" }),
        transcribeNext: slowNext,
      }),
      runRecordingMinuteTick({
        now,
        env: process.env,
        storage: transcriptStorage,
        client,
        transcribe: async () => ({ text: "ok" }),
        transcribeNext: slowNext,
      }),
    ]);
    assert.equal(calls, 1);
    assert.equal((tickA.transcripts_pending || 0) + (tickB.transcripts_pending || 0), 1);
    const claimedAfter = (await sql("select claimed_until from call_recordings where id = $1", [row.id]))[0];
    assert.equal(claimedAfter.claimed_until, null);
  });
});

test("minute job advances transcripts one bounded step and reads finished turns without DB text", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true, transcriptsEnabled: true }, { env: process.env });
    const { row } = await startSavedCall("call-tr");
    await sql("update call_recordings set expires_at = $1 where id = $2", [
      new Date(Date.now() + 86400 * 1000).toISOString(),
      row.id,
    ]);
    const transcriptPath = `transcripts/${row.id}.json`;
    const storage = memoryStorage({
      "folder/2026-12-24/leg-1.wav": Buffer.from("audio"),
    });
    let calls = 0;
    let finish = false;
    const seen = [];
    const transcribeNext = async ({ storage: store, recordingPath, transcriptPath: outPath, transcribe, maxMs, engine, keyterms }) => {
      calls += 1;
      seen.push({ engine, keyterms });
      assert.equal(recordingPath, "folder/2026-12-24/leg-1.wav");
      assert.equal(outPath, transcriptPath);
      assert.equal(typeof transcribe, "function");
      assert.ok(maxMs > 0);
      if (!finish) return { done: false };
      await store.save(
        outPath,
        JSON.stringify({
          version: 1,
          engine: "omi-health/omi-med-stv-v1".replace("med-stv", "med-stt"),
          seconds: 42,
          turns: [{ start: 0.2, end: 1.4, speaker: "caller", text: "I need a refill." }],
        }),
      );
      return { done: true, turns: 1, seconds: 42 };
    };
    const transcribe = async () => ({ text: "ok" });
    const tickNow = 1_700_000_100_000;
    const first = await runRecordingMinuteTick({ now: tickNow, env: process.env, storage, transcribe, transcribeNext, keyterms: ["Contact Center"] });
    assert.equal(first.transcripts_pending, 1);
    assert.equal((await recordingForCall("call-tr")).transcript_available, false);
    assert.equal((await recordingForCall("call-tr")).transcript_status, "pending");
    finish = true;
    const second = await runRecordingMinuteTick({ now: tickNow, env: process.env, storage, transcribe, transcribeNext, keyterms: ["Contact Center"] });
    assert.equal(second.transcripts_done, 1);
    assert.equal(calls, 2);
    assert.equal(seen[0].engine, "deepgram/nova-3-medical");
    assert.deepEqual(seen[0].keyterms, ["Contact Center"]);
    const shape = await recordingForCall("call-tr");
    assert.equal(shape.transcript_status, "ready");
    assert.equal(shape.transcript_available, true);
    // Database row holds no transcript text.
    const dbRow = (await sql("select * from call_recordings where id = $1", [row.id]))[0];
    assert.equal(JSON.stringify(dbRow).includes("refill"), false);
    const transcript = await getTranscriptForRecording(row.id, { storage, env: process.env });
    assert.equal(transcript.version, 1);
    assert.equal(transcript.turns.length, 1);
    assert.equal(transcript.turns[0].speaker, "caller");
    assert.equal(transcript.turns[0].text, "I need a refill.");
  });
});

test("legacy failed rows without an expiry still expire, and recent ones get an expiry", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true }, { env: process.env });
    const t0 = 1_700_000_000_000;
    const failed = await startTestRecording({
      callId: "call-exp-old",
      customerCallControlId: "cc-exp-old",
      failStart: true,
      env: process.env,
      now: t0,
    });
    assert.equal(failed.failed, true);
    await sql(
      "update call_recordings set expires_at = null, updated_at = $1 where id = $2",
      ["2020-01-01T00:00:00.000Z", failed.recording.id],
    );
    const storage = memoryStorage();
    const tick = await runRecordingMinuteTick({
      now: t0,
      env: process.env,
      storage,
      client: fakeClient({ recordings: [] }),
    });
    assert.equal(tick.expired_deleted, 1);
    assert.equal((await recordingForCall("call-exp-old")).status, "deleted");

    const recent = await startTestRecording({
      callId: "call-exp-new",
      customerCallControlId: "cc-exp-new",
      failStart: true,
      env: process.env,
      now: t0,
    });
    await sql(
      "update call_recordings set expires_at = null, updated_at = $1 where id = $2",
      [new Date(t0).toISOString(), recent.recording.id],
    );
    const tick2 = await runRecordingMinuteTick({
      now: t0 + 1000,
      env: process.env,
      storage,
      client: fakeClient({ recordings: [] }),
    });
    assert.equal(tick2.expired_deleted, 0);
    const shape = await recordingForCall("call-exp-new");
    assert.equal(shape.status, "failed");
    assert.equal(shape.expires_at, new Date(t0 + 30 * 86400 * 1000).toISOString());
  });
});

test("failed transcripts are final and pending ones older than 24 hours become failed", async () => {
  await clean();
  await withEnv(BUCKET_ENV, async () => {
    await saveRecordingSettings({ recordCalls: true, transcriptsEnabled: true }, { env: process.env });
    const t0 = 1_700_000_000_000;
    const stale = await startSavedCall("call-tr-stale", { now: t0 });
    const refused = await startSavedCall("call-tr-refused", { now: t0 });
    await sql(
      "update call_recordings set bucket_path = $1, transcript_path = $2, transcript_status = 'pending', transcript_wanted = 1 where id = $3",
      ["folder/2026-12-24/leg-1.wav", `transcripts/${refused.row.id}.json`, refused.row.id],
    );
    await sql("update call_recordings set transcript_wanted = 0 where id = $1", [stale.row.id]);
    const storage = memoryStorage({ "folder/2026-12-24/leg-1.wav": Buffer.from("audio") });
    let calls = 0;
    const transcribeNext = async ({ transcriptPath }) => {
      calls += 1;
      assert.equal(transcriptPath, `transcripts/${refused.row.id}.json`);
      throw Object.assign(new Error("refused"), { status: 400 });
    };
    const transcribe = async () => ({ text: "ok" });

    // A real refusal marks failed; it is never retried.
    const first = await runRecordingMinuteTick({
      now: t0 + 60_000,
      env: process.env,
      storage,
      transcribe,
      transcribeNext,
    });
    assert.equal(first.transcripts_failed, 1);
    assert.equal(calls, 1);
    assert.equal((await recordingForCall("call-tr-refused")).transcript_status, "failed");
    const second = await runRecordingMinuteTick({
      now: t0 + 120_000,
      env: process.env,
      storage,
      transcribe,
      transcribeNext: async () => {
        calls += 1;
        return { done: true };
      },
    });
    assert.equal(calls, 1);
    assert.equal(second.transcripts_failed, 0);
    assert.equal((await recordingForCall("call-tr-refused")).transcript_status, "failed");

    // Pending for more than 24 hours becomes failed without calling the engine.
    await sql("update call_recordings set transcript_wanted = 1 where id = $1", [stale.row.id]);
    let staleCalls = 0;
    const staleTick = await runRecordingMinuteTick({
      now: t0 + 25 * 60 * 60 * 1000,
      env: process.env,
      storage,
      transcribe,
      transcribeNext: async () => {
        staleCalls += 1;
        return { done: true };
      },
    });
    assert.equal(staleCalls, 0);
    assert.equal(staleTick.transcripts_failed >= 1, true);
    const staleShape = await recordingForCall("call-tr-stale");
    assert.equal(staleShape.transcript_status, "failed");
    assert.match(staleShape.transcript_error, /too long/i);
    assert.equal(stale.row.id !== refused.row.id, true);
  });
});

test("upload refusal stays behind a named function and pause guessing is gone", async () => {
  // Point 16: the live-tested pause fact stays a comment; the stand-in
  // whatPauseDoesToAudio export is removed.
  const settings = await import("../lib/recording/settings.mjs");
  const calls = await import("../lib/recording/calls.mjs");
  const files = await import("../lib/recording/files.mjs");
  for (const mod of [settings, calls, files]) {
    assert.equal("whatPauseDoesToAudio" in mod, false);
    assert.equal("importRecordingModule" in mod, false);
    assert.equal("TRANSCRIBE_ENGINES_STANDIN" in mod, false);
  }
  const refused = whatHappensWhenUploadRefused();
  assert.equal(refused.callContinues, true);
  assert.equal(refused.markFailed, true);
  assert.equal(refused.retry, false);
  assert.equal(refused.adminWarning, true);
  assert.match(translateRecordingError("Internal server error"), /storage refused the upload/i);
});

test("transcript engine defaults to deepgram/nova-3-medical and saves the other choice", async () => {
  delete process.env.CC_RECORDING_BUCKET;
  await sql("delete from recording_settings");
  const defaults = await getRecordingSettings(process.env);
  assert.equal(defaults.transcribeEngine, "deepgram/nova-3-medical");
  assert.deepEqual(defaults.transcribeEngines, [
    { id: "deepgram/nova-3-medical", name: "Deepgram Nova-3 Medical" },
    { id: "omi-health/omi-med-stt-v1", name: "Omi Health Medical STT" },
  ]);
  const chosen = await saveRecordingSettings(
    { transcribeEngine: "omi-health/omi-med-stt-v1" },
    { env: process.env },
  );
  assert.equal(chosen.transcribeEngine, "omi-health/omi-med-stt-v1");
  // A staff save that omits transcribeEngine (the Setup page hides the row)
  // must keep the installer-chosen engine.
  const kept = await saveRecordingSettings(
    { recordCalls: false, noticeEnabled: true, retentionDays: 21 },
    { env: process.env },
  );
  assert.equal(kept.transcribeEngine, "omi-health/omi-med-stt-v1");
  assert.equal(kept.retentionDays, 21);
  assert.equal((await getRecordingSettings(process.env)).transcribeEngine, "omi-health/omi-med-stt-v1");
  await assert.rejects(
    () => saveRecordingSettings({ transcribeEngine: "made-up/engine" }, { env: process.env }),
    (error) => error.code === "RECORDING_TRANSCRIBE_ENGINE_INVALID",
  );
});

test("recording needs bucket, region, endpoint and login; there is no default region", async () => {
  delete process.env.CC_RECORDING_BUCKET;
  delete process.env.CC_RECORDING_REGION;
  delete process.env.CC_RECORDING_ENDPOINT;
  delete process.env.TELNYX_API_KEY;
  await sql("delete from recording_settings");
  const config = recordingConfig({});
  assert.equal(config.region, "");
  assert.equal(config.bucketConfigured, false);
  const defaults = await getRecordingSettings({});
  assert.equal(defaults.canRecord, false);
  assert.equal(defaults.regionConfigured, false);
  assert.equal(defaults.endpointConfigured, false);
  const base = { ...BUCKET_ENV };
  await assert.rejects(
    () => saveRecordingSettings({ recordCalls: true }, { env: { ...base, CC_RECORDING_REGION: undefined } }),
    (e) => e.code === "RECORDING_REGION_MISSING" && e.status === 409,
  );
  await assert.rejects(
    () => saveRecordingSettings({ recordCalls: true }, { env: { ...base, CC_RECORDING_ENDPOINT: undefined } }),
    (e) => e.code === "RECORDING_ENDPOINT_MISSING" && e.status === 409,
  );
  await assert.rejects(
    () => saveRecordingSettings({ recordCalls: true }, { env: { ...base, TELNYX_API_KEY: undefined } }),
    (e) => e.code === "RECORDING_LOGIN_MISSING" && e.status === 409,
  );
  const partial = shapeRecordingSettings(null, { ...base, CC_RECORDING_REGION: undefined });
  assert.equal(partial.bucketConfigured, true);
  assert.equal(partial.regionConfigured, false);
  assert.equal(partial.endpointConfigured, true);
  assert.equal(partial.loginConfigured, true);
  assert.equal(partial.canRecord, false);
  const all = shapeRecordingSettings(null, base);
  assert.equal(all.canRecord, true);
  const saved = await saveRecordingSettings({ recordCalls: true }, { env: base });
  assert.equal(saved.recordCalls, true);
  assert.equal(saved.canRecord, true);
});
