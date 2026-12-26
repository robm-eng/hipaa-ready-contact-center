import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.TELNYX_API_KEY;
delete process.env.CC_RECORDING_BUCKET;
delete process.env.CC_RECORDING_REGION;
delete process.env.CC_RECORDING_ENDPOINT;

const { sql } = await import("../lib/db.mjs");
const { OPERATOR_COOKIE } = await import("../lib/operator-gate.mjs");
const { createUser, createUserSession, listAudit } = await import("../lib/auth.mjs");
const {
  saveRecordingSettings,
  setRecordingStorageFactoryForTests,
  setRecordingStorageSettingCheckForTests,
} = await import("../lib/recording/settings.mjs");
// The Telnyx storage-setting on-switch check has its own suite; these tests
// cover the rest of the recording behaviour.
setRecordingStorageSettingCheckForTests(() => ({ ok: true }));
const { getRecordingRow } = await import("../lib/recording/calls.mjs");
const { startTestRecording } = await import("./helpers/recording-fixture.mjs");
const { handleRecordingSaved } = await import("../lib/recording/files.mjs");
const {
  ensureRuntime,
  resetRuntimeForTests,
  mutate,
  seedCenterRecords,
  readCenterRecords,
  pauseSender,
  drainSenderAt,
} = await import("./helpers/center-harness.mjs");
const { signedInCookie, signedInUser } = await import("./helpers/person.mjs");
const { GET: settingsGET, POST: settingsPOST } = await import("../app/api/recordings/settings/route.js");
const { GET: listGET } = await import("../app/api/recordings/route.js");
const { GET: playbackGET } = await import("../app/api/recordings/[id]/playback/route.js");
const { GET: transcriptGET } = await import("../app/api/recordings/[id]/transcript/route.js");
const { POST: deletePOST } = await import("../app/api/recordings/[id]/delete/route.js");
const { POST: pausePOST } = await import("../app/api/recordings/pause/route.js");

const COOKIE = (token) => `${OPERATOR_COOKIE}=${encodeURIComponent(token)}`;

function req(url, { method = "GET", cookie, headers = {}, body } = {}) {
  const all = { host: "127.0.0.1:3100", "content-type": "application/json", ...headers };
  if (cookie) all.cookie = cookie;
  return new Request(url, {
    method,
    headers: all,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function memoryStorage(files) {
  const reads = [];
  return {
    reads,
    async read(path, { start = 0, end } = {}) {
      reads.push({ path, start, end });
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

async function makeSession(role, username) {
  const signed = await signedInUser({
    username,
    role,
    displayName: username,
    ...(role === "agent" ? { staffId: "agt_maya" } : {}),
  });
  return { user: { id: signed.id }, cookie: signed.cookie };
}

async function withEnv(values, fn) {
  const previous = {};
  for (const [key, value] of Object.entries(values)) {
    previous[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("recording settings, list, playback ranges, transcript, delete proof, pause and audit", async () => {
  setRecordingStorageFactoryForTests(null);
  await resetRuntimeForTests();
  await sql("delete from call_recordings");
  await sql("delete from recording_settings");
  await sql("delete from audit_log");
  await sql("delete from auth_sessions");
  await sql("delete from users");

  const admin = await makeSession("admin", "rec.admin");
  const supervisor = await makeSession("supervisor", "rec.sup");
  const agent = await makeSession("agent", "rec.agent");

  // Settings are admin-only and default off; no bucket says why plainly.
  const deniedSettings = await settingsGET(req("http://127.0.0.1:3100/api/recordings/settings", { cookie: supervisor.cookie }));
  assert.equal(deniedSettings.status, 403);
  const defaults = await settingsGET(req("http://127.0.0.1:3100/api/recordings/settings", { cookie: admin.cookie }));
  assert.equal(defaults.status, 200);
  const defaultBody = await defaults.json();
  assert.equal(defaultBody.settings.recordCalls, false);
  assert.equal(defaultBody.settings.bucketConfigured, false);
  assert.equal(defaultBody.settings.transcribeEngine, "deepgram/nova-3-medical");

  const noBucket = await settingsPOST(
    req("http://127.0.0.1:3100/api/recordings/settings", { method: "POST", cookie: admin.cookie, body: { recordCalls: true } }),
  );
  assert.equal(noBucket.status, 409);
  assert.equal((await noBucket.json()).code, "RECORDING_BUCKET_MISSING");

  const noRegion = await withEnv(
    { CC_RECORDING_BUCKET: "care-bucket", CC_RECORDING_REGION: undefined, CC_RECORDING_ENDPOINT: "https://storage.example", TELNYX_API_KEY: "test-key" },
    () => settingsPOST(
      req("http://127.0.0.1:3100/api/recordings/settings", { method: "POST", cookie: admin.cookie, body: { recordCalls: true } }),
    ),
  );
  assert.equal(noRegion.status, 409);
  assert.equal((await noRegion.json()).code, "RECORDING_REGION_MISSING");
  const noEndpoint = await withEnv(
    { CC_RECORDING_BUCKET: "care-bucket", CC_RECORDING_REGION: "us-central-1", CC_RECORDING_ENDPOINT: undefined, TELNYX_API_KEY: "test-key" },
    () => settingsPOST(
      req("http://127.0.0.1:3100/api/recordings/settings", { method: "POST", cookie: admin.cookie, body: { recordCalls: true } }),
    ),
  );
  assert.equal(noEndpoint.status, 409);
  assert.equal((await noEndpoint.json()).code, "RECORDING_ENDPOINT_MISSING");

  let files;
  let storage;
  let row;
  let completed;
  await withEnv(
    {
      CC_RECORDING_BUCKET: "care-bucket",
      CC_RECORDING_REGION: "us-central-1",
      CC_RECORDING_ENDPOINT: "https://storage.example",
      TELNYX_API_KEY: "test-key",
    },
    async () => {
    const saved = await settingsPOST(
      req("http://127.0.0.1:3100/api/recordings/settings", {
        method: "POST",
        cookie: admin.cookie,
        body: { recordCalls: true, transcriptsEnabled: true, transcribeEngine: "omi-health/omi-med-stt-v1", retentionDays: 14 },
      }),
    );
    assert.equal(saved.status, 200);
    const body = await saved.json();
    assert.equal(body.settings.recordCalls, true);
    assert.equal(body.settings.transcribeEngine, "omi-health/omi-med-stt-v1");
    assert.equal(body.settings.retentionDays, 14);
    const badEngine = await settingsPOST(
      req("http://127.0.0.1:3100/api/recordings/settings", {
        method: "POST",
        cookie: admin.cookie,
        body: { transcribeEngine: "wrong/engine" },
      }),
    );
    assert.equal(badEngine.status, 400);
    assert.equal((await badEngine.json()).code, "RECORDING_TRANSCRIBE_ENGINE_INVALID");
    // A save from the staff form omits transcribeEngine; the saved engine stays.
    const withoutEngine = await settingsPOST(
      req("http://127.0.0.1:3100/api/recordings/settings", {
        method: "POST",
        cookie: admin.cookie,
        body: { recordCalls: true, transcriptsEnabled: true, noticeEnabled: true, noticeText: "This call may be recorded.", retentionDays: 21 },
      }),
    );
    assert.equal(withoutEngine.status, 200);
    const withoutEngineBody = await withoutEngine.json();
    assert.equal(withoutEngineBody.settings.transcribeEngine, "omi-health/omi-med-stt-v1");
    assert.equal(withoutEngineBody.settings.retentionDays, 21);

    await startTestRecording({
      callId: "call-routes-1",
      customerCallControlId: "cc-routes-1",
      env: process.env,
    });
    row = await getRecordingRow((await sql("select id from call_recordings where call_id = $1", ["call-routes-1"]))[0].id);
    await handleRecordingSaved(
      {
        client_state: row.client_state,
        call_leg_id: "leg-routes-1",
        call_session_id: "sess-routes-1",
        recording_started_at: "2026-12-24T10:00:00.000Z",
        recording_ended_at: "2026-12-24T10:00:10.000Z",
        recording_urls: { wav: "s3://care-bucket/recordings/routes-1.wav" },
      },
      { env: process.env, now: Date.parse("2026-12-24T10:00:12.000Z") },
    );
    const done = await getRecordingRow(row.id);
    assert.equal(done.status, "completed");
    files = new Map([
      ["recordings/routes-1.wav", Buffer.from("0123456789abcdefghij")],
      [done.transcript_path, Buffer.from(JSON.stringify({ version: 1, engine: "omi-health/omi-med-stt-v1", seconds: 10, turns: [{ start: 0, end: 1, speaker: "caller", text: "Hello" }] }))],
    ]);
    storage = memoryStorage(files);
    setRecordingStorageFactoryForTests(() => storage);
    await sql("update call_recordings set transcript_status = 'ready' where id = $1", [row.id]);
    completed = done;
  });

  // List: supervisor and admin listen, agent refused.
  const agentList = await listGET(req("http://127.0.0.1:3100/api/recordings", { cookie: agent.cookie }));
  assert.equal(agentList.status, 403);
  const supList = await listGET(req("http://127.0.0.1:3100/api/recordings?callId=call-routes-1", { cookie: supervisor.cookie }));
  assert.equal(supList.status, 200);
  assert.equal((await supList.json()).recordings[0].id, row.id);

  // Playback requires login and Range; read end is exclusive.
  const unauth = await playbackGET(req(`http://127.0.0.1:3100/api/recordings/${row.id}/playback`, { cookie: "cc_operator_session=bad" }), { params: Promise.resolve({ id: row.id }) });
  assert.equal(unauth.status, 401);
  const agentPlay = await playbackGET(req(`http://127.0.0.1:3100/api/recordings/${row.id}/playback`, { cookie: agent.cookie }), { params: Promise.resolve({ id: row.id }) });
  assert.equal(agentPlay.status, 403);
  const ranged = await playbackGET(
    req(`http://127.0.0.1:3100/api/recordings/${row.id}/playback`, { cookie: supervisor.cookie, headers: { range: "bytes=0-9" } }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(ranged.status, 206);
  assert.equal(ranged.headers.get("content-range"), "bytes 0-9/20");
  assert.equal(ranged.headers.get("accept-ranges"), "bytes");
  assert.equal(await ranged.text(), "0123456789");
  assert.deepEqual(storage.reads.at(-1), { path: "recordings/routes-1.wav", start: 0, end: 10 });
  const rest = await playbackGET(
    req(`http://127.0.0.1:3100/api/recordings/${row.id}/playback`, { cookie: supervisor.cookie, headers: { range: "bytes=10-" } }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(rest.status, 206);
  assert.equal(rest.headers.get("content-range"), "bytes 10-19/20");
  assert.equal(await rest.text(), "abcdefghij");
  const invalid = await playbackGET(
    req(`http://127.0.0.1:3100/api/recordings/${row.id}/playback`, { cookie: supervisor.cookie, headers: { range: "bytes=50-60" } }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(invalid.status, 416);
  // One playback audit row per play: only the request starting at byte 0.
  const playAudit = (await listAudit({ limit: 100 })).filter((entry) => entry.action === "recording.playback");
  assert.equal(playAudit.length, 1);

  const transcript = await transcriptGET(
    req(`http://127.0.0.1:3100/api/recordings/${row.id}/transcript`, { cookie: supervisor.cookie }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(transcript.status, 200);
  assert.equal((await transcript.json()).transcript.turns[0].text, "Hello");

  // Only admins delete; the delete proves the files are gone and refuses to report success otherwise.
  const supDelete = await deletePOST(
    req(`http://127.0.0.1:3100/api/recordings/${row.id}/delete`, { method: "POST", cookie: supervisor.cookie }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(supDelete.status, 403);
  const deleted = await withEnv({ TELNYX_API_KEY: undefined, CC_RECORDING_BUCKET: undefined }, () =>
    deletePOST(
      req(`http://127.0.0.1:3100/api/recordings/${row.id}/delete`, { method: "POST", cookie: admin.cookie }),
      { params: Promise.resolve({ id: row.id }) },
    ),
  );
  assert.equal(deleted.status, 200);
  const deletedBody = await deleted.json();
  assert.equal(deletedBody.recording.status, "deleted");
  assert.equal(deletedBody.recording.file_deleted, true);
  assert.equal(files.has("recordings/routes-1.wav"), false);
  const gone = await playbackGET(
    req(`http://127.0.0.1:3100/api/recordings/${row.id}/playback`, { cookie: supervisor.cookie }),
    { params: Promise.resolve({ id: row.id }) },
  );
  assert.equal(gone.status, 410);
  const deletedRow = await getRecordingRow(row.id);
  assert.equal(deletedRow.deleted_by, admin.user.id);

  // Audit has settings, playback, transcript and delete entries.
  const audit = await listAudit({ limit: 100 });
  const actions = audit.map((entry) => entry.action);
  for (const expected of ["recording.settings", "recording.playback", "recording.transcript", "recording.delete"]) {
    assert.ok(actions.includes(expected), `audit missing ${expected}`);
  }

  // Staff Pause submits the Center recording.pause turn and reports the
  // accepted status, which stays "on" until Telnyx accepts the pause.
  await resetRuntimeForTests();
  await ensureRuntime();
  // Staff Pause is own-call only; a signed-in admin without a staff link
  // cannot pause someone else's call, so use the agent who owns it.
  const pauseOwner = await makeSession("agent", "rec.pause.agent");
  const callId = "call-pause-route";
  const nowIso = new Date().toISOString();
  await seedCenterRecords({
    [`call:${callId}`]: {
      id: callId,
      state: "bridged",
      direction: "inbound",
      agent_id: "agt_maya",
      connected_at: nowIso,
      created_at: nowIso,
      updated_at: nowIso,
      recording: {
        id: "rec_pause_route_1",
        status: "on",
        staff_paused: false,
        hold_paused: false,
        wanted: false,
        attempts: 0,
        started_at: nowIso,
        leg: "cust-pause-route",
      },
      legs: [],
    },
  });
  const pausedRes = await pausePOST(
    req("http://127.0.0.1:3100/api/recordings/pause", { method: "POST", cookie: pauseOwner.cookie, body: { callId, paused: true } }),
  );
  assert.equal(pausedRes.status, 200);
  const pausedBody = await pausedRes.json();
  assert.equal(pausedBody.accepted, true);
  assert.equal(pausedBody.recording.status, "on");
  assert.equal(pausedBody.recording.staff_paused, true);
  const pauseRecords = await readCenterRecords();
  assert.equal(pauseRecords[`call:${callId}`].recording.staff_paused, true);
  assert.equal(
    Object.values(pauseRecords).some(
      (row) => row && row.kind === "command" && row.command === "record_pause" && row.callId === callId,
    ),
    true,
  );
  setRecordingStorageFactoryForTests(null);
});


test("recording routes follow person sign-in rules: play and read, admin delete, own-call pause", async () => {
  setRecordingStorageFactoryForTests(null);
  await withEnv({ CC_PERSON_LOGIN: "1", CC_SESSION_SECRET: "recording-routes-test-secret-0123456789abcdef0123456789" }, async () => {
    await resetRuntimeForTests();
    await ensureRuntime();
    await sql("delete from call_recordings");
    await sql("delete from audit_log");
    const nowIso = new Date().toISOString();
    const rowId = "rec-person-row";
    const playCallId = "call-pers-play";
    const callId = "call-pers-own";
    const otherCallId = "call-pers-other";
    await sql(
      `insert into call_recordings (
         id, call_id, status, command_id, client_state, bucket_path, transcript_path,
         transcript_status, byte_size, started_at, ended_at, created_at, updated_at
       ) values ($1, $2, 'completed', 'cmd-1', 'cs-1', 'recordings/person.wav',
         'recordings/person.json', 'ready', 10, $3, $3, $3, $3)`,
      [rowId, playCallId, nowIso],
    );
    const files = new Map([
      ["recordings/person.wav", Buffer.from("0123456789")],
      ["recordings/person.json", Buffer.from(JSON.stringify({
        version: 1, engine: "deepgram/nova-3-medical", seconds: 10,
        turns: [{ start: 0, end: 1, speaker: "caller", text: "Person sign-in hello" }],
      }))],
    ]);
    setRecordingStorageFactoryForTests(() => memoryStorage(files));
    await seedCenterRecords({
      [`call:${callId}`]: {
        id: callId, state: "bridged", direction: "inbound", agent_id: "agt_maya",
        connected_at: nowIso,
        created_at: nowIso, updated_at: nowIso,
        recording: {
          id: "rec_pers_own", status: "on", staff_paused: false, hold_paused: false,
          wanted: false, attempts: 0, started_at: nowIso, leg: "cc-pers-own",
        },
      },
      [`call:${otherCallId}`]: {
        id: otherCallId, state: "bridged", direction: "inbound", agent_id: "agt_luis",
        connected_at: nowIso,
        created_at: nowIso, updated_at: nowIso,
        recording: {
          id: "rec_pers_other", status: "on", staff_paused: false, hold_paused: false,
          wanted: false, attempts: 0, started_at: nowIso, leg: "cc-pers-other",
        },
      },
    });
    const maya = await signedInCookie({ username: "rec.person.maya", role: "agent", staffId: "agt_maya" });
    const luis = await signedInCookie({ username: "rec.person.luis", role: "agent", staffId: "agt_luis" });
    const sup = await signedInCookie({ username: "rec.person.sup", role: "supervisor", staffId: "agt_maya" });
    const admin = await signedInCookie({ username: "rec.person.admin", role: "admin" });

    assert.equal((await listGET(req("http://127.0.0.1:3100/api/recordings", { cookie: maya }))).status, 403);
    assert.equal((await listGET(req("http://127.0.0.1:3100/api/recordings", { cookie: sup }))).status, 200);
    assert.equal((await listGET(req("http://127.0.0.1:3100/api/recordings", { cookie: admin }))).status, 200);

    const agentPlay = await playbackGET(
      req(`http://127.0.0.1:3100/api/recordings/${rowId}/playback`, { cookie: maya }),
      { params: Promise.resolve({ id: rowId }) },
    );
    assert.equal(agentPlay.status, 403);
    const supPlay = await playbackGET(
      req(`http://127.0.0.1:3100/api/recordings/${rowId}/playback`, { cookie: sup, headers: { range: "bytes=0-3" } }),
      { params: Promise.resolve({ id: rowId }) },
    );
    assert.equal(supPlay.status, 206);
    assert.equal(await supPlay.text(), "0123");
    const transcript = await transcriptGET(
      req(`http://127.0.0.1:3100/api/recordings/${rowId}/transcript`, { cookie: sup }),
      { params: Promise.resolve({ id: rowId }) },
    );
    assert.equal(transcript.status, 200);
    assert.equal((await transcript.json()).transcript.turns[0].text, "Person sign-in hello");

    const supDelete = await deletePOST(
      req(`http://127.0.0.1:3100/api/recordings/${rowId}/delete`, { method: "POST", cookie: sup }),
      { params: Promise.resolve({ id: rowId }) },
    );
    assert.equal(supDelete.status, 403);
    const adminDelete = await deletePOST(
      req(`http://127.0.0.1:3100/api/recordings/${rowId}/delete`, { method: "POST", cookie: admin }),
      { params: Promise.resolve({ id: rowId }) },
    );
    assert.equal(adminDelete.status, 200);
    assert.equal((await adminDelete.json()).recording.status, "deleted");

    const refused = await pausePOST(
      req("http://127.0.0.1:3100/api/recordings/pause", {
        method: "POST", cookie: luis, body: { callId, paused: true },
      }),
    );
    assert.equal(refused.status, 403);
    let records = await readCenterRecords();
    assert.equal(records[`call:${callId}`].recording.staff_paused, false);
    assert.equal(
      Object.values(records).some(
        (row) => row && row.kind === "command" && row.command === "record_pause",
      ),
      false,
    );
    await pauseSender(async () => {
      const own = await pausePOST(
        req("http://127.0.0.1:3100/api/recordings/pause", {
          method: "POST", cookie: maya, body: { callId, paused: true },
        }),
      );
      assert.equal(own.status, 200);
      const ownBody = await own.json();
      assert.equal(ownBody.accepted, true);
      assert.equal(ownBody.recording.status, "on");
      assert.equal(ownBody.recording.staff_paused, true);
      records = await readCenterRecords();
      const pauseCommands = Object.values(records).filter(
        (row) => row && row.kind === "command" && row.command === "record_pause",
      );
      assert.equal(pauseCommands.length, 1);
      assert.equal(pauseCommands[0].callId, callId);
      const refusedOther = await pausePOST(
        req("http://127.0.0.1:3100/api/recordings/pause", {
          method: "POST", cookie: maya, body: { callId: otherCallId, paused: true },
        }),
      );
      assert.equal(refusedOther.status, 403);
      records = await readCenterRecords();
      assert.equal(
        Object.values(records).some(
          (row) =>
            row &&
            row.kind === "command" &&
            row.command === "record_pause" &&
            row.callId === otherCallId,
        ),
        false,
      );
      const audit = await listAudit({ limit: 100 });
      const actions = audit.map((entry) => entry.action);
      for (const expected of ["recording.playback", "recording.transcript", "recording.delete", "recording.pause", "recording.pause_refused"]) {
        assert.ok(actions.includes(expected), `audit missing ${expected}`);
      }
      await drainSenderAt();
    });
    setRecordingStorageFactoryForTests(null);
  });
});
