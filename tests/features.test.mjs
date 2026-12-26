import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { listAudit } from "../lib/auth.mjs";
import { signedInUser } from "./helpers/person.mjs";
import { sql } from "../lib/db.mjs";
import {
  ensureRuntime,
  getEngine,
  getPublicState,
  mutate,
  resetRuntimeForTests,
  runRetention,
} from "./helpers/center-harness.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import { withLines } from "../lib/center/lines.mjs";
import * as lineRules from "../lib/lines.mjs";
import { createThread, insertMessage } from "../lib/message-engine.mjs";
import { getOnboardingState } from "../lib/onboarding.mjs";
import { GET as recordingsGET } from "../app/api/recordings/route.js";
import {
  GET as playbackGET,
  POST as playbackPOST,
} from "../app/api/recordings/[id]/playback/route.js";
import {
  GET as aiGET,
  POST as aiPOST,
} from "../app/api/ai/assistants/route.js";
import {
  GET as messagingGET,
  POST as messagingPOST,
} from "../app/api/messaging/threads/route.js";
import {
  GET as channelsGET,
  POST as channelsPOST,
} from "../app/api/channels/route.js";
import { GET as customersGET } from "../app/api/customers/route.js";
import { GET as brandingGET, POST as brandingPOST } from "../app/api/branding/route.js";
import {
  GET as onboardingGET,
  POST as onboardingPOST,
} from "../app/api/onboarding/route.js";

const FEATURE_ENV = [
  "CC_FEATURE_RECORDING",
  "CC_FEATURE_AI_ASSISTANTS",
  "CC_FEATURE_UNIFIED_MESSAGING",
  "CC_FEATURE_CHAT_EMAIL_CHANNELS",
  "CC_FEATURE_CUSTOMER_PROFILE",
  "CC_FEATURE_ONBOARDING",
];

function req(url, { method = "GET", token, body } = {}) {
  const headers = { host: "127.0.0.1:3100", "content-type": "application/json" };
  if (token) headers.cookie = token;
  return new Request(url, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function withEnv(values, fn) {
  const previous = {};
  for (const key of Object.keys(values)) {
    previous[key] = process.env[key];
    if (values[key] === undefined) delete process.env[key];
    else process.env[key] = values[key];
  }
  const restore = () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  };
  try {
    const result = fn();
    if (result && typeof result.finally === "function") return result.finally(restore);
    restore();
    return result;
  } catch (error) {
    restore();
    throw error;
  }
}

function clearFeatures() {
  for (const key of FEATURE_ENV) delete process.env[key];
}

async function fresh() {
  clearFeatures();
  await resetRuntimeForTests();
  for (const table of [
    "recordings",
    "ai_sessions",
    "ai_assistants",
    "ivr_flow_versions",
    "ivr_flows",
    "channel_messages",
    "channel_threads",
    "onboarding_steps",
    "branding_settings",
    "number_routes",
    "audit_log",
    "auth_sessions",
    "login_attempts",
    "users",
    "messages",
    "message_threads",
  ]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
}

async function makeUser({ username, role, agentId = null }) {
  const signed = await signedInUser({ username, role, staffId: agentId, displayName: username });
  return { user: signed.user ?? signed.person, id: signed.id, token: signed.cookie, cookie: signed.cookie };
}

async function bridgeCall({
  callerNumber = "+14155550181",
  callControlId = "cc-feature-1",
  target = "agt_maya",
} = {}) {
  const queued = await mutate((engine) =>
    engine.enqueueInbound({
      queue_id: "q_intake",
      caller_label: "Jordan Alvarez",
      caller_number: callerNumber,
      call_control_id: callControlId,
    }),
  );
  const callId = queued.call.id;
  await mutate((engine) => engine.answerQueued(target, callId));
  await mutate((engine) => engine.attachControlId(callId, "agent", `agent-${callControlId}`));
  await mutate((engine) => engine.onAgentAnswered(callId, `agent-${callControlId}`));
  await mutate((engine) => engine.onBridged(callId));
  return callId;
}

test("Phase 3 features are off by default behind server-side flags", async () => {
  await fresh();
  const admin = await makeUser({ username: "phase3.admin", role: "admin" });
  const cases = [
    [aiGET, req("http://127.0.0.1:3100/api/ai/assistants", { token: admin.token })],
    [messagingGET, req("http://127.0.0.1:3100/api/messaging/threads", { token: admin.token })],
    [channelsGET, req("http://127.0.0.1:3100/api/channels", { token: admin.token })],
    [customersGET, req("http://127.0.0.1:3100/api/customers?number=%2B14155550181", { token: admin.token })],
    [onboardingGET, req("http://127.0.0.1:3100/api/onboarding", { token: admin.token })],
  ];
  for (const [handler, request] of cases) {
    const response = await handler(request);
    assert.equal(response.status, 404);
    const body = await response.json();
    assert.equal(body.code, "FEATURE_DISABLED");
  }
  const state = await getOnboardingState({ env: { ...process.env } }).catch((error) => error);
  assert.equal(state.status, 404);
  assert.equal(state.code, "FEATURE_DISABLED");
});

test("recording: storage-backed routes list by role and refuse writes to playback", async () => {
  await fresh();
  try {
    await withEnv({ CC_FEATURE_RECORDING: "1" }, async () => {
      const admin = await makeUser({ username: "rec.admin", role: "admin" });
      const agent = await makeUser({ username: "rec.agent", role: "agent", agentId: "agt_maya" });
      const agentList = await recordingsGET(
        req("http://127.0.0.1:3100/api/recordings", { token: agent.token }),
      );
      assert.equal(agentList.status, 403);
      const adminList = await recordingsGET(
        req("http://127.0.0.1:3100/api/recordings", { token: admin.token }),
      );
      assert.equal(adminList.status, 200);
      assert.deepEqual((await adminList.json()).recordings, []);
      const playbackPost = await playbackPOST();
      assert.equal(playbackPost.status, 405);
      assert.equal((await playbackPost.json()).error, "Method not allowed");
      const routes = await import("../app/api/recordings/route.js");
      assert.equal(typeof routes.POST, "undefined");
    });
  } finally {
    await fresh();
  }
});

test("AI assistants: Telnyx-only engine, PHI guard, handoff context and permissions", async () => {
  await fresh();
  try {
    await withEnv({ CC_FEATURE_AI_ASSISTANTS: "1" }, async () => {
      const admin = await makeUser({ username: "ai.admin", role: "admin" });
      const agent = await makeUser({ username: "ai.agent", role: "agent", agentId: "agt_maya" });

      const agentCreate = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: agent.token,
          body: { action: "create", name: "Agent Assistant" },
        }),
      );
      assert.equal(agentCreate.status, 403);

      const thirdParty = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: admin.token,
          body: { action: "create", name: "Outside", engine: "openai" },
        }),
      );
      assert.equal(thirdParty.status, 400);
      assert.equal((await thirdParty.json()).code, "AI_ENGINE_NOT_ELIGIBLE");

      const phi = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: admin.token,
          body: { action: "create", name: "Scheduler", instructions: "Call +1 415 555 0181 back" },
        }),
      );
      assert.equal(phi.status, 400);
      assert.equal((await phi.json()).code, "PHI_REJECTED");

      const created = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: admin.token,
          body: {
            action: "create",
            name: "Intake helper",
            greeting: "Hello, I can help route your call.",
            instructions: "Ask which team the caller needs.",
            tags: ["intake"],
          },
        }),
      );
      assert.equal(created.status, 201);
      const assistant = (await created.json()).assistant;
      assert.equal(assistant.engine, "telnyx");
      assert.equal(assistant.data_retention, false);
      assert.equal(assistant.status, "draft");

      const draftStart = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: admin.token,
          body: { action: "start-session", assistantId: assistant.id },
        }),
      );
      assert.equal(draftStart.status, 409);
      assert.equal((await draftStart.json()).code, "ASSISTANT_NOT_ACTIVE");

      const activated = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: admin.token,
          body: { action: "update", id: assistant.id, status: "active" },
        }),
      );
      assert.equal(activated.status, 200);
      assert.equal((await activated.json()).assistant.status, "active");

      await ensureRuntime();
      const callId = await bridgeCall({ callControlId: "cc-ai-1" });
      const started = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: admin.token,
          body: { action: "start-session", assistantId: assistant.id, callId, context: { intent: "billing" } },
        }),
      );
      assert.equal(started.status, 201);
      const session = (await started.json()).session;
      assert.equal(session.status, "active");
      assert.equal(session.engine, "telnyx");

      const contextUpdate = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: agent.token,
          body: { action: "update-context", sessionId: session.id, context: { step: 2 } },
        }),
      );
      assert.equal(contextUpdate.status, 200);
      assert.deepEqual((await contextUpdate.json()).session.context, { intent: "billing", step: 2 });

      const phiContext = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: agent.token,
          body: { action: "update-context", sessionId: session.id, context: { note: "SSN 123-45-6789" } },
        }),
      );
      assert.equal(phiContext.status, 400);
      assert.equal((await phiContext.json()).code, "PHI_REJECTED");

      const badQueue = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: agent.token,
          body: { action: "request-handoff", sessionId: session.id, queueId: "q_missing" },
        }),
      );
      assert.equal(badQueue.status, 404);

      const handoff = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: agent.token,
          body: {
            action: "request-handoff",
            sessionId: session.id,
            queueId: "q_intake",
            summary: "Caller needs billing help",
            context: { language: "en" },
          },
        }),
      );
      assert.equal(handoff.status, 200);
      const handoffBody = await handoff.json();
      assert.equal(handoffBody.session.status, "handoff_requested");
      assert.equal(handoffBody.session.handoff_queue_id, "q_intake");
      assert.equal(handoffBody.session.context.language, "en");
      assert.ok(Array.isArray(handoffBody.commands));

      const completed = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: agent.token,
          body: { action: "complete-handoff", sessionId: session.id, agentId: "agt_maya" },
        }),
      );
      assert.equal(completed.status, 200);
      assert.equal((await completed.json()).session.status, "handed_off");

      const listed = await aiGET(
        req(`http://127.0.0.1:3100/api/ai/assistants?sessionId=${session.id}`, { token: agent.token }),
      );
      assert.equal(listed.status, 200);
      const listBody = await listed.json();
      assert.equal(listBody.assistants.length, 1);
      assert.equal(listBody.session.status, "handed_off");

      const ended = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: agent.token,
          body: { action: "end-session", sessionId: session.id },
        }),
      );
      assert.equal((await ended.json()).session.status, "ended");
      const afterEnd = await aiPOST(
        req("http://127.0.0.1:3100/api/ai/assistants", {
          method: "POST",
          token: agent.token,
          body: { action: "update-context", sessionId: session.id, context: { late: true } },
        }),
      );
      assert.equal(afterEnd.status, 409);
      const audit = await listAudit();
      assert.ok(audit.some((entry) => entry.action === "ai.handoff_requested"));
      assert.ok(audit.some((entry) => entry.action === "ai.handed_off"));
    });
  } finally {
    await fresh();
  }
});


test("unified messaging reuses SMS senders, tracks unread and enforces patient templates", async () => {
  await fresh();
  try {
    await withEnv({ CC_FEATURE_UNIFIED_MESSAGING: "1" }, async () => {
      const admin = await makeUser({ username: "msg.admin", role: "admin" });
      const supervisor = await makeUser({ username: "msg.sup", role: "supervisor" });
      const agent = await makeUser({ username: "msg.agent", role: "agent", agentId: "agt_maya" });
      const thread = await createThread({
        kind: "clinician",
        title: "Dana Reyes · Jordan Alvarez",
        clinicianId: "clin_dana",
        contactNumber: "+14155550222",
        fromNumber: "+14155550191",
      });
      await insertMessage({
        threadId: thread.id,
        direction: "inbound",
        body: "Can you confirm tomorrow?",
        status: "received",
        category: "clinician",
      });

      const listed = await messagingGET(
        req("http://127.0.0.1:3100/api/messaging/threads?unread=1", { token: agent.token }),
      );
      assert.equal(listed.status, 200);
      const listBody = await listed.json();
      assert.equal(listBody.threads.length, 1);
      assert.equal(listBody.threads[0].unread_count, 1);
      assert.ok(listBody.summary.unread_messages >= 1);

      const agentAssign = await messagingPOST(
        req("http://127.0.0.1:3100/api/messaging/threads", {
          method: "POST",
          token: agent.token,
          body: { action: "assign", threadId: thread.id, assignedTo: agent.user.id },
        }),
      );
      assert.equal(agentAssign.status, 403);

      const assigned = await messagingPOST(
        req("http://127.0.0.1:3100/api/messaging/threads", {
          method: "POST",
          token: supervisor.token,
          body: { action: "assign", threadId: thread.id, assignedTo: agent.user.id },
        }),
      );
      assert.equal(assigned.status, 200);
      assert.equal((await assigned.json()).thread.assigned_to, agent.user.id);

      const badAssign = await messagingPOST(
        req("http://127.0.0.1:3100/api/messaging/threads", {
          method: "POST",
          token: supervisor.token,
          body: { action: "assign", threadId: thread.id, assignedTo: "nobody" },
        }),
      );
      assert.equal(badAssign.status, 404);

      const priority = await messagingPOST(
        req("http://127.0.0.1:3100/api/messaging/threads", {
          method: "POST",
          token: supervisor.token,
          body: { action: "priority", threadId: thread.id, priority: 2 },
        }),
      );
      assert.equal((await priority.json()).thread.priority, 2);
      const badPriority = await messagingPOST(
        req("http://127.0.0.1:3100/api/messaging/threads", {
          method: "POST",
          token: supervisor.token,
          body: { action: "priority", threadId: thread.id, priority: 9 },
        }),
      );
      assert.equal(badPriority.status, 400);

      const read = await messagingPOST(
        req("http://127.0.0.1:3100/api/messaging/threads", {
          method: "POST",
          token: agent.token,
          body: { action: "mark-read", threadId: thread.id },
        }),
      );
      assert.equal((await read.json()).thread.unread_count, 0);

      const replied = await messagingPOST(
        req("http://127.0.0.1:3100/api/messaging/threads", {
          method: "POST",
          token: agent.token,
          body: { action: "reply", threadId: thread.id, body: "Yes, see you tomorrow." },
        }),
      );
      assert.equal(replied.status, 200);
      const replyBody = await replied.json();
      assert.equal(replyBody.ok, true);
      assert.equal(replyBody.simulated, true);
      assert.equal(replyBody.unifiedThreadId, thread.id);
      const threadView = await messagingGET(
        req(`http://127.0.0.1:3100/api/messaging/threads?threadId=${thread.id}`, { token: agent.token }),
      );
      const messages = (await threadView.json()).thread.messages;
      assert.ok(messages.some((message) => message.direction === "outbound" && message.body === "Yes, see you tomorrow."));

      const patientThread = await createThread({
        kind: "patient",
        title: "Patient · Jordan Alvarez",
        contactNumber: "+14155550181",
      });
      const customPatient = await messagingPOST(
        req("http://127.0.0.1:3100/api/messaging/threads", {
          method: "POST",
          token: agent.token,
          body: { action: "reply", threadId: patientThread.id, body: "Your lab results are ready" },
        }),
      );
      assert.equal(customPatient.status, 400);
      assert.equal((await customPatient.json()).code, "PATIENT_TEMPLATE_REQUIRED");

      const adminView = await messagingGET(
        req("http://127.0.0.1:3100/api/messaging/threads", { token: admin.token }),
      );
      assert.equal(adminView.status, 200);
    });
  } finally {
    await fresh();
  }
});

test("web chat and email channels keep PHI disabled and never transmit outbound email", async () => {
  await fresh();
  try {
    await withEnv({ CC_FEATURE_CHAT_EMAIL_CHANNELS: "1" }, async () => {
      const admin = await makeUser({ username: "ch.admin", role: "admin" });
      const agent = await makeUser({ username: "ch.agent", role: "agent", agentId: "agt_maya" });

      const phiThread = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: admin.token,
          body: { action: "create-thread", channel: "web_chat", subject: "Test", phiEnabled: true },
        }),
      );
      assert.equal(phiThread.status, 400);
      assert.equal((await phiThread.json()).code, "PHI_CHANNELS_DISABLED");

      const phiSubject = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: admin.token,
          body: { action: "create-thread", channel: "web_chat", subject: "Call 415-555-0181" },
        }),
      );
      assert.equal(phiSubject.status, 400);
      assert.equal((await phiSubject.json()).code, "PHI_REJECTED");

      const badEmail = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: admin.token,
          body: { action: "create-thread", channel: "email", contactAddress: "not-an-email" },
        }),
      );
      assert.equal(badEmail.status, 400);

      const agentCreate = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: agent.token,
          body: { action: "create-thread", channel: "web_chat" },
        }),
      );
      assert.equal(agentCreate.status, 403);

      const chat = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: admin.token,
          body: { action: "create-thread", channel: "web_chat", subject: "General question", contactLabel: "Website visitor" },
        }),
      );
      assert.equal(chat.status, 201);
      const chatThread = (await chat.json()).thread;
      assert.equal(chatThread.phi_enabled, false);

      const email = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: admin.token,
          body: { action: "create-thread", channel: "email", subject: "Office hours", contactAddress: "desk@example.test" },
        }),
      );
      assert.equal(email.status, 201);
      const emailThread = (await email.json()).thread;

      const listed = await channelsGET(req("http://127.0.0.1:3100/api/channels", { token: agent.token }));
      assert.equal(listed.status, 200);
      const listBody = await listed.json();
      assert.equal(listBody.phiEnabled, false);
      assert.match(listBody.warning, /PHI use disabled/);

      const chatReply = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: agent.token,
          body: { action: "reply", threadId: chatThread.id, body: "Hello, how can we help?" },
        }),
      );
      assert.equal(chatReply.status, 201);
      const chatReplyBody = await chatReply.json();
      assert.equal(chatReplyBody.message.status, "delivered_in_app");
      assert.equal(chatReplyBody.delivery.transmitted, false);

      const phiReply = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: agent.token,
          body: { action: "reply", threadId: chatThread.id, body: "MRN: AB-12345" },
        }),
      );
      assert.equal(phiReply.status, 400);
      assert.equal((await phiReply.json()).code, "PHI_REJECTED");

      const emailReply = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: agent.token,
          body: { action: "reply", threadId: emailThread.id, body: "Our office is open weekdays." },
        }),
      );
      assert.equal(emailReply.status, 201);
      const emailReplyBody = await emailReply.json();
      assert.equal(emailReplyBody.message.status, "draft_not_sent");
      assert.equal(emailReplyBody.delivery.transmitted, false);
      assert.match(emailReplyBody.delivery.reason, /written Telnyx confirmation/);

      const inbound = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: agent.token,
          body: { action: "receive", threadId: chatThread.id, body: "Thanks!" },
        }),
      );
      assert.equal(inbound.status, 201);
      assert.equal((await inbound.json()).message.status, "received");

      const detail = await channelsGET(
        req(`http://127.0.0.1:3100/api/channels?threadId=${chatThread.id}`, { token: agent.token }),
      );
      assert.equal(detail.status, 200);
      assert.equal((await detail.json()).thread.messages.length, 2);

      const closed = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: admin.token,
          body: { action: "close-thread", threadId: chatThread.id },
        }),
      );
      assert.equal((await closed.json()).thread.status, "closed");
      const afterClose = await channelsPOST(
        req("http://127.0.0.1:3100/api/channels", {
          method: "POST",
          token: agent.token,
          body: { action: "reply", threadId: chatThread.id, body: "One more thing" },
        }),
      );
      assert.equal(afterClose.status, 409);
      assert.equal((await afterClose.json()).code, "THREAD_CLOSED");
    });
  } finally {
    await fresh();
  }
});

test("customer profile aggregates calls, callbacks and threads with role guard", async () => {
  await fresh();
  try {
    await withEnv({ CC_FEATURE_CUSTOMER_PROFILE: "1" }, async () => {
      const agent = await makeUser({ username: "cust.agent", role: "agent", agentId: "agt_maya" });
      const admin = await makeUser({ username: "cust.admin", role: "admin" });
      await ensureRuntime();
      const callId = await bridgeCall({
        callControlId: "cc-cust-1",
        target: "agt_maya",
      });
      await mutate((engine) => engine.hangup(callId));
      await mutate((engine) => engine.dispose(callId, "Resolved", "Called back with answers"));
      await mutate((engine) =>
        withLines(engine, lineRules.requestCallback, {
          phone: "+14155550181",
          name: "Jordan Alvarez",
          reason: "Follow-up question",
          lineId: "q_intake",
          source: "staff",
          now: Date.now(),
        }),
      );
      const thread = await createThread({
        kind: "clinician",
        title: "Dana Reyes · Jordan Alvarez",
        clinicianId: "clin_dana",
        contactNumber: "+14155550181",
      });
      await sql("update message_threads set assigned_to = $1 where id = $2", [agent.id, thread.id]);
      await insertMessage({
        threadId: thread.id,
        direction: "inbound",
        body: "Quick question",
        status: "received",
        category: "clinician",
      });

      const byNumber = await customersGET(
        req("http://127.0.0.1:3100/api/customers?number=%2B14155550181", { token: agent.token }),
      );
      assert.equal(byNumber.status, 200);
      const profile = await byNumber.json();
      assert.equal(profile.identifier.number, "+14155550181");
      assert.ok(profile.summary.calls >= 1);
      assert.equal(profile.summary.callbacks, 0, "unassigned callbacks are not an agent's own");
      assert.ok(profile.summary.threads >= 1);
      assert.ok(profile.calls.some((call) => call.id === callId && call.disposition === "Resolved"));
      assert.equal(profile.callbacks.some((callback) => callback.name === "Jordan Alvarez"), false);
      assert.ok(profile.messageThreads.some((item) => item.id === thread.id));
      assert.ok(profile.timeline.length >= 2);
      for (let index = 1; index < profile.timeline.length; index += 1) {
        assert.ok(Date.parse(profile.timeline[index - 1].at) >= Date.parse(profile.timeline[index].at));
      }

      const adminRes = await customersGET(
        req("http://127.0.0.1:3100/api/customers?number=%2B14155550181", { token: admin.token }),
      );
      assert.equal(adminRes.status, 200);
      const adminProfile = await adminRes.json();
      assert.ok(adminProfile.summary.callbacks >= 1);
      assert.ok(adminProfile.callbacks.some((callback) => callback.name === "Jordan Alvarez"));
      assert.ok(adminProfile.summary.threads >= 1);
      assert.ok(adminProfile.timeline.length >= 3);

      const byLabel = await customersGET(
        req("http://127.0.0.1:3100/api/customers?label=jordan", { token: agent.token }),
      );
      assert.equal(byLabel.status, 200);
      assert.ok((await byLabel.json()).summary.calls >= 1);

      const missingIdentifier = await customersGET(
        req("http://127.0.0.1:3100/api/customers", { token: agent.token }),
      );
      assert.equal(missingIdentifier.status, 400);
      const anonymous = await customersGET(
        new Request("https://app.example.test/api/customers?number=%2B14155550181", {
          headers: { host: "app.example.test" },
        }),
      );
      assert.equal(anonymous.status, 401);
      const audit = await listAudit();
      assert.ok(audit.some((entry) => entry.action === "customer.profile_viewed"));
    });
  } finally {
    await fresh();
  }
});

test("onboarding guide reports config checks and progress without leaking secrets", async () => {
  await fresh();
  try {
    const secrets = {
      CC_OPERATOR_PASSWORD: "operator-secret-value-987",
      TELNYX_API_KEY: "telnyx-secret-key-value-123",
      TELNYX_PUBLIC_KEY: "public-key-secret-value-456",
      CC_SESSION_SECRET: "session-secret-value-789",
    };
    await withEnv({ CC_FEATURE_ONBOARDING: "1", ...secrets }, async () => {
      const admin = await makeUser({ username: "onb.admin", role: "admin" });
      const agent = await makeUser({ username: "onb.agent", role: "agent", agentId: "agt_maya" });
      const response = await onboardingGET(
        req("http://127.0.0.1:3100/api/onboarding", { token: agent.token }),
      );
      assert.equal(response.status, 200);
      const text = await response.text();
      for (const secret of Object.values(secrets)) {
        assert.equal(text.includes(secret), false, "onboarding output must never include secret values");
      }
      const body = JSON.parse(text);
      assert.ok(body.checks.some((check) => check.id === "operator_password" && check.status === "pass"));
      assert.ok(body.checks.some((check) => check.id === "telnyx_api_key" && check.status === "pass"));
      assert.ok(body.checks.some((check) => check.id === "webhook_signature" && check.status === "pass"));
      assert.ok(body.checks.some((check) => check.id === "session_secret" && check.status === "pass"));
      assert.equal(body.features.find((feature) => feature.name === "onboarding").enabled, true);
      assert.equal(body.features.find((feature) => feature.name === "recording").enabled, false);
      assert.equal(body.steps.length, 9);
      assert.ok(body.boundaries.some((line) => /never call this app hipaa-compliant/i.test(line)));
      assert.ok(body.guide.length >= 5);

      const agentComplete = await onboardingPOST(
        req("http://127.0.0.1:3100/api/onboarding", {
          method: "POST",
          token: agent.token,
          body: { action: "complete-step", stepId: "configure_public_key" },
        }),
      );
      assert.equal(agentComplete.status, 403);

      const completed = await onboardingPOST(
        req("http://127.0.0.1:3100/api/onboarding", {
          method: "POST",
          token: admin.token,
          body: { action: "complete-step", stepId: "configure_public_key" },
        }),
      );
      assert.equal(completed.status, 200);
      assert.equal((await completed.json()).step.completed, true);

      const state = await getOnboardingState({ env: process.env });
      assert.equal(state.steps.find((step) => step.id === "configure_public_key").completed, true);
      assert.equal(state.summary.stepsCompleted, 1);

      const unknown = await onboardingPOST(
        req("http://127.0.0.1:3100/api/onboarding", {
          method: "POST",
          token: admin.token,
          body: { action: "complete-step", stepId: "not_a_step" },
        }),
      );
      assert.equal(unknown.status, 404);

      const reopened = await onboardingPOST(
        req("http://127.0.0.1:3100/api/onboarding", {
          method: "POST",
          token: admin.token,
          body: { action: "reopen-step", stepId: "configure_public_key" },
        }),
      );
      assert.equal((await reopened.json()).step.completed, false);
      const audit = await listAudit();
      assert.ok(audit.some((entry) => entry.action === "onboarding.step_completed"));
    });
  } finally {
    await fresh();
  }
});

test("branding is configurable for the IVR greeting without PHI and requires settings permission", async () => {
  await fresh();
  try {
    const admin = await makeUser({ username: "brand.admin", role: "admin" });
    const agent = await makeUser({ username: "brand.agent", role: "agent", agentId: "agt_maya" });
    await ensureRuntime();

    const initial = await brandingGET(
      req("http://127.0.0.1:3100/api/branding", { token: agent.token }),
    );
    assert.equal(initial.status, 200);
    const initialBody = await initial.json();
    assert.equal(initialBody.branding.organization_name, "Contact Center");
    assert.equal(
      initialBody.preview.greeting,
      "Thank you for calling Contact Center.",
    );
    const initialCall = await mutate((engine) =>
      engine.startInboundIvr({
        caller_number: "+14155550181",
        destination_number: "+12028675300",
      }),
    );
    assert.match(initialCall.call.ivr_prompt, /^<speak>Thank you for calling Contact Center\./);

    const agentDenied = await brandingPOST(
      req("http://127.0.0.1:3100/api/branding", {
        method: "POST",
        token: agent.token,
        body: { organizationName: "Northstar Home Health" },
      }),
    );
    assert.equal(agentDenied.status, 403);

    const phiDenied = await brandingPOST(
      req("http://127.0.0.1:3100/api/branding", {
        method: "POST",
        token: admin.token,
        body: { organizationName: "Northstar", greeting: "Call +1 415 555 0181" },
      }),
    );
    assert.equal(phiDenied.status, 400);
    assert.equal((await phiDenied.json()).code, "PHI_REJECTED");

    const emptyName = await brandingPOST(
      req("http://127.0.0.1:3100/api/branding", {
        method: "POST",
        token: admin.token,
        body: { organizationName: "   " },
      }),
    );
    assert.equal(emptyName.status, 400);

    const updated = await brandingPOST(
      req("http://127.0.0.1:3100/api/branding", {
        method: "POST",
        token: admin.token,
        body: { organizationName: "Northstar Home Health", greeting: "" },
      }),
    );
    assert.equal(updated.status, 200);
    const updatedBody = await updated.json();
    assert.equal(updatedBody.branding.organization_name, "Northstar Home Health");
    assert.equal(updatedBody.branding.greeting, null);
    assert.equal(
      updatedBody.preview.greeting,
      "Thank you for calling Northstar Home Health.",
    );
    assert.match(
      updatedBody.preview.hold_message,
      /^Thank you for calling Northstar Home Health\. Please hold/,
    );

    const callAfterBranding = await mutate((engine) =>
      engine.startInboundIvr({
        caller_number: "+14155550181",
        destination_number: "+12028675300",
      }),
    );
    assert.match(
      callAfterBranding.call.ivr_prompt,
      /^<speak>Thank you for calling Northstar Home Health\./,
    );

    const custom = await brandingPOST(
      req("http://127.0.0.1:3100/api/branding", {
        method: "POST",
        token: admin.token,
        body: { organizationName: "Northstar Home Health", greeting: "Welcome to Northstar scheduling." },
      }),
    );
    assert.equal((await custom.json()).preview.greeting, "Welcome to Northstar scheduling.");
    const customCall = await mutate((engine) =>
      engine.startInboundIvr({
        caller_number: "+14155550181",
        destination_number: "+12028675300",
      }),
    );
    assert.match(customCall.call.ivr_prompt, /^<speak>Welcome to Northstar scheduling\./);
    const audit = await listAudit();
    assert.ok(audit.some((entry) => entry.action === "branding.updated"));
  } finally {
    await fresh();
  }
});

test("feature console and preview pages are 404 on a live site for everyone", async () => {
  const { hiddenOnLiveSite } = await import("../lib/mode.mjs");
  assert.equal(hiddenOnLiveSite({ NODE_ENV: "production" }), true);
  assert.equal(hiddenOnLiveSite({ TELNYX_API_KEY: "test-key" }), true);
  assert.equal(
    hiddenOnLiveSite({ NODE_ENV: "production", UI_PREVIEW: "1", LINES_PREVIEW: "1", ACCESS_PREVIEW: "1" }),
    true,
  );
  assert.equal(hiddenOnLiveSite({ NODE_ENV: "development" }), false);
  for (const file of [
    "app/features/page.jsx",
    "app/preview/page.jsx",
    "app/lines-preview/page.jsx",
    "app/access-preview/page.jsx",
  ]) {
    const page = await readFile(file, "utf8");
    assert.match(page, /import \{ hiddenOnLiveSite \} from "\.\.\/\.\.\/lib\/mode\.mjs";/, file);
    assert.match(page, /hiddenOnLiveSite\(\)/, file);
    assert.match(page, /notFound\(\)/, file);
    assert.match(page, /export const dynamic = "force-dynamic"/, file);
  }
});

test("/features page presents the flagged feature console from same-origin API routes only", async () => {
  const page = await readFile("app/features/page.jsx", "utf8");
  const component = await readFile("components/FeatureConsole.jsx", "utf8");
  assert.match(page, /import FeatureConsole from "\.\.\/\.\.\/components\/FeatureConsole";/);
  assert.match(page, /<FeatureConsole \/>/);
  assert.match(page, /off by default behind server-side flags/i);

  const tabs = [
    ["recording", "Recording"],
    ["ai", "AI assistants"],
    ["messaging", "Unified messaging"],
    ["channels", "Chat & email"],
    ["customers", "Customer profile"],
    ["onboarding", "Onboarding"],
    ["branding", "Branding"],
  ];
  for (const [id, label] of tabs) {
    assert.ok(component.includes(`["${id}", "${label}"]`), `missing feature tab ${id}`);
  }
  for (const endpoint of [
    "/api/recordings",
    "/api/ai/assistants",
    "/api/messaging/threads",
    "/api/channels",
    "/api/customers",
    "/api/onboarding",
    "/api/branding",
  ]) {
    assert.ok(component.includes(endpoint), `feature console should call ${endpoint}`);
  }
  assert.ok(component.includes("CC_FEATURE_*"));
  assert.equal(/https?:\/\//i.test(component), false, "feature console must stay same-origin");
  for (const forbidden of ["smtp", "nodemailer", "slack.com", "mailto:", "WebSocket", "EventSource"]) {
    assert.equal(component.toLowerCase().includes(forbidden.toLowerCase()), false, `forbidden transport ${forbidden}`);
  }
});
