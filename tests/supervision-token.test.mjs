import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
]) {
  delete process.env[key];
}
process.env.CC_SUPERVISION = "1";
process.env.SOFTPHONE_RELAY_URL = "ws://127.0.0.1:3999";
process.env.SOFTPHONE_RELAY_SECRET = "test-token-secret";

const { sql } = await import("../lib/db.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { POST } = await import("../app/api/softphone/token/route.js");

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = new Date(NOW).toISOString();
const CALL_ID = "call_tok";
const MAYA = "agt_maya";
const PRIYA = "agt_priya";

function req(body, cookie) {
  const headers = { host: "127.0.0.1:3100", "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  return new Request("http://127.0.0.1:3100/api/softphone/token", {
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

function records(supervision = []) {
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
    supervision,
    staff_audio: "browser",
  };
  return out;
}

test("listenOnly token needs this supervisor's call.supervision entry; no other way in", async () => {
  await resetTables();
  const app = await openApp({
    store: new MemoryStore({ records: records(), version: 1 }),
    clock: () => NOW,
    start: false,
  });
  try {
    const maya = await signedInUser({
      username: "tok.maya",
      displayName: "Maya Chen",
      role: "agent",
      staffId: MAYA,
    });
    const priya = await signedInUser({
      username: "tok.priya",
      displayName: "Priya Shah",
      role: "supervisor",
      staffId: PRIYA,
    });

    const noEntry = await POST(
      req({ callId: CALL_ID, tab: "t1", listenOnly: true }, priya.cookie),
    );
    assert.equal(noEntry.status, 403);

    const fullTry = await POST(
      req({ callId: CALL_ID, tab: "t1", agentId: PRIYA }, priya.cookie),
    );
    assert.equal(fullTry.status, 403);

    const owner = await POST(req({ callId: CALL_ID, tab: "t1" }, maya.cookie));
    assert.equal(owner.status, 200);
    const ownerBody = await owner.json();
    assert.equal("listenOnly" in ownerBody, false);

    const entry = {
      id: "sv_agt_priya_1",
      supervisor_id: PRIYA,
      name: "Priya Shah",
      mode: "listen",
      target_id: null,
      state: "active",
      started_at: ISO,
      socket: 11,
      joined_at: null,
    };
    const current = app.center.read()[`call:${CALL_ID}`];
    await app.store.commit(
      { [`call:${CALL_ID}`]: { ...current, supervision: [entry] } },
      { expectedVersion: app.version },
    );
    await app.center.resync();

    const listening = await POST(
      req({ callId: CALL_ID, tab: "t1", listenOnly: true }, priya.cookie),
    );
    assert.equal(listening.status, 200);
    const listeningBody = await listening.json();
    assert.equal(listeningBody.listenOnly, true);
    assert.equal(listeningBody.room, CALL_ID);

    const otherSocket = await POST(
      req({ callId: CALL_ID, tab: "t1", listenOnly: true }, maya.cookie),
    );
    assert.equal(otherSocket.status, 403);
  } finally {
    await closeApp();
  }
});
