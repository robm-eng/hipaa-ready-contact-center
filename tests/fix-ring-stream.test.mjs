// Ring-time stream and Answer audio, against the Center/lines path.
// The browser is a control screen: the caller's stream opens once at line
// entry (or at offer when no line stream exists yet), is never cut by a
// refusal while an announcement speaks, retries once after speech ends (max
// two tries), and Answer only opens talk (+ one playback_stop if sound plays).
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { executeSavedCommand } from "../lib/center/execute.mjs";
import { createSender } from "../lib/center/sender.mjs";
import { unsentCommands } from "../lib/center/outbox.mjs";
import { createFakeTelnyxServer } from "../tools/fake-telnyx/server.mjs";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import { verifyRelayRequestSignature } from "../lib/softphone.mjs";
import { mapWebhook } from "../lib/center/webhooks.mjs";

const CALLER = "+12028675309";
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

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

async function waitFor(fn, timeoutMs = 2000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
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
  let block = null;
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
      const body = JSON.parse(rawBody || "{}");
      const gate = block;
      if (gate) await gate.promise;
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
    controlsFor(room) {
      return byRoom.get(room) ?? [];
    },
    lastFor(room) {
      const list = byRoom.get(room) ?? [];
      return list.at(-1) ?? null;
    },
    hold() {
      const gate = deferred();
      block = gate;
      return () => {
        if (block === gate) block = null;
        gate.resolve();
      };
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
    softphone: options.softphone ?? true,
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
      timeoutMs: 2500,
      logger: quietLogger(),
    });
  }

  async function buildCenter() {
    center = await openCenter({ store, plans: callPlans() });
  }

  await buildCenter();
  sender = makeSender();

  async function deliverWebhook(raw) {
    const mapped = mapWebhook(raw, center);
    if (!mapped) return null;
    return center.submit(mapped);
  }

  async function pump({ max = 80 } = {}) {
    for (let index = 0; index < max; index += 1) {
      const events = fake.drainWebhooks();
      for (const raw of events) await deliverWebhook(raw);
      const now = Date.now();
      const result = await sender.runOnce(now);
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
    read: () => center.read(),
    submit: (event) => center.submit(event),
    deliverWebhook,
    pump,
    reopenFrom(mutate) {
      const before = structuredClone(center.read());
      mutate(before);
      const nextStore = new MemoryStore({ records: before });
      return (async () => {
        const nextCenter = await openCenter({ store: nextStore, plans: callPlans() });
        const nextSender = createSender({
          center: nextCenter,
          execute: async (row) => {
            const records = nextCenter.read();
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
          },
          clock: Date.now,
          timeoutMs: 2500,
          logger: quietLogger(),
        });
        const nextPump = async ({ max = 80 } = {}) => {
          for (let index = 0; index < max; index += 1) {
            const events = fake.drainWebhooks();
            for (const raw of events) {
              const mapped = mapWebhook(raw, nextCenter);
              if (mapped) await nextCenter.submit(mapped);
            }
            const now = Date.now();
            const result = await nextSender.runOnce(now);
            const due = unsentCommands(nextCenter.read()).filter((row) => {
              if (row.nextAttemptAt != null && now < row.nextAttemptAt) return false;
              if (row.expiresAt != null && now >= row.expiresAt) return false;
              return row.phase === "due";
            });
            if (events.length === 0 && result.rows === 0 && fake.webhooks.length === 0 && due.length === 0) {
              return;
            }
          }
          throw new Error("pump did not settle");
        };
        return {
          ...flow,
          read: () => nextCenter.read(),
          submit: (event) => nextCenter.submit(event),
          pump: nextPump,
          onlyCallId() {
            const keys = Object.keys(nextCenter.read()).filter((key) => key.startsWith("call:"));
            assert.equal(keys.length, 1, `expected one live call, got ${keys.join(", ")}`);
            return keys[0].slice("call:".length);
          },
          call(callId) {
            return nextCenter.read()[`call:${callId}`] ?? nextCenter.read()[`history:${callId}`]?.call ?? null;
          },
          async beReady(agentId = "agt_maya") {
            presenceSeq += 1;
            return nextCenter.submit({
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
          async tickAt(now) {
            const result = await nextCenter.submit({ type: "call.tick", now });
            await nextPump();
            return result;
          },
        };
      })();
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
    runSenderOnce(now = Date.now()) {
      return sender.runOnce(now);
    },
  };
  return flow;
}

function streamingStarts(fake) {
  return fake.requests.filter(
    (item) => item.method === "POST" && item.path.includes("/actions/streaming_start"),
  );
}

function playbackStops(fake) {
  return fake.commands.filter((item) => item.type === "playback_stop");
}

test("ring stream starts at offer while the hold message is still speaking, once, and Answer only opens talk", async (t) => {
  const flow = await startFlow(t);
  await flow.beReady("agt_maya");
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  const customerCc = inbound.call_control_id;
  await flow.pump();
  const callId = flow.onlyCallId();
  const gatherSpeech = flow.call(callId).caller_speech;
  flow.fake.pressDigits(customerCc, "1");
  for (const raw of flow.fake.drainWebhooks()) await flow.deliverWebhook(raw);
  let call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.stream_line, true);
  assert.equal(call.stream_state, "starting");
  assert.equal(call.caller_speech.state, "none");
  const streamRows = Object.values(flow.read()).filter(
    (row) => row?.kind === "command" && row.command === "stream_start",
  );
  assert.equal(streamRows.length, 1);
  assert.equal(streamRows[0].params.ring, false);
  assert.equal(streamRows[0].params.callControlId, customerCc);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(
    flow.fake.commands.filter((item) => item.type === "streaming_start").length,
    1,
    "the caller stream opens once at line entry",
  );
  assert.equal(
    flow.fake.commands.filter((item) => item.type === "playback_stop").length,
    1,
    "line entry stops the menu voice once",
  );
  assert.deepEqual(flow.relay.lastFor(callId).body.talk, []);

  await flow.relayEvent("telnyx_connected", callId);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.stream_state, "started");

  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.deepEqual(flow.relay.lastFor(callId).body.talk, ["agt_maya"]);
  assert.equal(
    flow.fake.commands.filter((item) => item.type === "streaming_start").length,
    1,
    "Answer never starts a second stream",
  );
  assert.equal(playbackStops(flow.fake).length, 1, "Answer adds no extra stop for silent caller");

  // A late speak.ended for the menu gather must not start a second stream.
  await flow.submit({
    id: "evt-late-menu-speech",
    type: "call.speakEnded",
    callId,
    speechId: gatherSpeech.id,
  });
  await flow.pump();
  assert.equal(call.stream_seq, flow.call(callId).stream_seq);
  assert.equal(
    flow.fake.commands.filter((item) => item.type === "streaming_start").length,
    1,
  );
});

test("Answer while the announcement is still playing sends one stop for the caller leg", async (t) => {
  const flow = await startFlow(t);
  await flow.beReady("agt_maya");
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  const customerCc = inbound.call_control_id;
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(customerCc, "1");
  await flow.pump();
  await flow.relayEvent("telnyx_connected", callId);
  await flow.pump();
  assert.equal(flow.call(callId).stream_state, "started");
  const streamSeq = flow.call(callId).stream_seq;

  // The caller announcement is still playing when staff press Answer.
  await flow.submit({
    type: "call.noteCallerSpeechStarted",
    callId,
    kind: "say",
    options: { speechId: "sp-answer-1" },
  });
  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  const records = flow.read();
  const control = Object.values(records).find(
    (row) => row?.kind === "relay_control" && Array.isArray(row.body?.talk) && row.body.talk.includes("agt_maya"),
  );
  assert.ok(control, "Answer saved the relay talk body");
  const stopRow = Object.values(records).find(
    (row) => row?.kind === "command" && row.command === "playback_stop",
  );
  assert.ok(stopRow, "Answer saved one playback_stop");
  assert.equal(stopRow.params.callControlId, customerCc);
  assert.equal(
    Object.values(records).some(
      (row) => row?.kind === "command" && row.command === "stream_start" && row.seq > control.seq,
    ),
    false,
    "Answer starts no second stream",
  );

  // Talk must be sent before the stop; the stop waits for talk.
  const releaseRelay = flow.relay.hold();
  const run = flow.runSenderOnce(Date.now());
  await waitFor(() => flow.relay.controlsFor(callId).some((item) => item.body?.talk?.includes("agt_maya")) === false && flow.relay.controls.length >= 1);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(
    playbackStops(flow.fake).length,
    1,
    "only the line-entry stop was sent before talk opened",
  );
  releaseRelay();
  await run;
  await flow.pump();
  const call = flow.call(callId);
  assert.equal(call.state, "bridged");
  assert.equal(call.stream_seq, streamSeq, "Answer reuses the open line stream");
  assert.deepEqual(flow.relay.lastFor(callId).body.talk, ["agt_maya"]);
  assert.equal(playbackStops(flow.fake).length, 2, "Answer sent one stop on the caller leg");
  assert.equal(streamingStarts(flow.fake).length, 1);
});

test("webhook order: dtmf.received before gather.ended still starts one ring stream at offer", async (t) => {
  const flow = await startFlow(t);
  await flow.beReady("agt_maya");
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  const customerCc = inbound.call_control_id;
  await flow.pump();
  const callId = flow.onlyCallId();
  const dtmf = await flow.submit({
    id: "evt-dtmf-first",
    type: "call.dtmfReceived",
    callControlId: customerCc,
    digits: "1",
    clientState: { role: "ivr", sessionId: callId, attempt: 0 },
  });
  assert.equal(dtmf.result.ok, true);
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  // The fake emits streaming.started when streaming_start runs, so the
  // pumped stream has already started.
  assert.equal(call.stream_state, "started");
  assert.equal(flow.fake.commands.filter((item) => item.type === "streaming_start").length, 1);

  const lateGather = await flow.submit({
    id: "evt-late-gather",
    type: "call.gatherEnded",
    callId,
    digits: "1",
    attempt: 0,
  });
  assert.equal(lateGather.result.ignored, true);
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(
    flow.fake.commands.filter((item) => item.type === "streaming_start").length,
    1,
    "only one stream start after out-of-order webhooks",
  );
});

test("a refused hold-message speak does not leave the ring stream unstarted", async (t) => {
  const flow = await startFlow(t);
  await flow.beReady("agt_maya");
  flow.fake.failNext({
    method: "POST",
    pathIncludes: "/actions/gather_using_speak",
    status: 422,
    detail: "cannot speak now",
    times: 1,
  });
  const inbound = flow.fake.simulateInboundCall({ from: CALLER, to: SERVICE });
  await flow.pump();
  const callId = flow.onlyCallId();
  flow.fake.pressDigits(inbound.call_control_id, "1");
  await flow.pump();
  const call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.stream_line, true);
  assert.equal(
    flow.fake.commands.filter((item) => item.type === "streaming_start").length,
    1,
    "one line-entry stream even when the menu prompt command was refused",
  );
});

test("retry while ringing starts the stream once when a previous skip is gone", async (t) => {
  const flow = await startFlow(t);
  await flow.beReady("agt_maya");
  const fakeCall = flow.fake.simulateInboundCall({
    from: CALLER,
    to: SERVICE,
    call_control_id: "cc-retry-old-row",
  });
  flow.fake.drainWebhooks();
  await flow.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: CALLER,
      destination_number: SERVICE,
      queue_id: "q_intake",
      call_control_id: fakeCall.call_control_id,
    },
  });
  const callId = flow.onlyCallId();
  assert.equal(flow.call(callId).state, "agent_ringing");

  // Reload a ringing call saved before the offer-time stream attempt.
  const reloaded = await flow.reopenFrom((records) => {
    for (const key of Object.keys(records)) {
      if (key.startsWith("cmd:") || key.startsWith("dedupe:")) delete records[key];
    }
    const call = records[`call:${callId}`];
    call.stream_state = null;
    call.stream_started_at = null;
    call.stream_expires_at = null;
    call.stream_command_id = null;
    call.stream_ring = false;
    call.stream_line = false;
    call.ring_stream_attempted = false;
    call.ring_stream_attempts = 0;
    call.ring_stream_retry_pending = false;
    call.stream_seq = 0;
    call.caller_speech = { state: "unknown", id: null, kind: null, seq: 0 };
  });

  const tick = await reloaded.submit({ type: "call.tick", now: Date.now() });
  assert.ok(tick.commandIds.length >= 1);
  await reloaded.pump();
  const retried = reloaded.call(callId);
  assert.equal(retried.state, "agent_ringing");
  assert.equal(retried.ring_stream_attempted, true);
  assert.equal(retried.ring_stream_attempts, 1);
  assert.equal(retried.stream_seq, 1);
  assert.equal(retried.stream_ring, true);
  assert.equal(streamingStarts(flow.fake).length, 1);
  assert.ok(
    reloaded.relay.controlsFor(callId).every((item) => (item.body?.talk ?? []).length === 0),
    "the retried ring stream sends no talk",
  );

  // Nothing left to retry: later ticks never start a second stream.
  const before = streamingStarts(flow.fake).length;
  await reloaded.tickAt(Date.now() + 1000);
  assert.equal(streamingStarts(flow.fake).length, before);
});

test("queue tick retries a ringing call once when its earlier skip reason is gone", async (t) => {
  const flow = await startFlow(t);
  await flow.beReady("agt_maya");
  const fakeCall = flow.fake.simulateInboundCall({
    from: CALLER,
    to: SERVICE,
    call_control_id: "cc-tick-retry",
  });
  flow.fake.drainWebhooks();
  await flow.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: CALLER,
      destination_number: SERVICE,
      queue_id: "q_intake",
      call_control_id: fakeCall.call_control_id,
    },
  });
  const callId = flow.onlyCallId();
  await flow.pump();
  assert.equal(streamingStarts(flow.fake).length, 1);
  const startedCommandId = flow.call(callId).stream_command_id;

  // Already attempted: later ticks never start a second stream.
  const count = streamingStarts(flow.fake).length;
  await flow.tickAt(Date.now() + 2000);
  assert.equal(streamingStarts(flow.fake).length, count);
  assert.equal(flow.call(callId).stream_command_id, startedCommandId);
});

test("refused ring attempt while the announcement plays never stops it and retries once after speak.ended", async (t) => {
  const flow = await startFlow(t);
  await flow.beReady("agt_maya");
  const fakeCall = flow.fake.simulateInboundCall({
    from: CALLER,
    to: SERVICE,
    call_control_id: "cc-refused-1",
  });
  flow.fake.drainWebhooks();
  await flow.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: CALLER,
      destination_number: SERVICE,
      queue_id: "q_intake",
      call_control_id: fakeCall.call_control_id,
    },
  });
  const callId = flow.onlyCallId();
  let call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.stream_ring, true);
  assert.equal(call.ring_stream_attempted, true);
  await flow.submit({
    type: "call.noteCallerSpeechStarted",
    callId,
    kind: "say",
    options: { speechId: "sp-refused-1" },
  });
  flow.fake.failNext({
    method: "POST",
    pathIncludes: "/actions/streaming_start",
    status: 422,
    detail: "call is still playing",
    times: 1,
  });
  await flow.pump();

  call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.offered_agent_id, "agt_maya");
  assert.equal(call.caller_speech.state, "active");
  assert.equal(call.stream_state, null);
  assert.equal(call.stream_ring, false);
  assert.equal(call.ring_stream_attempts, 1);
  assert.equal(call.ring_stream_retry_pending, true);
  assert.equal(streamingStarts(flow.fake).length, 1);
  assert.equal(playbackStops(flow.fake).length, 0, "the announcement is never stopped");
  assert.ok(flow.relay.controlsFor(callId).every((item) => (item.body?.talk ?? []).length === 0));

  // Speech ends: the one retry while the phone still rings.
  await flow.submit({
    id: "evt-speak-ended-1",
    type: "call.speakEnded",
    callId,
    speechId: "sp-refused-1",
  });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.caller_speech.state, "none");
  assert.equal(call.stream_ring, true);
  // The retry's streaming_start emits streaming.started from the fake.
  assert.equal(call.stream_state, "started");
  assert.equal(Boolean(call.stream_started_at), true);
  assert.equal(call.ring_stream_attempts, 2);
  assert.equal(call.ring_stream_retry_pending, false);
  assert.equal(streamingStarts(flow.fake).length, 2);
  assert.equal(playbackStops(flow.fake).length, 0, "the announcement is never stopped");
  assert.ok(flow.relay.controlsFor(callId).every((item) => (item.body?.talk ?? []).length === 0));

  await flow.tickAt(Date.now() + 1000);
  assert.equal(streamingStarts(flow.fake).length, 2, "no endless retry");
});

test("two refused ring attempts stop there without stopping the announcement", async (t) => {
  const flow = await startFlow(t);
  await flow.beReady("agt_maya");
  const fakeCall = flow.fake.simulateInboundCall({
    from: CALLER,
    to: SERVICE,
    call_control_id: "cc-refused-2",
  });
  flow.fake.drainWebhooks();
  await flow.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: CALLER,
      destination_number: SERVICE,
      queue_id: "q_intake",
      call_control_id: fakeCall.call_control_id,
    },
  });
  const callId = flow.onlyCallId();
  await flow.submit({
    type: "call.noteCallerSpeechStarted",
    callId,
    kind: "say",
    options: { speechId: "sp-refused-2" },
  });
  flow.fake.failNext({
    method: "POST",
    pathIncludes: "/actions/streaming_start",
    status: 422,
    detail: "call is still playing",
    times: 2,
  });
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.ring_stream_attempts, 1);
  assert.equal(call.ring_stream_retry_pending, true);

  await flow.submit({
    id: "evt-speak-ended-2",
    type: "call.speakEnded",
    callId,
    speechId: "sp-refused-2",
  });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.ring_stream_attempts, 2);
  assert.equal(call.ring_stream_retry_pending, false);
  assert.equal(call.stream_state, null);
  assert.equal(streamingStarts(flow.fake).length, 2, "at most two ring attempts per call");
  assert.equal(playbackStops(flow.fake).length, 0);
  assert.equal(call.offered_agent_id, "agt_maya");

  await flow.tickAt(Date.now() + 1000);
  assert.equal(streamingStarts(flow.fake).length, 2);
});

test("Answer pressed between a refused ring attempt and speech end starts one stream and no talk before Answer", async (t) => {
  const flow = await startFlow(t);
  await flow.beReady("agt_maya");
  const fakeCall = flow.fake.simulateInboundCall({
    from: CALLER,
    to: SERVICE,
    call_control_id: "cc-between-1",
  });
  flow.fake.drainWebhooks();
  await flow.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: CALLER,
      destination_number: SERVICE,
      queue_id: "q_intake",
      call_control_id: fakeCall.call_control_id,
    },
  });
  const callId = flow.onlyCallId();
  await flow.submit({
    type: "call.noteCallerSpeechStarted",
    callId,
    kind: "say",
    options: { speechId: "sp-between-1" },
  });
  flow.fake.failNext({
    method: "POST",
    pathIncludes: "/actions/streaming_start",
    status: 422,
    detail: "call is still playing",
    times: 1,
  });
  await flow.pump();
  let call = flow.call(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.ring_stream_retry_pending, true);
  assert.equal(call.stream_state, null);
  assert.ok(flow.relay.controlsFor(callId).every((item) => (item.body?.talk ?? []).length === 0));

  // Staff answers before speech ends: the cleared ring attempt is not reused.
  await flow.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await flow.pump();
  call = flow.call(callId);
  // The fake emits streaming.started for Answer's streaming_start, so the
  // pumped Answer stream connects and bridges right away.
  assert.equal(call.state, "bridged");
  assert.equal(call.stream_seq, 2);
  assert.equal(call.stream_ring, false);
  assert.equal(call.ring_stream_retry_pending, false);
  assert.equal(call.staff_audio, "browser");
  assert.equal(streamingStarts(flow.fake).length, 2, "one refused ring try plus Answer's own stream");
  assert.equal(playbackStops(flow.fake).length, 1, "Answer stops the earlier caller audio once");
  const answerControl = flow.relay
    .controlsFor(callId)
    .find((item) => (item.body?.talk ?? []).includes("agt_maya"));
  assert.ok(answerControl);

  // Speech ending after Answer starts no ring retry.
  const seq = call.stream_seq;
  const commandId = call.stream_command_id;
  await flow.submit({
    id: "evt-late-speech-between",
    type: "call.speakEnded",
    callId,
    speechId: "sp-between-1",
  });
  await flow.pump();
  call = flow.call(callId);
  assert.equal(call.stream_seq, seq);
  assert.equal(call.stream_command_id, commandId);
  assert.equal(call.caller_speech.state, "none");
  assert.equal(streamingStarts(flow.fake).length, 2);
});

test("queue tick publishes nothing and saves nothing when there is no ring retry", async (t) => {
  const flow = await startFlow(t);
  await flow.beReady("agt_maya");
  const fakeCall = flow.fake.simulateInboundCall({
    from: CALLER,
    to: SERVICE,
    call_control_id: "cc-noop-tick",
  });
  flow.fake.drainWebhooks();
  await flow.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: CALLER,
      destination_number: SERVICE,
      queue_id: "q_intake",
      call_control_id: fakeCall.call_control_id,
    },
  });
  const callId = flow.onlyCallId();
  await flow.pump();
  await flow.submit({ type: "call.onStreamStarted", callId });
  await flow.pump();
  const beforeRecords = JSON.stringify(flow.read());
  const beforeRequests = streamingStarts(flow.fake).length;
  const tick = await flow.submit({ type: "call.tick", now: Date.now() });
  assert.deepEqual(tick.commandIds ?? [], []);
  assert.equal(tick.version, (await flow.submit({ type: "call.getAgent", agentId: "agt_maya" })).version);
  assert.equal(JSON.stringify(flow.read()), beforeRecords, "a no-op tick writes nothing");
  await flow.pump();
  assert.equal(streamingStarts(flow.fake).length, beforeRequests);
});
