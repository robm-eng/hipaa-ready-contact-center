import test from "node:test";
import assert from "node:assert/strict";

// Whole-way recording journey through the real Center, routes, and fake
// Telnyx: setting on, call in, answer, hold while starting, unhold, staff
// pause/resume, transfer to a colleague, hang up, saved webhook, transcript,
// History playback, refusals, admin delete. Then the same call with the
// setting off: no record command and no recording row.
process.env.CC_LOCAL_DB_PATH = ":memory:";
process.env.CC_PERSON_LOGIN = "1";
process.env.CC_SESSION_SECRET = "recording-whole-way-secret-0123456789abcdef0123456789";
process.env.CC_RECORDING_BUCKET = "care-bucket";
process.env.CC_RECORDING_REGION = "us-central-1";
process.env.CC_RECORDING_ENDPOINT = "https://storage.example";
process.env.CC_TRANSFERS = "1";
process.env.CC_BUSY_LINES = "1";
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;
delete process.env.CC_OPERATOR_PASSWORD;

const { openWorld } = await import("./helpers/full-world.mjs");
const { sql } = await import("../lib/db.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const {
  setRecordingStorageFactoryForTests,
  setRecordingStorageSettingCheckForTests,
} = await import("../lib/recording/settings.mjs");
setRecordingStorageSettingCheckForTests(() => ({ ok: true }));
const { getRecordingRow } = await import("../lib/recording/calls.mjs");
const { runRecordingMinuteTick } = await import("../lib/recording/minute-job.mjs");
const { handleVoiceWebhook } = await import("../lib/center/webhooks.mjs");
const { listAudit } = await import("../lib/auth.mjs");
const { GET: settingsGET, POST: settingsPOST } = await import("../app/api/recordings/settings/route.js");
const { GET: listGET } = await import("../app/api/recordings/route.js");
const { POST: pausePOST } = await import("../app/api/recordings/pause/route.js");
const { GET: playbackGET } = await import("../app/api/recordings/[id]/playback/route.js");
const { GET: transcriptGET } = await import("../app/api/recordings/[id]/transcript/route.js");
const { POST: deletePOST } = await import("../app/api/recordings/[id]/delete/route.js");
const { GET: finishedGET } = await import("../app/api/calls/finished/route.js");

function req(path, { method = "GET", cookie, headers = {}, body } = {}) {
  const all = { host: "127.0.0.1:3100", "content-type": "application/json", ...headers };
  if (cookie) all.cookie = cookie;
  return new Request(`http://127.0.0.1:3100${path}`, {
    method,
    headers: all,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function voiceEvent(id, eventType, payload) {
  return { data: { id, event_type: eventType, payload } };
}

function trackingStorage() {
  const files = new Map();
  const reads = [];
  return {
    files,
    reads,
    async read(path, { start = 0, end } = {}) {
      reads.push({ path, start, end });
      const file = files.get(path);
      if (!file) throw new Error(`missing file ${path}`);
      return file.subarray(start, end);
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

function writeMonoHeader(buf, sampleRate, channels, dataBytes) {
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(channels, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  return buf;
}

// Small made-up stereo WAV: caller on left (channel 0), staff on right (1).
function makeWav({ rate = 8000, seconds = 3, left = [], right = [] } = {}) {
  const channels = 2;
  const frames = Math.round(seconds * rate);
  const dataBytes = frames * channels * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  writeMonoHeader(buf, rate, channels, dataBytes);
  const on = (runs, t) => runs.some(([a, b]) => t >= a && t < b);
  for (let f = 0; f < frames; f++) {
    const t = f / rate;
    for (let ch = 0; ch < channels; ch++) {
      const runs = ch === 0 ? left : right;
      const value = on(runs, t) ? (f & 1 ? 4000 : -4000) : 0;
      buf.writeInt16LE(value, 44 + (f * channels + ch) * 2);
    }
  }
  return buf;
}

function recordCommands(fake) {
  return fake.commands
    .filter((entry) => String(entry.type).startsWith("record_"))
    .map((entry) => entry.type);
}

async function partCookies(world) {
  const maya = await signedInUser({
    username: "way.maya",
    displayName: "Maya Chen",
    role: "agent",
    staffId: "agt_maya",
  });
  const luis = await signedInUser({
    username: "way.luis",
    displayName: "Luis Ortega",
    role: "agent",
    staffId: "agt_luis",
  });
  const supervisor = await signedInUser({
    username: "way.supervisor",
    displayName: "Sam Supervisor",
    role: "supervisor",
  });
  const admin = await signedInUser({
    username: "way.admin",
    displayName: "Avery Admin",
    role: "admin",
  });
  return { world, maya, luis, supervisor, admin };
}

test("recording whole way: answer, hold while starting, staff pause/resume, transfer, hangup, saved, transcript, History playback, refusals, admin delete", async (t) => {
  const world = await openWorld({ mode: "process" });
  process.env.TELNYX_API_BASE_URL = world.fake.url;
  const storage = trackingStorage();
  setRecordingStorageFactoryForTests(() => storage);
  t.after(async () => {
    setRecordingStorageFactoryForTests(null);
    await world.close();
  });
  const { maya, luis, supervisor, admin } = await partCookies(world);

  // Setting on through the admin route.
  const settingsRes = await settingsPOST(
    req("/api/recordings/settings", {
      method: "POST",
      cookie: admin.cookie,
      body: {
        recordCalls: true,
        transcriptsEnabled: true,
        transcribeEngine: "omi-health/omi-med-stt-v1",
        retentionDays: 14,
      },
    }),
  );
  assert.equal(settingsRes.status, 200, await settingsRes.clone().text());
  const savedSettings = (await settingsRes.json()).settings;
  assert.equal(savedSettings.recordCalls, true);
  assert.equal(savedSettings.transcriptsEnabled, true);
  const settingsRead = await settingsGET(req("/api/recordings/settings", { cookie: admin.cookie }));
  assert.equal(settingsRead.status, 200);
  assert.equal((await settingsRead.json()).settings.recordCalls, true);

  // Call in, offered to Maya; she joins and answers through the route.
  await world.connect("agt_maya", { join: false });
  await world.connect("agt_luis", { join: false });
  const callId = await world.callIn();
  const call = () => world.app.center.read()[`call:${callId}`];
  assert.equal(call().state, "agent_ringing");
  assert.equal(call().offered_agent_id, "agt_maya");
  assert.equal(call().recording ?? null, null);
  await world.join("agt_maya");
  const answered = await world.route("agt_maya", "POST", "/api/calls", {
    action: "answer",
    callId,
  });
  assert.equal(answered.status, 200, await answered.clone().text());
  assert.equal(call().state, "bridged");
  assert.match(String(call().recording?.id ?? ""), /^rec_/);
  assert.equal(call().recording.status, "starting");

  // Hold while the start is still unsent: the pause wish is saved and the
  // pause goes out only after Telnyx accepts the start.
  const held = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
    action: "hold",
  });
  assert.equal(held.status, 200, await held.clone().text());
  await world.pump();
  assert.equal(call().state, "held");
  assert.equal(call().recording.hold_paused, true);
  assert.equal(call().recording.status, "paused");
  assert.deepEqual(recordCommands(world.fake), ["record_start", "record_pause"]);

  // Unhold resumes.
  const unheld = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
    action: "unhold",
  });
  assert.equal(unheld.status, 200, await unheld.clone().text());
  await world.pump();
  assert.equal(call().state, "bridged");
  assert.equal(call().recording.status, "on");
  assert.deepEqual(recordCommands(world.fake), ["record_start", "record_pause", "record_resume"]);

  // Another agent cannot pause Maya's call.
  const refusedPause = await pausePOST(
    req("/api/recordings/pause", {
      method: "POST",
      cookie: luis.cookie,
      body: { callId, paused: true },
    }),
  );
  assert.equal(refusedPause.status, 403);

  // Staff pause and resume through the route.
  const paused = await pausePOST(
    req("/api/recordings/pause", {
      method: "POST",
      cookie: maya.cookie,
      body: { callId, paused: true },
    }),
  );
  assert.equal(paused.status, 200, await paused.clone().text());
  assert.equal((await paused.json()).accepted, true);
  await world.pump();
  assert.equal(call().recording.status, "paused");
  assert.equal(call().recording.staff_paused, true);
  const resumed = await pausePOST(
    req("/api/recordings/pause", {
      method: "POST",
      cookie: maya.cookie,
      body: { callId, paused: false },
    }),
  );
  assert.equal(resumed.status, 200, await resumed.clone().text());
  await world.pump();
  assert.equal(call().recording.status, "on");
  assert.equal(call().recording.staff_paused, false);
  assert.deepEqual(recordCommands(world.fake), [
    "record_start",
    "record_pause",
    "record_resume",
    "record_pause",
    "record_resume",
  ]);

  // Transfer to a colleague: Maya and Luis talk privately while the caller is
  // held, then Luis takes the call. Recording pauses during the private talk
  // and resumes when Luis is live with the caller.
  let res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
    action: "start",
    kind: "talk_first",
    target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
  });
  assert.equal(res.status, 200, await res.clone().text());
  await world.pump();
  const transferId = call().transfer?.id;
  assert.ok(transferId, "the transfer has an id");
  res = await world.route("agt_luis", "POST", `/api/calls/${callId}`, {
    action: "answer",
    transferId,
  });
  assert.equal(res.status, 200, await res.clone().text());
  await world.join("agt_luis");
  assert.equal(call().transfer.state, "consulting");
  assert.equal(call().recording.status, "paused");
  res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
    action: "sendNow",
    transferId,
  });
  assert.equal(res.status, 200, await res.clone().text());
  await world.pump();
  assert.equal(call().state, "bridged");
  assert.equal(call().transfer, null);
  assert.equal(call().agent_id, "agt_luis");
  assert.equal(call().recording.status, "on");
  assert.deepEqual(recordCommands(world.fake), [
    "record_start",
    "record_pause",
    "record_resume",
    "record_pause",
    "record_resume",
    "record_pause",
    "record_resume",
  ]);

  // Luis hangs up. The caller leg closes with the call; Telnyx ends the
  // recording with the leg, so no record_stop is sent.
  const hungUp = await world.route("agt_luis", "POST", `/api/calls/${callId}`, {
    action: "hangup",
  });
  assert.equal(hungUp.status, 200, await hungUp.clone().text());
  await world.pump();
  assert.equal(call().state, "ended");
  assert.equal(call().recording.status, "ended");
  assert.deepEqual(recordCommands(world.fake), [
    "record_start",
    "record_pause",
    "record_resume",
    "record_pause",
    "record_resume",
    "record_pause",
    "record_resume",
  ]);

  // Saved webhook (delivered twice) stores the file path and queues transcript.
  const rows = await sql("select * from call_recordings where call_id = $1", [callId]);
  assert.equal(rows.length, 1);
  const row = rows[0];
  assert.equal(row.id, call().recording.id);
  assert.equal(row.transcript_wanted, 1);
  const fakeRecordings = [...world.fake.recordings.values()];
  assert.equal(fakeRecordings.length, 1);
  const fakeRecording = fakeRecordings[0];
  assert.equal(fakeRecording.status, "stopped");
  const endedAt = new Date();
  const startedAt = new Date(endedAt.getTime() - 10_000);
  const savedPayload = {
    client_state: row.client_state,
    call_leg_id: fakeRecording.call_leg_id,
    call_session_id: fakeRecording.call_session_id,
    recording_id: fakeRecording.id,
    recording_started_at: startedAt.toISOString(),
    recording_ended_at: endedAt.toISOString(),
    recording_urls: { wav: "s3://care-bucket/recordings/way-1.wav" },
  };
  const saved = await handleVoiceWebhook(
    world.app.center,
    voiceEvent("evt-way-saved-1", "call.recording.saved", savedPayload),
    { env: process.env, now: Date.now() },
  );
  assert.equal(saved.ok, true);
  assert.equal(saved.saved, true);
  const duplicate = await handleVoiceWebhook(
    world.app.center,
    voiceEvent("evt-way-saved-2", "call.recording.saved", savedPayload),
    { env: process.env, now: Date.now() },
  );
  assert.equal(duplicate.duplicate, true);
  const completed = await getRecordingRow(row.id);
  assert.equal(completed.status, "completed");
  assert.equal(completed.bucket_path, "recordings/way-1.wav");
  assert.equal(completed.transcript_status, "pending");
  assert.equal(completed.recording_id, fakeRecording.id);

  // Transcript through the real minute job with a made-up WAV and a fake
  // transcription reply (no network).
  const wav = makeWav({
    seconds: 3,
    left: [[0.1, 1.2]],
    right: [[1.4, 2.5]],
  });
  await storage.save(completed.bucket_path, wav);
  const transcribe = async ({ speaker }) => ({
    text: speaker === "caller" ? "Hello there." : "Goodbye now.",
    words:
      speaker === "caller"
        ? [
            { word: "Hello", start: 0.1, end: 0.4 },
            { word: "there.", start: 0.45, end: 0.75 },
          ]
        : [
            { word: "Goodbye", start: 0.1, end: 0.4 },
            { word: "now.", start: 0.45, end: 0.7 },
          ],
  });
  const stats = await runRecordingMinuteTick({
    now: Date.now(),
    env: process.env,
    storage,
    transcribe,
  });
  assert.equal(stats.transcripts_done, 1);
  assert.equal(stats.transcripts_failed, 0);
  const transcribed = await getRecordingRow(row.id);
  assert.equal(transcribed.transcript_status, "ready");

  // Both staff save outcomes; the call moves to History.
  const mayaPart = call().parts.find((part) => part.agent_id === "agt_maya");
  const luisPart = call().parts.find((part) => part.agent_id === "agt_luis");
  res = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
    action: "saveOutcome",
    partId: mayaPart.id,
    outcome: "Resolved",
  });
  assert.equal(res.status, 200, await res.clone().text());
  await world.pump();
  res = await world.route("agt_luis", "POST", `/api/calls/${callId}`, {
    action: "saveOutcome",
    partId: luisPart.id,
    outcome: "Resolved",
  });
  assert.equal(res.status, 200, await res.clone().text());
  await world.pump();
  assert.equal(world.app.center.read()[`call:${callId}`], undefined);

  // Supervisor sees the call in History, lists the recording and plays it.
  const historyRes = await finishedGET(req("/api/calls/finished", { cookie: supervisor.cookie }));
  assert.equal(historyRes.status, 200);
  const history = await historyRes.json();
  const historyCall = history.calls.find((item) => item.id === callId);
  assert.ok(historyCall, "the finished call is in History");
  assert.equal(historyCall.recording.id, row.id, "History carries the recording id");
  assert.equal(history.legs.every((leg) => leg.state === "ended"), true);

  const agentList = await listGET(
    req(`/api/recordings?callId=${encodeURIComponent(callId)}`, { cookie: maya.cookie }),
  );
  assert.equal(agentList.status, 403);
  const listRes = await listGET(
    req(`/api/recordings?callId=${encodeURIComponent(callId)}`, { cookie: supervisor.cookie }),
  );
  assert.equal(listRes.status, 200);
  const listed = (await listRes.json()).recordings;
  assert.equal(listed.length, 1);
  assert.equal(listed[0].id, row.id);
  assert.equal(listed[0].status, "completed");
  assert.equal(listed[0].playable, true);
  assert.equal(listed[0].transcript_available, true);

  const transcriptRes = await transcriptGET(
    req(`/api/recordings/${row.id}/transcript`, { cookie: supervisor.cookie }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(transcriptRes.status, 200);
  const transcript = (await transcriptRes.json()).transcript;
  assert.equal(transcript.turns.length, 2);
  assert.deepEqual(
    transcript.turns.map((turn) => turn.speaker),
    ["caller", "staff"],
  );
  assert.deepEqual(
    transcript.turns.map((turn) => turn.text),
    ["Hello there.", "Goodbye now."],
  );

  const head = await playbackGET(
    req(`/api/recordings/${row.id}/playback`, {
      cookie: supervisor.cookie,
      headers: { range: "bytes=0-43" },
    }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(head.status, 206);
  assert.equal(head.headers.get("content-range"), `bytes 0-43/${wav.length}`);
  assert.deepEqual(Buffer.from(await head.arrayBuffer()), wav.subarray(0, 44));
  const middle = await playbackGET(
    req(`/api/recordings/${row.id}/playback`, {
      cookie: supervisor.cookie,
      headers: { range: "bytes=100-199" },
    }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(middle.status, 206);
  assert.equal(middle.headers.get("content-range"), `bytes 100-199/${wav.length}`);
  assert.deepEqual(Buffer.from(await middle.arrayBuffer()), wav.subarray(100, 200));

  // Only admins delete; supervisor refused.
  const supDelete = await deletePOST(
    req(`/api/recordings/${row.id}/delete`, { method: "POST", cookie: supervisor.cookie }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(supDelete.status, 403);
  const deleted = await deletePOST(
    req(`/api/recordings/${row.id}/delete`, { method: "POST", cookie: admin.cookie }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(deleted.status, 200, await deleted.clone().text());
  const deletedBody = await deleted.json();
  assert.equal(deletedBody.recording.status, "deleted");
  assert.equal(deletedBody.recording.file_deleted, true);
  assert.equal(deletedBody.recording.telnyx_deleted, true);
  assert.equal(await storage.exists("recordings/way-1.wav"), false);
  assert.equal(await storage.exists(transcribed.transcript_path), false);
  assert.equal(storage.files.size, 0);
  assert.equal(world.fake.recordings.has(fakeRecording.id), false);
  assert.ok(
    world.fake.commands.some(
      (entry) => entry.type === "recording_delete" && entry.call_control_id === fakeRecording.id,
    ),
    "the fake Telnyx recording entry was deleted",
  );

  const gonePlay = await playbackGET(
    req(`/api/recordings/${row.id}/playback`, { cookie: supervisor.cookie }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(gonePlay.status, 410);
  const goneTranscript = await transcriptGET(
    req(`/api/recordings/${row.id}/transcript`, { cookie: supervisor.cookie }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(goneTranscript.status, 410);

  const audit = await listAudit({ limit: 200 });
  const actions = audit.map((entry) => entry.action);
  for (const expected of [
    "recording.settings",
    "recording.pause",
    "recording.resume",
    "recording.playback",
    "recording.delete",
  ]) {
    assert.ok(actions.includes(expected), `audit missing ${expected}`);
  }
  assert.equal(
    actions.filter((action) => action === "recording.playback").length,
    1,
    "only the request starting at byte 0 is audited",
  );
});

test("recording off: a whole incoming call sends no record command and writes no recording row", async (t) => {
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
  const world = await openWorld({ mode: "process" });
  process.env.TELNYX_API_BASE_URL = world.fake.url;
  t.after(async () => {
    await world.close();
  });
  const { maya } = await partCookies(world);

  await world.connect("agt_maya", { join: false });
  const callId = await world.callIn();
  const call = () => world.app.center.read()[`call:${callId}`];
  await world.join("agt_maya");
  const answered = await world.route("agt_maya", "POST", "/api/calls", {
    action: "answer",
    callId,
  });
  assert.equal(answered.status, 200, await answered.clone().text());
  await world.pump();
  assert.equal(call().state, "bridged");
  assert.equal(call().recording ?? null, null);

  const held = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
    action: "hold",
  });
  assert.equal(held.status, 200, await held.clone().text());
  await world.pump();
  const unheld = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
    action: "unhold",
  });
  assert.equal(unheld.status, 200, await unheld.clone().text());
  await world.pump();
  const hungUp = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
    action: "hangup",
  });
  assert.equal(hungUp.status, 200, await hungUp.clone().text());
  await world.pump();
  assert.equal(call().state, "ended");
  assert.equal(call().recording ?? null, null);
  assert.deepEqual(recordCommands(world.fake), []);
  const rows = await sql("select * from call_recordings where call_id = $1", [callId]);
  assert.equal(rows.length, 0);
  const dispose = await world.route("agt_maya", "POST", `/api/calls/${callId}`, {
    action: "dispose",
    disposition: "Resolved",
  });
  assert.equal(dispose.status, 200, await dispose.clone().text());
  await world.pump();
  assert.equal(world.app.center.read()[`call:${callId}`], undefined);
  assert.deepEqual(recordCommands(world.fake), []);
  assert.equal((await sql("select * from call_recordings where call_id = $1", [callId])).length, 0);
});
