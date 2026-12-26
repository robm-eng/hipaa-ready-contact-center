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
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { GET: callbacksGET, POST: callbacksPOST } = await import(
  "../app/api/callbacks/route.js"
);
const { POST: linesPOST } = await import("../app/api/lines/route.js");

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = new Date(NOW).toISOString();
const SEED = { settings: { mode: "demo", autoRing: false, softphone: false } };

function req(url, { method = "GET", cookie, body } = {}) {
  const headers = { host: "127.0.0.1:3100", "content-type": "application/json" };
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

async function makeUser({ username, role, agentId = null }) {
  const signed = await signedInUser({ username, displayName: username, role, staffId: agentId });
  return { token: signed.cookie, cookie: signed.cookie, id: signed.id };
}

function callback(id, overrides = {}) {
  return {
    id,
    phone: "+14155550181",
    name: "Fictional Caller",
    reason: "Callback requested",
    queue_id: "q_intake",
    skill: "intake",
    source: "staff",
    source_call_id: null,
    status: "pending",
    call_id: null,
    agent_id: null,
    disposition: null,
    last_error: null,
    waiting_since: ISO,
    order_since: ISO,
    next_try_at: null,
    attempts: 0,
    asked_count: 1,
    claimed_at: null,
    offered_agent_id: null,
    offer_expires_at: null,
    skipped_agent_ids: [],
    skipped_until: null,
    created_at: ISO,
    updated_at: ISO,
    started_at: null,
    ended_at: null,
    ...overrides,
  };
}

async function openTestApp(records) {
  return openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => NOW,
    start: false,
  });
}

test("GET /api/callbacks returns only callbacks each person may see, including failed open rows", async () => {
  await resetTables();
  try {
    const records = seedCallRecords(SEED);
    const rows = [
      callback("cb_open_intake", { created_at: new Date(NOW - 1000).toISOString() }),
      callback("cb_offered_maya", {
        queue_id: "q_referral",
        skill: "referral",
        offered_agent_id: "agt_maya",
        phone: "+14155550182",
        name: "Offered Maya",
        created_at: new Date(NOW - 2000).toISOString(),
      }),
      callback("cb_offered_luis", {
        queue_id: "q_referral",
        skill: "referral",
        offered_agent_id: "agt_luis",
        phone: "+14155550183",
        name: "Offered Luis",
        created_at: new Date(NOW - 3000).toISOString(),
      }),
      callback("cb_failed_maya", {
        status: "failed",
        agent_id: "agt_maya",
        phone: "+14155550184",
        name: "Failed Maya",
        created_at: new Date(NOW - 4000).toISOString(),
      }),
      callback("cb_failed_luis", {
        status: "failed",
        agent_id: "agt_luis",
        phone: "+14155550185",
        name: "Failed Luis",
        created_at: new Date(NOW - 5000).toISOString(),
      }),
      callback("cb_closed_maya", {
        status: "completed",
        agent_id: "agt_maya",
        phone: "+14155550186",
        name: "Closed Maya",
        ended_at: new Date(NOW - 6000).toISOString(),
        created_at: new Date(NOW - 6000).toISOString(),
      }),
      callback("cb_closed_luis", {
        status: "cancelled",
        agent_id: "agt_luis",
        phone: "+14155550187",
        name: "Closed Luis",
        ended_at: new Date(NOW - 7000).toISOString(),
        created_at: new Date(NOW - 7000).toISOString(),
      }),
    ];
    for (const row of rows) records[`callback:${row.id}`] = row;
    const app = await openTestApp(records);
    const maya = await makeUser({ username: "routes.maya", role: "agent", agentId: "agt_maya" });
    const supervisor = await makeUser({ username: "routes.sup", role: "supervisor" });
    const adminAccount = await makeUser({ username: "routes.admin", role: "admin" });

    try {
      const adminRes = await callbacksGET(
        req("http://127.0.0.1:3100/api/callbacks", { cookie: adminAccount.cookie }),
      );
      assert.equal(adminRes.status, 200);
      const admin = await adminRes.json();
      assert.deepEqual(
        admin.callbacks.map((row) => row.id).sort(),
        [
          "cb_closed_luis",
          "cb_closed_maya",
          "cb_failed_luis",
          "cb_failed_maya",
          "cb_offered_luis",
          "cb_offered_maya",
          "cb_open_intake",
        ],
      );

      const supRes = await callbacksGET(
        req("http://127.0.0.1:3100/api/callbacks", { cookie: supervisor.cookie }),
      );
      assert.equal(supRes.status, 200);
      assert.equal((await supRes.json()).callbacks.length, 7);

      const mayaRes = await callbacksGET(
        req("http://127.0.0.1:3100/api/callbacks", { cookie: maya.cookie }),
      );
      assert.equal(mayaRes.status, 200);
      const scoped = (await mayaRes.json()).callbacks;
      const byId = new Map(scoped.map((row) => [row.id, row]));
      assert.equal(byId.has("cb_offered_luis"), false);
      assert.equal(byId.has("cb_failed_luis"), false);
      assert.equal(byId.has("cb_closed_luis"), false);
      assert.equal(byId.get("cb_offered_maya").phone, "+14155550182");
      assert.equal(byId.get("cb_failed_maya").phone, "+14155550184");
      assert.equal(byId.get("cb_closed_maya").status, "completed");
      assert.equal(byId.has("cb_open_intake"), true);
      assert.equal(byId.get("cb_open_intake").phone, "[redacted]");
      assert.equal(byId.get("cb_open_intake").name, "Caller");
    } finally {
      await closeApp();
    }
  } finally {
    await resetTables();
  }
});

test("POST /api/callbacks runs Center turns with the viewer's identity and audits each action", async () => {
  await resetTables();
  try {
    const records = seedCallRecords(SEED);
    records["callback:cb_luis_offer"] = callback("cb_luis_offer", {
      queue_id: "q_referral",
      skill: "referral",
      offered_agent_id: "agt_luis",
    });
    const failed = callback("cb_failed_route", {
      status: "failed",
      attempts: 3,
      asked_count: 2,
      order_since: null,
      ended_at: ISO,
      phone: "+14155550188",
      name: "Failed Route",
    });
    records[`callback:${failed.id}`] = failed;
    const app = await openTestApp(records);
    const maya = await makeUser({ username: "routes.work.maya", role: "agent", agentId: "agt_maya" });
    // A supervisor retry acts as a staff member on the callback's line.
    const supervisor = await makeUser({
      username: "routes.work.sup",
      role: "supervisor",
      agentId: "agt_priya",
    });

    try {
      const startVersion = app.version;
      const badPhone = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "create", phone: "555-0100", lineId: "q_intake" },
        }),
      );
      assert.equal(badPhone.status, 400);
      assert.match((await badPhone.json()).error, /phone number/i);

      const badLine = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "create", phone: "+14155550101", lineId: "q_missing" },
        }),
      );
      assert.equal(badLine.status, 400);

      const createdRes = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: {
            action: "create",
            phone: "+14155550101",
            name: "Route Callback",
            reason: "Asked for a call",
            lineId: "q_intake",
          },
        }),
      );
      assert.equal(createdRes.status, 200);
      const created = await createdRes.json();
      assert.equal(created.version, startVersion + 1);
      const row = created.snapshot.callbacks.find((item) => item.phone === "+14155550101");
      assert.ok(row);
      assert.equal(row.status, "pending");
      assert.equal(row.name, "Route Callback");

      const tampered = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "claim", callbackId: row.id, agentId: "agt_luis" },
        }),
      );
      assert.equal(tampered.status, 200);
      const claimed = await tampered.json();
      assert.equal(claimed.version, created.version + 1);
      const claimedRow = claimed.snapshot.callbacks.find((item) => item.id === row.id);
      assert.equal(claimedRow.status, "calling");
      assert.equal(claimedRow.agent_id, "agt_maya");
      assert.equal(
        claimed.snapshot.calls.some(
          (call) => call.callback_id === row.id && call.agent_id === "agt_maya",
        ),
        true,
      );
      const auditRows = await listAudit({ limit: 20 });
      assert.ok(
        auditRows.some(
          (entry) => entry.action === "callback.claim" && entry.user_id === maya.id,
        ),
      );
      assert.ok(
        auditRows.some(
          (entry) => entry.action === "callback.create" && entry.user_id === maya.id,
        ),
      );

      const refusedOwnership = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "decline", callbackId: "cb_luis_offer", agentId: "agt_luis" },
        }),
      );
      assert.equal(refusedOwnership.status, 403);
      assert.equal((await refusedOwnership.json()).code, "FORBIDDEN");

      const missing = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "claim", callbackId: "cb_nope", agentId: "agt_maya" },
        }),
      );
      assert.equal(missing.status, 404);
      const noId = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "claim" },
        }),
      );
      assert.equal(noId.status, 400);
      const unknownAction = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "bogus" },
        }),
      );
      assert.equal(unknownAction.status, 400);

      const retryRes = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: supervisor.cookie,
          body: { action: "retry", callbackId: failed.id, agentId: "agt_priya" },
        }),
      );
      assert.equal(retryRes.status, 200);
      const retried = await retryRes.json();
      assert.equal(retried.version, claimed.version + 1, "retry is one Center turn");
      const retriedRow = retried.snapshot.callbacks.find((item) => item.id === failed.id);
      assert.equal(retriedRow.status, "calling");
      assert.equal(retriedRow.agent_id, "agt_priya");
      assert.equal(retriedRow.attempts, 1);
      assert.equal(
        retried.snapshot.calls.some(
          (call) => call.callback_id === failed.id && call.agent_id === "agt_priya",
        ),
        true,
      );

      const closeRes = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "close", callbackId: row.id, reason: "cancelled" },
        }),
      );
      assert.equal(closeRes.status, 409, "a calling callback is not closed directly");
      assert.equal((await closeRes.json()).code, "CENTER_REFUSED");

      const pendingClose = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "close", callbackId: "cb_luis_offer", reason: "closed" },
        }),
      );
      assert.equal(pendingClose.status, 403);
    } finally {
      await closeApp();
    }
  } finally {
    await resetTables();
  }
});

test("POST /api/callbacks closes and reopens callbacks for allowed roles", async () => {
  await resetTables();
  try {
    const records = seedCallRecords(SEED);
    records["callback:cb_close_me"] = callback("cb_close_me", {
      queue_id: "q_intake",
      phone: "+14155550190",
    });
    records["callback:cb_reopen_me"] = callback("cb_reopen_me", {
      status: "failed",
      attempts: 3,
      order_since: null,
      ended_at: ISO,
      phone: "+14155550191",
      queue_id: "q_intake",
    });
    const app = await openTestApp(records);
    const maya = await makeUser({ username: "routes.close.maya", role: "agent", agentId: "agt_maya" });

    try {
      const closedRes = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "close", callbackId: "cb_close_me", reason: "cancelled" },
        }),
      );
      assert.equal(closedRes.status, 200);
      const closed = await closedRes.json();
      assert.equal(closed.snapshot.callbacks.some((item) => item.id === "cb_close_me"), false);
      assert.equal(app.callbackRecord("cb_close_me").status, "cancelled");

      const reopenedRes = await callbacksPOST(
        req("http://127.0.0.1:3100/api/callbacks", {
          method: "POST",
          cookie: maya.cookie,
          body: { action: "reopen", callbackId: "cb_reopen_me" },
        }),
      );
      assert.equal(reopenedRes.status, 200);
      const reopened = await reopenedRes.json();
      const row = reopened.snapshot.callbacks.find((item) => item.id === "cb_reopen_me");
      assert.equal(row.status, "pending");
      assert.equal(row.attempts, 0);
      assert.equal(row.order_since, ISO);
    } finally {
      await closeApp();
    }
  } finally {
    await resetTables();
  }
});

test("POST /api/lines requires lines:manage and saves line settings through Center", async () => {
  await resetTables();
  try {
    const records = seedCallRecords(SEED);
    const app = await openTestApp(records);
    const maya = await makeUser({ username: "routes.lines.maya", role: "agent", agentId: "agt_maya" });
    const supervisor = await makeUser({ username: "routes.lines.sup", role: "supervisor" });

    try {
      const denied = await linesPOST(
        req("http://127.0.0.1:3100/api/lines", {
          method: "POST",
          cookie: maya.cookie,
          body: {
            lineId: "q_intake",
            settings: { after_hours_message: "Closed" },
          },
        }),
      );
      assert.equal(denied.status, 403);
      assert.equal((await denied.json()).code, "FORBIDDEN");

      const missing = await linesPOST(
        req("http://127.0.0.1:3100/api/lines", {
          method: "POST",
          cookie: supervisor.cookie,
          body: { settings: {} },
        }),
      );
      assert.equal(missing.status, 400);

      const unknown = await linesPOST(
        req("http://127.0.0.1:3100/api/lines", {
          method: "POST",
          cookie: supervisor.cookie,
          body: { lineId: "q_missing", settings: {} },
        }),
      );
      assert.equal(unknown.status, 404);

      const startVersion = app.version;
      const savedRes = await linesPOST(
        req("http://127.0.0.1:3100/api/lines", {
          method: "POST",
          cookie: supervisor.cookie,
          body: {
            lineId: "q_intake",
            settings: {
              business_hours: {
                days: [1, 2, 3, 4, 5],
                open: "08:00",
                close: "18:00",
                timezone: "UTC",
              },
              after_hours_message: "Our office is closed.",
              max_wait_seconds: 300,
              max_waiting: 5,
              overflow_queue_id: "q_referral",
              ignored: "not saved",
            },
          },
        }),
      );
      assert.equal(savedRes.status, 200);
      const saved = await savedRes.json();
      assert.equal(saved.version, startVersion + 1);
      const intake = saved.snapshot.queues.find((line) => line.id === "q_intake");
      assert.deepEqual(intake.business_hours, {
        days: [1, 2, 3, 4, 5],
        open: "08:00",
        close: "18:00",
        timezone: "UTC",
      });
      assert.equal(intake.after_hours_message, "Our office is closed.");
      assert.equal(intake.max_wait_seconds, 300);
      assert.equal(intake.max_waiting, 5);
      assert.equal(intake.overflow_queue_id, "q_referral");
      assert.equal(intake.ignored, undefined);
      const referral = saved.snapshot.queues.find((line) => line.id === "q_referral");
      assert.equal(referral.after_hours_message, null);
      assert.equal(app.center.read()["queue:q_intake"].max_waiting, 5);
      const auditRows = await listAudit({ limit: 20 });
      assert.ok(
        auditRows.some(
          (entry) => entry.action === "lines.save_settings" && entry.resource === "q_intake",
        ),
      );
    } finally {
      await closeApp();
    }
  } finally {
    await resetTables();
  }
});
