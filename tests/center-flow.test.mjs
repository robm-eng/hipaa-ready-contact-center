import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import {
  callPlans,
  seedCallRecords,
  engineFromCallRecords,
} from "../lib/center/calls.mjs";
import { executeSavedCommand } from "../lib/center/execute.mjs";
import { createSender } from "../lib/center/sender.mjs";
import { unsentCommands } from "../lib/center/outbox.mjs";
import { createFakeTelnyxServer } from "../tools/fake-telnyx/server.mjs";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import { decodeClientState } from "../lib/client-state.mjs";
import { telnyxConfig } from "../lib/mode.mjs";
import { verifyRelayRequestSignature } from "../lib/softphone.mjs";
import { mapWebhook } from "../lib/center/webhooks.mjs";
import { CLIPS } from "../lib/clips.mjs";

const CALLER = "+12028675309";
const DESTINATION = "+12028675310";
const SERVICE = "+12028675300";
const RELAY_SECRET = "fake-secret";
const ENV_KEYS = [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_API_BASE_URL",
  "APP_PUBLIC_URL",
  "SOFTPHONE_RELAY_URL",
  "SOFTPHONE_RELAY_SECRET",
  "SOFTPHONE",
  "TELNYX_ALLOWED_DESTINATIONS",
  "TELNYX_FAX_APPLICATION_ID",
  "TELNYX_MESSAGING_PROFILE_ID",
  "TELNYX_LITELLM_API_KEY",
];

function quietLogger() {
  return { warn() {}, info() {}, error() {} };
}

function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

async function startFakeRelay(t) {
  const controls = [];
  const byRoom = new Map();
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const controlMatch = url.pathname.match(/^\/v1\/rooms\/([^/]+)\/control$/);
    if (req.method === "POST" && controlMatch) {
      const room = decodeURIComponent(controlMatch[1]);
      const rawBody = await readRequestBody(req);
      const verdict = verifyRelayRequestSignature({
        secret: RELAY_SECRET,
        timestamp: req.headers["x-cc-ts"],
        signature: req.headers["x-cc-sig"],
        rawBody,
      });
      if (!verdict.ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: verdict.reason }));
        return;
      }
      let body = null;
      try {
        body = JSON.parse(rawBody || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid_json" }));
        return;
      }
      const entry = { room, body, rawBody, at: Date.now() };
      controls.push(entry);
      const roomList = byRoom.get(room) ?? [];
      roomList.push(entry);
      byRoom.set(room, roomList);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    const statsMatch = url.pathname.match(/^\/v1\/rooms\/([^/]+)\/stats$/);
    if (req.method === "GET" && statsMatch) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, connected: true }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = server.address().port;
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return {
    url: `http://127.0.0.1:${port}`,
    controls,
    byRoom,
    controlsFor(room) {
      return byRoom.get(room) ?? [];
    },
    lastFor(room) {
      const list = byRoom.get(room) ?? [];
      return list.at(-1) ?? null;
    },
  };
}

async function startFlow(t, options = {}) {
  const savedEnv = {};
  for (const key of ENV_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
  const relay = await startFakeRelay(t);
  const fake = await createFakeTelnyxServer();
  t.after(() => fake.close());
  process.env.TELNYX_API_KEY = "test-key";
  process.env.APP_PUBLIC_URL = "https://app.example.test";
  process.env.SOFTPHONE_RELAY_URL = relay.url;
  process.env.SOFTPHONE_RELAY_SECRET = RELAY_SECRET;
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (savedEnv[key] === undefined) delete process.env[key];
      else process.env[key] = savedEnv[key];
    }
  });

  const settings = {
    autoRing: options.autoRing ?? true,
    softphone: options.softphone ?? false,
    mode: "live",
    connectionId: "conn_fake_qa_0001",
    fromNumber: SERVICE,
    requireAcceptance: options.requireAcceptance ?? true,
  };
  const store = new MemoryStore({ records: seedCallRecords({ settings }) });
  const client = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    baseUrl: fake.url,
  });
  let center = null;
  let sender = null;
  let relaySeq = 0;
  let presenceSeq = 0;
  let senderTimeoutMs = options.timeoutMs ?? 2500;

  async function executeRow(row) {
    const records = center.read();
    const call = row.callId ? records[`call:${row.callId}`] ?? null : null;
    const legs = Object.values(records).filter(
      (value) =>
        value && value.work_item_id === row.callId && typeof value.leg_role === "string",
    );
    return executeSavedCommand(row, {
      client,
      call,
      legs,
      settings: records.settings ?? {},
      liveReady: true,
      knownNumbers: fake.numbers,
    });
  }

  function makeSender() {
    return createSender({
      center,
      execute: executeRow,
      clock: Date.now,
      timeoutMs: senderTimeoutMs,
      logger: quietLogger(),
    });
  }

  async function buildCenter() {
    center = await openCenter({ store, plans: callPlans() });
  }

  await buildCenter();
  sender = makeSender();
  await center.submit({
    type: "call.setAgentEndpoint",
    agentId: "agt_maya",
    endpointType: "pstn",
    endpointValue: "+12127654321",
  });
  await center.submit({
    type: "call.setAgentEndpoint",
    agentId: "agt_luis",
    endpointType: "pstn",
    endpointValue: "+12127654322",
  });
  await center.submit({ type: "call.setAgentStatus", agentId: "agt_priya", status: "Away" });

  async function deliverWebhook(raw) {
    const mapped = mapWebhook(raw, center);
    if (!mapped) return null;
    return center.submit(mapped);
  }

  function assertNoDuplicateCommands() {
    const duplicates = fake.commands.filter((item) => item.type === "duplicate_ignored");
    assert.equal(
      duplicates.length,
      0,
      `duplicate command ids were sent: ${JSON.stringify(duplicates.map((d) => d.body?.command_id))}`,
    );
  }

  async function pump({ max = 80 } = {}) {
    for (let index = 0; index < max; index += 1) {
      const events = fake.drainWebhooks();
      for (const raw of events) await deliverWebhook(raw);
      const now = Date.now();
      const result = await sender.runOnce(now);
      assertNoDuplicateCommands();
      const pending = fake.webhooks.length;
      const dueUnsent = unsentCommands(center.read()).filter((row) => {
        if (row.nextAttemptAt !== null && row.nextAttemptAt !== undefined && now < row.nextAttemptAt) {
          return false;
        }
        if (row.expiresAt !== null && row.expiresAt !== undefined && now >= row.expiresAt) {
          return false;
        }
        return row.phase === "due";
      });
      if (events.length === 0 && result.rows === 0 && pending === 0 && dueUnsent.length === 0) {
        return;
      }
    }
    throw new Error("pump did not settle");
  }

  const flow = {
    fake,
    relay,
    store,
    client,
    get center() {
      return center;
    },
    read: () => center.read(),
    submit: (event) => center.submit(event),
    deliverWebhook,
    pump,
    assertNoDuplicateCommands,
    async reopen() {
      sender.stop();
      await buildCenter();
      sender = makeSender();
      return center;
    },
    onlyCallId() {
      const keys = Object.keys(center.read()).filter((key) => key.startsWith("call:"));
      assert.equal(keys.length, 1, `expected one live call, got ${keys.join(", ")}`);
      return keys[0].slice("call:".length);
    },
    call(callId) {
      return center.read()[`call:${callId}`] ?? center.read()[`history:${callId}`]?.call ?? null;
    },
    async beReady(agentId = "agt_maya") {
      presenceSeq += 1;
      return center.submit({
        type: "call.setBrowserPresence",
        agentId,
        patch: {
          tab: "tab-1",
          ready: true,
          mic: "granted",
          epoch: "epoch-1",
          seq: presenceSeq,
        },
        now: Date.now(),
      });
    },
    async relayEvent(eventName, room, extra = {}) {
      relaySeq += 1;
      const { id: idOverride, ...fields } = extra;
      const id = idOverride ?? `relay-${relaySeq}`;
      return center.submit({
        type: "relay.event",
        id,
        callId: room,
        event: eventName,
        ...fields,
      });
    },
    async tickAt(now) {
      const result = await center.submit({ type: "call.tick", now });
      await pump();
      return result;
    },
    setSenderTimeout(ms) {
      senderTimeoutMs = ms;
    },
    runSenderOnce(now = Date.now()) {
      return sender.runOnce(now);
    },
  };
  return flow;
}

const LIVE_SEED = {
  settings: {
    autoRing: false,
    softphone: false,
    mode: "live",
    connectionId: "conn_fake_qa_0001",
    fromNumber: "+12028675300",
    requireAcceptance: true,
  },
};

async function openLiveCenter(seed = LIVE_SEED) {
  const store = new MemoryStore({ records: seedCallRecords(seed) });
  const center = await openCenter({ store, plans: callPlans() });
  await center.submit({
    type: "call.setAgentEndpoint",
    agentId: "agt_maya",
    endpointType: "pstn",
    endpointValue: "+12127654321",
  });
  await center.submit({
    type: "call.setAgentEndpoint",
    agentId: "agt_luis",
    endpointType: "pstn",
    endpointValue: "+12127654322",
  });
  await center.submit({ type: "call.setAgentStatus", agentId: "agt_priya", status: "Away" });
  return { center, store };
}

function commandRows(records) {
  return Object.keys(records)
    .filter((key) => key.startsWith("cmd:"))
    .map((key) => records[key])
    .sort((a, b) => a.seq - b.seq);
}

test("flow: acceptance answer saves one speak prompt and press 1 bridges the call", async () => {
  const { center } = await openLiveCenter();
  await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12028675309",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const callId = Object.keys(center.read()).find((key) => key === "call:" || key.startsWith("call:")).slice(5);
  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  const answered = await center.submit({
    type: "call.onAgentAnswered",
    sessionId: callId,
    callControlId: "agent-cc-1",
    options: { machine: false, requireAcceptance: true },
  });
  assert.equal(answered.result.awaitingAcceptance, true);
  const rows = commandRows(center.read());
  const speak = rows.at(-1);
  assert.equal(speak.command, "speak");
  assert.equal(speak.params.callControlId, "agent-cc-1");
  assert.match(speak.params.payload, /Press 1 to accept/);
  assert.equal(center.read()[`call:${callId}`].state, "agent_answered");

  const accepted = await center.submit({
    type: "call.dtmfReceived",
    callControlId: "agent-cc-1",
    digits: "1",
    clientState: { role: "agent", sessionId: callId },
  });
  assert.ok(accepted.commandIds.length >= 1);
  const bridge = commandRows(center.read()).find((row) => row.command === "bridge");
  assert.ok(bridge);
  assert.equal(bridge.params.agentCallControlId, "agent-cc-1");
});

test("flow: hangupReceived caller on a browser ringing call ends it and sends relay end", async () => {
  const { center } = await openLiveCenter({
    settings: { ...LIVE_SEED.settings, autoRing: true, softphone: true },
  });
  const now = Date.now();
  await center.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-1", ready: true, mic: "granted", epoch: "e1", seq: 1 },
    now,
  });
  await center.submit({
    id: "evt-init-1",
    type: "call.inboundInitiated",
    callControlId: "customer-cc-1",
    from: "+12028675309",
    to: "+12028675300",
  });
  const callId = Object.keys(center.read()).find((key) => key.startsWith("call:")).slice(5);
  await center.submit({
    id: "evt-dtmf-1",
    type: "call.dtmfReceived",
    callControlId: "customer-cc-1",
    digits: "1",
    clientState: { role: "ivr", sessionId: callId, attempt: 0 },
  });
  let call = center.read()[`call:${callId}`];
  assert.equal(call.state, "agent_ringing");
  const holdSpeech = call.caller_speech.id;
  await center.submit({
    id: "evt-speak-end",
    type: "call.speakEnded",
    callId,
    speechId: holdSpeech,
  });
  call = center.read()[`call:${callId}`];
  assert.equal(call.stream_state, "starting");

  const ended = await center.submit({
    id: "evt-hangup-1",
    type: "call.hangupReceived",
    callControlId: "customer-cc-1",
    hangupCause: "normal_clearing",
    clientState: { role: "customer", sessionId: callId },
  });
  assert.equal(ended.result.ok, true);
  const records = center.read();
  assert.equal(records[`history:${callId}`].call.state, "ended");
  assert.equal(records["agent:agt_maya"].status, "Available");
  const relayEnd = commandRows(records).find(
    (row) => row.kind === "relay_control" && row.body?.end === true,
  );
  assert.ok(relayEnd);
  assert.equal(relayEnd.callId, callId);
});

test("flow: browser inbound answer hold resume hangup wrap-up with fake Telnyx and relay", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.beReady("agt_maya");
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  const customerCc = inbound.call_control_id;
  await flow.pump();
  let callId = flow.onlyCallId();
  let call = flow.call(callId);
  assert.equal(call.state, "ivr");
  assert.equal(call.caller_number, CALLER);
  assert.equal(flow.fake.commands.some((c) => c.type === "answer"), true);
  assert.equal(flow.fake.commands.some((c) => c.type === "gather_using_speak"), true);

  flow.fake.pressDigits(customerCc, "1");
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");
  // The fake emits the documented streaming.started webhook when
  // streaming_start runs, so the pumped stream has already started.
  assert.equal(call.stream_state, "started");
  assert.equal(call.caller_speech.state, "none");
  assert.equal(flow.fake.commands.some((c) => c.type === "streaming_start"), true);
  assert.equal(flow.relay.controlsFor(callId).length >= 1, true);

  await flow.relayEvent("telnyx_connected", callId);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.stream_state, "started");

  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.ok(call.connected_at);
  const talk = flow.relay.lastFor(callId);
  assert.deepEqual(talk.body.talk, ["agt_maya"]);
  assert.equal(talk.body.hold, false);

  await flow.submit({ type: "call.hold", callId });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "held");
  assert.equal(flow.relay.lastFor(callId).body.hold, true);

  await flow.submit({ type: "call.unhold", callId });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.equal(flow.relay.lastFor(callId).body.hold, false);

  await flow.submit({ type: "call.hangup", callId, options: { actor: "staff" } });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "ended");
  assert.equal(flow.relay.lastFor(callId).body.end, true);
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");

  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved", notes: "done" });
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.disposition, "Resolved");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

function fakeCallToMaybe(fake, number) {
  return (
    [...fake.calls.values()].find(
      (call) => call.to === number && call.direction === "outgoing",
    ) ?? null
  );
}

function fakeCallTo(fake, number) {
  const found = [...fake.calls.values()].find(
    (call) => call.to === number && call.direction === "outgoing",
  );
  assert.ok(found, `expected a fake outgoing call to ${number}`);
  return found;
}

test("flow: external inbound acceptance press 1 bridge hold resume hangup wrap-up", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  const agentCc = agentFake.call_control_id;

  flow.fake.simulateAnswer(agentCc, { machineDetectionResult: null });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "agent_answered");
  assert.equal(call.acceptance_required, true);
  const prompt = flow.fake.commands.find(
    (item) => item.type === "speak" && item.call_control_id === agentCc,
  );
  assert.ok(prompt);
  assert.match(prompt.body.payload, /Press 1 to accept/);
  assert.equal(call.state === "bridged", false);

  flow.fake.pressDigits(agentCc, "1");
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.ok(call.connected_at);
  assert.equal(call.acceptance_required, false);
  const conference = [...flow.fake.conferences.values()][0];
  assert.ok(conference);
  assert.equal(conference.held_call_control_ids.length, 0);

  await flow.submit({ type: "call.hold", callId });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "held");
  assert.equal(conference.held_call_control_ids.length, 1);
  assert.equal(conference.held_call_control_ids[0], call.customer_leg?.call_control_id ?? conference.held_call_control_ids[0]);

  await flow.submit({ type: "call.unhold", callId });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.equal(conference.held_call_control_ids.length, 0);

  await flow.submit({ type: "call.hangup", callId, options: { actor: "staff" } });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "ended");
  assert.equal(flow.fake.commands.filter((item) => item.type === "hangup").length, 2);
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");

  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved" });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow: acceptance timeout requeues the caller and offers the next staff phone", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  const firstAgentFake = fakeCallTo(flow.fake, "+12127654321");
  flow.fake.simulateAnswer(firstAgentFake.call_control_id, { machineDetectionResult: null });
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "agent_answered");
  assert.equal(call.acceptance_required, true);
  const startedAt = Date.parse(call.acceptance_started_at);
  assert.ok(Number.isFinite(startedAt));

  await flow.tickAt(startedAt + 30_000);
  call = flow.call(callId);
  assert.notEqual(call.state, "agent_answered");
  assert.equal(call.agent_id === "agt_maya", false);
  const secondAgentFake = fakeCallTo(flow.fake, "+12127654322");
  assert.ok(secondAgentFake);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(
    flow.fake.commands.some(
      (item) => item.type === "hangup" && item.call_control_id === firstAgentFake.call_control_id,
    ),
    true,
  );
  flow.assertNoDuplicateCommands();
});

test("flow: browser outbound dial, customer answer, relay connect, hangup, wrap-up", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.beReady("agt_maya");
  await flow.submit({
    type: "call.startOutbound",
    input: { agentId: "agt_maya", destination: DESTINATION },
  });
  await flow.pump();
  const callId = flow.onlyCallId();
  let call = flow.call(callId);
  assert.equal(call.state, "customer_dialing");
  const customerFake = fakeCallTo(flow.fake, DESTINATION);
  const customerCc = customerFake.call_control_id;
  assert.equal(call.staff_audio, "browser");

  flow.fake.simulateAnswer(customerCc, { machineDetectionResult: "human" });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "agent_answered");
  assert.equal(call.stream_via_dial, true);
  assert.equal(call.stream_state, "starting");
  assert.equal(flow.relay.controlsFor(callId).length >= 1, true);

  await flow.relayEvent("telnyx_connected", callId);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.ok(call.connected_at);
  assert.deepEqual(flow.relay.lastFor(callId).body.talk, ["agt_maya"]);

  await flow.submit({ type: "call.hangup", callId, options: { actor: "staff" } });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "ended");
  assert.equal(flow.relay.lastFor(callId).body.end, true);
  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved" });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow: browser outbound dial refused by Telnyx says the call could not be placed and why", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.beReady("agt_maya");
  flow.fake.failNext({
    method: "POST",
    pathIncludes: "/calls",
    status: 422,
    code: "10015",
    theme: "setup",
    title: "Bad Request",
    detail: "The connection_id is invalid or does not exist for this number",
    times: 1,
  });
  await flow.submit({
    type: "call.startOutbound",
    input: { agentId: "agt_maya", destination: DESTINATION },
  });
  await flow.pump();
  const setupCallId = Object.keys(flow.read())
    .find((key) => key.startsWith("history:") && flow.read()[key]?.call)
    ?.slice("history:".length);
  assert.ok(setupCallId, "the refused call is kept in history");
  const setupHistory = flow.read()[`history:${setupCallId}`];
  assert.equal(setupHistory.call.failure_reason, "dial_failed");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  const setupNotice = flow.read()["agent:agt_maya"].softphone_notice?.message ?? "";
  assert.match(setupNotice, /could not be placed/i);
  assert.match(setupNotice, /phone setup/i);
  assert.doesNotMatch(setupNotice, /hung up/i);

  flow.fake.failNext({
    method: "POST",
    pathIncludes: "/calls",
    status: 422,
    code: "10027",
    title: "Unprocessable Entity",
    detail: "The destination number is invalid",
    times: 1,
  });
  await flow.submit({
    type: "call.startOutbound",
    input: { agentId: "agt_maya", destination: DESTINATION },
  });
  await flow.pump();
  const numberNotice = flow.read()["agent:agt_maya"].softphone_notice?.message ?? "";
  assert.match(numberNotice, /could not be placed/i);
  assert.match(numberNotice, /number/i);
  assert.doesNotMatch(numberNotice, /hung up/i);
  flow.assertNoDuplicateCommands();
});

test("flow: external outbound dials staff first, human answer dials customer, bridge, hangup, wrap-up", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: true });
  await flow.submit({
    type: "call.startOutbound",
    input: { agentId: "agt_maya", destination: DESTINATION },
  });
  await flow.pump();
  const callId = flow.onlyCallId();
  let call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  const agentCc = agentFake.call_control_id;
  assert.equal(
    [...flow.fake.calls.values()].some((item) => item.to === DESTINATION),
    false,
  );

  flow.fake.simulateAnswer(agentCc, { machineDetectionResult: "human" });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "customer_dialing");
  const customerFake = fakeCallTo(flow.fake, DESTINATION);
  const customerCc = customerFake.call_control_id;

  flow.fake.simulateAnswer(customerCc, { machineDetectionResult: "human" });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.ok(call.connected_at);
  assert.equal(flow.fake.conferences.size, 1);

  await flow.submit({ type: "call.hangup", callId, options: { actor: "staff" } });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "ended");
  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved" });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow: outbound nobody answers marks no_answer and frees the staff phone", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: true });
  await flow.submit({
    type: "call.startOutbound",
    input: { agentId: "agt_maya", destination: DESTINATION },
  });
  await flow.pump();
  const callId = flow.onlyCallId();
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  flow.fake.simulateAnswer(agentFake.call_control_id, { machineDetectionResult: "human" });
  await flow.pump();
  const customerFake = fakeCallTo(flow.fake, DESTINATION);
  flow.fake.simulateHangup(customerFake.call_control_id, "no_answer");
  await flow.pump();
  const history = flow.read()[`history:${callId}`];
  assert.ok(history, "unanswered outbound call moves straight to history");
  assert.equal(history.call.state, "ended");
  assert.equal(history.call.failure_reason, "no_answer");
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow: IVR callback request saves before confirm clip, then claim bridges and dispose completes callback", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "4");
  await flow.pump();
  const records = flow.read();
  const callbackKey = Object.keys(records).find((key) => key.startsWith("callback:"));
  assert.ok(callbackKey);
  const callbackId = callbackKey.slice("callback:".length);
  assert.equal(records[callbackKey].status, "pending");
  assert.equal(records[callbackKey].phone, CALLER);
  const confirmControl = flow.relay
    .controlsFor(callId)
    .find(
      (entry) =>
        Array.isArray(entry.body?.say) && entry.body.say.includes("callback_confirm"),
    );
  assert.ok(confirmControl, "callback confirmation plays as a clip");
  await flow.relayEvent("say_done", callId, {
    say_id: confirmControl.body.say_id,
    reason: "ended",
    clips: confirmControl.body.say,
  });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`], "callback request ends after the confirm clip");

  await flow.submit({ type: "callbacks:claim", callbackId, agentId: "agt_maya" });
  await flow.pump();
  const callbackCallId = flow.onlyCallId();
  assert.equal(flow.call(callbackCallId).queue_id, "q_intake");
  assert.equal(flow.call(callbackCallId).skill, "intake");
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  assert.equal(flow.read()[callbackKey].status, "calling");
  flow.fake.simulateAnswer(agentFake.call_control_id, { machineDetectionResult: "human" });
  await flow.pump();
  const customerFakes = [...flow.fake.calls.values()].filter(
    (item) => item.to === CALLER && item.direction === "outgoing",
  );
  assert.equal(customerFakes.length, 1);
  flow.fake.simulateAnswer(customerFakes[0].call_control_id, {
    machineDetectionResult: "human",
  });
  await flow.pump();
  assert.equal(flow.call(callbackCallId).state, "bridged");

  await flow.submit({ type: "call.hangup", callId: callbackCallId, options: { actor: "staff" } });
  await flow.pump();
  assert.equal(flow.read()[callbackKey].status, "calling", "wrap-up does not end the callback yet");
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");
  await flow.submit({ type: "call.dispose", callId: callbackCallId, disposition: "Resolved" });
  await flow.pump();
  const callbackHistory = flow.read()[`history:${callbackCallId}`];
  assert.ok(callbackHistory);
  assert.equal(
    callbackHistory.events.some((event) => event.type === "call_ended"),
    true,
    "dispose settles the waiting call through lines",
  );
  assert.equal(callbackHistory.call.queue_id, "q_intake");
  assert.equal(callbackHistory.call.skill, "intake");
  assert.equal(flow.read()[callbackKey].status, "completed");
  assert.equal(flow.read()[callbackKey].disposition, "Resolved");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow lines: callback dial failure ends the call and puts the callback back as dial_failed", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: false });
  await flow.submit({
    type: "callbacks:create",
    phone: CALLER,
    name: "Fictional Caller",
    reason: "Callback dial failure",
    lineId: "q_intake",
  });
  const callbackKey = Object.keys(flow.read()).find((key) => key.startsWith("callback:"));
  const callbackId = callbackKey.slice("callback:".length);
  const callbackCallId = Object.keys(flow.read()).find(
    (key) => key.startsWith("call:") && flow.read()[key]?.callback_id === callbackId,
  )?.slice("call:".length);
  flow.fake.failNext({
    method: "POST",
    pathIncludes: "/calls",
    status: 422,
    detail: "destination invalid",
    times: 1,
  });
  await flow.submit({ type: "callbacks:claim", callbackId, agentId: "agt_maya" });
  await flow.pump();
  const callback = flow.read()[callbackKey];
  assert.equal(callback.status, "pending");
  assert.equal(callback.last_error, "dial_failed");
  assert.equal(callback.attempts, 1);
  assert.ok(callback.next_try_at);
  assert.equal(callback.agent_id, null);
  assert.equal(callback.call_id, null);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  const historyKey = Object.keys(flow.read()).find(
    (key) => key.startsWith("history:") && flow.read()[key]?.call?.callback_id === callbackId,
  );
  const history = historyKey ? flow.read()[historyKey] : null;
  assert.ok(history, "the failed callback call is kept in history");
  assert.equal(history.call.state, "ended");
  assert.equal(
    history.events.some(
      (event) => event.type === "callback_attempt" && event.result === "dial_failed",
    ),
    true,
  );
  assert.equal(history.events.some((event) => event.type === "call_ended"), true);
  flow.assertNoDuplicateCommands();
});

test("flow lines: queued caller hung up frees the agent and offers the next caller", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const inbound1 = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId1 = flow.onlyCallId();
  flow.fake.pressDigits(inbound1.call_control_id, "1");
  await flow.pump();
  const inbound2 = flow.fake.simulateInboundCall({ from: "+12125550188", to: SERVICE });
  await flow.pump();
  const callId2 = Object.entries(flow.read()).find(
    ([key, value]) => key.startsWith("call:") && value?.caller_number === "+12125550188",
  )?.[0].slice("call:".length);
  assert.ok(callId2);
  flow.fake.pressDigits(inbound2.call_control_id, "1");
  await flow.pump();

  await flow.beReady("agt_maya");
  await flow.pump();
  assert.equal(flow.call(callId1).state, "agent_ringing");
  assert.equal(flow.call(callId1).agent_id, "agt_maya");
  assert.equal(flow.call(callId2).state, "queued");

  flow.fake.simulateHangup(inbound1.call_control_id);
  await flow.pump();
  const history = flow.read()[`history:${callId1}`];
  assert.ok(history, "hung-up waiting call moves to history");
  assert.equal(history.call.state, "ended");
  assert.equal(history.events.some((event) => event.type === "call_ended"), true);
  const next = flow.call(callId2);
  assert.equal(next.state, "agent_ringing");
  assert.equal(next.agent_id, "agt_maya");
  flow.assertNoDuplicateCommands();
});

test("flow lines: callback answer deadline tick settles no_answer and frees the agent", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: false });
  await flow.submit({
    type: "callbacks:create",
    phone: CALLER,
    name: "Fictional Caller",
    reason: "Callback answer deadline",
    lineId: "q_intake",
  });
  const callbackKey = Object.keys(flow.read()).find((key) => key.startsWith("callback:"));
  const callbackId = callbackKey.slice("callback:".length);
  await flow.submit({ type: "callbacks:claim", callbackId, agentId: "agt_maya" });
  await flow.pump();
  const callbackCallId = flow.onlyCallId();
  assert.equal(flow.read()[callbackKey].status, "calling");
  await flow.tickAt(Date.now() + 26000);
  const callback = flow.read()[callbackKey];
  assert.equal(callback.status, "pending");
  assert.equal(callback.last_error, "no_answer");
  assert.equal(callback.attempts, 1);
  assert.equal(callback.agent_id, null);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  const history = flow.read()[`history:${callbackCallId}`];
  assert.ok(history);
  assert.equal(history.call.state, "ended");
  assert.equal(
    history.events.some(
      (event) => event.type === "callback_attempt" && event.result === "no_answer",
    ),
    true,
  );
  assert.equal(history.events.some((event) => event.type === "call_ended"), true);
  flow.assertNoDuplicateCommands();
});

test("flow lines: reconciled waiting call releases the agent and offers the next caller", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const inbound1 = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId1 = flow.onlyCallId();
  flow.fake.pressDigits(inbound1.call_control_id, "1");
  await flow.pump();
  const inbound2 = flow.fake.simulateInboundCall({ from: "+12125550188", to: SERVICE });
  await flow.pump();
  const callId2 = Object.entries(flow.read()).find(
    ([key, value]) => key.startsWith("call:") && value?.caller_number === "+12125550188",
  )?.[0].slice("call:".length);
  assert.ok(callId2);
  flow.fake.pressDigits(inbound2.call_control_id, "1");
  await flow.pump();
  await flow.beReady("agt_maya");
  await flow.pump();
  assert.equal(flow.call(callId1).state, "agent_ringing");
  await flow.submit({
    type: "call.reconcileCall",
    callId: callId1,
    reason: "reconciled_missing_at_telnyx",
  });
  await flow.pump();
  const history = flow.read()[`history:${callId1}`];
  assert.ok(history);
  assert.equal(history.events.some((event) => event.type === "call_ended"), true);
  const next = flow.call(callId2);
  assert.equal(next.state, "agent_ringing");
  assert.equal(next.agent_id, "agt_maya");
  flow.assertNoDuplicateCommands();
});

test("flow: callback attempt that gets no answer returns the callback to pending", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: false });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const ivrCallId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "4");
  await flow.pump();
  const callbackKey = Object.keys(flow.read()).find((key) => key.startsWith("callback:"));
  const callbackId = callbackKey.slice("callback:".length);
  const confirmControl = flow.relay
    .controlsFor(ivrCallId)
    .find(
      (entry) =>
        Array.isArray(entry.body?.say) && entry.body.say.includes("callback_confirm"),
    );
  assert.ok(confirmControl);
  await flow.relayEvent("say_done", ivrCallId, {
    say_id: confirmControl.body.say_id,
    reason: "ended",
    clips: confirmControl.body.say,
  });
  await flow.pump();
  assert.ok(flow.read()[`history:${ivrCallId}`]);

  await flow.submit({ type: "callbacks:claim", callbackId, agentId: "agt_maya" });
  await flow.pump();
  const callbackCallId = flow.onlyCallId();
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  flow.fake.simulateAnswer(agentFake.call_control_id, { machineDetectionResult: "human" });
  await flow.pump();
  const customerFake = fakeCallTo(flow.fake, CALLER);
  flow.fake.simulateHangup(customerFake.call_control_id, "no_answer");
  await flow.pump();
  const callback = flow.read()[callbackKey];
  assert.equal(callback.status, "pending");
  assert.equal(callback.call_id, null);
  assert.equal(callback.last_error, "no_answer");
  assert.ok(flow.read()[`history:${callbackCallId}`]);
  assert.equal(flow.read()[`call:${callbackCallId}`], undefined);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

async function bridgeBrowserInbound(flow) {
  await flow.beReady("agt_maya");
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  await flow.relayEvent("telnyx_connected", callId);
  await flow.pump();
  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await flow.pump();
  assert.equal(flow.call(callId).state, "bridged");
  return { callId, customerCc: inbound.call_control_id };
}

test("flow: staff page lost then back before the deadline keeps the bridged call and replays relay control", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const { callId } = await bridgeBrowserInbound(flow);
  const lostAt = Date.now();
  await flow.relayEvent("staff_lost", callId, { at: lostAt, user: "agt_maya" });
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.ok(call.staff_reconnect_expires_at);
  assert.equal(call.staff_lost_at, new Date(lostAt).toISOString());
  assert.equal(flow.read()["agent:agt_maya"].softphone_notice?.code, "browser_lost");

  const backAt = Date.parse(call.staff_reconnect_expires_at) - 5000;
  await flow.relayEvent("staff_connected", callId, { at: backAt, user: "agt_maya" });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.equal(call.staff_reconnect_expires_at, null);
  assert.equal(flow.read()["agent:agt_maya"].softphone_notice, null);
  const last = flow.relay.lastFor(callId);
  assert.deepEqual(last.body.talk, ["agt_maya"]);
  assert.equal(last.body.hold, false);
  assert.equal(last.body.end, false);

  await flow.submit({ type: "call.hold", callId });
  await flow.pump();
  assert.equal(flow.call(callId).state, "held");
  await flow.submit({ type: "call.unhold", callId });
  await flow.pump();
  assert.equal(flow.call(callId).state, "bridged");
  flow.assertNoDuplicateCommands();
});

test("flow: staff page gone past the deadline returns the caller to the queue and frees the staff person", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const { callId, customerCc } = await bridgeBrowserInbound(flow);
  const lostAt = Date.now();
  await flow.relayEvent("staff_lost", callId, { at: lostAt, user: "agt_maya" });
  await flow.pump();
  const call = flow.call(callId);
  const expiresAt = Date.parse(call.staff_reconnect_expires_at);
  assert.ok(Number.isFinite(expiresAt));

  await flow.tickAt(expiresAt + 1000);
  const after = flow.call(callId);
  assert.notEqual(after.state, "bridged");
  assert.equal(after.state, "queued");
  assert.equal(after.agent_id, null);
  assert.equal(after.connected_at, null);
  assert.equal(after.staff_reconnect_expires_at, null);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(flow.read()["agent:agt_maya"].softphone_notice?.code, "browser_lost_timeout");
  // One stream per call: the caller's stream opened on entering the line stays
  // open when the staff page drops and the caller waits again.
  assert.equal(
    flow.fake.commands.some(
      (item) => item.type === "streaming_stop" && item.call_control_id === customerCc,
    ),
    false,
  );
  assert.equal(after.stream_state, "started");
  const last = flow.relay.lastFor(callId);
  assert.deepEqual(last.body.talk, []);
  assert.equal(last.body.hold, true);
  assert.equal(last.body.end, false);
  flow.assertNoDuplicateCommands();
});

test("flow: caller hangs up in the IVR menu", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.simulateHangup(inbound.call_control_id);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.state, "ended");
  flow.assertNoDuplicateCommands();
});

test("flow: caller hangs up while the external staff phone is ringing", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  assert.equal(flow.call(callId).state, "agent_ringing");
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  flow.fake.simulateHangup(inbound.call_control_id);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.state, "ended");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(
    flow.fake.commands.some(
      (item) => item.type === "hangup" && item.call_control_id === agentFake.call_control_id,
    ),
    true,
  );
  flow.assertNoDuplicateCommands();
});

test("flow: caller hangs up while waiting for staff acceptance", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  flow.fake.simulateAnswer(agentFake.call_control_id, { machineDetectionResult: null });
  await flow.pump();
  assert.equal(flow.call(callId).acceptance_required, true);
  flow.fake.simulateHangup(inbound.call_control_id);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.state, "ended");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(
    flow.fake.commands.some(
      (item) => item.type === "hangup" && item.call_control_id === agentFake.call_control_id,
    ),
    true,
  );
  flow.assertNoDuplicateCommands();
});

test("flow: caller hangs up on a held external call; staff wraps up", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: false });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  flow.fake.simulateAnswer(agentFake.call_control_id, { machineDetectionResult: "human" });
  await flow.pump();
  assert.equal(flow.call(callId).state, "bridged");
  await flow.submit({ type: "call.hold", callId });
  await flow.pump();
  assert.equal(flow.call(callId).state, "held");
  flow.fake.simulateHangup(inbound.call_control_id);
  await flow.pump();
  const call = flow.call(callId);
  assert.equal(call.state, "ended");
  assert.equal(call.held, false);
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");
  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved" });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow: caller hangs up on a bridged browser call; staff wraps up", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const { callId, customerCc } = await bridgeBrowserInbound(flow);
  flow.fake.simulateHangup(customerCc);
  await flow.pump();
  const call = flow.call(callId);
  assert.equal(call.state, "ended");
  assert.equal(flow.read()["agent:agt_maya"].softphone_notice?.code, "caller_hangup");
  assert.equal(flow.relay.lastFor(callId).body.end, true);
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");
  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved" });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow: caller hangs up during outbound customer dialing; staff freed and no wrap-up", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: false });
  await flow.submit({
    type: "call.startOutbound",
    input: { agentId: "agt_maya", destination: DESTINATION },
  });
  await flow.pump();
  const callId = flow.onlyCallId();
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  flow.fake.simulateAnswer(agentFake.call_control_id, { machineDetectionResult: "human" });
  await flow.pump();
  const customerFake = fakeCallTo(flow.fake, DESTINATION);
  flow.fake.simulateHangup(customerFake.call_control_id, "normal_clearing");
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.state, "ended");
  assert.equal(history.call.failure_reason, "normal_clearing");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow: Center reopened from its store at every browser call step sends each command once", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.beReady("agt_maya");
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  const rawInit = flow.fake.drainWebhooks();
  assert.equal(rawInit.length, 1);
  await flow.deliverWebhook(rawInit[0]);
  await flow.reopen();
  assert.equal(Object.values(flow.read()).filter((value) => value?.ivr_prompted).length, 0);
  await flow.pump();
  assert.equal(Object.values(flow.read()).filter((value) => value?.ivr_prompted).length, 1);
  const callId = flow.onlyCallId();
  assert.equal(flow.call(callId).state, "ivr");
  assert.equal(flow.fake.commands.filter((item) => item.type === "answer").length, 1);
  assert.equal(flow.fake.commands.filter((item) => item.type === "gather_using_speak").length, 1);

  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  assert.equal(flow.call(callId).state, "agent_ringing");
  await flow.reopen();
  assert.equal(flow.call(callId).state, "agent_ringing");
  const relayBeforeAnswer = flow.relay.controlsFor(callId).length;
  await flow.relayEvent("telnyx_connected", callId);
  await flow.reopen();
  await flow.pump();
  assert.equal(flow.call(callId).stream_state, "started");
  assert.equal(flow.relay.controlsFor(callId).length, relayBeforeAnswer + 1);

  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await flow.reopen();
  await flow.pump();
  assert.equal(flow.call(callId).state, "bridged");
  assert.equal(flow.relay.controlsFor(callId).length, relayBeforeAnswer + 2);

  await flow.submit({ type: "call.hold", callId });
  await flow.reopen();
  await flow.pump();
  assert.equal(flow.call(callId).state, "held");
  assert.equal(
    flow.relay.controlsFor(callId).filter((entry) => entry.body.hold === true).length,
    3,
    "entry hold, connected replay hold and the staff hold are all sent",
  );

  await flow.submit({ type: "call.unhold", callId });
  await flow.reopen();
  await flow.pump();
  assert.equal(flow.call(callId).state, "bridged");
  const controls = flow.relay.controlsFor(callId);
  assert.equal(controls.at(-1).body.hold, false);
  assert.equal(controls.filter((entry) => entry.body.hold === true).length, 3);

  await flow.submit({ type: "call.hangup", callId, options: { actor: "staff" } });
  await flow.reopen();
  await flow.pump();
  assert.equal(flow.call(callId).state, "ended");
  assert.equal(
    flow.relay.controlsFor(callId).filter((entry) => entry.body.end === true).length,
    1,
  );
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");

  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved", notes: "reopen" });
  await flow.reopen();
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(flow.fake.commands.filter((item) => item.type === "duplicate_ignored").length, 0);
  assert.equal(flow.fake.commands.filter((item) => item.type === "answer").length, 1);
  assert.equal(flow.fake.commands.filter((item) => item.type === "gather_using_speak").length, 1);
  assert.equal(flow.fake.commands.filter((item) => item.type === "streaming_start").length, 1);
});

test("flow: Center reopened at every external call step continues from saved records once", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  assert.equal(flow.call(callId).state, "ivr");
  await flow.reopen();

  flow.fake.pressDigits(inbound.call_control_id, "1");
  const rawDtmf = flow.fake.drainWebhooks();
  for (const raw of rawDtmf) await flow.deliverWebhook(raw);
  await flow.reopen();
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  assert.equal(flow.fake.commands.filter((item) => item.type === "dial").length, 1);
  await flow.reopen();

  flow.fake.simulateAnswer(agentFake.call_control_id, { machineDetectionResult: null });
  const rawAnswer = flow.fake.drainWebhooks();
  for (const raw of rawAnswer) await flow.deliverWebhook(raw);
  await flow.reopen();
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "agent_answered");
  assert.equal(call.acceptance_required, true);
  const agentPrompts = flow.fake.commands.filter(
    (item) =>
      item.type === "speak" &&
      item.call_control_id === agentFake.call_control_id &&
      /Press 1 to accept/.test(item.body?.payload ?? ""),
  );
  assert.equal(agentPrompts.length, 1);
  await flow.reopen();

  flow.fake.pressDigits(agentFake.call_control_id, "1");
  const rawAccept = flow.fake.drainWebhooks();
  for (const raw of rawAccept) await flow.deliverWebhook(raw);
  await flow.reopen();
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.ok(call.connected_at);
  assert.equal(flow.fake.conferences.size, 1);
  await flow.reopen();
  assert.equal(flow.call(callId).state, "bridged");
  await flow.submit({ type: "call.hangup", callId, options: { actor: "staff" } });
  await flow.reopen();
  await flow.pump();
  assert.equal(flow.call(callId).state, "ended");
  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved" });
  await flow.reopen();
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(flow.fake.commands.filter((item) => item.type === "duplicate_ignored").length, 0);
});

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitUntil(check, { tries = 400, gap = 5 } = {}) {
  for (let index = 0; index < tries; index += 1) {
    if (check()) return;
    await sleep(gap);
  }
  throw new Error("waitUntil timed out");
}

function callIdByCaller(flow, number) {
  const found = Object.entries(flow.read()).find(
    ([key, value]) => key.startsWith("call:") && value?.caller_number === number,
  );
  assert.ok(found, `expected a live call from ${number}`);
  return found[0].slice("call:".length);
}

test("flow: a slow Telnyx dial for one call does not hold up another call", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: true });
  const callerTwo = "+12028675311";
  const inboundOne = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  const inboundTwo = flow.fake.simulateInboundCall({ from: callerTwo, to: SERVICE });
  await flow.pump();
  const callIdOne = callIdByCaller(flow, CALLER);
  const callIdTwo = callIdByCaller(flow, callerTwo);

  flow.fake.delayNext({
    method: "POST",
    pathEquals: "/v2/calls",
    bodyIncludes: "+12127654321",
    delayMs: 1200,
  });
  flow.fake.pressDigits(inboundOne.call_control_id, "1");
  flow.fake.pressDigits(inboundTwo.call_control_id, "2");
  const routed = flow.fake.drainWebhooks();
  for (const raw of routed) await flow.deliverWebhook(raw);
  assert.equal(flow.call(callIdOne).state, "agent_ringing");
  assert.equal(flow.call(callIdOne).agent_id, "agt_maya");
  assert.equal(flow.call(callIdTwo).state, "agent_ringing");
  assert.equal(flow.call(callIdTwo).agent_id, "agt_luis");

  let slowDone = false;
  const slowPump = flow.pump().then(() => {
    slowDone = true;
  });
  await waitUntil(() => {
    const luisFake = [...flow.fake.calls.values()].find(
      (call) => call.to === "+12127654322" && call.direction === "outgoing",
    );
    if (!luisFake) return false;
    return Object.values(flow.read()).some(
      (value) =>
        value &&
        value.work_item_id === callIdTwo &&
        value.leg_role === "agent" &&
        value.call_control_id === luisFake.call_control_id,
    );
  });
  const luisFake = fakeCallTo(flow.fake, "+12127654322");

  flow.fake.simulateAnswer(luisFake.call_control_id, { machineDetectionResult: "human" });
  await flow.pump();

  assert.equal(flow.call(callIdTwo).state, "bridged");
  assert.ok(flow.call(callIdTwo).connected_at);
  assert.equal(flow.call(callIdOne).state, "agent_ringing");
  assert.equal(slowDone, false, "call two finished while call one's dial request was still pending");

  await slowPump;
  assert.equal(slowDone, true);
  assert.equal(flow.call(callIdOne).state, "agent_ringing");
  const mayaFake = fakeCallTo(flow.fake, "+12127654321");
  await waitUntil(() =>
    Object.values(flow.read()).some(
      (value) =>
        value &&
        value.work_item_id === callIdOne &&
        value.leg_role === "agent" &&
        value.call_control_id === mayaFake.call_control_id,
    ),
  );

  await flow.submit({ type: "call.hangup", callId: callIdTwo, options: { actor: "staff" } });
  await flow.pump();
  await flow.submit({ type: "call.dispose", callId: callIdTwo, disposition: "Resolved" });
  await flow.pump();
  flow.fake.simulateHangup(inboundOne.call_control_id);
  await flow.pump();
  assert.equal(flow.read()["agent:agt_luis"].status, "Available");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(flow.fake.commands.filter((item) => item.type === "duplicate_ignored").length, 0);
});

test("flow: duplicate webhooks delivered twice act once and late copies change nothing", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.beReady("agt_maya");
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  const customerCc = inbound.call_control_id;
  const initEvents = flow.fake.drainWebhooks();
  assert.equal(initEvents.length, 1);
  assert.equal(initEvents[0].data.event_type, "call.initiated");
  const firstInit = await flow.deliverWebhook(initEvents[0]);
  assert.equal(firstInit.duplicate, false);
  const secondInit = await flow.deliverWebhook(initEvents[0]);
  assert.equal(secondInit.duplicate, true);
  assert.equal(secondInit.version, firstInit.version);
  const initVersion = flow.center.version;
  const freshInit = await flow.deliverWebhook(
    flow.fake.wrapEvent("call.initiated", initEvents[0].data.payload),
  );
  assert.equal(freshInit.version, initVersion);
  assert.equal(freshInit.result.duplicate, true);
  await flow.pump();
  const callId = flow.onlyCallId();
  assert.equal(flow.call(callId).state, "ivr");
  assert.equal(flow.fake.commands.filter((item) => item.type === "answer").length, 1);
  assert.equal(flow.fake.commands.filter((item) => item.type === "gather_using_speak").length, 1);

  flow.fake.pressDigits(customerCc, "1");
  const dtmfEvents = flow.fake.drainWebhooks();
  assert.equal(dtmfEvents.length, 2);
  const dtmfEvent = dtmfEvents.find((event) => event.data.event_type === "call.dtmf.received");
  assert.ok(dtmfEvent, "call.dtmf.received is emitted");
  assert.equal(
    dtmfEvents.some((event) => event.data.event_type === "call.gather.ended"),
    true,
    "the active gather now emits its documented call.gather.ended event",
  );
  const firstDtmf = await flow.deliverWebhook(dtmfEvent);
  assert.equal(firstDtmf.duplicate, false);
  const routedVersion = flow.center.version;
  const secondDtmf = await flow.deliverWebhook(dtmfEvent);
  assert.equal(secondDtmf.duplicate, true);
  assert.equal(secondDtmf.version, routedVersion);
  const freshDtmf = await flow.deliverWebhook(
    flow.fake.wrapEvent("call.dtmf.received", dtmfEvent.data.payload),
  );
  assert.equal(freshDtmf.version, routedVersion);
  await flow.pump();
  assert.equal(flow.call(callId).state, "agent_ringing");
  assert.equal(flow.fake.commands.filter((item) => item.type === "streaming_start").length, 1);

  await flow.relayEvent("telnyx_connected", callId);
  await flow.pump();
  assert.equal(flow.call(callId).stream_state, "started");
  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await flow.pump();
  assert.equal(flow.call(callId).state, "bridged");

  flow.fake.simulateHangup(customerCc);
  const hangRaw = flow.fake
    .drainWebhooks()
    .find((event) => event.data.event_type === "call.hangup");
  assert.ok(hangRaw);
  const firstHang = await flow.deliverWebhook(hangRaw);
  assert.equal(firstHang.duplicate, false);
  const secondHang = await flow.deliverWebhook(hangRaw);
  assert.equal(secondHang.duplicate, true);
  const endedVersion = flow.center.version;
  const freshHang = await flow.deliverWebhook(
    flow.fake.wrapEvent("call.hangup", hangRaw.data.payload),
  );
  assert.equal(freshHang.version, endedVersion);
  await flow.pump();
  assert.equal(flow.call(callId).state, "ended");
  const endControls = () =>
    flow.relay.controlsFor(callId).filter((entry) => entry.body?.end === true);
  assert.equal(endControls().length, 1);

  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved" });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  const doneVersion = flow.center.version;
  const lateDtmf = await flow.deliverWebhook(
    flow.fake.wrapEvent("call.dtmf.received", dtmfEvents[0].data.payload),
  );
  const lateHang = await flow.deliverWebhook(
    flow.fake.wrapEvent("call.hangup", hangRaw.data.payload),
  );
  assert.equal(lateDtmf.version, doneVersion);
  assert.equal(lateHang.version, doneVersion);
  assert.equal(endControls().length, 1);
  assert.ok(flow.read()[`history:${callId}`]);
  flow.assertNoDuplicateCommands();
});

test("flow: out-of-order and stale webhooks cannot reroute, re-answer or bridge twice", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  const customerCc = inbound.call_control_id;
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(customerCc, "1");
  await flow.pump();
  assert.equal(flow.call(callId).state, "agent_ringing");
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  const agentCc = agentFake.call_control_id;

  // A stray press 1 from the staff phone before it answers is ignored.
  flow.fake.pressDigits(agentCc, "1");
  await flow.pump();
  assert.equal(flow.call(callId).state, "agent_ringing");
  assert.equal(Boolean(flow.call(callId).acceptance_required), false);
  assert.equal(
    flow.fake.commands.some(
      (item) => item.type === "speak" && item.call_control_id === agentCc,
    ),
    false,
  );

  // The staff phone answers; the acceptance prompt is saved and sent.
  flow.fake.simulateAnswer(agentCc, { machineDetectionResult: null });
  const answerEvents = flow.fake.drainWebhooks();
  const answerRaw = answerEvents.find((event) => event.data.event_type === "call.answered");
  assert.ok(answerRaw);
  await flow.deliverWebhook(answerRaw);
  await flow.runSenderOnce(Date.now());
  let call = flow.call(callId);
  assert.equal(call.state, "agent_answered");
  assert.equal(call.acceptance_required, true);
  const promptCount = () =>
    flow.fake.commands.filter(
      (item) =>
        item.type === "speak" &&
        item.call_control_id === agentCc &&
        /Press 1 to accept/.test(item.body?.payload ?? ""),
    ).length;
  assert.equal(promptCount(), 1);

  // A stale gather.ended for the IVR after routing is ignored.
  const beforeStale = flow.center.version;
  const staleGather = await flow.deliverWebhook(
    flow.fake.wrapEvent("call.gather.ended", {
      call_control_id: customerCc,
      digits: "1",
      status: "valid",
      client_state: null,
    }),
  );
  assert.equal(staleGather, null);
  assert.equal(flow.center.version, beforeStale);

  // Press 1 acceptance arrives before the prompt's speak.ended webhook.
  flow.fake.pressDigits(agentCc, "1");
  const afterDtmf = flow.fake.drainWebhooks();
  const acceptDtmf = afterDtmf.find((event) => event.data.event_type === "call.dtmf.received");
  const promptEnded = afterDtmf.find((event) => event.data.event_type === "call.speak.ended");
  assert.ok(acceptDtmf);
  assert.ok(promptEnded);
  await flow.deliverWebhook(acceptDtmf);
  await flow.deliverWebhook(promptEnded);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.ok(call.connected_at);
  assert.equal(flow.fake.conferences.size, 1);
  assert.equal(promptCount(), 1);
  const bridgedVersion = flow.center.version;

  // Late copies of the answer and acceptance digit cannot bridge again.
  const dupAnswer = await flow.deliverWebhook(
    flow.fake.wrapEvent("call.answered", answerRaw.data.payload),
  );
  const dupDtmf = await flow.deliverWebhook(
    flow.fake.wrapEvent("call.dtmf.received", acceptDtmf.data.payload),
  );
  assert.equal(dupAnswer.version, bridgedVersion);
  assert.equal(dupDtmf.version, bridgedVersion);
  assert.equal(promptCount(), 1);
  assert.equal(flow.fake.conferences.size, 1);

  flow.fake.simulateHangup(customerCc);
  const hangRaw = flow.fake
    .drainWebhooks()
    .find((event) => event.data.event_type === "call.hangup");
  assert.ok(hangRaw);
  const firstHang = await flow.deliverWebhook(hangRaw);
  const secondHang = await flow.deliverWebhook(hangRaw);
  assert.equal(secondHang.duplicate, true);
  const endedVersion = flow.center.version;
  const freshHang = await flow.deliverWebhook(
    flow.fake.wrapEvent("call.hangup", hangRaw.data.payload),
  );
  assert.equal(freshHang.version, endedVersion);
  await flow.pump();
  assert.equal(flow.call(callId).state, "ended");
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");
  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved" });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");

  const afterHistory = flow.center.version;
  const lateEnded = await flow.deliverWebhook(
    flow.fake.wrapEvent("call.speak.ended", promptEnded.data.payload),
  );
  assert.equal(lateEnded, null);
  assert.equal(flow.center.version, afterHistory);
  flow.assertNoDuplicateCommands();
});

test("flow: browser stream opens at line entry and premature streaming events are ignored", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.beReady("agt_maya");
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  const customerCc = inbound.call_control_id;
  await flow.pump();
  const callId = flow.onlyCallId();
  assert.equal(flow.call(callId).state, "ivr");

  // A premature streaming.started while the caller is still in the IVR is ignored.
  const ivrVersion = flow.center.version;
  const prematureIvr = await flow.deliverWebhook(
    flow.fake.wrapEvent("streaming.started", { call_control_id: customerCc }),
  );
  assert.equal(prematureIvr.version, ivrVersion);
  assert.equal(flow.call(callId).stream_state ?? null, null);

  // Routing to a line opens the stream at once and stops the menu voice.
  flow.fake.pressDigits(customerCc, "1");
  await flow.pump();
  assert.equal(flow.call(callId).state, "agent_ringing");
  // streaming_start emits the documented streaming.started event from the fake.
  assert.equal(flow.call(callId).stream_state, "started");
  assert.equal(flow.call(callId).caller_speech.state, "none");
  assert.equal(
    flow.fake.commands.filter((item) => item.type === "streaming_start").length,
    1,
  );
  assert.equal(
    flow.fake.commands.some((item) => item.type === "playback_stop"),
    true,
  );

  await flow.relayEvent("telnyx_connected", callId);
  await flow.pump();
  assert.equal(flow.call(callId).stream_state, "started");
  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await flow.pump();
  assert.equal(flow.call(callId).state, "bridged");
  await flow.submit({ type: "call.hangup", callId, options: { actor: "staff" } });
  await flow.pump();
  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved" });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow: inbound staff phone nobody answers and the caller rings the next staff phone", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: false });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  assert.equal(flow.call(callId).state, "agent_ringing");
  assert.equal(flow.call(callId).agent_id, "agt_maya");
  const mayaFake = fakeCallTo(flow.fake, "+12127654321");

  flow.fake.simulateHangup(mayaFake.call_control_id, "no_answer");
  await flow.pump();
  const call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(flow.read()["agent:agt_luis"].status, "Busy");
  const luisFake = fakeCallTo(flow.fake, "+12127654322");
  assert.ok(luisFake);

  flow.fake.simulateHangup(inbound.call_control_id);
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()["agent:agt_luis"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow: caller hangs up while queued with no staff phone ringing", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: false, requireAcceptance: false });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  const callId = flow.onlyCallId();
  const queued = flow.call(callId);
  assert.equal(queued.state, "queued");
  assert.equal(queued.offered_agent_id, "agt_maya");
  assert.equal(fakeCallToMaybe(flow.fake, "+12127654321"), null);

  flow.fake.simulateHangup(inbound.call_control_id);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.state, "ended");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow: caller hangs up on a held browser call; relay ends once and staff wraps up", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const { callId, customerCc } = await bridgeBrowserInbound(flow);
  await flow.submit({ type: "call.hold", callId });
  await flow.pump();
  assert.equal(flow.call(callId).state, "held");
  assert.equal(flow.relay.lastFor(callId).body.hold, true);

  flow.fake.simulateHangup(customerCc);
  await flow.pump();
  const call = flow.call(callId);
  assert.equal(call.state, "ended");
  assert.equal(call.held, false);
  assert.equal(
    flow.relay.controlsFor(callId).filter((entry) => entry.body?.end === true).length,
    1,
  );
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");
  await flow.submit({ type: "call.dispose", callId, disposition: "Resolved" });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(
    flow.relay.controlsFor(callId).filter((entry) => entry.body?.hold === true).length,
    3,
    "entry hold, connected replay hold and the staff hold are all sent",
  );
  flow.assertNoDuplicateCommands();
});

test("flow lines: caller waits with hold and position, presses 1, callback saved then hangup after confirm clip", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "3");
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_triage");
  const entryControl = flow.relay.controlsFor(callId).find((entry) => entry.body?.hold === true);
  assert.ok(entryControl, "the caller enters the line on hold");
  // The fake emits streaming.started when the line-entry stream starts.
  assert.equal(call.stream_state, "started");

  await flow.tickAt(Date.now() + 10001);
  call = flow.call(callId);
  assert.equal(call.say_active, true);
  assert.equal(call.last_position, 1);
  const positionControl = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("position_1"));
  assert.ok(positionControl, "position clip goes over the sound body");
  assert.ok(positionControl.body.say_id);
  assert.deepEqual(positionControl.body.say, ["position_1", "callback_offer"]);

  await flow.relayEvent("say_done", callId, {
    say_id: positionControl.body.say_id,
    reason: "ended",
    clips: positionControl.body.say,
  });
  await flow.pump();
  assert.equal(flow.call(callId).say_active, false);

  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  call = flow.call(callId);
  const callbackKey = Object.keys(flow.read()).find((key) => key.startsWith("callback:"));
  assert.ok(callbackKey, "callback row created after key 1");
  assert.equal(call.disposition, "Callback requested");
  assert.equal(call.close_after_clips, true);
  const confirmControl = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("callback_confirm"));
  assert.ok(confirmControl);

  await flow.relayEvent("say_done", callId, {
    say_id: confirmControl.body.say_id,
    reason: "ended",
    clips: confirmControl.body.say,
  });
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const confirmHistory = flow.read()[`history:${callId}`];
  assert.ok(confirmHistory);
  assert.equal(
    confirmHistory.events.some((event) => event.type === "call_ended"),
    true,
    "closing-clip hangup settles the waiting call through lines",
  );
  assert.equal(flow.read()[callbackKey].status, "pending");
  flow.assertNoDuplicateCommands();
});

test("flow lines: hidden caller typing while queued is cancelled by staff Answer with no callback saved", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const inbound = flow.fake.simulateInboundCall({ from: "anonymous", to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_intake");
  assert.equal(call.caller_number, "anonymous");
  await flow.relayEvent("telnyx_connected", callId);
  await flow.pump();
  assert.equal(flow.call(callId).stream_state, "started");

  await flow.relayEvent("dtmf", callId, { digit: "1" });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.typed_mode, "entry");
  assert.equal(call.typed_digits, "");
  assert.equal(call.typed_tries, 1);
  assert.equal(call.say_active, true);
  const prompt = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("type_number_prompt"));
  assert.ok(prompt, "hidden caller hears the typed number prompt");

  for (const digit of ["4", "1", "5"]) {
    await flow.relayEvent("dtmf", callId, { digit });
  }
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.typed_mode, "entry");
  assert.equal(call.typed_digits, "415");

  await flow.beReady("agt_maya");
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.typed_mode, "entry", "typing does not block the staff offer");

  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.equal(call.typed_mode, null);
  assert.equal(call.typed_digits, "");
  assert.equal(call.typed_tries, 0);
  assert.equal(call.typed_deadline, null);
  assert.equal(call.typed_closing, false);
  assert.equal(call.close_after_clips, false);
  assert.equal(call.say_active, false);
  assert.equal(
    Object.keys(flow.read()).some((key) => key.startsWith("callback:")),
    false,
    "no callback row saved from partial digits",
  );
  flow.assertNoDuplicateCommands();
});

test("flow lines: hidden caller types a callback number over relay DTMF, saves it, and hangs up after confirm", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const inbound = flow.fake.simulateInboundCall({ from: "anonymous", to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "3");
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_triage");

  // Key 4 works like 1 and starts typed entry for a hidden caller.
  await flow.relayEvent("dtmf", callId, { digit: "4" });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.typed_mode, "entry");
  assert.equal(call.typed_tries, 1);
  assert.equal(call.typed_closing, false);
  assert.equal(call.say_active, true);
  const prompt = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("type_number_prompt"));
  assert.ok(prompt);

  const beforeDone = Date.parse(call.typed_deadline);
  await flow.relayEvent("say_done", callId, {
    say_id: prompt.body.say_id,
    reason: "ended",
    clips: prompt.body.say,
  });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.say_active, false);
  assert.ok(Date.parse(call.typed_deadline) >= beforeDone, "say_done extends the typing silence deadline");

  for (const digit of "4155550123") {
    await flow.relayEvent("dtmf", callId, { digit });
  }
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.typed_mode, "entry");
  assert.equal(call.typed_digits, "4155550123");

  await flow.relayEvent("dtmf", callId, { digit: "#" });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.typed_mode, "confirm");
  const readBack = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("callback_confirm_prompt"));
  assert.ok(readBack);
  assert.deepEqual(readBack.body.say, [
    "4", "1", "5", "5", "5", "5", "0", "1", "2", "3", "callback_confirm_prompt",
  ]);
  assert.equal(
    Object.keys(flow.read()).some((key) => key.startsWith("callback:")),
    false,
    "no row before the caller accepts the read-back",
  );

  await flow.relayEvent("say_done", callId, {
    say_id: readBack.body.say_id,
    reason: "ended",
    clips: readBack.body.say,
  });
  await flow.pump();
  assert.equal(flow.call(callId).typed_mode, "confirm");

  await flow.relayEvent("dtmf", callId, { digit: "1" });
  await flow.pump();
  call = flow.call(callId);
  const callbackKey = Object.keys(flow.read()).find((key) => key.startsWith("callback:"));
  assert.ok(callbackKey, "typed callback row saved on read-back accept");
  const callback = flow.read()[callbackKey];
  assert.equal(callback.phone, "+14155550123");
  assert.equal(callback.source, "caller_typed");
  assert.equal(callback.source_call_id, callId);
  assert.equal(callback.status, "pending");
  assert.equal(call.disposition, "Callback requested");
  assert.equal(call.typed_mode, null);
  assert.equal(call.say_active, true);
  assert.equal(call.close_after_clips, true);
  const confirm = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("callback_confirm"));
  assert.ok(confirm);

  await flow.relayEvent("say_done", callId, {
    say_id: confirm.body.say_id,
    reason: "ended",
    clips: confirm.body.say,
  });
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()[callbackKey].status, "pending");
  flow.assertNoDuplicateCommands();
});

test("flow lines: closed line plays after hours clips, hidden caller key starts typed closing and hangs up after confirm", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.submit({
    type: "lines:save_settings",
    lineId: "q_triage",
    settings: { business_hours: { days: [] } },
  });
  const inbound = flow.fake.simulateInboundCall({ from: "anonymous", to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "3");
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "ivr");
  assert.equal(call.line_id, "q_triage");
  assert.equal(call.queue_id, null);
  assert.equal(call.close_after_clips, true);
  const closing = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("after_hours"));
  assert.ok(closing);
  assert.deepEqual(closing.body.say, ["after_hours", "type_number_offer", "closing"]);

  await flow.relayEvent("dtmf", callId, { digit: "4" });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.typed_mode, "entry");
  assert.equal(call.typed_closing, true);
  assert.equal(call.close_after_clips, false);
  const prompt = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("type_number_prompt"));
  assert.ok(prompt, "a new say list replaces the closing clips");

  for (const digit of "2125550199") {
    await flow.relayEvent("dtmf", callId, { digit });
  }
  await flow.relayEvent("dtmf", callId, { digit: "#" });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.typed_mode, "confirm");
  assert.equal(call.typed_digits, "2125550199");
  await flow.relayEvent("dtmf", callId, { digit: "1" });
  await flow.pump();
  call = flow.call(callId);
  const callbackKey = Object.keys(flow.read()).find((key) => key.startsWith("callback:"));
  assert.ok(callbackKey);
  assert.equal(flow.read()[callbackKey].phone, "+12125550199");
  assert.equal(flow.read()[callbackKey].source, "caller_typed");
  assert.equal(call.close_after_clips, true);
  const confirm = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("callback_confirm"));
  assert.ok(confirm);

  await flow.relayEvent("say_done", callId, {
    say_id: confirm.body.say_id,
    reason: "ended",
    clips: confirm.body.say,
  });
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()[callbackKey].status, "pending");
  flow.assertNoDuplicateCommands();
});

test("flow lines: waiting caller hears the offer, is answered, held, muted, hung up, wrapped up, and the next caller is offered", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const inbound1 = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId1 = flow.onlyCallId();
  flow.fake.pressDigits(inbound1.call_control_id, "1");
  await flow.pump();
  await flow.relayEvent("telnyx_connected", callId1);
  await flow.pump();
  let call1 = flow.call(callId1);
  assert.equal(call1.state, "queued");
  assert.equal(call1.queue_id, "q_intake");
  assert.equal(call1.stream_state, "started");

  await flow.tickAt(Date.now() + 10001);
  call1 = flow.call(callId1);
  assert.equal(call1.say_active, true);
  assert.equal(call1.last_position, 1);
  const positionClip = flow.relay
    .controlsFor(callId1)
    .filter((entry) => Array.isArray(entry.body?.say))
    .at(-1);
  assert.deepEqual(positionClip.body.say, ["position_1", "callback_offer"]);
  await flow.relayEvent("say_done", callId1, {
    say_id: positionClip.body.say_id,
    reason: "ended",
    clips: positionClip.body.say,
  });
  await flow.pump();
  assert.equal(flow.call(callId1).say_active, false);

  await flow.beReady("agt_maya");
  await flow.pump();
  call1 = flow.call(callId1);
  assert.equal(call1.state, "agent_ringing");
  assert.equal(call1.agent_id, "agt_maya");
  assert.equal(call1.say_active, false);

  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId: callId1 });
  await flow.pump();
  call1 = flow.call(callId1);
  assert.equal(call1.state, "bridged");
  assert.ok(call1.connected_at);
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");
  assert.deepEqual(flow.relay.lastFor(callId1).body.talk, ["agt_maya"]);
  assert.equal(flow.relay.lastFor(callId1).body.hold, false);

  await flow.submit({ type: "call.hold", callId: callId1 });
  await flow.pump();
  assert.equal(flow.call(callId1).state, "held");
  assert.equal(flow.relay.lastFor(callId1).body.hold, true);
  await flow.submit({ type: "call.unhold", callId: callId1 });
  await flow.pump();
  assert.equal(flow.call(callId1).state, "bridged");
  assert.equal(flow.relay.lastFor(callId1).body.hold, false);

  await flow.submit({ type: "call.mute", callId: callId1, muted: true });
  await flow.pump();
  assert.equal(flow.call(callId1).muted, true);
  await flow.submit({ type: "call.mute", callId: callId1, muted: false });
  await flow.pump();
  assert.equal(flow.call(callId1).muted, false);

  await flow.submit({ type: "call.sendDtmf", callId: callId1, digits: "3" });
  await flow.pump();
  assert.equal(
    flow.fake.commands.some((item) => item.type === "send_dtmf" && item.body?.digits === "3"),
    true,
    "DTMF on the active call goes to the customer leg",
  );

  const inbound2 = flow.fake.simulateInboundCall({ from: "+12125550188", to: SERVICE });
  await flow.pump();
  const callId2 = Object.entries(flow.read()).find(
    ([key, value]) => key.startsWith("call:") && value?.caller_number === "+12125550188",
  )?.[0].slice("call:".length);
  assert.ok(callId2);
  flow.fake.pressDigits(inbound2.call_control_id, "1");
  await flow.pump();
  let call2 = flow.call(callId2);
  assert.equal(call2.state, "queued");
  assert.equal(call2.queue_id, "q_intake");
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");

  await flow.submit({ type: "call.hangup", callId: callId1, options: { actor: "staff" } });
  await flow.pump();
  assert.equal(flow.call(callId1).state, "ended");
  assert.equal(flow.relay.lastFor(callId1).body.end, true);
  await flow.submit({
    type: "call.dispose",
    callId: callId1,
    disposition: "Resolved",
    notes: "whole call",
  });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId1}`]);
  call2 = flow.call(callId2);
  assert.equal(call2.state, "agent_ringing");
  assert.equal(call2.agent_id, "agt_maya");

  await flow.relayEvent("telnyx_connected", callId2);
  await flow.pump();
  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId: callId2 });
  await flow.pump();
  assert.equal(flow.call(callId2).state, "bridged");
  await flow.submit({ type: "call.hangup", callId: callId2, options: { actor: "staff" } });
  await flow.pump();
  await flow.submit({ type: "call.dispose", callId: callId2, disposition: "Resolved" });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId2}`]);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(
    Object.keys(flow.read()).filter((key) => key.startsWith("call:")).length,
    0,
  );
  flow.assertNoDuplicateCommands();
});

test("flow lines: Center reopened at every hidden-number typing and clip step saves one callback and sends each command once", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const inbound = flow.fake.simulateInboundCall({ from: "anonymous", to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  await flow.reopen();

  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  await flow.reopen();
  let call = flow.call(callId);
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_intake");

  await flow.relayEvent("telnyx_connected", callId);
  await flow.pump();
  await flow.reopen();
  assert.equal(flow.call(callId).stream_state, "started");

  await flow.tickAt(Date.now() + 10001);
  await flow.reopen();
  call = flow.call(callId);
  assert.equal(call.say_active, true);
  assert.equal(call.last_position, 1);
  const positionClip = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say))
    .at(-1);
  assert.deepEqual(positionClip.body.say, ["position_1", "type_number_offer"]);
  const saysAfterPosition = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say)).length;

  await flow.relayEvent("say_done", callId, {
    say_id: positionClip.body.say_id,
    reason: "ended",
    clips: positionClip.body.say,
  });
  await flow.pump();
  await flow.reopen();
  assert.equal(flow.call(callId).say_active, false);

  await flow.relayEvent("dtmf", callId, { digit: "1" });
  await flow.pump();
  await flow.reopen();
  call = flow.call(callId);
  assert.equal(call.typed_mode, "entry");
  assert.equal(call.typed_digits, "");
  assert.equal(call.typed_tries, 1);
  assert.equal(call.say_active, true);
  assert.equal(
    flow.relay.controlsFor(callId).filter((entry) => Array.isArray(entry.body?.say)).length,
    saysAfterPosition + 1,
  );

  for (const digit of ["4", "1", "5"]) {
    await flow.relayEvent("dtmf", callId, { digit });
  }
  await flow.pump();
  await flow.reopen();
  assert.equal(flow.call(callId).typed_digits, "415");

  for (const digit of "5550123") {
    await flow.relayEvent("dtmf", callId, { digit });
  }
  await flow.pump();
  await flow.reopen();
  call = flow.call(callId);
  assert.equal(call.typed_mode, "entry");
  assert.equal(call.typed_digits, "4155550123");

  await flow.relayEvent("dtmf", callId, { digit: "#" });
  await flow.pump();
  await flow.reopen();
  call = flow.call(callId);
  assert.equal(call.typed_mode, "confirm");
  const readBack = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say))
    .at(-1);
  assert.deepEqual(readBack.body.say, [
    "4", "1", "5", "5", "5", "5", "0", "1", "2", "3", "callback_confirm_prompt",
  ]);
  const saysAfterReadBack = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say)).length;

  await flow.relayEvent("say_done", callId, {
    say_id: readBack.body.say_id,
    reason: "ended",
    clips: readBack.body.say,
  });
  await flow.pump();
  await flow.reopen();
  assert.equal(flow.call(callId).typed_mode, "confirm");

  await flow.relayEvent("dtmf", callId, { digit: "1" });
  await flow.pump();
  await flow.reopen();
  call = flow.call(callId);
  const callbackKeys = Object.keys(flow.read()).filter((key) => key.startsWith("callback:"));
  assert.equal(callbackKeys.length, 1);
  const callback = flow.read()[callbackKeys[0]];
  assert.equal(callback.phone, "+14155550123");
  assert.equal(callback.source, "caller_typed");
  assert.equal(callback.status, "pending");
  assert.equal(call.close_after_clips, true);
  assert.equal(
    flow.relay.controlsFor(callId).filter((entry) => Array.isArray(entry.body?.say)).length,
    saysAfterReadBack + 1,
  );

  const confirm = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say))
    .at(-1);
  await flow.relayEvent("say_done", callId, {
    say_id: confirm.body.say_id,
    reason: "ended",
    clips: confirm.body.say,
  });
  await flow.pump();
  await flow.reopen();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(
    Object.keys(flow.read()).filter((key) => key.startsWith("callback:")).length,
    1,
  );
  assert.equal(flow.read()[callbackKeys[0]].status, "pending");
  flow.assertNoDuplicateCommands();
  assert.equal(flow.fake.commands.filter((item) => item.type === "answer").length, 1);
  assert.equal(flow.fake.commands.filter((item) => item.type === "streaming_start").length, 1);
  assert.equal(flow.fake.commands.filter((item) => item.type === "hangup").length, 1);
});

test("flow: Center reopened at every callback step keeps one claim, one dial and completes the callback once", async (t) => {
  const flow = await startFlow(t, { softphone: false, autoRing: true, requireAcceptance: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  await flow.reopen();

  flow.fake.pressDigits(inbound.call_control_id, "4");
  await flow.pump();
  await flow.reopen();
  const callbackKey = Object.keys(flow.read()).find((key) => key.startsWith("callback:"));
  assert.ok(callbackKey);
  const callbackId = callbackKey.slice("callback:".length);
  assert.equal(flow.read()[callbackKey].status, "pending");
  const confirmControl = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("callback_confirm"));
  assert.ok(confirmControl);

  await flow.relayEvent("say_done", callId, {
    say_id: confirmControl.body.say_id,
    reason: "ended",
    clips: confirmControl.body.say,
  });
  await flow.pump();
  await flow.reopen();
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()[callbackKey].status, "pending");

  await flow.submit({ type: "callbacks:claim", callbackId, agentId: "agt_maya" });
  await flow.pump();
  await flow.reopen();
  const callbackCallId = flow.onlyCallId();
  assert.equal(flow.read()[callbackKey].status, "calling");
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");
  const agentFake = fakeCallTo(flow.fake, "+12127654321");
  assert.equal(flow.fake.commands.filter((item) => item.type === "dial").length, 1);

  flow.fake.simulateAnswer(agentFake.call_control_id, { machineDetectionResult: "human" });
  await flow.pump();
  await flow.reopen();
  const customerFakes = [...flow.fake.calls.values()].filter(
    (item) => item.to === CALLER && item.direction === "outgoing",
  );
  assert.equal(customerFakes.length, 1);

  flow.fake.simulateAnswer(customerFakes[0].call_control_id, {
    machineDetectionResult: "human",
  });
  await flow.pump();
  await flow.reopen();
  assert.equal(flow.call(callbackCallId).state, "bridged");

  await flow.submit({ type: "call.hangup", callId: callbackCallId, options: { actor: "staff" } });
  await flow.pump();
  await flow.reopen();
  assert.equal(flow.call(callbackCallId).state, "ended");
  assert.equal(flow.read()[callbackKey].status, "calling");

  await flow.submit({ type: "call.dispose", callId: callbackCallId, disposition: "Resolved" });
  await flow.pump();
  await flow.reopen();
  assert.ok(flow.read()[`history:${callbackCallId}`]);
  assert.equal(flow.read()[callbackKey].status, "completed");
  assert.equal(flow.read()[callbackKey].disposition, "Resolved");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
  assert.equal(flow.fake.commands.filter((item) => item.type === "dial").length, 2);
});

test("flow lines: caller with caller ID presses 1 during after-hours closing clips, cuts them and saves a callback", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.submit({
    type: "lines:save_settings",
    lineId: "q_triage",
    settings: { business_hours: { days: [] } },
  });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "3");
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "ivr");
  assert.equal(call.close_after_clips, true);
  const closing = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say))
    .at(-1);
  assert.deepEqual(closing.body.say, ["after_hours", "callback_offer", "closing"]);

  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  call = flow.call(callId);
  const callbackKey = Object.keys(flow.read()).find((key) => key.startsWith("callback:"));
  assert.ok(callbackKey);
  assert.equal(flow.read()[callbackKey].phone, CALLER);
  assert.equal(flow.read()[callbackKey].status, "pending");
  assert.equal(call.close_after_clips, true);
  assert.equal(call.disposition, "Callback requested");
  const confirm = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say))
    .at(-1);
  assert.ok(confirm.body.say.includes("callback_confirm"));
  assert.equal(confirm.body.say.includes("closing"), false, "the key cut the closing clip list");

  await flow.relayEvent("say_done", callId, {
    say_id: confirm.body.say_id,
    reason: "ended",
    clips: confirm.body.say,
  });
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.ok(flow.read()[`history:${callId}`]);
  assert.equal(flow.read()[callbackKey].status, "pending");
  flow.assertNoDuplicateCommands();
});

test("flow: a late menu key that arrives only in call.gather.ended routes the call once", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  for (const agentId of ["agt_maya", "agt_luis", "agt_priya"]) {
    await flow.submit({ type: "call.setAgentStatus", agentId, status: "Away" });
  }
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  assert.equal(flow.call(callId).state, "ivr");
  flow.fake.pressLateKey(inbound.call_control_id, "2");
  await flow.pump();
  const call = flow.call(callId);
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_referral");
  assert.equal(call.line_id, "q_referral");
  assert.equal(call.ivr_choice, "2");
  assert.equal(flow.call(callId).queue_id, "q_referral");
  flow.assertNoDuplicateCommands();
});

test("flow lines: menu key 4 on a full default line says only the callback confirmation", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.submit({
    type: "lines:save_settings",
    lineId: "q_intake",
    settings: { max_waiting: 0 },
  });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "4");
  await flow.pump();
  const call = flow.call(callId);
  assert.equal(call.line_result, "line_full");
  assert.equal(call.line_id, "q_intake");
  assert.equal(call.queue_id, null);
  assert.equal(call.disposition, "Callback requested");
  const says = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say));
  const confirm = says.find((entry) => entry.body.say.includes("callback_confirm"));
  assert.ok(confirm);
  assert.deepEqual(confirm.body.say, ["callback_confirm"]);
  const routeSpeech = says.filter((entry) =>
    entry.body.say.some((id) =>
      ["line_full", "after_hours", "callback_offer", "type_number_offer", "closing", "no_staff_offer"].includes(id),
    ),
  );
  assert.deepEqual(routeSpeech, [], "key 4 never plays the route speech before confirming");
  const callbackKey = Object.keys(flow.read()).find((key) => key.startsWith("callback:"));
  assert.ok(callbackKey);
  await flow.relayEvent("say_done", callId, {
    say_id: confirm.body.say_id,
    reason: "ended",
    clips: confirm.body.say,
  });
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.equal(flow.read()[callbackKey].status, "pending");
  flow.assertNoDuplicateCommands();
});

test("flow lines: after-hours menu key 4 confirms once, and key 1 on the closed line skips the repeated closed sentence", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.submit({
    type: "lines:save_settings",
    lineId: "q_intake",
    settings: { business_hours: { days: [] } },
  });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  let call = flow.call(callId);
  assert.equal(call.after_hours, true);
  assert.match(call.ivr_prompt, /^<speak>Our office is currently closed\./);
  assert.equal((call.ivr_prompt.match(/currently closed/g) || []).length, 1);
  assert.equal((call.ivr_prompt.match(/request a callback/g) || []).length, 1);
  assert.equal((call.ivr_prompt.match(/stay on the line/g) || []).length, 1);

  flow.fake.pressDigits(inbound.call_control_id, "4");
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.line_result, "line_closed");
  const says = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say));
  const confirm = says.find((entry) => entry.body.say.includes("callback_confirm"));
  assert.ok(confirm);
  assert.deepEqual(confirm.body.say, ["callback_confirm"]);
  assert.equal(
    says.some((entry) => entry.body.say.includes("after_hours") || entry.body.say.includes("closing")),
    false,
  );
  await flow.relayEvent("say_done", callId, {
    say_id: confirm.body.say_id,
    reason: "ended",
    clips: confirm.body.say,
  });
  await flow.pump();
  assert.ok(flow.read()[`history:${callId}`]);

  // A different caller chooses key 1 while the after-hours menu already said closed.
  await flow.submit({
    type: "call.setAgentStatus",
    agentId: "agt_maya",
    status: "Away",
  });
  await flow.submit({
    type: "call.setAgentStatus",
    agentId: "agt_luis",
    status: "Away",
  });
  const second = flow.fake.simulateInboundCall({ from: "+12028675311", to: SERVICE });
  await flow.pump();
  const secondId = Object.keys(flow.read())
    .filter((key) => key.startsWith("call:"))
    .map((key) => key.slice("call:".length))
    .find((id) => id !== callId);
  assert.ok(secondId);
  assert.equal(flow.call(secondId).after_hours, true);
  flow.fake.pressDigits(second.call_control_id, "1");
  await flow.pump();
  const closedCall = flow.call(secondId);
  assert.equal(closedCall.line_result, "line_closed");
  const closedSay = flow.relay
    .controlsFor(secondId)
    .filter((entry) => Array.isArray(entry.body?.say))
    .at(-1);
  assert.deepEqual(closedSay.body.say, ["callback_offer", "closing"]);
  flow.assertNoDuplicateCommands();
});

test("flow lines: a non-normal +1 caller pressing menu key 4 still hears the route closing words", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.submit({
    type: "lines:save_settings",
    lineId: "q_intake",
    settings: { max_waiting: 0 },
  });
  const inbound = flow.fake.simulateInboundCall({ from: "+19005550123", to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "4");
  await flow.pump();
  const call = flow.call(callId);
  assert.equal(call.disposition ?? null, null);
  assert.equal(call.line_result, "line_full");
  const closing = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say))
    .at(-1);
  assert.deepEqual(closing.body.say, ["line_full", "callback_offer", "closing"]);
  assert.equal(Object.keys(flow.read()).some((key) => key.startsWith("callback:")), false);
  flow.assertNoDuplicateCommands();
});

test("flow lines: relay telnyx_connected replay keeps the line clip list playing", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  await flow.submit({
    type: "lines:save_settings",
    lineId: "q_triage",
    settings: { business_hours: { days: [] } },
  });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "3");
  await flow.pump();
  const closing = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say))
    .at(-1);
  assert.deepEqual(closing.body.say, ["after_hours", "callback_offer", "closing"]);
  assert.equal(flow.call(callId).close_after_clips, true);

  await flow.relayEvent("telnyx_connected", callId);
  await flow.pump();
  const replay = flow.relay.lastFor(callId);
  assert.deepEqual(replay.body.say, closing.body.say, "replay keeps the clips the caller is hearing");
  assert.equal(replay.body.say_id, closing.body.say_id);

  await flow.relayEvent("say_done", callId, {
    say_id: replay.body.say_id,
    reason: "ended",
    clips: replay.body.say,
  });
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.ok(flow.read()[`history:${callId}`]);
  flow.assertNoDuplicateCommands();
});

// ---- Transfer whole calls through the Center with the fake Telnyx ----

const OUTSIDE_NUMBER = "+14155550199";

async function startTransferFlow(t, options = {}) {
  const flow = await startFlow(t, {
    softphone: true,
    autoRing: true,
    requireAcceptance: false,
    ...options,
  });
  await flow.beReady("agt_maya");
  await flow.beReady("agt_luis");
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  await flow.relayEvent("telnyx_connected", callId);
  await flow.pump();
  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await flow.pump();
  const call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.equal(call.agent_id, "agt_maya");
  return { flow, callId, customerCc: inbound.call_control_id };
}

test("flow transfers: send straight to Luis, hand over, both outcomes saved, call counted once", async (t) => {
  const { flow, callId } = await startTransferFlow(t);
  const started = await flow.submit({
    type: "transfer.start",
    callId,
    agentId: "agt_maya",
    kind: "send_straight",
    target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
  });
  assert.equal(started.result.ok, true);
  await flow.pump();
  let call = flow.call(callId);
  assert.ok(call.transfer);
  const transferId = call.transfer.id;
  assert.equal(call.transfer.state, "offering");
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].agent_id, "agt_maya");
  assert.equal(flow.read()["agent:agt_luis"].status, "Busy");
  assert.equal(flow.relay.lastFor(callId).body.hold, true);

  const answered = await flow.submit({
    type: "transfer.answer",
    callId,
    agentId: "agt_luis",
    transferId,
    socketConnected: true,
  });
  assert.equal(answered.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer.state, "accepting");
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(flow.relay.lastFor(callId).body.talk.includes("agt_luis"), true);

  const live = await flow.relayEvent("user_live", callId, { user: "agt_luis", transferId });
  assert.equal(live.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer, null);
  assert.equal(call.state, "bridged");
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(call.parts.length, 2);
  assert.ok(call.parts[0].ended_at);
  assert.equal(call.parts[0].end_reason, "handed_off");
  assert.equal(call.parts[0].preset, "Passed to Luis Ortega");
  assert.equal(call.parts[1].agent_id, "agt_luis");
  assert.equal(call.parts[1].ended_at, null);
  assert.equal(flow.relay.lastFor(callId).body.talk.includes("agt_luis"), true);

  const hung = await flow.submit({ type: "transfer.hangUp", callId, agentId: "agt_luis" });
  assert.equal(hung.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "ended");
  const [mayaPart, luisPart] = call.parts;
  assert.ok(mayaPart.ended_at && luisPart.ended_at);
  assert.equal(flow.relay.lastFor(callId).body.end, true);

  const saved1 = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_maya",
    partId: mayaPart.id,
    outcome: "Resolved",
  });
  assert.equal(saved1.result.ok, true);
  await flow.pump();
  assert.ok(flow.read()[`call:${callId}`]);
  assert.equal(flow.read()[`history:${callId}`], undefined);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");

  const saved2 = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_luis",
    partId: luisPart.id,
    outcome: "Follow-up booked",
  });
  assert.equal(saved2.result.ok, true);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.state, "ended");
  assert.equal(history.call.parts.length, 2);
  assert.equal(history.call.parts[0].outcome, "Resolved");
  assert.equal(history.call.parts[1].outcome, "Follow-up booked");
  assert.equal(history.call.disposition, "Follow-up booked");
  assert.equal(Object.keys(flow.read()).filter((k) => k.startsWith("history:") && flow.read()[k]?.call).length, 1);
  assert.equal(flow.read()["agent:agt_luis"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow transfers: talk first then send now, hand over, both outcomes saved", async (t) => {
  const { flow, callId } = await startTransferFlow(t);
  const started = await flow.submit({
    type: "transfer.start",
    callId,
    agentId: "agt_maya",
    kind: "talk_first",
    target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
  });
  assert.equal(started.result.ok, true);
  await flow.pump();
  let call = flow.call(callId);
  const transferId = call.transfer.id;
  assert.equal(call.transfer.kind, "talk_first");
  assert.equal(call.transfer.state, "offering");
  assert.equal(flow.relay.lastFor(callId).body.hold, true);
  assert.equal(flow.read()["agent:agt_luis"].status, "Busy");

  const answered = await flow.submit({
    type: "transfer.answer",
    callId,
    agentId: "agt_luis",
    transferId,
    socketConnected: true,
  });
  assert.equal(answered.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer.state, "consulting");
  assert.equal(call.state, "transferring");
  assert.equal(call.agent_id, "agt_maya");
  assert.deepEqual(flow.relay.lastFor(callId).body.consult, ["agt_maya", "agt_luis"]);
  assert.deepEqual(flow.relay.lastFor(callId).body.talk, []);

  const sent = await flow.submit({
    type: "transfer.sendNow",
    callId,
    agentId: "agt_maya",
    transferId,
  });
  assert.equal(sent.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(call.state, "bridged");
  assert.equal(call.transfer.state, "consulting");
  assert.deepEqual(flow.relay.lastFor(callId).body.talk, ["agt_luis"]);
  assert.equal(flow.relay.lastFor(callId).body.hold, false);
  assert.deepEqual(flow.relay.lastFor(callId).body.gate, ["agt_luis"]);

  const live = await flow.submit({
    type: "transfer.userLive",
    callId,
    agentId: "agt_luis",
    transferId,
  });
  assert.equal(live.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer, null);
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(call.parts.length, 2);
  assert.equal(call.parts[0].agent_id, "agt_maya");
  assert.equal(call.parts[0].end_reason, "handed_off");
  assert.equal(call.parts[0].preset, "Passed to Luis Ortega");
  assert.equal(call.parts[1].agent_id, "agt_luis");
  assert.equal(call.parts[1].ended_at, null);
  assert.equal(flow.relay.lastFor(callId).body.talk.includes("agt_luis"), true);

  const hung = await flow.submit({ type: "transfer.hangUp", callId, agentId: "agt_luis" });
  assert.equal(hung.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "ended");
  assert.equal(flow.relay.lastFor(callId).body.end, true);
  const [mayaPart, luisPart] = call.parts;

  const mayaSaved = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_maya",
    partId: mayaPart.id,
    outcome: "Resolved",
  });
  assert.equal(mayaSaved.result.ok, true);
  await flow.pump();
  assert.ok(flow.read()[`call:${callId}`]);
  assert.equal(flow.read()[`history:${callId}`], undefined);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");

  const luisSaved = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_luis",
    partId: luisPart.id,
    outcome: "Follow-up booked",
  });
  assert.equal(luisSaved.result.ok, true);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.parts[0].outcome, "Resolved");
  assert.equal(history.call.parts[1].outcome, "Follow-up booked");
  assert.equal(history.call.disposition, "Follow-up booked");
  assert.equal(flow.read()["agent:agt_luis"].status, "Available");
  assert.equal(Object.keys(flow.read()).filter((k) => k.startsWith("history:") && flow.read()[k]?.call).length, 1);
  flow.assertNoDuplicateCommands();
});

test("flow transfers: talk first then go back frees the colleague and keeps the sender", async (t) => {
  const { flow, callId } = await startTransferFlow(t);
  await flow.submit({
    type: "transfer.start",
    callId,
    agentId: "agt_maya",
    kind: "talk_first",
    target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
  });
  await flow.pump();
  let call = flow.call(callId);
  const transferId = call.transfer.id;
  await flow.submit({
    type: "transfer.answer",
    callId,
    agentId: "agt_luis",
    transferId,
    socketConnected: true,
  });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer.state, "consulting");

  const back = await flow.submit({
    type: "transfer.goBack",
    callId,
    agentId: "agt_maya",
    transferId,
  });
  assert.equal(back.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer, null);
  assert.equal(call.state, "bridged");
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].ended_at, null);
  assert.equal(flow.read()["agent:agt_luis"].status, "Available");
  const body = flow.relay.lastFor(callId).body;
  assert.deepEqual(body.hold, false);
  assert.deepEqual(body.talk, ["agt_maya"]);
  assert.deepEqual(body.gate, ["agt_maya"]);
  assert.deepEqual(body.bye, [{ user: "agt_luis", reason: "left" }]);
  assert.ok(back.result.events.some((e) => e.type === "transfer.ended" && e.reason === "went_back"));

  const hung = await flow.submit({ type: "transfer.hangUp", callId, agentId: "agt_maya" });
  assert.equal(hung.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "ended");
  const saved = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_maya",
    partId: call.parts[0].id,
    outcome: "Resolved",
  });
  assert.equal(saved.result.ok, true);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.equal(flow.read()[`history:${callId}`].call.disposition, "Resolved");
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow transfers: bring in a colleague who leaves, both outcomes saved once", async (t) => {
  const { flow, callId } = await startTransferFlow(t);
  const started = await flow.submit({
    type: "transfer.bringIn",
    callId,
    agentId: "agt_maya",
    targetId: "agt_luis",
  });
  assert.equal(started.result.ok, true);
  await flow.pump();
  let call = flow.call(callId);
  const transferId = call.transfer.id;
  assert.equal(call.transfer.kind, "bring_in");
  assert.equal(call.transfer.state, "offering");
  assert.equal(flow.relay.lastFor(callId).body.hold, false);

  const answered = await flow.submit({
    type: "transfer.answer",
    callId,
    agentId: "agt_luis",
    transferId,
    socketConnected: true,
  });
  assert.equal(answered.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer, null);
  assert.equal(call.joining.agentId, "agt_luis");
  assert.equal(flow.relay.lastFor(callId).body.hold, false);

  const joined = await flow.submit({
    type: "transfer.userLive",
    callId,
    agentId: "agt_luis",
    transferId,
  });
  assert.equal(joined.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.joining, null);
  assert.equal(call.parts.length, 2);
  assert.equal(call.parts[0].agent_id, "agt_maya");
  assert.equal(call.parts[1].agent_id, "agt_luis");
  assert.equal(call.parts[1].role, "brought_in");

  const left = await flow.submit({
    type: "transfer.leave",
    callId,
    agentId: "agt_luis",
  });
  assert.equal(left.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.parts[1].end_reason, "left");
  assert.equal(call.parts[1].preset, "Joined to help");
  assert.equal(call.parts[0].ended_at, null);
  assert.deepEqual(flow.relay.lastFor(callId).body.talk, ["agt_maya"]);
  assert.deepEqual(flow.relay.lastFor(callId).body.bye, [{ user: "agt_luis", reason: "left" }]);

  const luisSaved = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_luis",
    partId: call.parts[1].id,
    outcome: "Resolved",
  });
  assert.equal(luisSaved.result.ok, true);
  await flow.pump();
  assert.equal(flow.read()["agent:agt_luis"].status, "Available");
  assert.ok(flow.read()[`call:${callId}`]);

  const hung = await flow.submit({ type: "transfer.hangUp", callId, agentId: "agt_maya" });
  assert.equal(hung.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "ended");
  const mayaSaved = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_maya",
    partId: call.parts[0].id,
    outcome: "Follow-up booked",
  });
  assert.equal(mayaSaved.result.ok, true);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.parts[0].outcome, "Follow-up booked");
  assert.equal(history.call.parts[1].outcome, "Resolved");
  assert.equal(history.call.disposition, "Follow-up booked");
  assert.equal(Object.keys(flow.read()).filter((k) => k.startsWith("history:") && flow.read()[k]?.call).length, 1);
  flow.assertNoDuplicateCommands();
});

test("flow transfers: send to a line queues in one turn, outcome saved, caller hangs up queued", async (t) => {
  const { flow, callId, customerCc } = await startTransferFlow(t);
  const started = await flow.submit({
    type: "transfer.start",
    callId,
    agentId: "agt_maya",
    kind: "send_straight",
    target: { kind: "line", id: "q_referral", label: "Billing" },
  });
  assert.equal(started.result.ok, true);
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.offered_agent_id, "agt_luis");
  assert.equal(call.queue_id, "q_referral");
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(call.transfer, null);
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].end_reason, "line");
  assert.equal(call.parts[0].preset, "Passed to Billing");
  assert.equal(flow.read()["agent:agt_maya"].status, "Busy");
  const body = flow.relay.lastFor(callId).body;
  assert.equal(body.hold, true);
  assert.deepEqual(body.bye, [{ user: "agt_maya", reason: "left" }]);
  assert.equal(call.pending_byes, undefined);

  const saved = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_maya",
    partId: call.parts[0].id,
    outcome: "Resolved",
  });
  assert.equal(saved.result.ok, true);
  await flow.pump();
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  call = flow.call(callId);
  assert.equal(call.queue_id, "q_referral");
  assert.equal(call.parts[0].outcome, "Resolved");
  assert.equal(flow.read()[`history:${callId}`], undefined);

  flow.fake.simulateHangup(customerCc);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.state, "ended");
  assert.equal(history.call.parts[0].outcome, "Resolved");
  assert.equal(history.call.disposition, "Resolved");
  assert.equal(Object.keys(flow.read()).filter((k) => k.startsWith("history:") && flow.read()[k]?.call).length, 1);
  flow.assertNoDuplicateCommands();
});

test("flow transfers: to an outside number dials, answers, hears sound, hands off, outside ends, one outcome", async (t) => {
  const outsideNumber = "+14158675399";
  const { flow, callId } = await startTransferFlow(t);
  const started = await flow.submit({
    type: "transfer.start",
    callId,
    agentId: "agt_maya",
    kind: "send_straight",
    target: { kind: "outside", id: outsideNumber, label: "Dr. Patel" },
  });
  assert.equal(started.result.ok, true);
  await flow.pump();
  let call = flow.call(callId);
  const legId = call.transfer.outside_leg_id;
  assert.equal(legId, `leg_outside_${callId}_1`);
  let leg = flow.read()[`leg:${legId}`];
  assert.equal(leg.leg_role, "outside");
  assert.equal(leg.endpoint_type, "phone");
  assert.equal(leg.endpoint_value, outsideNumber);
  const outsideFake = fakeCallTo(flow.fake, outsideNumber);
  assert.equal(leg.call_control_id, outsideFake.call_control_id);
  const dial = flow.fake.commands.find(
    (item) => item.type === "dial" && item.body?.to === outsideNumber,
  );
  assert.ok(dial);
  assert.equal(dial.body.client_state ? decodeClientState(dial.body.client_state)?.role : null, "outside");
  assert.equal(flow.relay.lastFor(callId).body.hold, true);

  flow.fake.simulateAnswer(outsideFake.call_control_id, { machineDetectionResult: null });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer.outside_answered, true);
  assert.ok(call.transfer.answered_at);
  assert.equal(call.transfer.state, "dialing");

  await flow.reopen();
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer.outside_answered, true);
  assert.equal(flow.read()[`leg:${legId}`].call_control_id, outsideFake.call_control_id);

  const sound = await flow.relayEvent("outside_sound", callId, { user: "@outside" });
  assert.equal(sound.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer.state, "outside_live");
  assert.equal(call.state, "transferred");
  assert.equal(call.agent_id, null);
  assert.deepEqual(flow.relay.lastFor(callId).body.talk, ["@outside"]);
  assert.equal(flow.relay.lastFor(callId).body.hold, false);

  const live = await flow.relayEvent("user_live", callId, {
    user: "@outside",
    transferId: call.transfer.id,
  });
  assert.equal(live.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer.state, "outside_live");
  assert.ok(call.transfer.handed_off_at);
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].agent_id, "agt_maya");
  assert.equal(call.parts[0].end_reason, "outside");
  assert.equal(call.parts[0].preset, "Passed to Dr. Patel");

  flow.fake.simulateHangup(outsideFake.call_control_id);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "ended");
  assert.equal(call.transfer, null);
  assert.equal(flow.read()[`leg:${legId}`].state, "ended");
  const endBody = flow.relay.lastFor(callId).body;
  assert.equal(endBody.end, true);
  assert.deepEqual(endBody.bye, [{ user: "agt_maya", reason: "left" }]);
  const hangups = flow.fake.commands.filter((item) => item.type === "hangup");
  assert.ok(hangups.some((item) => item.body?.hangup_cause || item.call_control_id));
  assert.ok(flow.read()[`call:${callId}`], "stays live until the outcome is saved");

  const saved = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_maya",
    partId: call.parts[0].id,
    outcome: "Follow-up booked",
  });
  assert.equal(saved.result.ok, true);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.disposition, "Follow-up booked");
  assert.equal(history.call.parts[0].outcome, "Follow-up booked");
  assert.equal(history.call.parts[0].end_reason, "outside");
  assert.equal(history.legs.some((item) => item.leg_role === "outside" && item.state === "ended"), true);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(Object.keys(flow.read()).filter((k) => k.startsWith("history:") && flow.read()[k]?.call).length, 1);
  flow.assertNoDuplicateCommands();
});

test("flow transfers: outside number no answer returns the caller to the sender and hangs up the leg", async (t) => {
  const outsideNumber = "+14158675398";
  const { flow, callId } = await startTransferFlow(t);
  const started = await flow.submit({
    type: "transfer.start",
    callId,
    agentId: "agt_maya",
    kind: "send_straight",
    target: { kind: "outside", id: outsideNumber, label: "Dr. Patel" },
  });
  assert.equal(started.result.ok, true);
  await flow.pump();
  let call = flow.call(callId);
  const legId = call.transfer.outside_leg_id;
  const expiresAt = Date.parse(call.transfer.expires_at);
  assert.equal(flow.read()[`leg:${legId}`].leg_role, "outside");

  const ticked = await flow.tickAt(expiresAt + 1);
  assert.equal(ticked.result.ok, true);
  assert.ok(
    (ticked.result.events ?? []).some((e) => e.type === "transfer.ended" && e.reason === "no_answer"),
  );
  call = flow.call(callId);
  assert.equal(call.transfer, null);
  assert.equal(call.state, "bridged");
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].ended_at, null);
  assert.equal(flow.read()[`leg:${legId}`].state, "ended");
  assert.equal(
    flow.fake.commands.some((item) => item.type === "hangup" && item.call_control_id),
    true,
  );
  const body = flow.relay.lastFor(callId).body;
  assert.deepEqual(body.talk, ["agt_maya"]);
  assert.equal(body.hold, false);
  assert.deepEqual(body.gate, ["agt_maya"]);

  const hung = await flow.submit({ type: "transfer.hangUp", callId, agentId: "agt_maya" });
  assert.equal(hung.result.ok, true);
  await flow.pump();
  const saved = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_maya",
    partId: call.parts[0].id,
    outcome: "Resolved",
  });
  assert.equal(saved.result.ok, true);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.equal(flow.read()[`history:${callId}`].call.disposition, "Resolved");
  assert.equal(Object.keys(flow.read()).filter((k) => k.startsWith("history:") && flow.read()[k]?.call).length, 1);
  flow.assertNoDuplicateCommands();
});

test("flow transfers: colleague declines and the caller stays with the sender", async (t) => {
  const { flow, callId } = await startTransferFlow(t);
  await flow.submit({
    type: "transfer.start",
    callId,
    agentId: "agt_maya",
    kind: "send_straight",
    target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
  });
  await flow.pump();
  let call = flow.call(callId);
  const transferId = call.transfer.id;
  assert.equal(call.transfer.state, "offering");
  assert.equal(flow.read()["agent:agt_luis"].status, "Busy");

  const declined = await flow.submit({
    type: "transfer.decline",
    callId,
    agentId: "agt_luis",
    transferId,
  });
  assert.equal(declined.result.ok, true);
  assert.ok(declined.result.events.some((e) => e.type === "transfer.ended" && e.reason === "declined"));
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer, null);
  assert.equal(call.state, "bridged");
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].ended_at, null);
  assert.equal(flow.read()["agent:agt_luis"].status, "Available");
  const body = flow.relay.lastFor(callId).body;
  assert.equal(body.hold, false);
  assert.deepEqual(body.talk, ["agt_maya"]);
  assert.deepEqual(body.gate, ["agt_maya"]);

  const hung = await flow.submit({ type: "transfer.hangUp", callId, agentId: "agt_maya" });
  assert.equal(hung.result.ok, true);
  await flow.pump();
  const saved = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_maya",
    partId: call.parts[0].id,
    outcome: "Resolved",
  });
  assert.equal(saved.result.ok, true);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.equal(flow.read()[`history:${callId}`].call.disposition, "Resolved");
  assert.equal(Object.keys(flow.read()).filter((k) => k.startsWith("history:") && flow.read()[k]?.call).length, 1);
  flow.assertNoDuplicateCommands();
});

test("flow transfers: colleague offer expires with no answer and the sender keeps the caller", async (t) => {
  const { flow, callId } = await startTransferFlow(t);
  await flow.submit({
    type: "transfer.start",
    callId,
    agentId: "agt_maya",
    kind: "send_straight",
    target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
  });
  await flow.pump();
  let call = flow.call(callId);
  const transferId = call.transfer.id;
  const expiresAt = Date.parse(call.transfer.expires_at);

  const early = await flow.tickAt(expiresAt - 1000);
  assert.equal(early.result.ok, true);
  call = flow.call(callId);
  assert.equal(call.transfer.id, transferId);
  assert.equal(call.transfer.state, "offering");

  const ticked = await flow.tickAt(expiresAt + 1);
  assert.equal(ticked.result.ok, true);
  assert.ok(
    (ticked.result.events ?? []).some((e) => e.type === "transfer.ended" && e.reason === "expired"),
  );
  call = flow.call(callId);
  assert.equal(call.transfer, null);
  assert.equal(call.state, "bridged");
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.parts.length, 1);
  assert.equal(call.parts[0].ended_at, null);
  assert.equal(flow.read()["agent:agt_luis"].status, "Available");
  const body = flow.relay.lastFor(callId).body;
  assert.equal(body.hold, false);
  assert.deepEqual(body.talk, ["agt_maya"]);
  assert.deepEqual(body.gate, ["agt_maya"]);

  const hung = await flow.submit({ type: "transfer.hangUp", callId, agentId: "agt_maya" });
  assert.equal(hung.result.ok, true);
  await flow.pump();
  const saved = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_maya",
    partId: call.parts[0].id,
    outcome: "Resolved",
  });
  assert.equal(saved.result.ok, true);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  assert.equal(flow.read()[`history:${callId}`].call.disposition, "Resolved");
  assert.equal(Object.keys(flow.read()).filter((k) => k.startsWith("history:") && flow.read()[k]?.call).length, 1);
  flow.assertNoDuplicateCommands();
});

test("flow transfers: everyone lost returns the caller to the line, then both outcomes saved once", async (t) => {
  const { flow, callId, customerCc } = await startTransferFlow(t);
  await flow.submit({
    type: "transfer.bringIn",
    callId,
    agentId: "agt_maya",
    targetId: "agt_luis",
  });
  await flow.pump();
  let call = flow.call(callId);
  const transferId = call.transfer.id;
  await flow.submit({
    type: "transfer.answer",
    callId,
    agentId: "agt_luis",
    transferId,
    socketConnected: true,
  });
  await flow.pump();
  await flow.submit({
    type: "transfer.userLive",
    callId,
    agentId: "agt_luis",
    transferId,
  });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.parts.length, 2);

  const mayaLost = await flow.submit({
    type: "transfer.participantLost",
    callId,
    agentId: "agt_maya",
  });
  assert.equal(mayaLost.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(call.parts[0].end_reason, "dropped");
  assert.deepEqual(flow.relay.lastFor(callId).body.talk, ["agt_luis"]);

  const luisLost = await flow.submit({
    type: "transfer.participantLost",
    callId,
    agentId: "agt_luis",
  });
  assert.equal(luisLost.result.ok, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.agent_id, null);
  assert.equal(call.state, "transferring");
  assert.equal(call.owner_lost_kind, "bring_in");
  assert.ok(call.owner_lost_at);
  assert.equal(call.parts.every((p) => p.ended_at !== null && p.end_reason === "dropped"), true);
  assert.deepEqual(flow.relay.lastFor(callId).body.talk, []);
  assert.equal(flow.relay.lastFor(callId).body.hold, true);

  const lostAt = Date.parse(call.owner_lost_at);
  const ticked = await flow.tickAt(lostAt + 45000 + 1);
  assert.equal(ticked.result.ok, true);
  call = flow.call(callId);
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_intake");
  assert.equal(call.agent_id, null);
  assert.equal(call.transfer, null);
  assert.equal(call.owner_lost_at, null);
  assert.equal(call.parts.every((p) => p.ended_at !== null), true);
  assert.ok(
    (ticked.result.events ?? []).some((e) => e.type === "call.queued" && e.returned === true),
  );
  assert.equal(flow.relay.lastFor(callId).body.hold, true);

  flow.fake.simulateHangup(customerCc);
  await flow.pump();
  assert.equal(flow.call(callId).state, "ended");
  assert.equal(flow.read()[`history:${callId}`], undefined);
  const partIds = call.parts.map((p) => [p.agent_id, p.id]);
  const first = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: partIds[0][0],
    partId: partIds[0][1],
    outcome: "Resolved",
  });
  assert.equal(first.result.ok, true);
  await flow.pump();
  assert.ok(flow.read()[`call:${callId}`]);
  assert.equal(flow.read()[`history:${callId}`], undefined);
  const second = await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: partIds[1][0],
    partId: partIds[1][1],
    outcome: "Follow-up booked",
  });
  assert.equal(second.result.ok, true);
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.parts[0].outcome, "Resolved");
  assert.equal(history.call.parts[1].outcome, "Follow-up booked");
  assert.equal(Object.keys(flow.read()).filter((k) => k.startsWith("history:") && flow.read()[k]?.call).length, 1);
  flow.assertNoDuplicateCommands();
});

test("flow transfers: caller hangs up at each step, restarting from the store first", async (t) => {
  const startAgent = (flow, callId, kind = "send_straight") =>
    flow.submit({
      type: "transfer.start",
      callId,
      agentId: "agt_maya",
      kind,
      target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
    });
  const cases = [
    {
      name: "during the colleague offer",
      async setup(flow, callId) {
        await startAgent(flow, callId);
        await flow.pump();
      },
      async check(flow, callId, call) {
        assert.equal(call.transfer, null);
        assert.equal(call.parts.length, 1);
        assert.equal(call.parts[0].end_reason, "call_ended");
        assert.equal(flow.read()["agent:agt_luis"].status, "Available");
        for (const part of call.parts) {
          await flow.submit({
            type: "transfer.saveOutcome",
            callId,
            agentId: part.agent_id,
            partId: part.id,
            outcome: "Resolved",
          });
          await flow.pump();
        }
      },
    },
    {
      name: "while the colleague is accepting",
      async setup(flow, callId) {
        await startAgent(flow, callId);
        await flow.pump();
        const transferId = flow.call(callId).transfer.id;
        await flow.submit({
          type: "transfer.answer",
          callId,
          agentId: "agt_luis",
          transferId,
          socketConnected: false,
        });
        await flow.pump();
        assert.equal(flow.call(callId).transfer.state, "accepting");
      },
      async check(flow, callId, call) {
        assert.equal(call.transfer, null);
        assert.equal(call.parts.length, 1);
        assert.equal(call.parts[0].end_reason, "call_ended");
        assert.equal(flow.read()["agent:agt_luis"].status, "Available");
        for (const part of call.parts) {
          await flow.submit({
            type: "transfer.saveOutcome",
            callId,
            agentId: part.agent_id,
            partId: part.id,
            outcome: "Resolved",
          });
          await flow.pump();
        }
      },
    },
    {
      name: "during a talk-first consult",
      async setup(flow, callId) {
        await startAgent(flow, callId, "talk_first");
        await flow.pump();
        const transferId = flow.call(callId).transfer.id;
        await flow.submit({
          type: "transfer.answer",
          callId,
          agentId: "agt_luis",
          transferId,
          socketConnected: true,
        });
        await flow.pump();
        assert.equal(flow.call(callId).transfer.state, "consulting");
      },
      async check(flow, callId, call) {
        assert.equal(call.transfer, null);
        assert.equal(call.parts.length, 1);
        assert.equal(call.parts[0].end_reason, "call_ended");
        assert.equal(flow.read()["agent:agt_luis"].status, "Available");
        for (const part of call.parts) {
          await flow.submit({
            type: "transfer.saveOutcome",
            callId,
            agentId: part.agent_id,
            partId: part.id,
            outcome: "Resolved",
          });
          await flow.pump();
        }
      },
    },
    {
      name: "with a brought-in colleague connected",
      async setup(flow, callId) {
        await flow.submit({
          type: "transfer.bringIn",
          callId,
          agentId: "agt_maya",
          targetId: "agt_luis",
        });
        await flow.pump();
        const transferId = flow.call(callId).transfer.id;
        await flow.submit({
          type: "transfer.answer",
          callId,
          agentId: "agt_luis",
          transferId,
          socketConnected: true,
        });
        await flow.pump();
        await flow.submit({
          type: "transfer.userLive",
          callId,
          agentId: "agt_luis",
          transferId,
        });
        await flow.pump();
        assert.equal(flow.call(callId).parts.length, 2);
      },
      async check(flow, callId, call) {
        assert.equal(call.transfer, null);
        assert.equal(call.joining, null);
        assert.equal(call.parts.length, 2);
        assert.equal(call.parts.every((p) => p.end_reason === "call_ended"), true);
        for (const part of call.parts) {
          await flow.submit({
            type: "transfer.saveOutcome",
            callId,
            agentId: part.agent_id,
            partId: part.id,
            outcome: "Resolved",
          });
          await flow.pump();
        }
      },
    },
    {
      name: "after the caller was handed to the colleague",
      async setup(flow, callId) {
        await startAgent(flow, callId);
        await flow.pump();
        const transferId = flow.call(callId).transfer.id;
        await flow.submit({
          type: "transfer.answer",
          callId,
          agentId: "agt_luis",
          transferId,
          socketConnected: true,
        });
        await flow.pump();
        await flow.submit({
          type: "transfer.userLive",
          callId,
          agentId: "agt_luis",
          transferId,
        });
        await flow.pump();
        assert.equal(flow.call(callId).agent_id, "agt_luis");
        assert.equal(flow.call(callId).parts.length, 2);
      },
      async check(flow, callId, call) {
        assert.equal(call.transfer, null);
        assert.equal(call.parts.length, 2);
        assert.equal(call.parts[0].end_reason, "handed_off");
        assert.equal(call.parts[1].end_reason, "call_ended");
        for (const part of call.parts) {
          await flow.submit({
            type: "transfer.saveOutcome",
            callId,
            agentId: part.agent_id,
            partId: part.id,
            outcome: "Resolved",
          });
          await flow.pump();
        }
      },
    },
    {
      name: "while the outside number is dialing",
      async setup(flow, callId) {
        await flow.submit({
          type: "transfer.start",
          callId,
          agentId: "agt_maya",
          kind: "send_straight",
          target: { kind: "outside", id: "+14158675397", label: "Dr. Patel" },
        });
        await flow.pump();
        assert.ok(fakeCallToMaybe(flow.fake, "+14158675397"));
        assert.equal(flow.call(callId).transfer.state, "dialing");
      },
      async check(flow, callId, call) {
        assert.equal(call.transfer, null);
        assert.equal(call.parts.length, 1);
        assert.equal(call.parts[0].end_reason, "call_ended");
        assert.ok(
          flow.fake.commands.some((item) => item.type === "hangup" && item.call_control_id),
        );
        for (const part of call.parts) {
          await flow.submit({
            type: "transfer.saveOutcome",
            callId,
            agentId: part.agent_id,
            partId: part.id,
            outcome: "Resolved",
          });
          await flow.pump();
        }
      },
    },
    {
      name: "after the caller was handed to the outside number",
      async setup(flow, callId) {
        const number = "+14158675396";
        await flow.submit({
          type: "transfer.start",
          callId,
          agentId: "agt_maya",
          kind: "send_straight",
          target: { kind: "outside", id: number, label: "Dr. Patel" },
        });
        await flow.pump();
        const outsideFake = fakeCallTo(flow.fake, number);
        flow.fake.simulateAnswer(outsideFake.call_control_id, { machineDetectionResult: null });
        await flow.pump();
        const transferId = flow.call(callId).transfer.id;
        await flow.relayEvent("outside_sound", callId, { user: "@outside" });
        await flow.pump();
        await flow.relayEvent("user_live", callId, { user: "@outside", transferId });
        await flow.pump();
        assert.equal(flow.call(callId).transfer.state, "outside_live");
        assert.equal(flow.call(callId).parts[0].end_reason, "outside");
      },
      async check(flow, callId, call) {
        assert.equal(call.transfer, null);
        assert.equal(call.parts.length, 1);
        assert.equal(call.parts[0].end_reason, "outside");
        const leg = Object.values(flow.read()).find(
          (value) => value?.work_item_id === callId && value?.leg_role === "outside",
        );
        assert.equal(leg.state, "ended");
        for (const part of call.parts) {
          await flow.submit({
            type: "transfer.saveOutcome",
            callId,
            agentId: part.agent_id,
            partId: part.id,
            outcome: "Resolved",
          });
          await flow.pump();
        }
      },
    },
    {
      name: "while the caller waits on the transferred line",
      async setup(flow, callId) {
        await flow.submit({
          type: "transfer.start",
          callId,
          agentId: "agt_maya",
          kind: "send_straight",
          target: { kind: "line", id: "q_referral", label: "Billing" },
        });
        await flow.pump();
        assert.equal(flow.call(callId).state, "agent_ringing");
        assert.equal(flow.call(callId).parts[0].end_reason, "line");
      },
      async check(flow, callId, call) {
        assert.equal(call.transfer, null);
        assert.equal(call.parts.length, 1);
        assert.equal(call.parts[0].end_reason, "line");
        for (const part of call.parts) {
          await flow.submit({
            type: "transfer.saveOutcome",
            callId,
            agentId: part.agent_id,
            partId: part.id,
            outcome: "Resolved",
          });
          await flow.pump();
        }
      },
    },
  ];
  for (const item of cases) {
    await t.test(item.name, async (st) => {
      const { flow, callId, customerCc } = await startTransferFlow(st);
      await item.setup(flow, callId);
      await flow.reopen();
      await flow.pump();
      flow.fake.simulateHangup(customerCc);
      await flow.pump();
      const call = flow.call(callId);
      assert.equal(call.state, "ended", item.name);
      assert.equal(flow.relay.lastFor(callId).body.end, true, item.name);
      await item.check(flow, callId, call);
      await flow.pump();
      assert.equal(flow.read()[`call:${callId}`], undefined, item.name);
      const history = flow.read()[`history:${callId}`];
      assert.ok(history, item.name);
      assert.equal(history.call.state, "ended", item.name);
      assert.equal(history.call.disposition, "Resolved", item.name);
      assert.equal(
        Object.keys(flow.read()).filter((k) => k.startsWith("history:") && flow.read()[k]?.call).length,
        1,
        item.name,
      );
      for (const agentId of ["agt_maya", "agt_luis"]) {
        assert.notEqual(flow.read()[`agent:${agentId}`].status, "Busy", `${item.name} ${agentId}`);
      }
      flow.assertNoDuplicateCommands();
    });
  }
});

test("flow transfers: restarting from the store at every step keeps state and saves once", async (t) => {
  const { flow, callId } = await startTransferFlow(t);
  await flow.submit({
    type: "transfer.start",
    callId,
    agentId: "agt_maya",
    kind: "talk_first",
    target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
  });
  await flow.pump();
  await flow.reopen();
  await flow.pump();
  let call = flow.call(callId);
  const transferId = call.transfer.id;
  assert.equal(call.transfer.state, "offering");

  await flow.submit({
    type: "transfer.answer",
    callId,
    agentId: "agt_luis",
    transferId,
    socketConnected: true,
  });
  await flow.pump();
  await flow.reopen();
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer.state, "consulting");

  await flow.submit({
    type: "transfer.sendNow",
    callId,
    agentId: "agt_maya",
    transferId,
  });
  await flow.pump();
  await flow.reopen();
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(call.transfer.state, "consulting");

  await flow.submit({
    type: "transfer.userLive",
    callId,
    agentId: "agt_luis",
    transferId,
  });
  await flow.pump();
  await flow.reopen();
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.transfer, null);
  assert.equal(call.parts.length, 2);
  assert.equal(call.parts[0].end_reason, "handed_off");

  await flow.submit({ type: "transfer.hangUp", callId, agentId: "agt_luis" });
  await flow.pump();
  await flow.reopen();
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "ended");
  assert.ok(flow.read()[`call:${callId}`]);
  assert.equal(flow.read()[`history:${callId}`], undefined);

  await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_maya",
    partId: call.parts[0].id,
    outcome: "Resolved",
  });
  await flow.pump();
  await flow.reopen();
  await flow.pump();
  assert.ok(flow.read()[`call:${callId}`]);
  assert.equal(flow.read()[`history:${callId}`], undefined);

  await flow.submit({
    type: "transfer.saveOutcome",
    callId,
    agentId: "agt_luis",
    partId: call.parts[1].id,
    outcome: "Follow-up booked",
  });
  await flow.pump();
  await flow.reopen();
  await flow.pump();
  assert.equal(flow.read()[`call:${callId}`], undefined);
  const history = flow.read()[`history:${callId}`];
  assert.ok(history);
  assert.equal(history.call.parts[0].outcome, "Resolved");
  assert.equal(history.call.parts[1].outcome, "Follow-up booked");
  assert.equal(history.call.disposition, "Follow-up booked");
  assert.equal(Object.keys(flow.read()).filter((k) => k.startsWith("history:") && flow.read()[k]?.call).length, 1);
  assert.equal(flow.read()["agent:agt_maya"].status, "Available");
  assert.equal(flow.read()["agent:agt_luis"].status, "Available");
  flow.assertNoDuplicateCommands();
});

test("flow lines: missing clips are spoken on the caller leg once, every wait message is heard, and press 1 still makes a callback", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  const customerCc = inbound.call_control_id;
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(customerCc, "3");
  await flow.pump();
  const firstTick = Date.now() + 10001;
  await flow.tickAt(firstTick);

  const positionControl = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("position_1"));
  assert.ok(positionControl);
  assert.deepEqual(positionControl.body.say, ["position_1", "callback_offer"]);
  const sayId = positionControl.body.say_id;

  await flow.relayEvent("say_done", callId, {
    say_id: sayId,
    reason: "missing",
    clips: positionControl.body.say,
    missing: positionControl.body.say,
  });
  const speaks = () =>
    commandRows(flow.read()).filter((row) => row.kind === "command" && row.command === "speak");
  assert.equal(speaks().length, 1);
  assert.equal(speaks()[0].params.callControlId, customerCc);
  assert.equal(
    speaks()[0].params.payload,
    `${CLIPS.position_1} ${CLIPS.callback_offer}`,
  );
  assert.equal(flow.call(callId).say_active, true, "waiting stays paused while Telnyx speaks");

  // The same keep waiting list done notice cannot speak twice.
  await flow.relayEvent("say_done", callId, {
    id: "relay-say-dup",
    say_id: sayId,
    reason: "missing",
    clips: positionControl.body.say,
    missing: positionControl.body.say,
  });
  assert.equal(speaks().length, 1);
  await flow.pump();
  assert.equal(flow.call(callId).say_active, false);
  assert.equal(
    flow.fake.commands.filter((item) => item.type === "speak" && item.call_control_id === customerCc).length,
    1,
  );

  // The offer repeats after 60 s with every clip still missing; it is spoken too.
  await flow.tickAt(firstTick + 61000);
  const offerControl = flow.relay
    .controlsFor(callId)
    .filter((entry) => Array.isArray(entry.body?.say))
    .at(-1);
  assert.deepEqual(offerControl.body.say, ["callback_offer"]);
  await flow.relayEvent("say_done", callId, {
    say_id: offerControl.body.say_id,
    reason: "missing",
    clips: offerControl.body.say,
    missing: offerControl.body.say,
  });
  await flow.pump();
  const spokenAfterOffer = flow.fake.commands.filter(
    (item) => item.type === "speak" && item.call_control_id === customerCc,
  );
  assert.equal(spokenAfterOffer.length, 2);
  assert.equal(spokenAfterOffer[1].body?.payload, CLIPS.callback_offer);
  assert.equal(flow.call(callId).say_active, false);

  // Press 1 still makes the callback; its missing confirmation is spoken too.
  flow.fake.pressDigits(customerCc, "1");
  await flow.pump();
  const callbackKey = Object.keys(flow.read()).find((key) => key.startsWith("callback:"));
  assert.ok(callbackKey, "callback row created after key 1");
  const confirmControl = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("callback_confirm"));
  assert.ok(confirmControl);
  await flow.relayEvent("say_done", callId, {
    say_id: confirmControl.body.say_id,
    reason: "missing",
    clips: confirmControl.body.say,
    missing: confirmControl.body.say,
  });
  await flow.pump();
  const spoken = flow.fake.commands.filter(
    (item) => item.type === "speak" && item.call_control_id === customerCc,
  );
  assert.equal(spoken.length, 3);
  assert.equal(spoken[2].body?.payload, CLIPS.callback_confirm);
  assert.ok(flow.read()[`history:${callId}`], "the closing confirmation still hangs up after speaking");
  assert.equal(flow.read()[callbackKey].status, "pending");
  flow.assertNoDuplicateCommands();
});

test("flow lines: a failed clip list is spoken on the caller leg once and a closing prompt hangs up after speech", async (t) => {
  const flow = await startFlow(t, { softphone: true, autoRing: true });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  const customerCc = inbound.call_control_id;
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(customerCc, "3");
  await flow.pump();
  await flow.tickAt(Date.now() + 10001);
  const positionControl = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("position_1"));
  assert.ok(positionControl);
  await flow.relayEvent("say_done", callId, {
    say_id: positionControl.body.say_id,
    reason: "failed",
    clips: positionControl.body.say,
  });
  await flow.relayEvent("say_done", callId, {
    id: "relay-failed-dup",
    say_id: positionControl.body.say_id,
    reason: "failed",
    clips: positionControl.body.say,
  });
  await flow.pump();
  const countSpeaks = (port) =>
    flow.fake.commands.filter((item) => item.type === "speak" && item.call_control_id === port).length;
  // The position speak already flowed; the duplicate notice must not add one.
  assert.equal(countSpeaks(customerCc), 1);
  const firstSpeak = flow.fake.commands.find(
    (item) => item.type === "speak" && item.call_control_id === customerCc,
  );
  assert.equal(firstSpeak.body?.payload, `${CLIPS.position_1} ${CLIPS.callback_offer}`);
  assert.equal(flow.call(callId).say_active, false);

  flow.fake.pressDigits(customerCc, "1");
  await flow.pump();
  const confirmControl = flow.relay
    .controlsFor(callId)
    .find((entry) => Array.isArray(entry.body?.say) && entry.body.say.includes("callback_confirm"));
  assert.ok(confirmControl);
  await flow.relayEvent("say_done", callId, {
    say_id: confirmControl.body.say_id,
    reason: "failed",
    clips: confirmControl.body.say,
  });
  await flow.pump();
  const speaks = flow.fake.commands.filter(
    (item) => item.type === "speak" && item.call_control_id === customerCc,
  );
  assert.equal(speaks.length, 2);
  assert.equal(speaks[1].body?.payload, CLIPS.callback_confirm);
  assert.ok(flow.read()[`history:${callId}`], "closing prompt hangs up after Telnyx finished speaking");
  flow.assertNoDuplicateCommands();
});
