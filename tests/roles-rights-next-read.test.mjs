// A person who sees everyone's calls and loses state:full gets only their own
// calls on the very next read, on the same session: /api/state,
// /api/calls/finished, /api/recordings (and a recording playback refuses
// another person's call).
import test, { after } from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";

const { POST: rolesPOST } = await import("../app/api/roles/route.js");
const { GET: stateGET } = await import("../app/api/state/route.js");
const { GET: finishedGET } = await import("../app/api/calls/finished/route.js");
const { GET: recordingsGET } = await import("../app/api/recordings/route.js");
const { GET: playbackGET } = await import(
  "../app/api/recordings/[id]/playback/route.js"
);
const { sql } = await import("../lib/db.mjs");
const { PERMISSION_CHOICES } = await import("../lib/roles.mjs");
const { resetPeopleForTests } = await import("../lib/people.mjs");
const { createCallEngine } = await import("../lib/call-engine.mjs");
const { captureEngineRecords } = await import("../lib/center/calls.mjs");
const {
  ensureRuntime,
  resetRuntimeForTests,
  seedCenterRecords,
  seedHistory,
} = await import("./helpers/center-harness.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { PAGE_VERSION_HEADER, pageVersion } = await import("../lib/page-version.mjs");

const BASE = "http://127.0.0.1:3100";
const saved = {
  personLogin: process.env.CC_PERSON_LOGIN,
  sessionSecret: process.env.CC_SESSION_SECRET,
  recording: process.env.CC_FEATURE_RECORDING,
  centerUrl: process.env.CENTER_URL,
  centerSecret: process.env.CENTER_SECRET,
  apiKey: process.env.TELNYX_API_KEY,
  publicKey: process.env.TELNYX_PUBLIC_KEY,
};

after(async () => {
  resetPeopleForTests();
  for (const [key, value] of [
    ["CC_PERSON_LOGIN", saved.personLogin],
    ["CC_SESSION_SECRET", saved.sessionSecret],
    ["CC_FEATURE_RECORDING", saved.recording],
    ["CENTER_URL", saved.centerUrl],
    ["CENTER_SECRET", saved.centerSecret],
    ["TELNYX_API_KEY", saved.apiKey],
    ["TELNYX_PUBLIC_KEY", saved.publicKey],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function req(path, { method = "GET", cookie, body } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers["content-type"] = "application/json";
  return new Request(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

const grantsOf = (...keys) => [
  ...new Set(
    keys.flatMap((key) =>
      PERMISSION_CHOICES.find((choice) => choice.key === key)?.grants ?? [key],
    ),
  ),
];

function liveCalls() {
  const engine = createCallEngine({
    settings: { autoRing: false, softphone: false, mode: "demo" },
  });
  const start = (agentId, number, index) => {
    const queued = engine.enqueueInbound({
      queue_id: "q_intake",
      caller_number: number,
      caller_label: `Caller ${index}`,
      call_control_id: `cc-live-${index}`,
    });
    const callId = queued.call.id;
    engine.answerQueued(agentId, callId);
    engine.attachControlId(callId, "agent", `agent-cc-${index}`);
    engine.onAgentAnswered(callId, `agent-cc-${index}`);
    engine.onBridged(callId);
    return callId;
  };
  const ownCallId = start("agt_maya", "+14155550181", 1);
  const otherCallId = start("agt_luis", "+14155550182", 2);
  return { records: captureEngineRecords(engine), ownCallId, otherCallId };
}

function finishedCall(id, agentId, overrides = {}) {
  const now = Date.now();
  return {
    id,
    direction: "inbound",
    caller_number: "+14155550183",
    caller_label: "Finished Caller",
    contact_id: "con_finished",
    state: "ended",
    agent_id: agentId,
    queue_id: "q_intake",
    skill: "intake",
    created_at: new Date(now - 120000).toISOString(),
    queue_entered_at: new Date(now - 120000).toISOString(),
    connected_at: new Date(now - 110000).toISOString(),
    ended_at: new Date(now - 60000).toISOString(),
    disposition: "Resolved",
    ...overrides,
  };
}

function historyEntry(call) {
  return {
    id: call.id,
    call,
    legs: [
      {
        id: `leg_${call.id}`,
        work_item_id: call.id,
        call_control_id: `cc-${call.id}`,
        leg_role: "customer",
        state: "ended",
      },
    ],
    finishedAt: Date.now(),
  };
}

async function addRecording(id, callId) {
  await sql(
    `insert into call_recordings
      (id, call_id, status, command_id, client_state, byte_size, duration_seconds, created_at, updated_at)
     values ($1, $2, 'completed', $3, $3, 1024, 12, $4, $4)`,
    [id, callId, `cmd_${id}`, new Date().toISOString()],
  );
}

test("losing state:full scopes the very next state, finished and recordings reads on the same session", async () => {
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = "roles-next-read-session-secret";
  process.env.CC_FEATURE_RECORDING = "1";
  delete process.env.CENTER_URL;
  delete process.env.CENTER_SECRET;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  await resetRuntimeForTests();
  resetPeopleForTests();
  await sql("delete from call_recordings").catch(() => {});
  await ensureRuntime();

  const admin = await signedInUser({
    username: "rights.admin",
    displayName: "Rights Admin",
    role: "admin",
  });
  const createdRole = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: {
        kind: "create",
        name: "Team Lead",
        permissions: grantsOf("calls.take", "calls.see_all", "calls.recordings"),
      },
    }),
  );
  const createdRoleBody = await createdRole.json();
  assert.equal(createdRole.status, 200, JSON.stringify(createdRoleBody));
  const roleId = createdRoleBody.role.id;
  assert.equal(createdRoleBody.role.permissions.includes("state:full"), true);
  assert.equal(createdRoleBody.role.permissions.includes("recording:listen"), true);

  const lead = await signedInUser({
    username: "rights.lead",
    displayName: "Rights Lead",
    role: roleId,
    staffId: "agt_maya",
  });

  const { records, ownCallId, otherCallId } = liveCalls();
  const seeded = {};
  for (const [key, value] of Object.entries(records)) {
    if (key.startsWith("call:") || key.startsWith("leg:")) seeded[key] = value;
  }
  await seedCenterRecords(seeded);
  const ownFinished = finishedCall("call_fin_own", "agt_maya");
  const otherFinished = finishedCall("call_fin_other", "agt_luis");
  await seedHistory([historyEntry(ownFinished), historyEntry(otherFinished)]);
  await addRecording("rec_own", ownFinished.id);
  await addRecording("rec_other", otherFinished.id);

  // Before the change: the person sees everyone's calls and recordings.
  const beforeState = await stateGET(req("/api/state", { cookie: lead.cookie }));
  assert.equal(beforeState.status, 200);
  const beforeStateBody = await beforeState.json();
  assert.deepEqual(
    beforeStateBody.snapshot.calls.map((call) => call.id).sort(),
    [ownCallId, otherCallId].sort(),
  );
  const beforeFinished = await finishedGET(
    req("/api/calls/finished", { cookie: lead.cookie }),
  );
  assert.equal(beforeFinished.status, 200);
  const beforeFinishedBody = await beforeFinished.json();
  assert.deepEqual(
    beforeFinishedBody.calls.map((call) => call.id).sort(),
    [ownFinished.id, otherFinished.id].sort(),
  );
  const beforeRecordings = await recordingsGET(
    req("/api/recordings", { cookie: lead.cookie }),
  );
  assert.equal(beforeRecordings.status, 200);
  const beforeRecordingsBody = await beforeRecordings.json();
  assert.deepEqual(
    beforeRecordingsBody.recordings.map((recording) => recording.id).sort(),
    ["rec_other", "rec_own"].sort(),
  );

  // Admin takes "See everyone's calls" away from the role. The recording
  // permission depends on it, so the valid role has only Take and make calls.
  const changed = await rolesPOST(
    req("/api/roles", {
      method: "POST",
      cookie: admin.cookie,
      body: {
        kind: "change",
        role_id: roleId,
        target_version: createdRoleBody.role.version,
        permissions: grantsOf("calls.take"),
      },
    }),
  );
  const changedBody = await changed.json();
  assert.equal(changed.status, 200, JSON.stringify(changedBody));
  assert.equal(changedBody.role.permissions.includes("state:full"), false);
  assert.equal(changedBody.role.permissions.includes("recording:listen"), false);

  // Same session cookie, very next answers.
  const afterState = await stateGET(req("/api/state", { cookie: lead.cookie }));
  assert.equal(afterState.status, 200);
  const afterStateBody = await afterState.json();
  assert.equal(afterStateBody.viewer.permissions.includes("state:full"), false);
  assert.deepEqual(
    afterStateBody.snapshot.calls.map((call) => call.id),
    [ownCallId],
  );

  const afterFinished = await finishedGET(
    req("/api/calls/finished", { cookie: lead.cookie }),
  );
  assert.equal(afterFinished.status, 200);
  const afterFinishedBody = await afterFinished.json();
  assert.deepEqual(
    afterFinishedBody.calls.map((call) => call.id),
    [ownFinished.id],
  );

  const afterRecordings = await recordingsGET(
    req("/api/recordings", { cookie: lead.cookie }),
  );
  assert.equal(afterRecordings.status, 403);

  // Even if a stored role still carries recording:listen without state:full,
  // the recording reads stay inside the person's own calls.
  const roleRecord = changedBody.role;
  await seedCenterRecords({
    [`role:${roleId}`]: {
      ...roleRecord,
      permissions: [...roleRecord.permissions, "recording:listen"],
      version: Number(roleRecord.version) + 1,
      updated_at: new Date().toISOString(),
    },
  });

  const scopedRecordings = await recordingsGET(
    req("/api/recordings", { cookie: lead.cookie }),
  );
  assert.equal(scopedRecordings.status, 200);
  const scopedRecordingsBody = await scopedRecordings.json();
  assert.deepEqual(
    scopedRecordingsBody.recordings.map((recording) => recording.id),
    ["rec_own"],
  );

  const ownQuery = await recordingsGET(
    req("/api/recordings?callId=call_fin_other", { cookie: lead.cookie }),
  );
  assert.equal(ownQuery.status, 200);
  assert.deepEqual((await ownQuery.json()).recordings, []);

  const otherPlayback = await playbackGET(
    req("/api/recordings/rec_other/playback", { cookie: lead.cookie }),
    { params: Promise.resolve({ id: "rec_other" }) },
  );
  assert.equal(otherPlayback.status, 403);
  assert.equal((await otherPlayback.json()).code, "FORBIDDEN");
});
