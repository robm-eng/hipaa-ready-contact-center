import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_FAX_APPLICATION_ID",
  "TELNYX_MESSAGING_PROFILE_ID",
  "CC_FEATURE_RECORDING",
  "CC_FEATURE_CUSTOMER_PROFILE",
]) {
  delete process.env[key];
}

const { sql } = await import("../lib/db.mjs");
const { listAudit } = await import("../lib/auth.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { createCallEngine } = await import("../lib/call-engine.mjs");
const { captureEngineRecords } = await import("../lib/center/calls.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { SqliteHistoryStore } = await import("../lib/history/store.mjs");
const { finishedStateForViewer } = await import("../lib/center/reads.mjs");
const { readVisibility, permissionsForRole } = await import("../lib/access.mjs");
const { GET: stateGET } = await import("../app/api/state/route.js");
const { PAGE_VERSION_HEADER, pageVersion } = await import("../lib/page-version.mjs");
const { GET: finishedGET } = await import("../app/api/calls/finished/route.js");
const { GET: customersGET } = await import("../app/api/customers/route.js");
const { GET: reportsGET } = await import("../app/api/reports/route.js");
const { GET: reportsExportGET } = await import("../app/api/reports/export/route.js");
const { GET: recordingsGET } = await import("../app/api/recordings/route.js");
const { POST: clinicianCallsPOST } = await import("../app/api/clinician/calls/route.js");

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = new Date(NOW).toISOString();
const DAY = 86400 * 1000;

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

async function resetTables() {
  for (const table of [
    "call_history_legs",
    "call_history",
    "recordings",
    "audit_log",
    "auth_sessions",
    "login_attempts",
    "users",
    "message_threads",
    "messages",
    "patient_records",
    "referral_faxes",
  ]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

async function withEnv(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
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

async function makeUser({ username, role, agentId = null }) {
  const signed = await signedInUser({ username, displayName: username, role, staffId: agentId });
  return {
    id: signed.id,
    username: signed.username,
    role: signed.role,
    permissions: permissionsForRole([], signed.role),
    agentId: signed.agentId ?? null,
    viewerKind: signed.mode === "person" ? "person" : "user",
    token: signed.cookie,
    cookie: signed.cookie,
  };
}

function makeCall(id, overrides = {}) {
  return {
    id,
    direction: "inbound",
    caller_number: "+14155550181",
    caller_label: "Jordan Alvarez",
    contact_id: "con_jordan",
    state: "ended",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    skill: "intake",
    created_at: ISO,
    queue_entered_at: ISO,
    connected_at: new Date(Date.parse(ISO) + 10000).toISOString(),
    ended_at: new Date(Date.parse(ISO) + 70000).toISOString(),
    disposition: "Resolved",
    ...overrides,
  };
}

function makeLeg(id, callId, overrides = {}) {
  return {
    id,
    work_item_id: callId,
    call_control_id: "cc-" + id,
    leg_role: "customer",
    state: "ended",
    ...overrides,
  };
}

function historyEntry(call, legs = [makeLeg(`leg_${call.id}`, call.id)]) {
  return { id: call.id, call, legs, finishedAt: NOW };
}

async function writeHistory(entries) {
  await new SqliteHistoryStore().write(entries);
}

function baseRecords(settings = {}) {
  return captureEngineRecords(
    createCallEngine({
      settings: { autoRing: false, softphone: false, mode: "demo", ...settings },
    }),
  );
}

function liveCallRecords({ agentId = "agt_maya", callerNumber = "+14155550181", callerLabel = "Jordan Alvarez", queueId = "q_intake" } = {}) {
  const engine = createCallEngine({
    settings: { autoRing: false, softphone: false, mode: "demo" },
  });
  const queued = engine.enqueueInbound({
    queue_id: queueId,
    caller_number: callerNumber,
    caller_label: callerLabel,
    call_control_id: `cc-${agentId}-${queueId}`,
  });
  const callId = queued.call.id;
  engine.answerQueued(agentId, callId);
  engine.attachControlId(callId, "agent", `agent-cc-${agentId}`);
  engine.onAgentAnswered(callId, `agent-cc-${agentId}`);
  engine.onBridged(callId);
  return { records: captureEngineRecords(engine), callId };
}

async function openTestApp(records) {
  const app = await openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => NOW,
    start: false,
  });
  return app;
}

test("state route reads Center live state with public extras, drafts, viewer scoping and light mode", async () => {
  await resetTables();
  try {
    const maya = liveCallRecords({ agentId: "agt_maya", callerNumber: "+14155550181", callerLabel: "Jordan Alvarez" });
    const luis = liveCallRecords({ agentId: "agt_luis", callerNumber: "+14155550182", callerLabel: "Riley Nguyen", queueId: "q_referral" });
    const records = {
      ...baseRecords({ connectionId: "conn_reads", fromNumber: "+12028675300" }),
    };
    for (const [key, value] of Object.entries(maya.records)) {
      if (key.startsWith("call:") || key.startsWith("leg:")) records[key] = value;
    }
    for (const [key, value] of Object.entries(luis.records)) {
      if (key.startsWith("call:") || key.startsWith("leg:")) records[key] = value;
    }
    records[`draft:${maya.callId}:agt_maya`] = {
      call_id: maya.callId,
      agent_id: "agt_maya",
      notes: "Maya private note",
      outcome: "Resolved",
      updated_at: new Date(NOW - 1000).toISOString(),
    };
    records[`draft:${luis.callId}:agt_luis`] = {
      call_id: luis.callId,
      agent_id: "agt_luis",
      notes: "Luis private note",
      outcome: null,
      updated_at: new Date(NOW - 2000).toISOString(),
    };
    records["callback:cb_pending"] = {
      id: "cb_pending",
      phone: "+14155550182",
      name: "Riley Nguyen",
      status: "pending",
      created_at: new Date(NOW - 3000).toISOString(),
      queue_id: "q_intake",
    };
    await writeHistory([
      historyEntry(makeCall("call_finished_state", { created_at: new Date(NOW - 4 * DAY).toISOString() })),
    ]);

    const app = await openTestApp(records);
    const agent = await makeUser({ username: "state.maya", role: "agent", agentId: "agt_maya" });
    const adminAccount = await makeUser({ username: "state.admin", role: "admin" });
    await writeHistory([
      historyEntry(makeCall("call_finished_state", { created_at: new Date(NOW - 4 * DAY).toISOString() })),
    ]);

    try {
      const adminRes = await stateGET(
        req("http://127.0.0.1:3100/api/state", { cookie: adminAccount.cookie }),
      );
      assert.equal(adminRes.status, 200);
      const admin = await adminRes.json();
      assert.equal(admin.mode, "demo");
      assert.equal(admin.liveReady, false);
      assert.equal(admin.apiKeyConfigured, false);
      assert.equal(admin.signatureEnforced, false);
      assert.deepEqual(admin.softphone, { enabled: false });
      assert.equal(admin.faxSetup.live, false);
      assert.match(admin.faxSetup.warning, /TELNYX_FAX_APPLICATION_ID/);
      assert.equal(admin.messagingSetup.warning, null);
      assert.ok(Array.isArray(admin.faxes));
      assert.equal(admin.testRun.active, false);
      assert.ok(admin.version > 0);
      assert.equal(admin.viewer.kind, adminAccount.viewerKind);
      assert.equal(admin.viewer.role, "admin");
      assert.equal(admin.viewer.name, adminAccount.username);
      const liveIds = admin.snapshot.calls.map((call) => call.id).sort();
      assert.deepEqual(liveIds, [maya.callId, luis.callId].sort());
      assert.equal(admin.snapshot.calls.some((call) => call.id === "call_finished_state"), false);
      assert.equal(admin.snapshot.contacts.length > 0, true);
      assert.equal(admin.snapshot.routes.length > 0, true);
      assert.deepEqual(admin.drafts.map((draft) => draft.notes), [
        "Maya private note",
        "Luis private note",
      ]);

      const mayaRes = await stateGET(req("http://127.0.0.1:3100/api/state", { cookie: agent.cookie }));
      assert.equal(mayaRes.status, 200);
      const scoped = await mayaRes.json();
      assert.deepEqual(scoped.viewer, {
        id: agent.id,
        name: "state.maya",
        kind: agent.viewerKind,
        role: "agent",
        role_name: "Agent",
        permissions: permissionsForRole([], "agent"),
        agentId: "agt_maya",
      });
      assert.deepEqual(scoped.snapshot.agents.map((item) => item.id), ["agt_maya"]);
      assert.deepEqual(scoped.snapshot.contacts, []);
      assert.deepEqual(scoped.snapshot.routes, []);
      assert.deepEqual(scoped.snapshot.calls.map((call) => call.id), [maya.callId]);
      assert.deepEqual(scoped.faxes, []);
      assert.deepEqual(scoped.drafts.map((draft) => draft.notes), ["Maya private note"]);
      assert.equal(scoped.testRun.active, false);
      assert.equal(scoped.signatureEnforced, false);

      const lightRes = await stateGET(
        req("http://127.0.0.1:3100/api/state?light=1", { cookie: agent.cookie }),
      );
      assert.equal(lightRes.status, 200);
      const light = await lightRes.json();
      assert.equal(light.light, true);
      assert.equal(light.snapshot.legs, undefined);
      assert.equal(light.snapshot.contacts, undefined);
      assert.equal(light.snapshot.routes, undefined);
      assert.equal(light.faxes, undefined);
      assert.deepEqual(light.drafts, []);
      assert.equal(light.snapshot.agents.every((item) => item.endpoint_value === undefined), true);
      assert.equal(light.testRun.active, false);
      assert.equal(light.liveReady, false);
      assert.equal(light.signatureEnforced, false);
      assert.deepEqual(light.viewer, {
        id: agent.id,
        name: "state.maya",
        kind: agent.viewerKind,
        role: "agent",
        role_name: "Agent",
        permissions: permissionsForRole([], "agent"),
        agentId: "agt_maya",
      });

      await withEnv({ TELNYX_API_KEY: "test-key", TELNYX_PUBLIC_KEY: "public-key" }, async () => {
        const liveRes = await stateGET(
          req("http://127.0.0.1:3100/api/state", { cookie: adminAccount.cookie }),
        );
        const live = await liveRes.json();
        assert.equal(live.mode, "live");
        assert.equal(live.liveReady, true);
        assert.equal(live.apiKeyConfigured, true);
        assert.equal(live.signatureEnforced, true);
        assert.equal(live.faxSetup.live, true);
        assert.equal(live.messagingSetup.live, true);
        const scopedLiveRes = await stateGET(
          req("http://127.0.0.1:3100/api/state", { cookie: agent.cookie }),
        );
        assert.equal(scopedLiveRes.status, 200);
        const scopedLive = await scopedLiveRes.json();
        assert.equal(scopedLive.mode, "live");
        assert.equal(scopedLive.liveReady, true);
        assert.equal(scopedLive.faxSetup.live, true);
        assert.equal(scopedLive.messagingSetup.live, true);
        assert.equal(scopedLive.snapshot.settings.connectionId, undefined);
        assert.equal(scopedLive.snapshot.settings.fromNumber, undefined);
        const scopedLightRes = await stateGET(
          req("http://127.0.0.1:3100/api/state?light=1", { cookie: agent.cookie }),
        );
        const scopedLight = await scopedLightRes.json();
        assert.equal(scopedLight.liveReady, true, "light agent poll keeps liveReady");

        // Scoped and light views keep the readiness flags from the real
        // settings even though connectionId and fromNumber stay private.
        const liveAgentRes = await stateGET(
          req("http://127.0.0.1:3100/api/state", { cookie: agent.cookie }),
        );
        const liveAgent = await liveAgentRes.json();
        assert.equal(liveAgent.viewer.role, "agent");
        assert.equal(liveAgent.liveReady, true);
        assert.equal(liveAgent.snapshot.settings.connectionId, undefined);
        assert.equal(liveAgent.snapshot.settings.fromNumber, undefined);
        assert.equal(liveAgent.faxSetup.fromNumberConfigured, true);
        assert.equal(liveAgent.messagingSetup.fromNumberConfigured, true);
        const liveAgentLightRes = await stateGET(
          req("http://127.0.0.1:3100/api/state?light=1", { cookie: agent.cookie }),
        );
        const liveAgentLight = await liveAgentLightRes.json();
        assert.equal(liveAgentLight.liveReady, true);
        const liveAdminLightRes = await stateGET(
          req("http://127.0.0.1:3100/api/state?light=1", { cookie: adminAccount.cookie }),
        );
        const liveAdminLight = await liveAdminLightRes.json();
        assert.equal(liveAdminLight.liveReady, true);
      });
    } finally {
      await closeApp();
    }
  } finally {
    await resetTables();
  }
});

test("finished route scopes Center history rows by viewer, since and contact", async () => {
  await resetTables();
  try {
    const records = baseRecords();
    const entries = [];
    for (let index = 0; index < 8; index += 1) {
      const agentId = index % 2 === 0 ? "agt_maya" : "agt_luis";
      const contactId = index % 3 === 0 ? "con_other" : "con_jordan";
      entries.push(
        historyEntry(
          makeCall(`call_old_${index}`, {
            agent_id: agentId,
            contact_id: contactId,
            created_at: new Date(NOW - (index + 2) * DAY).toISOString(),
          }),
        ),
      );
    }
    entries.push(
      historyEntry(
        makeCall("call_today_1", {
          agent_id: "agt_maya",
          contact_id: "con_jordan",
          created_at: new Date(NOW - 60000).toISOString(),
        }),
      ),
      historyEntry(
        makeCall("call_today_2", {
          agent_id: "agt_maya",
          contact_id: "con_other",
          created_at: new Date(NOW - 120000).toISOString(),
        }),
      ),
    );
    await writeHistory(entries);
    const pendingCall = makeCall("call_pending", {
      agent_id: "agt_maya",
      contact_id: "con_jordan",
      created_at: new Date(NOW - 30000).toISOString(),
    });
    records["history:call_pending"] = {
      id: "call_pending",
      call: pendingCall,
      legs: [makeLeg("leg_call_pending", "call_pending")],
      finishedAt: NOW,
    };
    const callbacks = [
      {
        id: "cb_maya_completed_old",
        phone: "+14155550181",
        name: "Old Maya",
        status: "completed",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        created_at: new Date(NOW - 3 * DAY).toISOString(),
        ended_at: new Date(NOW - 3 * DAY + 1000).toISOString(),
        updated_at: new Date(NOW - 3 * DAY + 1000).toISOString(),
      },
      {
        id: "cb_maya_cancelled_recent",
        phone: "+14155550182",
        name: "Recent closed Maya",
        status: "cancelled",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        created_at: new Date(NOW - 3 * DAY).toISOString(),
        ended_at: new Date(NOW - 60000).toISOString(),
        updated_at: new Date(NOW - 60000).toISOString(),
      },
      {
        id: "cb_luis_completed_recent",
        phone: "+14155550183",
        name: "Luis recent",
        status: "completed",
        agent_id: "agt_luis",
        queue_id: "q_referral",
        created_at: new Date(NOW - 30000).toISOString(),
        ended_at: new Date(NOW - 20000).toISOString(),
        updated_at: new Date(NOW - 20000).toISOString(),
      },
      {
        id: "cb_maya_failed_today",
        phone: "+14155550184",
        name: "Maya today",
        status: "failed",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        created_at: new Date(NOW - 100000).toISOString(),
        ended_at: new Date(NOW - 90000).toISOString(),
        updated_at: new Date(NOW - 90000).toISOString(),
      },
      {
        id: "cb_pending_open",
        phone: "+14155550185",
        name: "Open",
        status: "pending",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        created_at: new Date(NOW - 10000).toISOString(),
      },
      {
        id: "cb_calling_open",
        phone: "+14155550186",
        name: "Calling",
        status: "calling",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        created_at: new Date(NOW - 15000).toISOString(),
      },
    ];
    for (const callback of callbacks) records[`callback:${callback.id}`] = callback;

    const app = await openTestApp(records);
    const agent = await makeUser({ username: "finished.maya", role: "agent", agentId: "agt_maya" });
    const adminAccount = await makeUser({ username: "finished.admin", role: "admin" });

    try {
      const allRes = await finishedGET(
        req("http://127.0.0.1:3100/api/calls/finished", { cookie: adminAccount.cookie }),
      );
      assert.equal(allRes.status, 200);
      const all = await allRes.json();
      assert.equal(all.calls.length, 11);
      assert.equal(all.calls[0].id, "call_pending");
      assert.equal(all.calls.some((call) => call.id.startsWith("call_old_")), true);
      assert.equal(all.legs.length, 11);
      assert.deepEqual(all.callbacks.map((callback) => callback.id).sort(), [
        "cb_luis_completed_recent",
        "cb_maya_cancelled_recent",
        "cb_maya_completed_old",
      ]);
      assert.equal(all.closedCallbacksCount, 3);

      const since = new Date(NOW - 6 * 3600 * 1000).toISOString();
      const sinceRes = await finishedGET(
        req(`http://127.0.0.1:3100/api/calls/finished?since=${encodeURIComponent(since)}`, {
          cookie: adminAccount.cookie,
        }),
      );
      assert.equal(sinceRes.status, 200);
      const main = await sinceRes.json();
      assert.equal(main.calls.length, 6);
      const mainIds = new Set(main.calls.map((call) => call.id));
      for (const id of ["call_pending", "call_today_1", "call_today_2"]) {
        assert.equal(mainIds.has(id), true);
      }
      assert.equal(
        main.calls.filter((call) => Date.parse(call.created_at) >= NOW - 6 * 3600 * 1000).length,
        3,
      );
      assert.equal(main.legs.length, 6);
      assert.equal(main.closedCallbacksCount, 3);
      assert.deepEqual(main.callbacks.map((callback) => callback.id).sort(), [
        "cb_luis_completed_recent",
        "cb_maya_cancelled_recent",
      ]);

      const contactRes = await finishedGET(
        req("http://127.0.0.1:3100/api/calls/finished?contact=con_other", {
          cookie: adminAccount.cookie,
        }),
      );
      assert.equal(contactRes.status, 200);
      const contact = await contactRes.json();
      assert.ok(contact.calls.length > 0);
      assert.equal(contact.calls.every((call) => call.contact_id === "con_other"), true);
      assert.deepEqual(contact.callbacks, []);
      assert.equal(contact.closedCallbacksCount, 0);
      assert.equal(contact.legs.length, contact.calls.length);

      const mayaRes = await finishedGET(
        req("http://127.0.0.1:3100/api/calls/finished", { cookie: agent.cookie }),
      );
      assert.equal(mayaRes.status, 200);
      const maya = await mayaRes.json();
      assert.equal(maya.calls.length, 7);
      assert.equal(maya.calls.every((call) => call.agent_id === "agt_maya"), true);
      assert.equal(maya.callbacks.some((callback) => callback.agent_id === "agt_luis"), false);
      assert.equal(maya.closedCallbacksCount, 2);

      const mayaSince = await (
        await finishedGET(
          req(
            `http://127.0.0.1:3100/api/calls/finished?since=${encodeURIComponent(since)}`,
            { cookie: agent.cookie },
          ),
        )
      ).json();
      assert.deepEqual(mayaSince.callbacks.map((callback) => callback.id).sort(), [
        "cb_maya_cancelled_recent",
      ]);
      assert.equal(mayaSince.closedCallbacksCount, 2);

      const badRes = await finishedGET(
        req("http://127.0.0.1:3100/api/calls/finished?since=not-a-time", {
          cookie: adminAccount.cookie,
        }),
      );
      assert.equal(badRes.status, 400);
      assert.equal((await badRes.json()).code, "INVALID_SINCE");

      const unknown = await finishedStateForViewer(app, { role: "mystery" });
      assert.deepEqual(unknown.calls, []);
      assert.deepEqual(unknown.callbacks, []);
      assert.equal(unknown.closedCallbacksCount, 0);
    } finally {
      await closeApp();
    }
  } finally {
    await resetTables();
  }
});

test("finished route SQL visibility includes transferred call parts for agents", async () => {
  await resetTables();
  try {
    await writeHistory([
      historyEntry(
        makeCall("call_part", {
          agent_id: "agt_luis",
          parts: [
            { agent_id: "agt_maya", role: "owner" },
            { agent_id: "agt_luis", role: "owner" },
          ],
          created_at: new Date(NOW - 100000).toISOString(),
        }),
      ),
      historyEntry(
        makeCall("call_other", {
          agent_id: "agt_luis",
          created_at: new Date(NOW - 50000).toISOString(),
        }),
      ),
      historyEntry(
        makeCall("call_direct", {
          agent_id: "agt_maya",
          created_at: new Date(NOW - 200000).toISOString(),
        }),
      ),
    ]);
    const app = await openTestApp(baseRecords());
    try {
      app.historyStore.readAll = async () => {
        throw new Error("finished reads must not call readAll");
      };
      const maya = { role: "agent", agentId: "agt_maya", id: "u_maya", kind: "user" };
      const state = await finishedStateForViewer(app, maya);
      assert.deepEqual(state.calls.map((call) => call.id), ["call_part", "call_direct"]);
      assert.equal(
        state.legs.every((leg) => ["call_part", "call_direct"].includes(leg.work_item_id)),
        true,
      );
    } finally {
      await closeApp();
    }
  } finally {
    await resetTables();
  }
});

test("finished route filters and limits in SQL: 10000 calls since today under 5ms", async () => {
  await resetTables();
  try {
    const entries = [];
    for (let index = 0; index < 10000; index += 1) {
      const created =
        index < 3
          ? new Date(NOW - (index + 1) * 60000).toISOString()
          : new Date(NOW - 2 * DAY - (index - 3) * 60000).toISOString();
      const id = `call_perf_${index}`;
      entries.push(
        historyEntry(
          makeCall(id, {
            agent_id: index % 2 === 0 ? "agt_maya" : "agt_luis",
            contact_id: index % 5 === 0 ? "con_other" : "con_jordan",
            created_at: created,
          }),
          [makeLeg(`leg_${id}`, id)],
        ),
      );
    }
    await writeHistory(entries);
    const app = await openTestApp(baseRecords());
    try {
      let readAllCalls = 0;
      const originalReadAll = app.historyStore.readAll.bind(app.historyStore);
      app.historyStore.readAll = async () => {
        readAllCalls += 1;
        return originalReadAll();
      };
      const todayStart = new Date(NOW);
      todayStart.setUTCHours(0, 0, 0, 0);
      const timings = [];
      let result;
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const startedAt = performance.now();
        result = await finishedStateForViewer(
          app,
          { role: "admin", kind: "operator" },
          { since: todayStart.toISOString() },
        );
        timings.push(performance.now() - startedAt);
      }
      assert.equal(readAllCalls, 0, "since reads must not load all history rows");
      assert.equal(result.calls.length, 6);
      assert.deepEqual(result.calls.slice(0, 3).map((call) => call.id), [
        "call_perf_0",
        "call_perf_1",
        "call_perf_2",
      ]);
      assert.equal(result.legs.length, 6);
      assert.equal(
        result.legs.every((leg) => result.calls.some((call) => call.id === leg.work_item_id)),
        true,
      );
      const best = Math.min(...timings);
      assert.ok(best < 5, `finished since read took ${best.toFixed(2)}ms`);
    } finally {
      await closeApp();
    }
  } finally {
    await resetTables();
  }
});

test("customers route reads live and history calls from the Center snapshot", async () => {
  await resetTables();
  try {
    await withEnv({ CC_FEATURE_CUSTOMER_PROFILE: "1" }, async () => {
      const live = liveCallRecords({
        agentId: "agt_maya",
        callerNumber: "+14155550181",
        callerLabel: "Jordan Alvarez",
      });
      const records = live.records;
      records["callback:cb_customer"] = {
        id: "cb_customer",
        phone: "+14155550181",
        name: "Jordan Alvarez",
        reason: "Follow-up question",
        queue_id: "q_intake",
        status: "pending",
        agent_id: "agt_maya",
        created_at: new Date(NOW - 50000).toISOString(),
      };
      await writeHistory([
        historyEntry(
          makeCall("call_customer_hist", {
            caller_number: "+14155550181",
            caller_label: "Jordan Alvarez",
            disposition: "Resolved",
            created_at: new Date(NOW - 2 * DAY).toISOString(),
            connected_at: new Date(NOW - 2 * DAY + 10000).toISOString(),
            ended_at: new Date(NOW - 2 * DAY + 70000).toISOString(),
          }),
        ),
      ]);

      await openTestApp(records);
      const agent = await makeUser({ username: "customer.maya", role: "agent", agentId: "agt_maya" });
      try {
        const res = await customersGET(
          req("http://127.0.0.1:3100/api/customers?number=%2B14155550181", {
            cookie: agent.cookie,
          }),
        );
        assert.equal(res.status, 200);
        const profile = await res.json();
        assert.equal(profile.identifier.number, "+14155550181");
        assert.equal(profile.summary.calls, 2);
        assert.equal(profile.summary.callbacks, 1);
        assert.deepEqual(
          profile.calls.map((call) => call.id).sort(),
          [live.callId, "call_customer_hist"].sort(),
        );
        assert.equal(
          profile.calls.find((call) => call.id === "call_customer_hist").disposition,
          "Resolved",
        );
        assert.equal(profile.callbacks.some((callback) => callback.id === "cb_customer"), true);
        assert.equal(
          profile.timeline.some((row) => row.type === "call" && row.id === live.callId),
          true,
        );
        assert.equal(
          profile.timeline.some((row) => row.type === "call" && row.id === "call_customer_hist"),
          true,
        );
        for (let index = 1; index < profile.timeline.length; index += 1) {
          assert.ok(
            Date.parse(profile.timeline[index - 1].at) >= Date.parse(profile.timeline[index].at),
          );
        }

        const byLabel = await customersGET(
          req("http://127.0.0.1:3100/api/customers?label=jordan", { cookie: agent.cookie }),
        );
        assert.equal(byLabel.status, 200);
        assert.equal((await byLabel.json()).summary.calls, 2);

        const missing = await customersGET(
          req("http://127.0.0.1:3100/api/customers", { cookie: agent.cookie }),
        );
        assert.equal(missing.status, 400);
        const audit = await listAudit();
        assert.ok(audit.some((entry) => entry.action === "customer.profile_viewed"));
      } finally {
        await closeApp();
      }
    });
  } finally {
    await resetTables();
  }
});

test("read visibility scopes customer profile and finished calls to own records for agents", async () => {
  await resetTables();
  try {
    await withEnv({ CC_FEATURE_CUSTOMER_PROFILE: "1" }, async () => {
      const records = baseRecords();
      const baseTime = NOW - 2 * DAY;
      const stamp = (offset, length = 60000) => new Date(baseTime + offset).toISOString();
      await writeHistory([
        historyEntry(
          makeCall("call_own", {
            agent_id: "agt_maya",
            caller_number: "+14155550181",
            caller_label: "Jordan Alvarez",
            notes: "Maya note",
            disposition: "Resolved",
            created_at: stamp(0),
            connected_at: stamp(10000),
            ended_at: stamp(70000),
          }),
        ),
        historyEntry(
          makeCall("call_other", {
            agent_id: "agt_luis",
            caller_number: "+14155550181",
            caller_label: "Jordan Alvarez",
            notes: "Luis private note",
            disposition: "Transferred",
            created_at: stamp(120000),
            connected_at: stamp(130000),
            ended_at: stamp(190000),
          }),
        ),
        historyEntry(
          makeCall("call_offered_only", {
            agent_id: "agt_luis",
            offered_agent_id: "agt_maya",
            caller_number: "+14155550181",
            caller_label: "Jordan Alvarez",
            notes: "Luis offered-only note",
            disposition: "Transferred",
            created_at: stamp(240000),
            connected_at: stamp(250000),
            ended_at: stamp(310000),
          }),
        ),
      ]);
      records["callback:cb_maya"] = {
        id: "cb_maya",
        phone: "+14155550181",
        name: "Jordan Alvarez",
        reason: "Maya follow-up",
        queue_id: "q_intake",
        status: "completed",
        agent_id: "agt_maya",
        created_at: stamp(5000),
        ended_at: stamp(15000),
        updated_at: stamp(15000),
      };
      records["callback:cb_luis"] = {
        id: "cb_luis",
        phone: "+14155550181",
        name: "Jordan Alvarez",
        reason: "Luis follow-up",
        queue_id: "q_intake",
        status: "completed",
        agent_id: "agt_luis",
        created_at: stamp(5000),
        ended_at: stamp(15000),
        updated_at: stamp(15000),
      };
      records["callback:cb_unassigned"] = {
        id: "cb_unassigned",
        phone: "+14155550181",
        name: "Jordan Alvarez",
        reason: "Unassigned follow-up",
        queue_id: "q_intake",
        status: "completed",
        created_at: stamp(5000),
        ended_at: stamp(15000),
        updated_at: stamp(15000),
      };

      await openTestApp(records);
      const maya = await makeUser({ username: "scope.maya", role: "agent", agentId: "agt_maya" });
      const luis = await makeUser({ username: "scope.luis", role: "agent", agentId: "agt_luis" });
      const supervisor = await makeUser({ username: "scope.sup", role: "supervisor" });
      const admin = await makeUser({ username: "scope.admin", role: "admin" });

      await sql(
        "insert into message_threads (id, kind, title, contact_number, assigned_to) values ($1,$2,$3,$4,$5)",
        ["thr_maya", "clinician", "Jordan Alvarez · Maya", "+14155550181", maya.id],
      );
      await sql(
        "insert into message_threads (id, kind, title, contact_number, assigned_to) values ($1,$2,$3,$4,$5)",
        ["thr_luis", "clinician", "Jordan Alvarez · Luis", "+14155550181", luis.id],
      );
      await sql(
        "insert into message_threads (id, kind, title, contact_number, assigned_to) values ($1,$2,$3,$4,$5)",
        ["thr_unassigned", "clinician", "Jordan Alvarez · Unassigned", "+14155550181", null],
      );
      await sql(
        `insert into referral_faxes (id, fax_id, status, direction, from_number, to_number, page_count, assigned_to, document_label)
         values ($1,$2,'received','inbound',$3,$4,1,$5,'Jordan Alvarez referral')`,
        ["fax_maya", "fax_scope_maya", "+14155550181", "+14155550200", "agt_maya"],
      );
      await sql(
        `insert into referral_faxes (id, fax_id, status, direction, from_number, to_number, page_count, assigned_to, document_label)
         values ($1,$2,'received','inbound',$3,$4,1,$5,'Jordan Alvarez referral')`,
        ["fax_luis", "fax_scope_luis", "+14155550181", "+14155550200", "agt_luis"],
      );
      await sql(
        `insert into referral_faxes (id, fax_id, status, direction, from_number, to_number, page_count, assigned_to, document_label)
         values ($1,$2,'received','inbound',$3,$4,1,$5,'Jordan Alvarez referral')`,
        ["fax_unassigned", "fax_scope_unassigned", "+14155550181", "+14155550200", null],
      );

      // One helper gives the rule for calls, notes, callbacks, messages and faxes.
      const agentReads = readVisibility(maya);
      assert.equal(agentReads.scope, "own");
      assert.equal(agentReads.call({ agent_id: "agt_maya" }), true);
      assert.equal(agentReads.call({ agent_id: "agt_luis", offered_agent_id: "agt_maya" }), false);
      assert.equal(
        agentReads.call({
          agent_id: "agt_luis",
          parts: [
            { agent_id: "agt_maya", role: "owner" },
            { agent_id: "agt_luis", role: "owner" },
          ],
        }),
        true,
        "an agent still sees a finished call they handed off",
      );
      assert.equal(
        agentReads.call({
          agent_id: "agt_luis",
          parts: [{ agent_id: "agt_owen", role: "owner" }],
        }),
        false,
      );
      assert.equal(agentReads.note({ agent_id: "agt_luis", notes: "secret" }), false);
      assert.equal(agentReads.callback({ agent_id: "agt_maya" }), true);
      assert.equal(agentReads.callback({ agent_id: "agt_luis" }), false);
      assert.equal(agentReads.messageThread({ assigned_to: maya.id }), true);
      assert.equal(agentReads.messageThread({ assigned_to: luis.id }), false);
      assert.equal(agentReads.fax({ assigned_to: "agt_maya" }), true);
      assert.equal(agentReads.fax({ assigned_to: "agt_luis" }), false);
      assert.equal(readVisibility({ ...supervisor, permissions: permissionsForRole([], "supervisor") }).call({ agent_id: "agt_luis" }), true);
      assert.equal(readVisibility({ ...admin, permissions: permissionsForRole([], "admin") }).fax({ assigned_to: null }), true);
      assert.equal(readVisibility({ role: "mystery", permissions: [] }).call({ agent_id: "agt_maya" }), false);

      try {
        const mayaRes = await customersGET(
          req("http://127.0.0.1:3100/api/customers?number=%2B14155550181", {
            cookie: maya.cookie,
          }),
        );
        assert.equal(mayaRes.status, 200);
        const mayaProfile = await mayaRes.json();
        assert.deepEqual(mayaProfile.calls.map((call) => call.id), ["call_own"]);
        assert.equal(mayaProfile.calls[0].notes, "Maya note");
        assert.equal(JSON.stringify(mayaProfile).includes("Luis private note"), false);
        assert.equal(JSON.stringify(mayaProfile).includes("Luis offered-only note"), false);
        assert.deepEqual(mayaProfile.callbacks.map((callback) => callback.id), ["cb_maya"]);
        assert.deepEqual(mayaProfile.messageThreads.map((thread) => thread.id), ["thr_maya"]);
        assert.deepEqual(mayaProfile.faxes.map((fax) => fax.id), ["fax_maya"]);
        assert.equal(mayaProfile.summary.calls, 1);
        assert.equal(mayaProfile.summary.callbacks, 1);
        assert.equal(mayaProfile.summary.threads, 1);
        assert.equal(mayaProfile.summary.faxes, 1);
        assert.deepEqual(
          mayaProfile.timeline.map((row) => row.id).sort(),
          ["cb_maya", "call_own", "fax_maya", "thr_maya"].sort(),
        );

        const luisProfile = await (
          await customersGET(
            req("http://127.0.0.1:3100/api/customers?number=%2B14155550181", {
              cookie: luis.cookie,
            }),
          )
        ).json();
        assert.deepEqual(
          luisProfile.calls.map((call) => call.id).sort(),
          ["call_offered_only", "call_other"],
        );
        assert.deepEqual(luisProfile.callbacks.map((callback) => callback.id), ["cb_luis"]);
        assert.deepEqual(luisProfile.messageThreads.map((thread) => thread.id), ["thr_luis"]);
        assert.deepEqual(luisProfile.faxes.map((fax) => fax.id), ["fax_luis"]);

        for (const viewer of [supervisor, admin]) {
          const allProfile = await (
            await customersGET(
              req("http://127.0.0.1:3100/api/customers?number=%2B14155550181", {
                cookie: viewer.cookie,
              }),
            )
          ).json();
          assert.equal(allProfile.summary.calls, 3);
          assert.equal(allProfile.summary.callbacks, 3);
          assert.equal(allProfile.summary.threads, 3);
          assert.equal(allProfile.summary.faxes, 3);
          assert.ok(allProfile.calls.some((call) => call.notes === "Luis private note"));
        }

        const mayaFinished = await (
          await finishedGET(
            req("http://127.0.0.1:3100/api/calls/finished", { cookie: maya.cookie }),
          )
        ).json();
        assert.deepEqual(mayaFinished.calls.map((call) => call.id), ["call_own"]);
        assert.equal(mayaFinished.legs.length, 1);
        assert.equal(mayaFinished.legs[0].work_item_id, "call_own");
        assert.deepEqual(mayaFinished.callbacks.map((callback) => callback.id), ["cb_maya"]);
        assert.equal(mayaFinished.closedCallbacksCount, 1);

        const adminFinished = await (
          await finishedGET(
            req("http://127.0.0.1:3100/api/calls/finished", { cookie: admin.cookie }),
          )
        ).json();
        assert.equal(adminFinished.calls.length, 3);
        assert.deepEqual(
          adminFinished.callbacks.map((callback) => callback.id).sort(),
          ["cb_luis", "cb_maya", "cb_unassigned"],
        );
        assert.equal(adminFinished.closedCallbacksCount, 3);
      } finally {
        await closeApp();
      }
    });
  } finally {
    await resetTables();
  }
});

test("reports route reads live and history calls from the Center snapshot and exports CSV", async () => {
  await resetTables();
  const originalNow = Date.now;
  try {
    Date.now = () => Date.parse("2026-12-21T12:00:00.000Z");
    const records = baseRecords();
    await writeHistory([
      historyEntry(
        makeCall("call_rep_center", {
          created_at: "2026-12-20T12:00:00.000Z",
          queue_entered_at: "2026-12-20T12:00:00.000Z",
          connected_at: "2026-12-20T12:00:10.000Z",
          ended_at: "2026-12-20T12:01:50.000Z",
          disposition: "Resolved",
          caller_number: "+14155550181",
        }),
      ),
    ]);

    await openTestApp(records);
    try {
      const adminAccount = await makeUser({ username: "rep.admin", role: "admin" });
      const jsonRes = await reportsGET(
        req("http://127.0.0.1:3100/api/reports?period=7d", { cookie: adminAccount.cookie }),
      );
      assert.equal(jsonRes.status, 200);
      const report = await jsonRes.json();
      assert.equal(report.calls, 1);
      assert.equal(report.lineTotal.offered, 1);
      assert.equal(report.lineTotal.answered, 1);
      assert.equal(report.lineTotal.averageWait, 10);
      const line = report.lines.find((row) => row.id === "q_intake");
      assert.equal(line.name, "General Support");
      assert.equal(report.people.find((row) => row.id === "agt_maya").calls, 1);
      assert.equal(report.outcomes.find((row) => row.name === "Resolved").count, 1);

      const csvRes = await reportsExportGET(
        req("http://127.0.0.1:3100/api/reports/export?period=7d", {
          cookie: adminAccount.cookie,
        }),
      );
      assert.equal(csvRes.status, 200);
      assert.match(csvRes.headers.get("content-type"), /text\/csv/);
      assert.match(csvRes.headers.get("content-disposition"), /attachment/);
      const csv = await csvRes.text();
      assert.ok(csv.includes("By line"));
      assert.ok(csv.includes("General Support"));
      assert.ok(csv.includes("Resolved"));
      assert.equal(csv.includes("Jordan Alvarez"), false);
      assert.equal(csv.includes("+14155550181"), false);

      const invalid = await reportsGET(
        req("http://127.0.0.1:3100/api/reports?period=year", { cookie: adminAccount.cookie }),
      );
      assert.equal(invalid.status, 400);
      const invalidExport = await reportsExportGET(
        req("http://127.0.0.1:3100/api/reports/export?period=year", {
          cookie: adminAccount.cookie,
        }),
      );
      assert.equal(invalidExport.status, 400);
      const audit = await listAudit();
      assert.ok(audit.some((entry) => entry.action === "reports.viewed"));
      assert.ok(audit.some((entry) => entry.action === "reports.exported"));
    } finally {
      await closeApp();
    }
  } finally {
    Date.now = originalNow;
    await resetTables();
  }
});

test("recordings route lists by role for signed-in people and refuses agents", async () => {
  await resetTables();
  try {
    await withEnv({ CC_FEATURE_RECORDING: "1" }, async () => {
      await openTestApp({ records: {}, version: 0 });
      const maya = await makeUser({ username: "rec.maya", role: "agent", agentId: "agt_maya" });
      const adminAccount = await makeUser({ username: "rec.admin", role: "admin" });
      try {
        const agentList = await recordingsGET(
          req("http://127.0.0.1:3100/api/recordings", { cookie: maya.cookie }),
        );
        assert.equal(agentList.status, 403);
        const adminList = await recordingsGET(
          req("http://127.0.0.1:3100/api/recordings", { cookie: adminAccount.cookie }),
        );
        assert.equal(adminList.status, 200);
        assert.deepEqual((await adminList.json()).recordings, []);
        const routes = await import("../app/api/recordings/route.js");
        assert.equal(typeof routes.POST, "undefined");
      } finally {
        await closeApp();
      }
    });
  } finally {
    await resetTables();
  }
});

test("clinician calls start through Center and call-status finds live and finished calls with legs", async () => {
  await resetTables();
  try {
    const records = baseRecords();
    await writeHistory([
      historyEntry(
        makeCall("call_clin_finished", {
          agent_id: "agt_maya",
          state: "ended",
          disposition: "Resolved",
        }),
      ),
    ]);
    await openTestApp(records);
    try {
      const clinician = await makeUser({
        username: "clin.dana",
        role: "agent",
        agentId: "clin_dana",
      });
      const startedRes = await clinicianCallsPOST(
        req("http://127.0.0.1:3100/api/clinician/calls", {
          method: "POST",
          cookie: clinician.cookie,
          body: {
            action: "start-call",
            clinicianId: "clin_dana",
            patientNumber: "+14155550181",
            patientLabel: "Jordan Alvarez",
          },
        }),
      );
      assert.equal(startedRes.status, 200);
      const started = await startedRes.json();
      assert.ok(started.call?.id);
      assert.equal(started.mode, "demo");
      assert.equal(started.testRun.active, false);
      assert.equal(Array.isArray(started.snapshot.calls), true);
      assert.equal(
        started.snapshot.calls.some((call) => call.id === started.call.id),
        true,
      );
      assert.equal(started.call.agent_id, "clin_dana");
      assert.equal(started.call.destination_number, "+14155550181");

      const statusRes = await clinicianCallsPOST(
        req("http://127.0.0.1:3100/api/clinician/calls", {
          method: "POST",
          cookie: clinician.cookie,
          body: { action: "call-status", callId: started.call.id },
        }),
      );
      assert.equal(statusRes.status, 200);
      const status = await statusRes.json();
      assert.equal(status.call.id, started.call.id);
      assert.ok(status.legs.length > 0);
      assert.equal(
        status.legs.every((leg) => leg.work_item_id === started.call.id),
        true,
      );

      const finishedRes = await clinicianCallsPOST(
        req("http://127.0.0.1:3100/api/clinician/calls", {
          method: "POST",
          cookie: clinician.cookie,
          body: { action: "call-status", callId: "call_clin_finished" },
        }),
      );
      assert.equal(finishedRes.status, 200);
      const finished = await finishedRes.json();
      assert.equal(finished.call.id, "call_clin_finished");
      assert.equal(finished.call.state, "ended");
      assert.ok(finished.legs.length > 0);
      assert.equal(
        finished.legs.every((leg) => leg.work_item_id === "call_clin_finished"),
        true,
      );

      const missing = await clinicianCallsPOST(
        req("http://127.0.0.1:3100/api/clinician/calls", {
          method: "POST",
          cookie: clinician.cookie,
          body: { action: "call-status", callId: "call_missing" },
        }),
      );
      assert.equal(missing.status, 404);
      assert.equal((await missing.json()).error, "Unknown call");

      const unknown = await clinicianCallsPOST(
        req("http://127.0.0.1:3100/api/clinician/calls", {
          method: "POST",
          cookie: clinician.cookie,
          body: { action: "mystery" },
        }),
      );
      assert.equal(unknown.status, 400);
    } finally {
      await closeApp();
    }
  } finally {
    await resetTables();
  }
});
