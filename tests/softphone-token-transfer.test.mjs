import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of ["TELNYX_API_KEY", "TELNYX_PUBLIC_KEY", "SOFTPHONE"]) {
  delete process.env[key];
}

const { sql } = await import("../lib/db.mjs");
const { withViewer } = await import("../lib/viewer.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { POST: tokenPOST } = await import("../app/api/softphone/token/route.js");
const { verifyBrowserToken } = await import("../lib/softphone.mjs");

const RELAY_SECRET = "token-transfer-test-secret";
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = (ms) => new Date(ms).toISOString();
const CALL_ID = "call_token_transfer";
const MAYA = "agt_maya";
const LUIS = "agt_luis";
const PRIYA = "agt_priya";
const ENV_KEYS = ["SOFTPHONE_RELAY_URL", "SOFTPHONE_RELAY_SECRET"];

function baseRecords() {
  const records = seedCallRecords({ settings: { softphone: true, autoRing: false, mode: "demo" } });
  records[`call:${CALL_ID}`] = {
    id: CALL_ID,
    state: "bridged",
    direction: "inbound",
    agent_id: MAYA,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: ISO(NOW - 5000),
    created_at: ISO(NOW - 5000),
    queue_entered_at: ISO(NOW - 5000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [],
  };
  for (const id of [MAYA, LUIS, PRIYA]) {
    records[`presence:${id}`] = {
      tab: "t1",
      ready: true,
      mic: "granted",
      last_seen_ms: NOW,
      updated_at: ISO(NOW),
    };
  }
  return records;
}

async function resetTables() {
  for (const table of ["auth_sessions", "login_attempts", "users"]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

async function makeSession(username, agentId) {
  return signedInUser({ username, displayName: username, role: "agent", staffId: agentId });
}

function tokenRequest(cookie, body) {
  return tokenPOST(
    new Request("http://127.0.0.1:3100/api/softphone/token", {
      method: "POST",
      headers: { host: "127.0.0.1:3100", "content-type": "application/json", cookie },
      body: JSON.stringify(body),
    }),
  );
}

test("token route allows transfer-involved staff and still refuses them before the transfer", async (t) => {
  const saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.SOFTPHONE_RELAY_URL = "ws://127.0.0.1:9/relay";
  process.env.SOFTPHONE_RELAY_SECRET = RELAY_SECRET;
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
  });

  await resetTables();
  const app = await openApp({
    store: new MemoryStore({ records: baseRecords(), version: 1 }),
    clock: () => NOW,
    start: false,
  });
  t.after(async () => {
    await closeApp();
    await resetTables();
  });
  const maya = await makeSession("token.transfer.maya", MAYA);
  const luis = await makeSession("token.transfer.luis", LUIS);
  const priya = await makeSession("token.transfer.priya", PRIYA);
  const body = { callId: CALL_ID, tab: "tab-luis" };

  let res = await tokenRequest(luis.cookie, body);
  assert.equal(res.status, 403, "Luis is refused before a transfer involves him");
  res = await tokenRequest(priya.cookie, body);
  assert.equal(res.status, 403);
  res = await tokenRequest(maya.cookie, body);
  assert.equal(res.status, 200);
  const mayaBody = await res.json();
  assert.equal(
    verifyBrowserToken(mayaBody.token, { secret: RELAY_SECRET, room: CALL_ID }).payload.user,
    MAYA,
  );

  const started = await app.submit(withViewer(maya.viewer, {
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "talk_first",
    target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
  }));
  assert.equal(started.result.ok, true);
  assert.equal(app.callRecord(CALL_ID).transfer.to, LUIS);

  res = await tokenRequest(luis.cookie, body);
  assert.equal(res.status, 200, "the offered target gets a token during the transfer");
  const luisBody = await res.json();
  assert.equal(luisBody.room, CALL_ID);
  assert.equal(
    verifyBrowserToken(luisBody.token, { secret: RELAY_SECRET, room: CALL_ID }).payload.user,
    LUIS,
  );
  res = await tokenRequest(priya.cookie, body);
  assert.equal(res.status, 403, "bystanders are still refused");
});
