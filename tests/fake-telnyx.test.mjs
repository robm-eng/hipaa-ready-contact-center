import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { generateKeyPairSync, sign } from "node:crypto";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import { sql } from "../lib/db.mjs";
import {
  drainSenderAt,
  ensureRuntime,
  getEngine,
  handleFaxWebhook,
  handleMessagingWebhook,
  mutate,
  pauseSender,
  readCenterRecords,
  resetRuntimeForTests,
  saveTelnyxSettings,
} from "./helpers/center-harness.mjs";
import { createFakeTelnyxServer } from "../tools/fake-telnyx/server.mjs";
import {
  ALL_WEBHOOK_FIXTURES,
  API_FIXTURES,
  CONTRACT_SOURCES,
} from "../tools/fake-telnyx/fixtures.mjs";
import * as voiceRoute from "../app/api/telnyx/voice/webhook/route.js";
import * as faxRoute from "../app/api/telnyx/fax/webhook/route.js";
import * as messagingRoute from "../app/api/telnyx/messaging/webhook/route.js";

const WEBHOOK_ROUTES = {
  "/api/telnyx/voice/webhook": voiceRoute,
  "/api/telnyx/fax/webhook": faxRoute,
  "/api/telnyx/messaging/webhook": messagingRoute,
};

async function startWebhookReceiver() {
  const server = createServer(async (req, res) => {
    const route = WEBHOOK_ROUTES[String(req.url || "").split("?")[0]];
    if (!route) {
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "not_found" }));
      return;
    }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString("utf8");
      const headers = new Headers();
      for (const [key, value] of Object.entries(req.headers)) {
        if (typeof value === "string") headers.set(key, value);
      }
      const request = new Request(`https://app.example.test${req.url}`, {
        method: req.method,
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : raw,
      });
      const response = await route.POST(request);
      const text = await response.text();
      res.writeHead(response.status, { "content-type": "application/json" });
      res.end(text);
    } catch (error) {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: String(error?.message || error) }));
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

function makeTestKeys() {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const der = publicKey.export({ type: "spki", format: "der" });
  const publicKeyBase64 = der.subarray(der.length - 32).toString("base64");
  const signer = ({ timestamp, rawBody }) =>
    sign(null, Buffer.from(`${timestamp}|${rawBody}`), privateKey).toString("base64");
  return { publicKeyBase64, signer };
}

const LIVE_ENV_KEYS = [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_API_BASE_URL",
  "APP_PUBLIC_URL",
];

async function withFakeLiveRuntime(fn) {
  const fake = await createFakeTelnyxServer();
  const receiver = await startWebhookReceiver();
  const keys = makeTestKeys();
  const previous = {};
  for (const key of LIVE_ENV_KEYS) previous[key] = process.env[key];
  process.env.TELNYX_API_KEY = "test-key";
  process.env.TELNYX_PUBLIC_KEY = keys.publicKeyBase64;
  process.env.TELNYX_CONNECTION_ID = "";
  process.env.TELNYX_FROM_NUMBER = "";
  process.env.TELNYX_API_BASE_URL = fake.url;
  process.env.APP_PUBLIC_URL = "https://app.example.test";
  const target = `${receiver.url}/api/telnyx/voice/webhook`;
  const deliver = (options = {}) =>
    fake.deliverPending({ target, signer: keys.signer, ...options });
  try {
    await sql("delete from telnyx_settings").catch(() => {});
    await sql("delete from webhook_events").catch(() => {});
    await resetRuntimeForTests();
    const app = await ensureRuntime();
    // These tests drain the sender explicitly, so stop its background wakes:
    // otherwise a wake can retry a failed answer before drainSenderAt reads
    // the row, making the attempt count depend on timing.
    app.sender.stop();
    await saveTelnyxSettings({
      connectionId: "conn_fake_qa_0001",
      fromNumber: "+12028675300",
      autoRing: true,
    });
    await mutate((current) => {
      current.setAgentStatus("agt_luis", "Away");
      current.setAgentStatus("agt_priya", "Away");
      current.setAgentStatus("agt_maya", "Available");
      current.setAgentEndpoint("agt_maya", "pstn", "+12127654321");
    });
    const engine = getEngine();
    return await fn({ fake, receiver, target, signer: keys.signer, deliver, engine });
  } finally {
    for (const key of LIVE_ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
    await sql("delete from telnyx_settings").catch(() => {});
    await resetRuntimeForTests();
    await fake.close();
    await receiver.close();
  }
}

test("contract fixtures follow the official Telnyx webhook envelope and API shapes", () => {
  assert.ok(ALL_WEBHOOK_FIXTURES.length >= 12);
  const official = new Set(Object.values(CONTRACT_SOURCES));
  for (const fixture of ALL_WEBHOOK_FIXTURES) {
    assert.equal(official.has(fixture.source), true, `${fixture.name} cites official docs`);
    const { data, meta } = fixture.event;
    assert.equal(data.record_type, "event");
    assert.equal(typeof data.event_type, "string");
    assert.equal(typeof data.id, "string");
    assert.equal(typeof data.occurred_at, "string");
    assert.equal(typeof data.payload, "object");
    assert.equal(typeof meta.attempt, "number");
  }
  assert.equal(VOICE_EVENT_TYPES.has("call.answered"), true);
  assert.equal(typeof API_FIXTURES.dial.data.call_control_id, "string");
  assert.equal(API_FIXTURES.actionResult.data.result, "ok");
});

const VOICE_EVENT_TYPES = new Set(
  ALL_WEBHOOK_FIXTURES.map((fixture) => fixture.event.data.event_type),
);

test("fake Telnyx server satisfies client pagination, dial, conference, and failure contracts", async () => {
  const numbers = Array.from({ length: 5 }, (_, index) => ({
    id: `num_${index + 1}`,
    record_type: "phone_number",
    phone_number: `+1212765432${index}`,
    status: "active",
    connection_id: "conn_fake_qa_0001",
    connection_name: "Fake QA Call Control",
  }));
  const fake = await createFakeTelnyxServer({ numbers });
  try {
    const client = createTelnyxClient({
      env: { TELNYX_API_KEY: "test-key" },
      baseUrl: fake.url,
    });
    const listed = await client.listPhoneNumbers({ pageSize: 2 });
    assert.equal(listed.data.length, 5);
    assert.equal(listed.meta.pages_fetched, 3);
    assert.equal(fake.requests.every((item) => item.authorization === "Bearer test-key"), true);
    assert.equal(
      fake.requests.some((item) => item.method === "GET" && item.path === "/v2/phone_numbers"),
      true,
    );

    const found = await client.findPhoneNumber("+12127654321");
    assert.equal(found.data.length, 1);
    assert.equal(found.data[0].phone_number, "+12127654321");

    const dialed = await client.dial({
      connection_id: "conn_fake_qa_0001",
      to: "+12127654321",
      from: "+12028675300",
      client_state: "eyJyb2xlIjoiYWdlbnQifQ==",
      command_id: "cmd-dial-1",
    });
    const callControlId = dialed.data.call_control_id;
    assert.ok(callControlId);
    assert.equal(dialed.data.is_alive, true);
    assert.equal(fake.calls.get(callControlId).client_state, "eyJyb2xlIjoiYWdlbnQifQ==");
    const initiated = fake.webhooks.find(
      (event) => event.data.event_type === "call.initiated" && event.data.payload.call_control_id === callControlId,
    );
    assert.ok(initiated);
    assert.equal(initiated.data.payload.direction, "outgoing");
    assert.equal(initiated.data.payload.client_state, "eyJyb2xlIjoiYWdlbnQifQ==");

    const active = await client.listActiveCalls("conn_fake_qa_0001");
    assert.equal(active.data.some((call) => call.call_control_id === callControlId), true);

    const created = await client.createConference({
      call_control_id: callControlId,
      name: "aicc-fake-1",
      command_id: "cmd-conf-1",
    });
    const conferenceId = created.data.id;
    assert.ok(conferenceId);
    await client.joinConference(conferenceId, {
      call_control_id: "cc-second-leg",
      command_id: "cmd-join-1",
    });
    assert.deepEqual(fake.conferences.get(conferenceId).call_control_ids, [
      callControlId,
      "cc-second-leg",
    ]);
    // Telnyx ignores a repeated command_id within 60 seconds, even for a
    // different leg; a new command_id joins normally.
    await client.joinConference(conferenceId, {
      call_control_id: "cc-duplicate-leg",
      command_id: "cmd-join-1",
    });
    assert.deepEqual(fake.conferences.get(conferenceId).call_control_ids, [
      callControlId,
      "cc-second-leg",
    ]);
    await client.joinConference(conferenceId, {
      call_control_id: "cc-third-leg",
      command_id: "cmd-join-2",
    });
    assert.equal(fake.conferences.get(conferenceId).call_control_ids.includes("cc-third-leg"), true);
    await client.holdConference(conferenceId, [callControlId]);
    assert.deepEqual(fake.conferences.get(conferenceId).held_call_control_ids, [callControlId]);
    await client.unholdConference(conferenceId, [callControlId]);
    assert.deepEqual(fake.conferences.get(conferenceId).held_call_control_ids, []);
    await client.muteConference(conferenceId, [callControlId]);
    assert.deepEqual(fake.conferences.get(conferenceId).muted_call_control_ids, [callControlId]);
    await client.unmuteConference(conferenceId, [callControlId]);
    assert.deepEqual(fake.conferences.get(conferenceId).muted_call_control_ids, []);

    const answered = await client.answer(callControlId, { command_id: "cmd-answer-1" });
    assert.equal(answered.data.result, "ok");
    assert.equal(
      fake.webhooks.some(
        (event) =>
          event.data.event_type === "call.answered" &&
          event.data.payload.call_control_id === callControlId,
      ),
      true,
    );

    // Fault injection delays, fails, and redacts the Telnyx detail in errors.
    fake.failNext({
      method: "POST",
      pathIncludes: "/calls",
      status: 422,
      detail: "The destination +12127654321 is invalid.",
      delayMs: 40,
    });
    const started = Date.now();
    await assert.rejects(
      () =>
        client.dial({
          connection_id: "conn_fake_qa_0001",
          to: "+12127654321",
          from: "+12028675300",
        }),
      (error) => {
        assert.match(error.message, /Telnyx API POST \/calls failed/);
        assert.match(error.message, /destination \[redacted-phone\] is invalid/);
        assert.equal(error.message.includes("+12127654321"), false);
        assert.equal(error.status, 422);
        return true;
      },
    );
    assert.ok(Date.now() - started >= 35, "fault delay was applied");
    assert.equal(fake.faults.length, 0);
    const next = await client.dial({
      connection_id: "conn_fake_qa_0001",
      to: "+12127654321",
      from: "+12028675300",
    });
    assert.ok(next.data.call_control_id);
  } finally {
    await fake.close();
  }
});

test("Telnyx client only allows a loopback API base override", () => {
  assert.throws(
    () => createTelnyxClient({ baseUrl: "https://evil.example/v2" }),
    /loopback/,
  );
  assert.doesNotThrow(() => createTelnyxClient({ baseUrl: "http://127.0.0.1:4567/v2" }));
  assert.doesNotThrow(() => createTelnyxClient({ baseUrl: "https://api.telnyx.com/v2" }));
});

test("fake Telnyx server drives an inbound IVR call through live runtime with signed webhooks", async () => {
  await withFakeLiveRuntime(async ({ fake, deliver, engine }) => {
    const inbound = fake.simulateInboundCall({
      from: "+12127654300",
      to: "+12028675300",
      connection_id: "conn_fake_qa_0001",
    });
    let results = await deliver();
    assert.equal(results.length, 1);
    assert.equal(results[0].ok, true, JSON.stringify(results[0]));
    assert.equal(results[0].body.received, true);
    assert.equal(results[0].body.verification, "enforced");
    await drainSenderAt();

    assert.deepEqual(fake.commands.map((command) => command.type), ["answer"]);
    let call = engine.findCallByControlId(inbound.call_control_id);
    assert.ok(call);
    assert.equal(call.state, "ivr");
    assert.ok(!call.ivr_prompted, "no menu gather before call.answered");

    // Deliver call.answered that the fake answer action queued; the menu starts now.
    results = await deliver();
    assert.equal(results.every((result) => result.ok), true, JSON.stringify(results));
    await drainSenderAt();
    const firstCommands = fake.commands.slice(0, 2).map((command) => command.type);
    assert.deepEqual(firstCommands, ["answer", "gather_using_speak"]);
    assert.match(String(fake.commands[1].body.valid_digits), /1/);
    call = engine.findCallByControlId(inbound.call_control_id);
    assert.equal(call.ivr_prompted, true);

    // Caller presses 1: route to intake and dial the agent's phone.
    fake.pressDigits(inbound.call_control_id, "1");
    results = await deliver();
    assert.equal(results.every((result) => result.ok), true, JSON.stringify(results));
    await drainSenderAt();
    const dialCommand = fake.commands.find(
      (command) => command.type === "dial" && command.body?.to === "+12127654321",
    );
    assert.ok(dialCommand, "agent dial was sent to the external staff phone");
    assert.equal(dialCommand.body.from, "+12028675300");
    const agentCall = fake.calls.get(dialCommand.call_control_id);
    assert.ok(agentCall);
    call = engine.callById(call.id);
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.offered_agent_id, "agt_maya");

    // Deliver call.initiated for the agent leg.
    results = await deliver();
    assert.equal(results.every((result) => result.ok), true, JSON.stringify(results));

    // Agent answers on their real phone -> conference bridge joins both legs.
    fake.simulateAnswer(agentCall.call_control_id, { machineDetectionResult: "human" });
    results = await deliver();
    assert.equal(results.every((result) => result.ok), true, JSON.stringify(results));
    await drainSenderAt();
    call = engine.callById(call.id);
    assert.equal(call.state, "bridged");
    assert.ok(call.conference_id);
    const conference = fake.conferences.get(call.conference_id);
    assert.ok(conference);
    assert.deepEqual(
      conference.call_control_ids.slice().sort(),
      [inbound.call_control_id, agentCall.call_control_id].sort(),
    );
    assert.equal(fake.requests.some((item) => item.authorization === "Bearer test-key"), true);

    // Hold, unhold, mute, DTMF round-trip through the fake conference/call API.
    let outcome = await mutate((current) => current.hold(call.id));
    assert.equal(outcome.call.state, "held");
    assert.deepEqual(conference.held_call_control_ids, [inbound.call_control_id]);
    outcome = await mutate((current) => current.unhold(call.id));
    assert.equal(outcome.call.state, "bridged");
    assert.deepEqual(conference.held_call_control_ids, []);
    outcome = await mutate((current) => current.mute(call.id, true));
    assert.equal(outcome.call.muted, true);
    assert.deepEqual(conference.muted_call_control_ids, [agentCall.call_control_id]);
    outcome = await mutate((current) => current.mute(call.id, false));
    assert.equal(outcome.call.muted, false);
    outcome = await mutate((current) => current.sendDtmf(call.id, "3"));
    assert.equal(
      fake.commands.some((command) => command.type === "send_dtmf" && command.body.digits === "3"),
      true,
    );

    // Hang up and drain the resulting call.hangup webhooks.
    outcome = await mutate((current) => current.hangup(call.id));
    assert.equal(outcome.call.state, "ended");
    for (let round = 0; round < 6 && fake.webhooks.length > 0; round += 1) {
      results = await deliver();
      assert.equal(results.every((result) => result.ok), true, JSON.stringify(results));
    }
    assert.equal(fake.webhooks.length, 0);
    assert.equal(engine.callById(call.id).state, "ended");

    // Disposition releases the agent.
    const disposed = await mutate((current) => current.dispose(call.id, "Resolved", "QA note"));
    assert.equal(disposed.call.disposition, "Resolved");
    assert.equal(engine.snapshot().agents.find((agent) => agent.id === "agt_maya").status, "Available");

    const records = await readCenterRecords();
    // Center only saves a dedupe row for webhook turns that change state
    // (no-op voice events save nothing); check the saved rows have the full
    // replay-protection shape.
    const dedupe = Object.entries(records).filter(([key]) => key.startsWith("dedupe:"));
    assert.ok(dedupe.length >= 1);
    for (const [, record] of dedupe) {
      assert.ok(Number.isFinite(record.at));
      assert.ok(record.expiresAt > record.at);
      assert.equal(typeof record.result, "object");
      assert.ok(Array.isArray(record.commandIds));
      assert.ok(Number.isInteger(record.version));
    }
  });
});

test("voice webhook saves once even when Telnyx answer fails, retries the command, and ignores duplicates", async () => {
  await withFakeLiveRuntime(async ({ fake, deliver, engine }) => {
    await pauseSender(async () => {
    const inbound = fake.simulateInboundCall({
      from: "+12127654300",
      to: "+12028675300",
      connection_id: "conn_fake_qa_0001",
    });
    const [initiated] = fake.drainWebhooks();
    assert.equal(initiated.data.event_type, "call.initiated");

    // First delivery succeeds as a saved event, but Telnyx answer returns 503.
    fake.failNext({
      method: "POST",
      pathIncludes: "/actions/answer",
      status: 503,
      detail: "qa simulated outage",
    });
    fake.emit("call.initiated", initiated.data.payload, { id: initiated.data.id });
    let results = await deliver();
    assert.equal(results[0].ok, true, JSON.stringify(results[0]));
    assert.equal(results[0].body.duplicate, false);
    // A 5xx retries immediately with the same command_id (Telnyx command
    // retries), so drain with a slightly earlier time to observe the first
    // failed attempt before the retry is due.
    await drainSenderAt(Date.now() - 1);
    let records = await readCenterRecords();
    assert.ok(records[`dedupe:${initiated.data.id}`]);
    const answerRow = Object.entries(records)
      .filter(([key]) => key.startsWith("cmd:"))
      .map(([, row]) => row)
      .find((row) => row.command === "answer");
    assert.ok(answerRow, "answer command was saved");
    assert.equal(answerRow.attempts, 1);
    assert.equal(answerRow.phase, "due");
    assert.ok(answerRow.nextAttemptAt >= answerRow.createdAt);
    assert.equal(
      fake.commands.filter((command) => command.type === "answer").length,
      0,
    );

    // Retrying the exact event id is ignored as a duplicate, while the saved
    // answer command retries and succeeds.
    await drainSenderAt(answerRow.nextAttemptAt + 1);
    results = await deliver(); // drain queued call.answered
    assert.equal(results.every((result) => result.ok), true, JSON.stringify(results));
    fake.emit("call.initiated", initiated.data.payload, { id: initiated.data.id });
    results = await deliver();
    assert.equal(results[0].ok, true);
    assert.equal(results[0].body.duplicate, true);
    assert.equal(
      fake.commands.filter((command) => command.type === "answer").length,
      1,
    );

    // A further delivery of the completed event is still ignored.
    const commandCount = fake.commands.length;
    fake.emit("call.initiated", initiated.data.payload, { id: initiated.data.id });
    results = await deliver();
    assert.equal(results[0].ok, true);
    assert.equal(results[0].body.duplicate, true);
    assert.equal(fake.commands.length, commandCount);

    const call = engine.findCallByControlId(inbound.call_control_id);
    assert.equal(call.state, "ivr");
    assert.equal(call.ivr_prompted, true);
    assert.equal(call.ivr_answered, true);
    });
  });
});

test("out-of-order, delayed, and late webhooks are handled without corrupting state", async () => {
  await withFakeLiveRuntime(async ({ fake, deliver, engine }) => {
    const inbound = fake.simulateInboundCall({
      from: "+12127654301",
      to: "+12028675300",
      connection_id: "conn_fake_qa_0001",
    });
    await deliver(); // call.initiated -> answer only
    await drainSenderAt();

    // The fake answer action queued call.answered. Press 1 before delivering
    // it, then deliver newest first (DTMF before answered).
    fake.pressDigits(inbound.call_control_id, "1");
    const startedAt = Date.now();
    const results = await deliver({ order: "lifo", delayMs: 15 });
    assert.ok(Date.now() - startedAt >= 12, "delivery delay applied");
    assert.equal(results.every((result) => result.ok), true, JSON.stringify(results));
    // No gather exists before answered, so the press is only DTMF, then the
    // answered event arrives. The key still routes the caller.
    assert.deepEqual(
      results.map((result) => result.eventType),
      ["call.dtmf.received", "call.answered"],
    );
    await drainSenderAt();
    let call = engine.findCallByControlId(inbound.call_control_id);
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.offered_agent_id, "agt_maya");

    // Late events for an unknown or already-ended leg are acknowledged and
    // cannot change the active call.
    const before = engine.callById(call.id);
    fake.emit(
      "call.speak.ended",
      { call_control_id: "cc-unknown-leg", call_leg_id: "unknown", status: "completed" },
      { id: "evt-late-speak" },
    );
    fake.emit(
      "call.hangup",
      { call_control_id: "cc-unknown-leg", hangup_cause: "normal_clearing" },
      { id: "evt-late-hangup" },
    );
    const late = await deliver();
    assert.equal(late.every((result) => result.ok), true, JSON.stringify(late));
    call = engine.callById(before.id);
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.offered_agent_id, "agt_maya");
    assert.equal(engine.snapshot().agents.find((agent) => agent.id === "agt_maya").status, "Busy");
  });
});

test("fake Telnyx server supports streaming/playback actions and request delays", async () => {
  const fake = await createFakeTelnyxServer();
  try {
    const client = createTelnyxClient({
      env: { TELNYX_API_KEY: "test-key" },
      baseUrl: fake.url,
    });
    const dialed = await client.dial({
      connection_id: "conn_fake_qa_0001",
      to: "+12127654321",
      from: "+12028675300",
    });
    const callControlId = dialed.data.call_control_id;
    const streamed = await client.startStreaming(callControlId, {
      stream_url: "wss://relay.example.test/relay",
      command_id: "cmd-stream-1",
    });
    assert.match(streamed.data.stream_id, /^stream-/);
    const stopped = await client.stopStreaming(callControlId, { command_id: "cmd-stream-2" });
    assert.equal(stopped.data.result, "ok");
    const playback = await client.playbackStop(callControlId, { command_id: "cmd-playback-1" });
    assert.equal(playback.data.result, "ok");
    assert.equal(fake.calls.get(callControlId).stream_id, streamed.data.stream_id);

    fake.delayNext({
      method: "POST",
      pathIncludes: "/calls",
      bodyIncludes: "+12127654399",
      delayMs: 60,
    });
    const started = Date.now();
    const delayed = await client.dial({
      connection_id: "conn_fake_qa_0001",
      to: "+12127654399",
      from: "+12028675300",
    });
    assert.ok(Date.now() - started >= 50, "delayNext applied");
    assert.ok(delayed.data.call_control_id);
    assert.equal(fake.delays.length, 0, "delayNext is one-shot");
    const fastStarted = Date.now();
    await client.dial({
      connection_id: "conn_fake_qa_0001",
      to: "+12127654399",
      from: "+12028675300",
    });
    assert.ok(Date.now() - fastStarted < 50, "delay was consumed");
  } finally {
    await fake.close();
  }
});

test("fake Telnyx keeps dial stream_url visible on the call and clears it on streaming_stop", async () => {
  const fake = await createFakeTelnyxServer();
  try {
    const client = createTelnyxClient({
      env: { TELNYX_API_KEY: "test-key" },
      baseUrl: fake.url,
    });
    const streamUrl = "wss://relay.example.test/relay?room=call-1&stream=@outside";
    const dialed = await client.dial({
      connection_id: "conn_fake_qa_0001",
      to: "+12025550199",
      from: "+12028675300",
      stream_url: streamUrl,
    });
    const callControlId = dialed.data.call_control_id;
    assert.equal(fake.calls.get(callControlId).stream_url, streamUrl);
    const fetched = await client.getCall(callControlId);
    assert.equal(fetched.data.stream_url, streamUrl);
    await client.stopStreaming(callControlId);
    assert.equal(fake.calls.get(callControlId).stream_url, null);
  } finally {
    await fake.close();
  }
});

test("D2: fax and messaging webhook events retry after a failed attempt", async () => {
  await resetRuntimeForTests();
  try {
    await ensureRuntime();
    const faxEvent = {
      data: {
        id: "evt-d2-fax-retry",
        event_type: "fax.queued",
        payload: {
          fax_id: "fax-d2-retry",
          from: "+12028675300",
          to: "+12127654300",
        },
      },
    };
    const firstFax = await handleFaxWebhook(faxEvent, {
      hooks: {
        afterStore() {
          throw new Error("simulated_fax_failure");
        },
      },
    });
    assert.equal(firstFax.ok, false);
    assert.equal(firstFax.status, 500);
    let rows = await sql("select status, attempts from webhook_events where event_id = $1", [
      "evt-d2-fax-retry",
    ]);
    assert.equal(rows[0].status, "failed");
    assert.equal(Number(rows[0].attempts), 1);
    const secondFax = await handleFaxWebhook(faxEvent);
    assert.equal(secondFax.ok, true);
    rows = await sql("select status, attempts from webhook_events where event_id = $1", [
      "evt-d2-fax-retry",
    ]);
    assert.equal(rows[0].status, "done");
    assert.equal(Number(rows[0].attempts), 2);
    const thirdFax = await handleFaxWebhook(faxEvent);
    assert.equal(thirdFax.duplicate, true);

    const messageEvent = {
      data: {
        id: "evt-d2-msg-retry",
        event_type: "message.sent",
        payload: {
          id: "msg-d2-retry",
          to: [{ phone_number: "+12127654300", status: "sent" }],
        },
      },
    };
    const firstMessage = await handleMessagingWebhook(messageEvent, {
      hooks: {
        afterStore() {
          throw new Error("simulated_messaging_failure");
        },
      },
    });
    assert.equal(firstMessage.ok, false);
    assert.equal(firstMessage.status, 500);
    rows = await sql("select status, attempts from webhook_events where event_id = $1", [
      "evt-d2-msg-retry",
    ]);
    assert.equal(rows[0].status, "failed");
    const secondMessage = await handleMessagingWebhook(messageEvent);
    assert.equal(secondMessage.ok, true);
    rows = await sql("select status, attempts from webhook_events where event_id = $1", [
      "evt-d2-msg-retry",
    ]);
    assert.equal(rows[0].status, "done");
    assert.equal(Number(rows[0].attempts), 2);
    const thirdMessage = await handleMessagingWebhook(messageEvent);
    assert.equal(thirdMessage.duplicate, true);
  } finally {
    await resetRuntimeForTests();
  }
});

test("fake Telnyx: every error carries a code, duplicate deliveries count attempts, and streaming/gather actions emit documented events", async () => {
  const fake = await createFakeTelnyxServer();
  const received = [];
  const receiver = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    received.push(JSON.parse(Buffer.concat(chunks).toString("utf8")));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise((resolve) => receiver.listen(0, "127.0.0.1", resolve));
  const target = `http://127.0.0.1:${receiver.address().port}/webhook`;
  try {
    const post = (path, body) =>
      fetch(`${fake.origin}/v2${path}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body ?? {}),
      });

    // https://developers.telnyx.com/docs/development/api-fundamentals/api-errors
    const missing = await post("/calls", {});
    assert.equal(missing.status, 422);
    assert.equal((await missing.json()).errors[0].code, "10004");
    const missingRoute = await fetch(`${fake.origin}/v2/not_a_route`);
    assert.equal(missingRoute.status, 404);
    assert.equal((await missingRoute.json()).errors[0].code, "10005");
    fake.failNext({ method: "POST", pathIncludes: "/calls/", status: 503, detail: "down" });
    const fault = await post("/calls/cc-any/actions/speak", { payload: "hi" });
    assert.equal(fault.status, 503);
    assert.equal((await fault.json()).errors[0].code, "10037");

    // meta.attempt counts repeated deliveries of the same event id.
    const payload = { call_control_id: "cc-attempt", direction: "incoming" };
    fake.emit("call.initiated", payload, { id: "evt-attempt-1" });
    await fake.deliverPending({ target, duplicate: 1 });
    const attempts = () =>
      received
        .filter((event) => event.data.id === "evt-attempt-1")
        .map((event) => event.meta.attempt);
    assert.deepEqual(attempts(), [1, 2]);
    fake.emit("call.initiated", payload, { id: "evt-attempt-1" });
    await fake.deliverPending({ target });
    assert.deepEqual(attempts(), [1, 2, 3]);

    // Streaming actions emit documented streaming.started / streaming.stopped.
    fake.simulateInboundCall({ call_control_id: "cc-media-1" });
    fake.drainWebhooks();
    const startedRes = await post("/calls/cc-media-1/actions/streaming_start", {
      stream_url: "wss://relay.example.test/relay",
      client_state: "c3RhdGU=",
      command_id: "cmd-media-start",
    });
    assert.equal(startedRes.status, 200);
    const started = fake
      .drainWebhooks()
      .find((event) => event.data.event_type === "streaming.started");
    assert.ok(started, "streaming.started is emitted");
    assert.equal(started.data.payload.call_control_id, "cc-media-1");
    assert.equal(started.data.payload.stream_url, "wss://relay.example.test/relay");
    assert.equal(started.data.payload.client_state, "c3RhdGU=");
    assert.equal(typeof started.data.payload.call_leg_id, "string");
    assert.equal(typeof started.data.payload.call_session_id, "string");

    const stoppedRes = await post("/calls/cc-media-1/actions/streaming_stop", {
      command_id: "cmd-media-stop",
    });
    assert.equal(stoppedRes.status, 200);
    const stopped = fake
      .drainWebhooks()
      .find((event) => event.data.event_type === "streaming.stopped");
    assert.ok(stopped, "streaming.stopped is emitted");
    assert.equal(stopped.data.payload.call_control_id, "cc-media-1");
    assert.equal(typeof stopped.data.payload.stream_url, "string");

    // gather_using_speak followed by a digit emits both documented webhooks.
    await post("/calls/cc-media-1/actions/gather_using_speak", {
      payload: "Press 1",
      voice: "female",
      language: "en-US",
      valid_digits: "1234",
      minimum_digits: 1,
      maximum_digits: 1,
      timeout_millis: 8000,
      maximum_tries: 1,
      client_state: "Z2F0aGVy",
      command_id: "cmd-gather-1",
    });
    fake.drainWebhooks();
    assert.ok(fake.calls.get("cc-media-1").gather, "gather is armed while the speech plays");
    fake.pressDigits("cc-media-1", "1");
    const gatherEvents = fake.drainWebhooks();
    const gatherEnded = gatherEvents.find(
      (event) => event.data.event_type === "call.gather.ended",
    );
    assert.ok(gatherEnded, "call.gather.ended is emitted for a key during speech");
    assert.equal(gatherEnded.data.payload.call_control_id, "cc-media-1");
    assert.equal(gatherEnded.data.payload.digits, "1");
    assert.equal(gatherEnded.data.payload.status, "valid");
    assert.equal(gatherEnded.data.payload.client_state, "Z2F0aGVy");
    assert.equal(typeof gatherEnded.data.payload.call_leg_id, "string");
    assert.ok(
      gatherEvents.some((event) => event.data.event_type === "call.dtmf.received"),
      "call.dtmf.received is still emitted alongside the gather event",
    );

    await post("/calls/cc-media-1/actions/gather_using_speak", {
      payload: "Press 1",
      voice: "female",
      language: "en-US",
      valid_digits: "1234",
      minimum_digits: 1,
      maximum_digits: 1,
      client_state: "Z2F0aGVy",
      command_id: "cmd-gather-2",
    });
    fake.drainWebhooks();
    fake.pressDigits("cc-media-1", "9");
    const invalid = fake
      .drainWebhooks()
      .find((event) => event.data.event_type === "call.gather.ended");
    assert.ok(invalid);
    assert.equal(invalid.data.payload.digits, "9");
    assert.equal(invalid.data.payload.status, "invalid");

    // A silent gather ends as live Telnyx ends it: status "invalid" with
    // empty digits and no call.dtmf.received event.
    await post("/calls/cc-media-1/actions/gather_using_speak", {
      payload: "Press 1",
      voice: "female",
      language: "en-US",
      valid_digits: "1234",
      minimum_digits: 1,
      maximum_digits: 1,
      timeout_millis: 4000,
      maximum_tries: 1,
      client_state: "c2lsZW50",
      command_id: "cmd-gather-silent",
    });
    fake.drainWebhooks();
    fake.endGatherSilently("cc-media-1");
    const silentEvents = fake.drainWebhooks();
    assert.equal(
      silentEvents.some((event) => event.data.event_type === "call.dtmf.received"),
      false,
      "a silent gather sends no call.dtmf.received",
    );
    const silentEnded = silentEvents.find(
      (event) => event.data.event_type === "call.gather.ended",
    );
    assert.ok(silentEnded, "call.gather.ended is emitted for a silent gather");
    assert.equal(silentEnded.data.payload.digits, "");
    assert.equal(silentEnded.data.payload.status, "invalid");
    assert.equal(silentEnded.data.payload.client_state, "c2lsZW50");
    assert.equal(fake.calls.get("cc-media-1").gather, null);

    // A late key near the end of the gather arrives only in call.gather.ended,
    // with no call.dtmf.received event at all.
    await post("/calls/cc-media-1/actions/gather_using_speak", {
      payload: "Press 1",
      voice: "female",
      language: "en-US",
      valid_digits: "1234",
      minimum_digits: 1,
      maximum_digits: 1,
      timeout_millis: 8000,
      maximum_tries: 1,
      client_state: "bGF0ZQ==",
      command_id: "cmd-gather-late",
    });
    fake.drainWebhooks();
    const late = fake.pressLateKey("cc-media-1", "2");
    assert.equal(late.data.event_type, "call.gather.ended");
    const lateEvents = fake.drainWebhooks();
    assert.equal(lateEvents.length, 1);
    assert.equal(lateEvents[0].data.event_type, "call.gather.ended");
    assert.equal(lateEvents[0].data.payload.digits, "2");
    assert.equal(lateEvents[0].data.payload.status, "valid");
    assert.equal(lateEvents[0].data.payload.client_state, "bGF0ZQ==");
    assert.equal(fake.calls.get("cc-media-1").gather, null);
  } finally {
    await new Promise((resolve) => receiver.close(resolve));
    await fake.close();
  }
});
