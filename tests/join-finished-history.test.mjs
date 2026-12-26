import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { doorModes } from "./helpers/door.mjs";

// Reports and History must keep showing a finished call after the Center tick
// moves it out of live records and the history writer drains it into SQLite.
// This runs the same checks in the site process and through the signed remote
// door.
process.env.CC_LOCAL_DB_PATH = ":memory:";

const { sql } = await import("../lib/db.mjs");
const { POST: firstAdminPOST } = await import("../app/api/auth/first-admin/route.js");
const { GET: finishedGET } = await import("../app/api/calls/finished/route.js");
const { GET: callGET } = await import("../app/api/calls/[id]/route.js");
const { GET: reportsGET } = await import("../app/api/reports/route.js");
const { GET: callsGET } = await import("../app/api/reports/calls/route.js");
const { GET: exportGET } = await import("../app/api/reports/export/route.js");
const { PAGE_VERSION_HEADER, pageVersion } = await import("../lib/page-version.mjs");
const { closeApp, ensureApp, openApp } = await import("../lib/center/app.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { reportRange } = await import("../lib/reports/api.mjs");
const { resetPeopleForTests } = await import("../lib/people.mjs");

const BASE = "http://127.0.0.1:3100";
const SETUP_PASSWORD = "finished-history-setup-pass";
const ADMIN_PASSWORD = "finished-history-admin-pass";
const CALL_ID = "c_fin";
const LEG_ID = "leg_l_fin";
const saved = {
  personLogin: process.env.CC_PERSON_LOGIN,
  sessionSecret: process.env.CC_SESSION_SECRET,
  operatorPassword: process.env.CC_OPERATOR_PASSWORD,
  centerUrl: process.env.CENTER_URL,
  centerSecret: process.env.CENTER_SECRET,
  apiKey: process.env.TELNYX_API_KEY,
  publicKey: process.env.TELNYX_PUBLIC_KEY,
};

after(async () => {
  resetPeopleForTests();
  await closeApp();
  for (const [key, value] of [
    ["CC_PERSON_LOGIN", saved.personLogin],
    ["CC_SESSION_SECRET", saved.sessionSecret],
    ["CC_OPERATOR_PASSWORD", saved.operatorPassword],
    ["CENTER_URL", saved.centerUrl],
    ["CENTER_SECRET", saved.centerSecret],
    ["TELNYX_API_KEY", saved.apiKey],
    ["TELNYX_PUBLIC_KEY", saved.publicKey],
  ]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

beforeEach(() => {
  resetPeopleForTests();
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = "finished-history-session-secret";
  process.env.CC_OPERATOR_PASSWORD = SETUP_PASSWORD;
  delete process.env.CENTER_URL;
  delete process.env.CENTER_SECRET;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
});

function req(url, { method = "GET", cookie, body } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    "content-type": "application/json",
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  if (cookie) headers.cookie = cookie;
  return new Request(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function cookieFrom(response) {
  return (response.headers.get("set-cookie") || "").split(";")[0];
}

async function resetTables() {
  for (const table of ["call_history_legs", "call_history", "shift_log", "audit_log"]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

function seededRecords({ now }) {
  const range = reportRange("today", now);
  const span = Math.max(4, now - range.startMs);
  const createdAtMs = Math.round(range.startMs + span * 0.25);
  const connectedAtMs = Math.round(range.startMs + span * 0.5);
  const endedAtMs = Math.round(range.startMs + span * 0.75);
  const iso = (ms) => new Date(ms).toISOString();
  const records = seedCallRecords({
    settings: { mode: "demo", softphone: false, autoRing: false, requireAcceptance: true },
  });
  records[`call:${CALL_ID}`] = {
    id: CALL_ID,
    direction: "inbound",
    state: "ended",
    queue_id: "q_intake",
    agent_id: "agt_maya",
    contact_id: "ctc_alvarez",
    caller_number: "+12025550150",
    caller_label: "Fictional Fin",
    destination_number: "+12028675300",
    created_at: iso(createdAtMs),
    queue_entered_at: iso(createdAtMs),
    connected_at: iso(connectedAtMs),
    ended_at: iso(endedAtMs),
    updated_at: iso(endedAtMs),
    disposition: "Resolved",
    disposition_at: iso(endedAtMs),
    parts: [
      {
        id: "p_fin",
        agent_id: "agt_maya",
        name: "Maya Chen",
        role: "owner",
        started_at: iso(connectedAtMs),
        ended_at: iso(endedAtMs),
        outcome: "Resolved",
        recorded_at: iso(endedAtMs),
      },
    ],
    waits: [
      {
        line_id: "q_intake",
        line_name: "General Support",
        entered_at: iso(createdAtMs),
        ended_at: iso(connectedAtMs),
        how: "answered",
      },
    ],
  };
  records[`leg:${LEG_ID}`] = {
    id: LEG_ID,
    work_item_id: CALL_ID,
    leg_role: "customer",
    endpoint_type: "pstn",
    endpoint_value: "+12025550150",
    state: "ended",
    created_at: iso(createdAtMs),
    updated_at: iso(endedAtMs),
  };
  return records;
}

async function openRemoteDoor({ records }) {
  const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
  const { SqliteHistoryStore } = await import("../lib/history/store.mjs");
  const { createHistoryWriter } = await import("../lib/history/writer.mjs");
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-finished-history-"));
  const secret = "finished-history-center-secret";
  const historyStore = new SqliteHistoryStore();
  let remote = null;
  const writer = createHistoryWriter({
    center: {
      submit: (event) => remote.centerActor.call("submit", event),
      ask: (name, args) => remote.centerActor.call("ask", name, args),
    },
    store: historyStore,
    clock: () => Date.now(),
  });
  remote = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret,
    historyStore,
    autoAlarm: false,
    autoSender: false,
    execute: async () => ({ ok: true }),
  });
  await remote.centerActor.call("submit", {
    type: "app.bootstrap",
    internal: true,
    records,
  });
  process.env.CENTER_URL = remote.url;
  process.env.CENTER_SECRET = secret;
  return {
    remote,
    writer,
    async cleanup() {
      delete process.env.CENTER_URL;
      delete process.env.CENTER_SECRET;
      await closeApp();
      await remote.stop().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

for (const mode of doorModes()) {
  test(`finished calls stay in History and Reports after live records drain (${mode} door)`, async (t) => {
    await resetTables();
    const now = Date.now();
    const records = seededRecords({ now });
    let writer;
    let cleanup = null;
    if (mode === "remote") {
      const door = await openRemoteDoor({ records });
      writer = door.writer;
      cleanup = door.cleanup;
      t.after(() => cleanup());
    } else {
      const app = await openApp({
        store: new MemoryStore({ records, version: 1 }),
        clock: () => Date.now(),
        start: false,
      });
      writer = app.historyWriter;
    }
    const app = await ensureApp();

    // Before the tick, the ended call is still a live Center record.
    const before = await app.ask("endedCallFacts");
    assert.ok(before.facts.some((fact) => fact.id === CALL_ID));

    // Tick moves the finished call to a pending history row; the writer then
    // stores it in SQLite and removes the pending row from the Center.
    await app.submit({ id: "evt-finished-tick", type: "call.tick", internal: true, now });
    const drained = await writer.runOnce(now);
    assert.equal(drained.failed, 0, JSON.stringify(drained));
    assert.ok(drained.written >= 1, JSON.stringify(drained));
    assert.ok(drained.removed >= 1, JSON.stringify(drained));

    // Only the saved history tables hold the call now.
    assert.deepEqual(await app.ask("pendingHistory"), []);
    assert.equal(await app.ask("call", { callId: CALL_ID }), null);
    const afterFacts = await app.ask("endedCallFacts");
    assert.deepEqual(afterFacts.facts, []);

    const setup = await firstAdminPOST(
      req(`${BASE}/api/auth/first-admin`, {
        method: "POST",
        body: {
          setup_password: SETUP_PASSWORD,
          username: "fin.admin",
          display_name: "Fin Admin",
          password: ADMIN_PASSWORD,
        },
      }),
    );
    const setupData = await setup.json();
    assert.equal(setup.status, 200, JSON.stringify(setupData));
    const cookie = cookieFrom(setup);
    assert.ok(cookie);

    // History endpoints read the saved call and its legs.
    for (const query of [
      "",
      `?since=${encodeURIComponent(new Date(Date.parse(records[`call:${CALL_ID}`].created_at) - 1000).toISOString())}`,
      "?contact=ctc_alvarez",
    ]) {
      const response = await finishedGET(req(`${BASE}/api/calls/finished${query}`, { cookie }));
      const data = await response.json();
      assert.equal(response.status, 200, JSON.stringify(data));
      const call = data.calls.find((item) => item.id === CALL_ID);
      assert.ok(call, `finished list ${query || "(all)"} includes ${CALL_ID}`);
      assert.equal(call.disposition, "Resolved");
      assert.ok(
        data.legs.some((leg) => leg.id === LEG_ID && leg.work_item_id === CALL_ID),
        `finished list ${query || "(all)"} includes the call legs`,
      );
    }

    const detailResponse = await callGET(req(`${BASE}/api/calls/${CALL_ID}`, { cookie }), {
      params: Promise.resolve({ id: CALL_ID }),
    });
    const detail = await detailResponse.json();
    assert.equal(detailResponse.status, 200, JSON.stringify(detail));
    assert.equal(detail.call.id, CALL_ID);
    assert.equal(detail.call.disposition, "Resolved");
    assert.deepEqual(
      detail.legs.filter((leg) => leg.work_item_id === CALL_ID).map((leg) => leg.id),
      [LEG_ID],
    );

    // Reports read the saved facts from history, not only live records.
    const summaryResponse = await reportsGET(
      req(`${BASE}/api/reports?period=today`, { cookie }),
    );
    const summary = await summaryResponse.json();
    assert.equal(summaryResponse.status, 200, JSON.stringify(summary));
    assert.equal(summary.calls, 1);
    const line = summary.lines.find((row) => row.id === "q_intake");
    assert.ok(line, JSON.stringify(summary.lines));
    assert.equal(line.name, "General Support");
    assert.equal(line.offered, 1);
    assert.equal(line.answered, 1);

    const listResponse = await callsGET(
      req(`${BASE}/api/reports/calls?period=today&measure=answered&scope=all&page=1`, {
        cookie,
      }),
    );
    const list = await listResponse.json();
    assert.equal(listResponse.status, 200, JSON.stringify(list));
    assert.equal(list.totalRows, 1);
    assert.deepEqual(
      list.rows.map((row) => row.callId),
      [CALL_ID],
    );
    assert.equal(list.rows[0].callerName, "Fictional Fin");
    assert.equal(list.rows[0].lineName, "General Support");
    assert.equal(list.rows[0].agentName, "Maya Chen");

    const exportResponse = await exportGET(
      req(`${BASE}/api/reports/export?period=today`, { cookie }),
    );
    assert.equal(exportResponse.status, 200);
    const csv = await exportResponse.text();
    assert.ok(csv.includes("General Support"));
    assert.ok(csv.includes("Maya Chen"));
    assert.ok(csv.includes("Resolved"));
    assert.equal(csv.includes("Fictional Fin"), false);
    assert.equal(csv.includes("+12025550150"), false);
  });
}
