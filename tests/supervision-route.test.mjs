import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "CC_SUPERVISION",
]) {
  delete process.env[key];
}

const { sql } = await import("../lib/db.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { POST } = await import("../app/api/supervision/route.js");

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = new Date(NOW).toISOString();
const CALL_ID = "call_sup";
const MAYA = "agt_maya";
const PRIYA = "agt_priya";

function req(body, cookie) {
  const headers = { host: "127.0.0.1:3100", "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  return new Request("http://127.0.0.1:3100/api/supervision", {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

async function resetTables() {
  for (const table of [
    "call_history_legs",
    "call_history",
    "recordings",
    "audit_log",
    "auth_sessions",
    "login_attempts",
    "users",
  ]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

function records() {
  const out = seedCallRecords({ settings: { mode: "demo", autoRing: false, softphone: true } });
  out[`call:${CALL_ID}`] = {
    id: CALL_ID,
    state: "bridged",
    direction: "inbound",
    agent_id: MAYA,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: ISO,
    created_at: ISO,
    queue_entered_at: ISO,
    disposition: null,
    transfer: null,
    joining: null,
    parts: [
      {
        id: `part_${CALL_ID}_1`,
        seq: 1,
        agent_id: MAYA,
        name: "Maya Chen",
        role: "owner",
        started_at: ISO,
        ended_at: null,
        end_reason: null,
        preset: null,
        outcome: null,
        recorded_at: null,
        became_owner_at: ISO,
      },
    ],
    staff_audio: "browser",
  };
  return out;
}

async function openTestApp() {
  return openApp({
    store: new MemoryStore({ records: records(), version: 1 }),
    clock: () => NOW,
    start: false,
  });
}

async function connect(app, staffId, socket = 11) {
  await app.submit({
    type: "relay.event",
    internal: true,
    callId: CALL_ID,
    room: CALL_ID,
    event: "staff_connected",
    user: staffId,
    userId: staffId,
    socket,
    at: NOW,
  });
}

test("supervision route refuses when the switch is off", async () => {
  await resetTables();
  try {
    const supervisor = await signedInUser({
      username: "sup.off.check",
      displayName: "Off Check",
      role: "supervisor",
      staffId: PRIYA,
    });
    const response = await POST(req({ action: "start", callId: CALL_ID }, supervisor.cookie));
    assert.equal(response.status, 409);
    const body = await response.json();
    assert.equal(body.code, "off");
    assert.equal(typeof body.error, "string");
  } finally {
    await closeApp();
  }
});

test("supervision route starts, switches mode, stops, and writes log rows", async () => {
  await resetTables();
  process.env.CC_SUPERVISION = "1";
  const app = await openTestApp();
  try {
    const supervisor = await signedInUser({
      username: "sup.priya2",
      displayName: "Priya Shah",
      role: "supervisor",
      staffId: PRIYA,
    });
    const started = await POST(
      req({ action: "start", callId: CALL_ID }, supervisor.cookie),
    );
    assert.equal(started.status, 200);
    const first = await started.json();
    assert.equal(first.ok, true);
    assert.equal(first.session.callId, CALL_ID);
    assert.equal(first.session.mode, "listen");
    assert.equal(first.session.state, "starting");
    const expectedUserId = supervisor.person?.id ?? supervisor.id;
    const activeEntry = app.callRecord(CALL_ID).supervision.find((item) => item.id === first.session.id);
    assert.equal(activeEntry.supervisor_id, PRIYA);
    assert.equal(activeEntry.user_id, expectedUserId);
    assert.equal(activeEntry.role, "supervisor");

    const again = await POST(
      req({ action: "start", callId: CALL_ID }, supervisor.cookie),
    );
    assert.equal(again.status, 200);
    const second = await again.json();
    assert.equal(second.session.id, first.session.id);

    await connect(app, PRIYA);
    const coach = await POST(
      req(
        { action: "mode", callId: CALL_ID, sessionId: first.session.id, mode: "coach", targetId: MAYA },
        supervisor.cookie,
      ),
    );
    assert.equal(coach.status, 200);
    const coached = await coach.json();
    assert.equal(coached.ok, true);
    assert.equal(coached.session.mode, "coach");

    const joined = await POST(
      req(
        { action: "mode", callId: CALL_ID, sessionId: first.session.id, mode: "join" },
        supervisor.cookie,
      ),
    );
    assert.equal(joined.status, 200);
    assert.equal((await joined.json()).session.mode, "join");

    const stopped = await POST(
      req({ action: "stop", callId: CALL_ID, sessionId: first.session.id }, supervisor.cookie),
    );
    assert.equal(stopped.status, 200);
    assert.deepEqual(await stopped.json(), { ok: true });

    const gone = await POST(
      req({ action: "stop", callId: CALL_ID, sessionId: first.session.id }, supervisor.cookie),
    );
    assert.equal(gone.status, 200);
    assert.deepEqual(await gone.json(), { ok: true });

    const recordsNow = app.callRecord(CALL_ID);
    assert.deepEqual(recordsNow.supervision, []);
    const logRows = Object.values(app.center.read())
      .filter((row) => row?.kind === "audit" && String(row.audit?.action ?? "").startsWith("supervision."))
      .map((row) => row.audit);
    const actions = logRows.map((row) => row.action);
    assert.ok(actions.includes("supervision.started"));
    assert.ok(actions.includes("supervision.mode_changed"));
    assert.ok(actions.includes("supervision.ended"));
    for (const row of logRows) {
      assert.equal(row.userId, expectedUserId);
      assert.notEqual(row.userId, PRIYA);
      assert.equal(row.role, "supervisor");
    }
  } finally {
    delete process.env.CC_SUPERVISION;
    await closeApp();
  }
});

test("supervision route refuses without the right and on ended calls", async () => {
  await resetTables();
  process.env.CC_SUPERVISION = "1";
  const app = await openTestApp();
  try {
    const agent = await signedInUser({
      username: "sup.maya",
      displayName: "Maya Chen",
      role: "agent",
      staffId: MAYA,
    });
    const supervisor = await signedInUser({
      username: "sup.luis",
      displayName: "Luis Ruiz",
      role: "supervisor",
      staffId: "agt_luis",
    });
    const forbidden = await POST(
      req({ action: "start", callId: CALL_ID }, agent.cookie),
    );
    assert.equal(forbidden.status, 403);
    const forbiddenBody = await forbidden.json();
    assert.equal(forbiddenBody.code, "not_allowed");
    assert.equal(typeof forbiddenBody.error, "string");

    const badMode = await POST(
      req({ action: "mode", callId: CALL_ID, sessionId: "sv_x", mode: "barge" }, supervisor.cookie),
    );
    assert.equal(badMode.status, 409);
    assert.equal((await badMode.json()).code, "not_allowed");

    await app.submit({
      type: "relay.event",
      internal: true,
      callId: CALL_ID,
      room: CALL_ID,
      event: "staff_disconnected",
      user: MAYA,
      userId: MAYA,
      at: NOW,
    });
    const call = app.callRecord(CALL_ID);
    if (call && call.state !== "ended") {
      const recordsNow = app.center.read();
      const ended = { ...recordsNow[`call:${CALL_ID}`], state: "ended" };
      await app.store.commit({ [`call:${CALL_ID}`]: ended }, { expectedVersion: app.version });
      await app.center.resync();
    }
    const refused = await POST(
      req({ action: "start", callId: CALL_ID }, supervisor.cookie),
    );
    assert.equal(refused.status, 409);
    const refusedBody = await refused.json();
    assert.equal(refusedBody.code, "ended");
    assert.equal(typeof refusedBody.error, "string");
  } finally {
    delete process.env.CC_SUPERVISION;
    await closeApp();
  }
});
