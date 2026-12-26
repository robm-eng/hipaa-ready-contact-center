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
  "CC_FEATURE_AI_ASSISTANTS",
]) {
  delete process.env[key];
}

const { sql } = await import("../lib/db.mjs");
const { createCallEngine } = await import("../lib/call-engine.mjs");
const { captureEngineRecords } = await import("../lib/center/calls.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { GET: routingGET, POST: routingPOST } = await import("../app/api/routing/route.js");
const { GET: setupGET, POST: setupPOST } = await import("../app/api/telnyx/setup/route.js");
const { GET: brandingGET, POST: brandingPOST } = await import("../app/api/branding/route.js");
const { POST: usersPOST } = await import("../app/api/users/route.js");
const { GET: aiGET, POST: aiPOST } = await import("../app/api/ai/assistants/route.js");
const { GET: numbersGET, POST: numbersPOST } = await import("../app/api/numbers/route.js");
const { withViewer } = await import("../lib/viewer.mjs");
const { signedInUser } = await import("./helpers/person.mjs");

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = new Date(NOW).toISOString();

function req(url, { method = "GET", body, cookie } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    "content-type": "application/json",
    ...(cookie ? { cookie } : {}),
  };
  return new Request(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function adminFor(username, staffId = "agt_maya") {
  return signedInUser({ username, role: "admin", staffId });
}

async function resetTables() {
  for (const table of [
    "branding_settings",
    "ai_sessions",
    "ai_assistants",
    "ivr_flow_versions",
    "ivr_flows",
    "audit_log",
    "auth_sessions",
    "login_attempts",
    "users",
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

function baseRecords(settings = {}) {
  return captureEngineRecords(
    createCallEngine({
      settings: { autoRing: false, softphone: false, mode: "demo", ...settings },
    }),
  );
}

function bridgedRecords() {
  const engine = createCallEngine({
    settings: { autoRing: false, softphone: false, mode: "demo" },
  });
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_number: "+14155550181",
    caller_label: "Jordan Alvarez",
    call_control_id: "cc-settings-1",
  });
  const callId = queued.call.id;
  engine.answerQueued("agt_maya", callId);
  engine.attachControlId(callId, "agent", "agent-cc-settings-1");
  engine.onAgentAnswered(callId, "agent-cc-settings-1");
  engine.onBridged(callId);
  return { records: captureEngineRecords(engine), callId };
}

async function openTestApp(records) {
  return openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => NOW,
    start: false,
  });
}

test("routing route reads and updates Center records without touching legacy SQL", async () => {
  await resetTables();
  await sql("delete from number_routes").catch(() => {});
  const records = baseRecords({ connectionId: "conn_routing", fromNumber: "+12028675300" });
  const app = await openTestApp(records);
  try {
    const admin = await adminFor("settings.routing.admin");
    const cookie = admin.cookie;
    const read = await routingGET(req("http://127.0.0.1:3100/api/routing", { cookie }));
    assert.equal(read.status, 200);
    const initial = await read.json();
    assert.ok(initial.routes.some((route) => route.phone_number === "+12028675300"));
    assert.ok(initial.queues.length >= 3);
    assert.ok(initial.dispositions.includes("Resolved"));
    assert.equal(initial.settings.retentionDays, 30);

    const bad = await routingPOST(
      req("http://127.0.0.1:3100/api/routing", {
        cookie,
        method: "POST",
        body: { route: { phone_number: "12345" } },
      }),
    );
    assert.equal(bad.status, 400);

    const empty = await routingPOST(
      req("http://127.0.0.1:3100/api/routing", { cookie, method: "POST", body: {} }),
    );
    assert.equal(empty.status, 400);

    const write = await routingPOST(
      req("http://127.0.0.1:3100/api/routing", {
        cookie,
        method: "POST",
        body: {
          route: {
            phone_number: "+12028675300",
            label: "Main intake line",
            enabled: true,
          },
          queue: { id: "q_intake", max_wait_seconds: 120, overflow_queue_id: "q_referral" },
          dispositions: ["Resolved", "Escalated"],
          agent: {
            id: "agt_new",
            display_name: "New Agent",
            role_label: "Support",
            skills: [{ skill: "intake", proficiency: 5 }],
            status: "Available",
            endpoint_type: "pstn",
            endpoint_value: "+14155550188",
          },
          settings: {
            retentionDays: 14,
            redactAfterDays: 3,
            autoRing: true,
            requireAcceptance: false,
            organizationName: "Ignored",
          },
        },
      }),
    );
    assert.equal(write.status, 200);
    const updated = await write.json();
    const route = updated.snapshot.routes.find((item) => item.phone_number === "+12028675300");
    assert.equal(route.label, "Main intake line");
    assert.deepEqual(route.queue_map, {
      "1": "q_intake",
      "2": "q_referral",
      "3": "q_triage",
    });
    const movedMenuField = await routingPOST(
      req("http://127.0.0.1:3100/api/routing", {
        cookie,
        method: "POST",
        body: {
          route: {
            phone_number: "+12028675300",
            queue_map: { "1": "q_intake", "2": "q_referral" },
          },
        },
      }),
    );
    assert.equal(movedMenuField.status, 400);
    assert.equal((await movedMenuField.json()).error, "Change the menu in Setup, Phone menu.");
    assert.equal(
      updated.snapshot.queues.find((item) => item.id === "q_intake").max_wait_seconds,
      120,
    );
    assert.deepEqual(updated.snapshot.dispositions, ["Resolved", "Escalated"]);
    assert.equal(updated.snapshot.settings.retentionDays, 14);
    assert.equal(updated.snapshot.settings.autoRing, true);
    assert.equal(updated.snapshot.settings.requireAcceptance, false);
    assert.equal(updated.snapshot.settings.organizationName, undefined);

    const centerRecords = app.center.read();
    assert.equal(centerRecords["route:+12028675300"].label, "Main intake line");
    assert.equal(centerRecords["queue:q_intake"].max_wait_seconds, 120);
    assert.equal(centerRecords["agent:agt_new"].display_name, "New Agent");
    assert.equal(centerRecords.settings.retentionDays, 14);
    assert.equal(centerRecords.settings.organizationName, undefined);
    const legacyRoutes = await sql("select * from number_routes");
    assert.equal(legacyRoutes.length, 0);

    const removed = await routingPOST(
      req("http://127.0.0.1:3100/api/routing", {
        cookie,
        method: "POST",
        body: { removeRoute: "+12028675300" },
      }),
    );
    assert.equal(removed.status, 200);
    const afterRemove = await removed.json();
    assert.equal(
      afterRemove.snapshot.routes.some((item) => item.phone_number === "+12028675300"),
      false,
    );
    assert.equal(app.center.read()["route:+12028675300"], undefined);
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("telnyx setup route reads and saves settings through Center with the staff-phone guard", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const admin = await adminFor("settings.telnyx.admin");
    const cookie = admin.cookie;
    const initialRes = await setupGET(req("http://127.0.0.1:3100/api/telnyx/setup", { cookie }));
    assert.equal(initialRes.status, 200);
    const initial = await initialRes.json();
    assert.equal(initial.mode, "demo");
    assert.equal(initial.apiKeyConfigured, false);
    assert.equal(initial.connectionId, "");
    assert.equal(initial.fromNumber, "");
    assert.equal(initial.autoRing, false);
    assert.equal(initial.keyTest, null);
    assert.match(initial.warning, /sample data/i);

    const blocked = await setupPOST(
      req("http://127.0.0.1:3100/api/telnyx/setup", {
        cookie,
        method: "POST",
        body: { agentEndpoint: "+12028675302" },
      }),
    );
    assert.equal(blocked.status, 400);
    assert.equal((await blocked.json()).code, "STAFF_PHONE_AI_ASSISTANT");
    assert.equal(app.center.read()["agent:agt_maya"].endpoint_value, "+14155550101");

    const savedRes = await setupPOST(
      req("http://127.0.0.1:3100/api/telnyx/setup", {
        cookie,
        method: "POST",
        body: {
          agentId: "agt_maya",
          connectionId: "conn_center",
          fromNumber: "+12028675300",
          autoRing: true,
          agentEndpoint: "+14155550199",
          requireAcceptance: false,
        },
      }),
    );
    assert.equal(savedRes.status, 200);
    const saved = await savedRes.json();
    assert.equal(saved.snapshot.settings.connectionId, "conn_center");
    assert.equal(saved.snapshot.settings.fromNumber, "+12028675300");
    assert.equal(saved.snapshot.settings.autoRing, true);
    assert.equal(saved.snapshot.settings.agentEndpoint, "+14155550199");
    assert.equal(saved.snapshot.settings.requireAcceptance, false);
    assert.equal(saved.snapshot.settings.mode, "demo");
    const maya = saved.snapshot.agents.find((agent) => agent.id === "agt_maya");
    assert.equal(maya.endpoint_value, "+14155550199");
    assert.equal(maya.endpoint_type, "pstn");
    const centerRecords = app.center.read();
    assert.equal(centerRecords.settings.fromNumber, "+12028675300");
    assert.equal(centerRecords["agent:agt_maya"].endpoint_value, "+14155550199");

    const afterRes = await setupGET(req("http://127.0.0.1:3100/api/telnyx/setup", { cookie }));
    const after = await afterRes.json();
    assert.equal(after.connectionId, "conn_center");
    assert.equal(after.fromNumber, "+12028675300");
    assert.equal(after.autoRing, true);
    assert.equal(after.agentEndpoint, "+14155550199");

    const unknown = await setupPOST(
      req("http://127.0.0.1:3100/api/telnyx/setup", {
        cookie,
        method: "POST",
        body: { agentId: "agt_nobody", connectionId: "conn_x" },
      }),
    );
    assert.equal(unknown.status, 404);
    assert.equal(app.center.read().settings.connectionId, "conn_center");
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("branding route saves branding SQL and updates Center IVR greeting", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const admin = await adminFor("settings.branding.admin");
    const cookie = admin.cookie;
    const initialRes = await brandingGET(req("http://127.0.0.1:3100/api/branding", { cookie }));
    assert.equal(initialRes.status, 200);
    const initial = await initialRes.json();
    assert.equal(initial.branding.organization_name, "Contact Center");
    assert.equal(initial.preview.greeting, "Thank you for calling Contact Center.");

    const phi = await brandingPOST(
      req("http://127.0.0.1:3100/api/branding", {
        cookie,
        method: "POST",
        body: { organizationName: "Northstar", greeting: "Call +1 415 555 0181" },
      }),
    );
    assert.equal(phi.status, 400);
    assert.equal((await phi.json()).code, "PHI_REJECTED");

    const updatedRes = await brandingPOST(
      req("http://127.0.0.1:3100/api/branding", {
        cookie,
        method: "POST",
        body: { organizationName: "Northstar Home Health", greeting: "" },
      }),
    );
    assert.equal(updatedRes.status, 200);
    const updated = await updatedRes.json();
    assert.equal(updated.branding.organization_name, "Northstar Home Health");
    assert.equal(
      updated.preview.greeting,
      "Thank you for calling Northstar Home Health.",
    );
    assert.match(updated.preview.hold_message, /^Thank you for calling Northstar Home Health\./);
    const centerSettings = app.center.read().settings;
    assert.equal(centerSettings.organizationName, "Northstar Home Health");
    assert.equal(centerSettings.brandGreeting, null);

    const inbound = await app.submit({
      type: "call.inboundInitiated",
      internal: true,
      callControlId: "cc-brand-1",
      from: "+14155550181",
      to: "+12028675300",
    });
    const callId = inbound.result.sessionId;
    assert.ok(callId);
    assert.match(app.callRecord(callId).ivr_prompt, /^<speak>Thank you for calling Northstar Home Health\./);

    const customRes = await brandingPOST(
      req("http://127.0.0.1:3100/api/branding", {
        cookie,
        method: "POST",
        body: { organizationName: "Northstar Home Health", greeting: "Welcome to Northstar scheduling." },
      }),
    );
    assert.equal(customRes.status, 200);
    assert.equal(app.center.read().settings.brandGreeting, "Welcome to Northstar scheduling.");
    const inbound2 = await app.submit({
      type: "call.inboundInitiated",
      internal: true,
      callControlId: "cc-brand-2",
      from: "+14155550182",
      to: "+12028675300",
    });
    assert.match(
      app.callRecord(inbound2.result.sessionId).ivr_prompt,
      /^<speak>Welcome to Northstar scheduling\./,
    );
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("users route validates agent users against Center agents", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const admin = await adminFor("settings.users.admin");
    const cookie = admin.cookie;
    await app.submit(withViewer(admin.viewer, {
      type: "settings.routing",
      patch: {
        agent: {
          id: "agt_center_only",
          display_name: "Center Only",
          role_label: "Support",
          skills: [{ skill: "intake", proficiency: 5 }],
          status: "Available",
          endpoint_type: "pstn",
          endpoint_value: "+14155550188",
        },
      },
    }));
    const unknown = await usersPOST(
      req("http://127.0.0.1:3100/api/users", {
        cookie,
        method: "POST",
        body: {
          username: "ghost",
          displayName: "Ghost",
          role: "agent",
          agentId: "agt_missing",
          password: "ghost-password-1",
        },
      }),
    );
    assert.equal(unknown.status, 400);

    const created = await usersPOST(
      req("http://127.0.0.1:3100/api/users", {
        cookie,
        method: "POST",
        body: {
          username: "center.agent",
          displayName: "Center Agent",
          role: "agent",
          agentId: "agt_center_only",
          password: "center-password-1",
        },
      }),
    );
    assert.equal(created.status, 201);
    assert.equal((await created.json()).user.agentId, "agt_center_only");
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("ai handoff routes validate Center queues and transfer a Center call", async () => {
  await resetTables();
  await withEnv({ CC_FEATURE_AI_ASSISTANTS: "1" }, async () => {
    const live = bridgedRecords();
    const app = await openTestApp(live.records);
    try {
      const admin = await adminFor("settings.ai.admin", "agt_maya");
      const luis = await adminFor("settings.ai.luis", "agt_luis");
      const priya = await adminFor("settings.ai.priya", "agt_priya");
      const cookie = admin.cookie;
      await app.submit(withViewer(admin.viewer, {
        type: "settings.routing",
        patch: {
          queue: {
            id: "q_custom",
            name: "Custom Queue",
            skill: "intake",
            priority: 1,
            max_wait_seconds: null,
            overflow_queue_id: null,
            hold_message: null,
            after_hours_message: null,
            business_hours: null,
          },
        },
      }));
      await app.submit(withViewer(luis.viewer, { type: "call.setAgentStatus", agentId: "agt_luis", status: "Away" }));
      await app.submit(withViewer(priya.viewer, { type: "call.setAgentStatus", agentId: "agt_priya", status: "Away" }));
      const created = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          cookie,
          method: "POST",
          body: {
            action: "create",
            name: "Intake helper",
            greeting: "Hello, I can help route your call.",
            instructions: "Ask which team the caller needs.",
          },
        }),
      );
      assert.equal(created.status, 201);
      const assistant = (await created.json()).assistant;
      const activated = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          cookie,
          method: "POST",
          body: { action: "update", id: assistant.id, status: "active" },
        }),
      );
      assert.equal(activated.status, 200);

      const started = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          cookie,
          method: "POST",
          body: {
            action: "start-session",
            assistantId: assistant.id,
            callId: live.callId,
            context: { intent: "billing" },
          },
        }),
      );
      assert.equal(started.status, 201);
      const session = (await started.json()).session;

      const badQueue = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          cookie,
          method: "POST",
          body: { action: "request-handoff", sessionId: session.id, queueId: "q_missing" },
        }),
      );
      assert.equal(badQueue.status, 404);
      assert.equal((await badQueue.json()).code, "QUEUE_NOT_FOUND");
      assert.equal(app.callRecord(live.callId).state, "bridged");

      const handoff = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          cookie,
          method: "POST",
          body: {
            action: "request-handoff",
            sessionId: session.id,
            queueId: "q_custom",
            summary: "Caller needs billing help",
            context: { language: "en" },
          },
        }),
      );
      assert.equal(handoff.status, 200);
      const body = await handoff.json();
      assert.equal(body.session.status, "handoff_requested");
      assert.equal(body.session.handoff_queue_id, "q_custom");
      assert.equal(body.session.context.language, "en");
      assert.ok(Array.isArray(body.commands));
      const call = app.callRecord(live.callId);
      assert.notEqual(call.state, "bridged");
      assert.equal(call.queue_id, "q_custom");

      const listed = await aiGET(
        req(`http://127.0.0.1:3100/api/ai/assistants?sessionId=${session.id}`, { cookie }),
      );
      assert.equal(listed.status, 200);
      const listedBody = await listed.json();
      assert.equal(listedBody.assistants.length, 1);
      assert.equal(listedBody.session.status, "handoff_requested");
    } finally {
      await closeApp();
      await resetTables();
    }
  });
});

test("numbers routes seed and update the fictional inventory without the old runtime", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const admin = await adminFor("settings.numbers.admin");
    const cookie = admin.cookie;
    const getRes = await numbersGET(req("http://127.0.0.1:3100/api/numbers", { cookie }));
    assert.equal(getRes.status, 200);
    const data = await getRes.json();
    assert.equal(data.numbers.length, 1000);
    assert.equal(data.summary.total, 1000);
    assert.equal(data.summary.fax, 37);

    const target = data.numbers[0];
    const checked = await numbersPOST(
      req("http://127.0.0.1:3100/api/numbers", {
        cookie,
        method: "POST",
        body: {
          action: "update-checklist",
          numberId: target.id,
          item: "letter_of_authorization",
          checked: true,
        },
      }),
    );
    assert.equal(checked.status, 200);
    const checkedBody = await checked.json();
    assert.equal(checkedBody.ok, true);
    assert.equal(checkedBody.number.checklist.letter_of_authorization, true);

    const unchecked = await numbersPOST(
      req("http://127.0.0.1:3100/api/numbers", {
        cookie,
        method: "POST",
        body: {
          action: "update-checklist",
          numberId: target.id,
          item: "letter_of_authorization",
          checked: false,
        },
      }),
    );
    assert.equal(unchecked.status, 200);
    assert.equal((await unchecked.json()).number.checklist.letter_of_authorization, false);

    const unknown = await numbersPOST(
      req("http://127.0.0.1:3100/api/numbers", {
        cookie,
        method: "POST",
        body: { action: "submit-port", numberId: target.id },
      }),
    );
    assert.equal(unknown.status, 400);
  } finally {
    await closeApp();
    await resetTables();
  }
});
