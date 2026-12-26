import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import {
  ensureRuntime,
  resetRuntimeForTests,
  handleMessagingWebhook,
  sendClinicianMessage,
  mutate,
  getPublicState,
} from "./helpers/center-harness.mjs";
import { signedInCookie } from "./helpers/person.mjs";
import { GET as finishedGET } from "../app/api/calls/finished/route.js";
import {
  CLINICIAN_DEMO_REPLY,
  createThread,
  getThread,
  insertMessage,
} from "../lib/message-engine.mjs";
import { logger } from "../lib/logger.mjs";
import { POST as clinicianCallsPOST } from "../app/api/clinician/calls/route.js";
import { GET as messagesGET, POST as messagesPOST } from "../app/api/messages/route.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function postRequest(url, body, cookie) {
  return new Request(url, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify(body),
  });
}

function getRequest(url, cookie) {
  return new Request(url, { headers: cookie ? { cookie } : {} });
}

async function adminCookie(name, staffId = "agt_maya") {
  return signedInCookie({ username: name, role: "admin", staffId });
}

async function walk(dir, files = []) {
  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (["node_modules", ".next", ".git", ".pglite"].includes(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) await walk(full, files);
    else files.push(full);
  }
  return files;
}

test("clinician demo call uses the callback bridge to reach bridged, hold, mute, and hangup", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  // call.startOutbound is own-staff, so the admin session links to the
  // clinician who places the callback.
  const cookie = await adminCookie("clinician.call.admin", "clin_dana");

  const startedResponse = await clinicianCallsPOST(
    postRequest("http://localhost/api/clinician/calls", {
      action: "start-call",
      clinicianId: "clin_dana",
      patientNumber: "+14155550181",
      patientLabel: "Jordan Alvarez",
    }, cookie),
  );
  assert.equal(startedResponse.status, 200);
  const started = await startedResponse.json();
  assert.ok(started.call?.id, "start-call returns a call id");
  const callId = started.call.id;

  await sleep(2200);
  const statusResponse = await clinicianCallsPOST(
    postRequest("http://localhost/api/clinician/calls", { action: "call-status", callId }, cookie),
  );
  const status = await statusResponse.json();
  assert.equal(status.call.state, "bridged");
  assert.ok(status.legs.some((leg) => leg.leg_role === "agent" && leg.state === "bridged"));
  assert.ok(status.legs.some((leg) => leg.leg_role === "customer" && leg.state === "bridged"));

  await mutate((engine) => engine.hold(callId));
  assert.equal((await getPublicState()).snapshot.calls.find((call) => call.id === callId).state, "held");
  await mutate((engine) => engine.mute(callId, true));
  assert.equal((await getPublicState()).snapshot.calls.find((call) => call.id === callId).muted, true);
  await mutate((engine) => engine.mute(callId, false));
  await mutate((engine) => engine.unhold(callId));
  await mutate((engine) => engine.hangup(callId));
  await mutate((engine) => engine.dispose(callId, "Clinician call complete", ""));
  const snapshot = (await getPublicState()).snapshot;
  assert.equal(snapshot.calls.some((call) => call.id === callId), false);
  assert.equal(snapshot.agents.find((agent) => agent.id === "clin_dana").status, "Available");
  const finished = await (
    await finishedGET(getRequest("http://localhost/api/calls/finished", cookie))
  ).json();
  assert.equal(finished.calls.find((call) => call.id === callId).state, "ended");
});

test("clinician call-status still finds a finished call and its legs", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const cookie = await adminCookie("clinician.status.admin");

  const queued = await mutate((engine) =>
    engine.enqueueInbound({
      queue_id: "q_intake",
      caller_label: "Jordan Alvarez",
      caller_number: "+14155550181",
      reason: "Finished call status",
    }),
  );
  const waiting = queued.state.snapshot.calls.find((call) => call.state === "queued");
  await mutate((engine) => engine.answerQueued("agt_maya", waiting.id));
  await sleep(1300);
  await mutate((engine) => engine.hangup(waiting.id));
  await mutate((engine) => engine.dispose(waiting.id, "Resolved", ""));
  const live = (await getPublicState()).snapshot;
  assert.equal(live.calls.some((call) => call.id === waiting.id), false, "finished call is out of live state");

  const response = await clinicianCallsPOST(
    postRequest("http://localhost/api/clinician/calls", { action: "call-status", callId: waiting.id }, cookie),
  );
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.call.id, waiting.id);
  assert.equal(body.call.state, "ended");
  assert.ok(body.legs.length > 0);
  assert.ok(body.legs.every((leg) => leg.work_item_id === waiting.id));

  const missing = await clinicianCallsPOST(
    postRequest("http://localhost/api/clinician/calls", { action: "call-status", callId: "call_missing" }, cookie),
  );
  assert.equal(missing.status, 404);
});

test("clinician demo text sends, shows delivery state, and receives a sample reply", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const cookie = await adminCookie("clinician.text.admin");

  const sendResponse = await messagesPOST(
    postRequest("http://localhost/api/messages", {
      action: "send-message",
      clinicianId: "clin_dana",
      patientNumber: "+14155550181",
      patientLabel: "Jordan Alvarez",
      body: "Sample care-team message — fictional demo.",
    }, cookie),
  );
  assert.equal(sendResponse.status, 200);
  const sent = await sendResponse.json();
  assert.equal(sent.ok, true);
  assert.equal(sent.simulated, true);
  assert.equal(sent.message.status, "queued");
  assert.ok(sent.thread.id);

  await sleep(1200);
  const threadResponse = await messagesPOST(
    postRequest("http://localhost/api/messages", { action: "list-thread", threadId: sent.thread.id }, cookie),
  );
  const threadData = await threadResponse.json();
  assert.equal(threadData.messages.length, 2);
  const outbound = threadData.messages.find((message) => message.direction === "outbound");
  const inbound = threadData.messages.find((message) => message.direction === "inbound");
  assert.equal(outbound.status, "delivered");
  assert.equal(inbound.body, CLINICIAN_DEMO_REPLY);
  assert.equal(inbound.status, "received");

  const listResponse = await messagesGET(getRequest("http://localhost/api/messages?kind=clinician", cookie));
  const list = await listResponse.json();
  assert.ok(list.threads.some((thread) => thread.id === sent.thread.id));
});

test("live clinician SMS stays in demo behavior when from number and messaging profile are missing, and sends when configured", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();

  const missing = await sendClinicianMessage(
    {
      clinicianId: "clin_dana",
      patientNumber: "+14155550182",
      patientLabel: "Riley Nguyen",
      body: "Sample message with missing config",
    },
    {
      env: { TELNYX_API_KEY: "test-key" },
      fromNumber: "",
      clientFactory: () => {
        throw new Error("live client must not be called without a from number or profile");
      },
    },
  );
  assert.equal(missing.ok, true);
  assert.equal(missing.simulated, true);
  assert.match(missing.warning, /TELNYX_MESSAGING_PROFILE_ID|from number/);

  const calls = [];
  const live = await sendClinicianMessage(
    {
      clinicianId: "clin_dana",
      patientNumber: "+14155550182",
      patientLabel: "Riley Nguyen",
      body: "Sample live clinician message",
    },
    {
      env: { TELNYX_API_KEY: "test-key", TELNYX_MESSAGING_PROFILE_ID: "profile_1" },
      fromNumber: "+14155550191",
      clientFactory: () => ({
        async sendMessage(payload) {
          calls.push(payload);
          return { data: { id: "provider_msg_1" } };
        },
      }),
    },
  );
  assert.equal(live.ok, true);
  assert.equal(live.simulated, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].to, "+14155550182");
  assert.equal(calls[0].from, "+14155550191");
  assert.equal(calls[0].text, "Sample live clinician message");
  assert.equal(calls[0].messaging_profile_id, "profile_1");
  assert.equal(live.message.provider_message_id, "provider_msg_1");
  assert.equal(live.message.status, "queued");
});

test("messaging webhook is idempotent, records inbound replies, and updates delivery status", async () => {
  await resetRuntimeForTests();
  await ensureRuntime();
  const thread = await createThread({
    kind: "clinician",
    title: "Dana Reyes · Jordan Alvarez",
    clinicianId: "clin_dana",
    contactNumber: "+14155550181",
    fromNumber: "+14155550191",
  });
  await insertMessage({
    threadId: thread.id,
    direction: "outbound",
    body: "Sample outbound",
    status: "queued",
    category: "clinician",
    providerMessageId: `prov_out_${Date.now()}`,
  });
  const outbound = await getThread(thread.id);
  const providerOutId = outbound.messages[0].provider_message_id;
  const received = {
    data: {
      id: `evt-msg-in-${Date.now()}`,
      event_type: "message.received",
      payload: {
        id: "prov_in_1",
        from: { phone_number: "+14155550181" },
        to: [{ phone_number: "+14155550191" }],
        text: "Sample inbound reply",
      },
    },
  };
  const first = await handleMessagingWebhook(received);
  const second = await handleMessagingWebhook(received);
  assert.equal(first.ok, true);
  assert.equal(second.duplicate, true);

  await handleMessagingWebhook({
    data: {
      id: `evt-msg-final-${Date.now()}`,
      event_type: "message.finalized",
      payload: { id: providerOutId, to: [{ status: "delivered" }] },
    },
  });
  const updated = await getThread(thread.id);
  assert.equal(updated.messages.length, 2);
  const outboundAfter = updated.messages.find((message) => message.direction === "outbound");
  const inboundAfter = updated.messages.find((message) => message.direction === "inbound");
  assert.equal(outboundAfter.status, "delivered");
  assert.equal(inboundAfter.body, "Sample inbound reply");
  assert.equal(inboundAfter.status, "received");
});

test("clinician log entries redact message bodies and phone numbers", () => {
  const entry = logger.info("clinician_message", {
    threadId: "thr_1",
    body: "Private note about the visit",
    text: "Another message body",
    contact_number: "+14155550181",
    phone: "+14155550182",
    status: "delivered",
  });
  const serialized = JSON.stringify(entry);
  assert.equal(serialized.includes("Private note about the visit"), false);
  assert.equal(serialized.includes("Another message body"), false);
  assert.equal(serialized.includes("+14155550181"), false);
  assert.equal(serialized.includes("+14155550182"), false);
  assert.equal(entry.threadId, "thr_1");
});

test("every fictional clinician can send a demo text from their assigned sample line", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const cookie = await adminCookie("clinician.all.admin");
    for (const item of [
      { id: "clin_dana", number: "+14155550181" },
      { id: "clin_marcus", number: "+14155550182" },
      { id: "clin_elena", number: "+14155550183" },
    ]) {
      const response = await messagesPOST(
        postRequest("http://localhost/api/messages", {
          action: "send-message",
          clinicianId: item.id,
          patientNumber: item.number,
          patientLabel: "Sample contact",
          body: `Fictional demo message for ${item.id}.`,
        }, cookie),
      );
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.ok, true);
      assert.equal(body.simulated, true);
      assert.equal(body.message.status, "queued");
      assert.ok(body.thread?.id);
      assert.equal(body.thread.clinician_id, item.id);
    }
  } finally {
    await resetRuntimeForTests();
  }
});

test("clinician console shows the mobile HTTP contract and contains no WebRTC or Telnyx SDK calling", async () => {
  const consoleSource = await readFile("components/ClinicianConsole.jsx", "utf8");
  for (const needle of [
    "/api/clinician/calls",
    "start-call",
    "call-status",
    "/api/messages",
    "send-message",
    "list-thread",
    "/api/telnyx/messaging/webhook",
    "Call audio happens on the clinician",
  ]) {
    assert.ok(consoleSource.includes(needle), `ClinicianConsole should show ${needle}`);
  }
  // Browser microphone/audio capture is allowed for the browser softphone
  // (owner overrule); WebRTC peers and Telnyx browser calling SDKs stay banned.
  const capturePatterns = [
    ["RTC", "Peer", "Connection"].join(""),
    ["@telnyx/", "voice-", "sdk"].join(""),
    ["@telnyx/", "web", "rtc"].join(""),
  ];
  const offenders = [];
  for (const dir of ["app", "components", "lib"]) {
    const files = await walk(dir);
    for (const file of files) {
      if (!/\.(js|jsx|mjs)$/.test(file)) continue;
      const text = await readFile(file, "utf8");
      for (const pattern of capturePatterns) {
        if (text.includes(pattern)) offenders.push(`${file}: ${pattern}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});
