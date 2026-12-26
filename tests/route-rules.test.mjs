import test from "node:test";
import assert from "node:assert/strict";
import { stat } from "node:fs/promises";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_FAX_APPLICATION_ID",
  "TELNYX_MESSAGING_PROFILE_ID",
  "CC_FEATURE_CUSTOMER_PROFILE",
  "CC_FEATURE_CHAT_EMAIL_CHANNELS",
]) {
  delete process.env[key];
}

const { sql } = await import("../lib/db.mjs");
const { signedInUser } = await import("./helpers/person.mjs");
const { createCallEngine } = await import("../lib/call-engine.mjs");
const { captureEngineRecords } = await import("../lib/center/calls.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { SqliteHistoryStore } = await import("../lib/history/store.mjs");
const { publish } = await import("../lib/events.mjs");
const { permissionsForRole, roleRecord } = await import("../lib/roles.mjs");
const { GET: sessionGET } = await import("../app/api/auth/session/route.js");
const { GET: eventsGET } = await import("../app/api/events/route.js");
const { GET: brandingGET, POST: brandingPOST, PUT: brandingPUT } = await import(
  "../app/api/branding/route.js"
);
const { GET: routingGET, POST: routingPOST } = await import("../app/api/routing/route.js");
const { GET: finishedGET } = await import("../app/api/calls/finished/route.js");
const { GET: customersGET } = await import("../app/api/customers/route.js");
const { GET: channelsGET, POST: channelsPOST } = await import("../app/api/channels/route.js");
const { GET: healthGET } = await import("../app/api/health/route.js");
const { GET: rootHealthGET } = await import("../app/health/route.js");
const { GET: livenessGET } = await import("../app/health/liveness/route.js");
const { GET: bootstrapGET } = await import("../app/api/auth/bootstrap/route.js");
const { POST: voiceWebhookPOST } = await import("../app/api/telnyx/voice/webhook/route.js");

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = new Date(NOW).toISOString();
const DAY = 86400 * 1000;

function req(url, { method = "GET", cookie, body } = {}) {
  const anonymous = url.startsWith("http://app.example.test");
  const headers = {
    host: anonymous ? "app.example.test" : "127.0.0.1:3100",
    "content-type": "application/json",
  };
  if (cookie) headers.cookie = cookie;
  return new Request(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function api(path, options = {}) {
  return req(`http://127.0.0.1:3100${path}`, options);
}

function nobody(path, options = {}) {
  return req(`http://app.example.test${path}`, options);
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

async function resetTables() {
  for (const table of [
    "channel_messages",
    "channel_threads",
    "branding_settings",
    "call_history_legs",
    "call_history",
    "referral_faxes",
    "audit_log",
    "auth_sessions",
    "login_attempts",
    "users",
  ]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

function baseRecords(settings = {}) {
  return captureEngineRecords(
    createCallEngine({
      settings: { autoRing: false, softphone: false, mode: "demo", ...settings },
    }),
  );
}

async function openTestApp(records) {
  return openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => NOW,
    start: false,
  });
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
    connected_at: new Date(NOW + 10000).toISOString(),
    ended_at: new Date(NOW + 70000).toISOString(),
    disposition: "Resolved",
    ...overrides,
  };
}

function makeLeg(id, callId) {
  return {
    id,
    work_item_id: callId,
    call_control_id: `cc-${id}`,
    leg_role: "customer",
    state: "ended",
  };
}

function historyEntry(call) {
  return {
    id: call.id,
    call,
    legs: [makeLeg(`leg_${call.id}`, call.id)],
    finishedAt: NOW,
  };
}

async function writeHistory(entries) {
  await new SqliteHistoryStore().write(entries);
}

function expectedViewer(signed) {
  return {
    id: signed.id,
    name: signed.viewer.name,
    kind: signed.mode === "person" ? "person" : "user",
    role: signed.role,
    role_name: roleRecord([], signed.role)?.name ?? "",
    permissions: permissionsForRole([], signed.role),
    agentId: signed.agentId ?? null,
  };
}

async function seedRoles() {
  const maya = await signedInUser({
    username: "rules.maya",
    displayName: "Rules Maya",
    role: "agent",
    staffId: "agt_maya",
  });
  const luis = await signedInUser({
    username: "rules.luis",
    displayName: "Rules Luis",
    role: "agent",
    staffId: "agt_luis",
  });
  const sam = await signedInUser({
    username: "rules.sam",
    displayName: "Rules Sam",
    role: "supervisor",
    staffId: "agt_priya",
  });
  const avery = await signedInUser({
    username: "rules.avery",
    displayName: "Rules Avery",
    role: "admin",
    staffId: null,
  });
  return { maya, luis, sam, avery };
}

test("finding 9: packet and architecture document routes are gone from the product", async () => {
  await assert.rejects(stat("app/api/packet"), { code: "ENOENT" });
  await assert.rejects(stat("app/api/architecture"), { code: "ENOENT" });
  await assert.rejects(stat("components/CustomerPacket.jsx"), { code: "ENOENT" });
});

test("finding 9: session, events, branding and routing follow role rules", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const { maya, luis, sam, avery } = await seedRoles();

    // GET /api/auth/session is own identity only for every role.
    for (const signed of [maya, luis, sam, avery]) {
      const response = await sessionGET(api("/api/auth/session", { cookie: signed.cookie }));
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { viewer: expectedViewer(signed) });
    }
    assert.equal((await sessionGET(nobody("/api/auth/session"))).status, 401);

    // GET /api/events is open to every signed-in role and carries invalidation only.
    for (const signed of [maya, sam, avery]) {
      const response = await eventsGET(api("/api/events", { cookie: signed.cookie }));
      assert.equal(response.status, 200);
      assert.match(response.headers.get("content-type"), /text\/event-stream/);
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const first = decoder.decode((await reader.read()).value);
      assert.match(first, /"type":"hello"/);
      publish({
        type: "state",
        reason: "access",
        caller_number: "+14155550181",
        notes: "private note",
      });
      const second = decoder.decode((await reader.read()).value);
      assert.match(second, /^data: /);
      const payload = JSON.parse(second.trim().slice("data:".length).trim());
      assert.deepEqual(Object.keys(payload).sort(), ["at", "reason", "type"]);
      assert.equal(payload.type, "state");
      assert.equal(payload.reason, "access");
      assert.equal(second.includes("14155550181"), false);
      assert.equal(second.includes("private note"), false);
      await reader.cancel();
    }
    assert.equal((await eventsGET(nobody("/api/events"))).status, 401);

    // GET /api/branding is all signed-in; POST/PUT need settings:write (admin).
    for (const signed of [maya, luis, sam, avery]) {
      const response = await brandingGET(api("/api/branding", { cookie: signed.cookie }));
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.ok(body.branding.organization_name);
      assert.ok(typeof body.preview.greeting === "string");
    }
    for (const signed of [maya, sam]) {
      const post = await brandingPOST(
        api("/api/branding", {
          method: "POST",
          cookie: signed.cookie,
          body: { organizationName: "Rules Health", greeting: "" },
        }),
      );
      assert.equal(post.status, 403);
      assert.equal((await post.json()).code, "FORBIDDEN");
      const put = await brandingPUT(
        api("/api/branding", {
          method: "PUT",
          cookie: signed.cookie,
          body: { organizationName: "Rules Health", greeting: "" },
        }),
      );
      assert.equal(put.status, 403);
      assert.equal((await put.json()).code, "FORBIDDEN");
    }
    const adminPost = await brandingPOST(
      api("/api/branding", {
        method: "POST",
        cookie: avery.cookie,
        body: { organizationName: "Rules Health", greeting: "" },
      }),
    );
    assert.equal(adminPost.status, 200);
    assert.equal((await adminPost.json()).branding.organization_name, "Rules Health");
    const adminPut = await brandingPUT(
      api("/api/branding", {
        method: "PUT",
        cookie: avery.cookie,
        body: { organizationName: "Rules Health Two", greeting: "" },
      }),
    );
    assert.equal(adminPut.status, 200);
    assert.equal((await adminPut.json()).branding.organization_name, "Rules Health Two");
    assert.equal((await brandingGET(nobody("/api/branding"))).status, 401);
    assert.equal(
      (
        await brandingPOST(
          nobody("/api/branding", {
            method: "POST",
            body: { organizationName: "Nobody", greeting: "" },
          }),
        )
      ).status,
      401,
    );

    // GET /api/routing is full for supervisor/admin and scoped for an agent.
    const agentRouting = await routingGET(api("/api/routing", { cookie: maya.cookie }));
    assert.equal(agentRouting.status, 200);
    const agentBody = await agentRouting.json();
    assert.deepEqual(agentBody.routes, []);
    assert.ok(agentBody.queues.length >= 3);
    const managementFields = [
      "business_hours",
      "after_hours_message",
      "max_wait_seconds",
      "max_waiting",
      "overflow_queue_id",
    ];
    for (const queue of agentBody.queues) {
      for (const field of managementFields) {
        assert.equal(Object.hasOwn(queue, field), false, `agent queue leaked ${field}`);
      }
    }
    assert.ok(agentBody.dispositions.includes("Resolved"));
    assert.equal(agentBody.settings.connectionId, undefined);
    assert.equal(agentBody.settings.fromNumber, undefined);
    assert.equal(agentBody.settings.agentEndpoint, undefined);
    assert.equal(agentBody.settings.requireAcceptance, undefined);

    for (const signed of [sam, avery]) {
      const response = await routingGET(api("/api/routing", { cookie: signed.cookie }));
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.ok(body.routes.some((route) => route.phone_number === "+12028675300"));
      assert.ok(body.queues.length >= 3);
      assert.ok(body.dispositions.includes("Resolved"));
      assert.equal(body.settings.retentionDays, 30);
    }
    assert.equal((await routingGET(nobody("/api/routing"))).status, 401);

    for (const signed of [maya, sam]) {
      const response = await routingPOST(
        api("/api/routing", {
          method: "POST",
          cookie: signed.cookie,
          body: { settings: { autoRing: true } },
        }),
      );
      assert.equal(response.status, 403);
      assert.equal((await response.json()).code, "FORBIDDEN");
    }
    const adminWrite = await routingPOST(
      api("/api/routing", {
        method: "POST",
        cookie: avery.cookie,
        body: {
          route: {
            phone_number: "+12028675300",
            label: "Rules line",
            enabled: true,
          },
        },
      }),
    );
    assert.equal(adminWrite.status, 200);
    const updated = await adminWrite.json();
    assert.equal(
      updated.snapshot.routes.find((route) => route.phone_number === "+12028675300").label,
      "Rules line",
    );
    assert.equal(
      (
        await routingPOST(
          nobody("/api/routing", {
            method: "POST",
            body: { settings: { autoRing: true } },
          }),
        )
      ).status,
      401,
    );
    assert.equal(app.center.version > 0, true);
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("finding 9: finished calls and customers are own or all, and customers keep the feature gate", async () => {
  await resetTables();
  await writeHistory([
    historyEntry(
      makeCall("call_rules_maya", {
        agent_id: "agt_maya",
        created_at: new Date(NOW - 2 * DAY).toISOString(),
        connected_at: new Date(NOW - 2 * DAY + 10000).toISOString(),
        ended_at: new Date(NOW - 2 * DAY + 70000).toISOString(),
      }),
    ),
    historyEntry(
      makeCall("call_rules_luis", {
        agent_id: "agt_luis",
        created_at: new Date(NOW - DAY).toISOString(),
        connected_at: new Date(NOW - DAY + 10000).toISOString(),
        ended_at: new Date(NOW - DAY + 70000).toISOString(),
      }),
    ),
  ]);
  const records = baseRecords({
    connectionId: "conn_rules",
    fromNumber: "+12028675300",
  });
  records["callback:cb_rules_maya"] = {
    id: "cb_rules_maya",
    phone: "+14155550181",
    name: "Jordan Alvarez",
    status: "completed",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    created_at: new Date(NOW - DAY).toISOString(),
    ended_at: new Date(NOW - DAY + 1000).toISOString(),
    updated_at: new Date(NOW - DAY + 1000).toISOString(),
  };
  records["callback:cb_rules_luis"] = {
    id: "cb_rules_luis",
    phone: "+14155550181",
    name: "Jordan Alvarez",
    status: "completed",
    agent_id: "agt_luis",
    queue_id: "q_intake",
    created_at: new Date(NOW - DAY).toISOString(),
    ended_at: new Date(NOW - DAY + 1000).toISOString(),
    updated_at: new Date(NOW - DAY + 1000).toISOString(),
  };
  records["callback:cb_rules_unassigned"] = {
    id: "cb_rules_unassigned",
    phone: "+14155550181",
    name: "Jordan Alvarez",
    status: "completed",
    queue_id: "q_intake",
    created_at: new Date(NOW - DAY).toISOString(),
    ended_at: new Date(NOW - DAY + 1000).toISOString(),
    updated_at: new Date(NOW - DAY + 1000).toISOString(),
  };
  const app = await openTestApp(records);

  try {
    const { maya, luis, sam, avery } = await seedRoles();
    await sql(
      `insert into referral_faxes (id, fax_id, status, direction, from_number, to_number, page_count, assigned_to, document_label)
       values ($1,$2,'received','inbound',$3,$4,1,$5,'Jordan Alvarez referral')`,
      ["fax_rules_maya", "fax_rules_maya_id", "+14155550181", "+14155550200", "agt_maya"],
    );
    await sql(
      `insert into referral_faxes (id, fax_id, status, direction, from_number, to_number, page_count, assigned_to, document_label)
       values ($1,$2,'received','inbound',$3,$4,1,$5,'Jordan Alvarez referral')`,
      ["fax_rules_luis", "fax_rules_luis_id", "+14155550181", "+14155550200", "agt_luis"],
    );
    await sql(
      `insert into referral_faxes (id, fax_id, status, direction, from_number, to_number, page_count, assigned_to, document_label)
       values ($1,$2,'received','inbound',$3,$4,1,$5,'Jordan Alvarez referral')`,
      ["fax_rules_unassigned", "fax_rules_unassigned_id", "+14155550181", "+14155550200", null],
    );

    // GET /api/calls/finished: agent own, supervisor/admin all.
    const mayaFinished = await finishedGET(
      api("/api/calls/finished", { cookie: maya.cookie }),
    );
    assert.equal(mayaFinished.status, 200);
    const mayaFinishedBody = await mayaFinished.json();
    assert.deepEqual(
      mayaFinishedBody.calls.map((call) => call.id),
      ["call_rules_maya"],
    );
    assert.deepEqual(
      mayaFinishedBody.callbacks.map((callback) => callback.id),
      ["cb_rules_maya"],
    );
    assert.equal(mayaFinishedBody.legs.every((leg) => leg.work_item_id === "call_rules_maya"), true);

    const luisFinished = await finishedGET(
      api("/api/calls/finished", { cookie: luis.cookie }),
    );
    assert.deepEqual(
      (await luisFinished.json()).calls.map((call) => call.id),
      ["call_rules_luis"],
    );

    for (const signed of [sam, avery]) {
      const response = await finishedGET(
        api("/api/calls/finished", { cookie: signed.cookie }),
      );
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.deepEqual(
        body.calls.map((call) => call.id).sort(),
        ["call_rules_luis", "call_rules_maya"],
      );
      assert.deepEqual(
        body.callbacks.map((callback) => callback.id).sort(),
        ["cb_rules_luis", "cb_rules_maya", "cb_rules_unassigned"],
      );
    }
    assert.equal((await finishedGET(nobody("/api/calls/finished"))).status, 401);

    // GET /api/customers: feature-off is 404 for every signed-in role.
    await withEnv({ CC_FEATURE_CUSTOMER_PROFILE: undefined }, async () => {
      for (const signed of [maya, sam, avery]) {
        const response = await customersGET(
          api("/api/customers?number=%2B14155550181", { cookie: signed.cookie }),
        );
        assert.equal(response.status, 404);
        assert.equal((await response.json()).code, "FEATURE_DISABLED");
      }
      assert.equal(
        (await customersGET(nobody("/api/customers?number=%2B14155550181"))).status,
        401,
      );
    });

    // Feature on: call:own for all roles, then readVisibility own or all.
    await withEnv({ CC_FEATURE_CUSTOMER_PROFILE: "1" }, async () => {
      const mayaResponse = await customersGET(
        api("/api/customers?number=%2B14155550181", { cookie: maya.cookie }),
      );
      assert.equal(mayaResponse.status, 200);
      const mayaProfile = await mayaResponse.json();
      assert.deepEqual(
        mayaProfile.calls.map((call) => call.id),
        ["call_rules_maya"],
      );
      assert.deepEqual(
        mayaProfile.callbacks.map((callback) => callback.id),
        ["cb_rules_maya"],
      );
      assert.deepEqual(
        mayaProfile.faxes.map((fax) => fax.id),
        ["fax_rules_maya"],
      );

      for (const signed of [sam, avery]) {
        const response = await customersGET(
          api("/api/customers?number=%2B14155550181", { cookie: signed.cookie }),
        );
        assert.equal(response.status, 200);
        const profile = await response.json();
        assert.deepEqual(
          profile.calls.map((call) => call.id).sort(),
          ["call_rules_luis", "call_rules_maya"],
        );
        assert.deepEqual(
          profile.callbacks.map((callback) => callback.id).sort(),
          ["cb_rules_luis", "cb_rules_maya", "cb_rules_unassigned"],
        );
        assert.deepEqual(
          profile.faxes.map((fax) => fax.id).sort(),
          ["fax_rules_luis", "fax_rules_maya", "fax_rules_unassigned"],
        );
      }
      assert.equal(
        (await customersGET(nobody("/api/customers?number=%2B14155550181"))).status,
        401,
      );
    });
    assert.equal(app.center.version >= 0, true);
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("finding 9: channels are feature-gated and split texting:send from texting:assign", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const { maya, sam, avery } = await seedRoles();

    await withEnv({ CC_FEATURE_CHAT_EMAIL_CHANNELS: undefined }, async () => {
      for (const signed of [maya, sam, avery]) {
        const get = await channelsGET(api("/api/channels", { cookie: signed.cookie }));
        assert.equal(get.status, 404);
        assert.equal((await get.json()).code, "FEATURE_DISABLED");
        const post = await channelsPOST(
          api("/api/channels", {
            method: "POST",
            cookie: signed.cookie,
            body: { action: "create-thread", channel: "web_chat", subject: "Disabled" },
          }),
        );
        assert.equal(post.status, 404);
        assert.equal((await post.json()).code, "FEATURE_DISABLED");
      }
      assert.equal((await channelsGET(nobody("/api/channels"))).status, 401);
    });

    await withEnv({ CC_FEATURE_CHAT_EMAIL_CHANNELS: "1" }, async () => {
      for (const signed of [maya, sam, avery]) {
        const response = await channelsGET(api("/api/channels", { cookie: signed.cookie }));
        assert.equal(response.status, 200);
        const body = await response.json();
        assert.equal(body.phiEnabled, false);
        assert.match(body.warning, /PHI use disabled/);
      }

      const agentCreate = await channelsPOST(
        api("/api/channels", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "create-thread", channel: "web_chat", subject: "Agent thread" },
        }),
      );
      assert.equal(agentCreate.status, 403);
      assert.equal((await agentCreate.json()).code, "FORBIDDEN");

      const supervisorCreate = await channelsPOST(
        api("/api/channels", {
          method: "POST",
          cookie: sam.cookie,
          body: {
            action: "create-thread",
            channel: "web_chat",
            subject: "Supervisor thread",
            contactLabel: "Website visitor",
          },
        }),
      );
      assert.equal(supervisorCreate.status, 201);
      const thread = (await supervisorCreate.json()).thread;
      assert.equal(thread.phi_enabled, false);

      const adminCreate = await channelsPOST(
        api("/api/channels", {
          method: "POST",
          cookie: avery.cookie,
          body: {
            action: "create-thread",
            channel: "email",
            subject: "Office hours",
            contactAddress: "desk@example.test",
          },
        }),
      );
      assert.equal(adminCreate.status, 201);

      const agentReply = await channelsPOST(
        api("/api/channels", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "reply", threadId: thread.id, body: "Hello, how can we help?" },
        }),
      );
      assert.equal(agentReply.status, 201);

      assert.equal(
        (
          await channelsPOST(
            nobody("/api/channels", {
              method: "POST",
              body: { action: "create-thread", channel: "web_chat", subject: "Nobody" },
            }),
          )
        ).status,
        401,
      );
    });
    assert.equal(app.center.version >= 0, true);
  } finally {
    await closeApp();
    await resetTables();
  }
});

test("finding 9: health and bootstrap are public, machine doors ignore person cookies", async () => {
  await resetTables();
  const app = await openTestApp(baseRecords());
  try {
    const { maya } = await seedRoles();
    for (const handler of [healthGET, rootHealthGET, livenessGET]) {
      const response = await handler();
      assert.equal(response.status, 200);
      assert.equal((await response.json()).ok, true);
    }
    const bootstrap = await bootstrapGET();
    assert.equal(bootstrap.status, 200);
    const bootstrapBody = await bootstrap.json();
    assert.equal(bootstrapBody.ok, true);
    assert.equal(typeof bootstrapBody.needs_first_admin, "boolean");

    await withEnv({ TELNYX_API_KEY: "test-key-not-real", TELNYX_PUBLIC_KEY: undefined }, async () => {
      const unsigned = await voiceWebhookPOST(
        api("/api/telnyx/voice/webhook", {
          method: "POST",
          cookie: maya.cookie,
          body: { data: { id: "evt-rules-unsigned", event_type: "call.initiated", payload: {} } },
        }),
      );
      assert.equal(unsigned.status, 401);
      const body = await unsigned.json();
      assert.equal(body.error, "invalid_signature");
      assert.equal(body.reason, "public_key_missing");
    });
    assert.equal(app.center.version >= 0, true);
  } finally {
    await closeApp();
    await resetTables();
  }
});
