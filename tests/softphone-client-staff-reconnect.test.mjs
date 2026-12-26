import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import {
  resetRuntimeForTests,
  ensureRuntime,
  getEngine,
  processQueueTick,
  mutate,
  submitEvent,
} from "./helpers/center-harness.mjs";
import { verifyRelayRequestSignature } from "../lib/softphone.mjs";

const RELAY_SECRET = "staff-reconnect-test-relay-secret";
const ENV_KEYS = [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_API_BASE_URL",
  "SOFTPHONE_RELAY_URL",
  "SOFTPHONE_RELAY_SECRET",
  "SOFTPHONE",
];

let relay;

function listen(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({ server, port, url: `http://127.0.0.1:${port}` });
    });
  });
}

async function startFakeRelay() {
  const state = {
    controls: [],
    statsRequests: [],
    statsMode: "present",
    browsers: [],
    badSignatures: 0,
  };
  const fake = await listen((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const controlMatch = /^\/v1\/rooms\/([^/]+)\/control$/.exec(req.url);
      if (req.method === "POST" && controlMatch) {
        const check = verifyRelayRequestSignature({
          secret: RELAY_SECRET,
          timestamp: req.headers["x-cc-ts"],
          signature: req.headers["x-cc-sig"],
          rawBody,
        });
        if (!check.ok) {
          state.badSignatures += 1;
          res.writeHead(401, { "content-type": "application/json" }).end('{"error":"bad_signature"}');
          return;
        }
        const body = JSON.parse(rawBody);
        state.controls.push({ room: decodeURIComponent(controlMatch[1]), body });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, v: body.v }));
        return;
      }
      const statsMatch = /^\/v1\/rooms\/([^/]+)\/stats$/.exec(req.url);
      if (req.method === "GET" && statsMatch) {
        const check = verifyRelayRequestSignature({
          secret: RELAY_SECRET,
          timestamp: req.headers["x-cc-ts"],
          signature: req.headers["x-cc-sig"],
          rawBody: "",
        });
        if (!check.ok) {
          state.badSignatures += 1;
          res.writeHead(401).end();
          return;
        }
        const room = decodeURIComponent(statsMatch[1]);
        state.statsRequests.push(room);
        if (state.statsMode === "fail") {
          res.writeHead(500, { "content-type": "application/json" }).end('{"error":"relay_down"}');
          return;
        }
        if (state.statsMode === "timeout") {
          const timer = setTimeout(() => {
            try {
              res.writeHead(200, { "content-type": "application/json" }).end('{"telnyxConnected":true,"browsers":[]}');
            } catch {
              // client already timed out
            }
          }, 2300);
          timer.unref?.();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ telnyxConnected: true, browsers: state.browsers }),
        );
        return;
      }
      res.writeHead(404).end();
    });
  });
  fake.state = state;
  return fake;
}

function saveEnv() {
  const saved = {};
  for (const key of ENV_KEYS) saved[key] = process.env[key];
  return saved;
}

function restoreEnv(saved) {
  for (const key of ENV_KEYS) {
    if (saved[key] === undefined) delete process.env[key];
    else process.env[key] = saved[key];
  }
}

async function setup() {
  const saved = saveEnv();
  for (const key of [
    "TELNYX_API_KEY",
    "TELNYX_PUBLIC_KEY",
    "TELNYX_CONNECTION_ID",
    "TELNYX_FROM_NUMBER",
    "TELNYX_API_BASE_URL",
    "SOFTPHONE",
  ]) {
    delete process.env[key];
  }
  process.env.SOFTPHONE_RELAY_URL = relay.url;
  process.env.SOFTPHONE_RELAY_SECRET = RELAY_SECRET;
  relay.state.controls = [];
  relay.state.statsRequests = [];
  relay.state.statsMode = "present";
  relay.state.browsers = [];
  relay.state.badSignatures = 0;
  await resetRuntimeForTests();
  await ensureRuntime();
  assert.equal(getEngine().snapshot().settings.softphone, true);
  return saved;
}

async function teardown(saved) {
  restoreEnv(saved);
  await resetRuntimeForTests();
}

async function bridgedInbound(tag, agentId = "agt_maya") {
  const result = await mutate((engine) => {
    engine.setBrowserPresence(agentId, {
      tab: `tab-${agentId}`,
      ready: true,
      mic: "granted",
      lastSeenMs: Date.now(),
    });
    const queued = engine.enqueueInbound({
      queue_id: "q_intake",
      caller_label: "Fictional caller",
      caller_number: "+14155550181",
      call_control_id: `cust-staff-${tag}`,
    });
    const callId = queued.call.id;
    const answered = engine.answerQueued(agentId, callId);
    assert.equal(answered?.call?.agent_id ?? engine.callById(callId).agent_id, agentId);
    engine.onStreamStarted(callId);
    assert.equal(engine.callById(callId).state, "bridged");
    return { callId };
  });
  return result.callId;
}

async function staffLost(callId, agentId, at) {
  return mutate((current) => current.onStaffLost(callId, agentId, at));
}

function snapshotAgent(engine, agentId) {
  return engine.snapshot().agents.find((agent) => agent.id === agentId);
}

function person(user) {
  return { user, name: user, tab: `tab-${user}`, muted: false };
}

before(async () => {
  relay = await startFakeRelay();
});

after(async () => {
  await new Promise((resolve) => relay.server.close(resolve));
});

test("lost staff_connected with the person present in relay stats keeps the call", async () => {
  const saved = await setup();
  try {
    const engine = getEngine();
    const callId = await bridgedInbound("present");
    const lostAt = Date.now();
    await staffLost(callId, "agt_maya", lostAt);
    assert.ok(engine.callById(callId).staff_reconnect_expires_at);
    assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "browser_lost");
    relay.state.browsers = [person("agt_maya")];

    const tick = await processQueueTick(lostAt + 45000, { waitForPersist: false, retryCleanup: false });
    assert.equal(tick.expired.some((item) => item.call_id === callId), false);
    const call = engine.callById(callId);
    assert.equal(call.state, "bridged");
    assert.equal(call.staff_reconnect_expires_at, null);
    assert.equal(call.staff_reconnect_retry_until, null);
    assert.ok(call.staff_connected_at);
    assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice, null);
    assert.deepEqual(relay.state.statsRequests, [callId]);
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    await teardown(saved);
  }
});

test("person really gone from relay stats returns the caller at 45 s and frees Maya", async () => {
  const saved = await setup();
  try {
    const engine = getEngine();
    const callId = await bridgedInbound("gone");
    const lostAt = Date.now();
    await staffLost(callId, "agt_maya", lostAt);
    relay.state.browsers = [];

    const tick = await processQueueTick(lostAt + 45000, { waitForPersist: false, retryCleanup: false });
    assert.ok(tick.expired.some((item) => item.call_id === callId && item.reason === "browser_lost_timeout"));
    const call = engine.callById(callId);
    assert.equal(call.state, "queued");
    assert.equal(call.agent_id, null);
    assert.equal(call.staff_reconnect_expires_at, null);
    assert.equal(call.staff_reconnect_retry_until, null);
    const maya = snapshotAgent(engine, "agt_maya");
    assert.equal(maya.status, "Available");
    assert.equal(maya.softphone_notice.code, "browser_lost_timeout");
    assert.deepEqual(relay.state.statsRequests, [callId]);
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    await teardown(saved);
  }
});

test("relay unreachable defers up to 30 s; recovery with the person present keeps the call", async () => {
  const saved = await setup();
  try {
    const engine = getEngine();
    const callId = await bridgedInbound("recover");
    const lostAt = Date.now();
    await staffLost(callId, "agt_maya", lostAt);
    relay.state.browsers = [person("agt_maya")];

    // First ask times out at the 2 s limit and defers instead of taking the call.
    relay.state.statsMode = "timeout";
    let startedAt = Date.now();
    let tick = await processQueueTick(lostAt + 45000, { waitForPersist: false, retryCleanup: false });
    let elapsed = Date.now() - startedAt;
    assert.ok(elapsed >= 1900, `waited for the stats timeout (${elapsed} ms)`);
    assert.ok(elapsed < 4000, `gave up at the 2 s limit (${elapsed} ms)`);
    assert.equal(tick.expired.some((item) => item.call_id === callId), false);
    let call = engine.callById(callId);
    assert.equal(call.state, "bridged");
    assert.ok(call.staff_reconnect_expires_at);
    assert.equal(call.staff_reconnect_retry_until, new Date(lostAt + 75000).toISOString());
    assert.deepEqual(relay.state.statsRequests, [callId]);

    // Relay still down with a fast 500: asks again on the next tick, still keeps the call.
    relay.state.statsMode = "fail";
    tick = await processQueueTick(lostAt + 50000, { waitForPersist: false, retryCleanup: false });
    assert.equal(tick.expired.some((item) => item.call_id === callId), false);
    assert.equal(engine.callById(callId).state, "bridged");
    assert.deepEqual(relay.state.statsRequests, [callId, callId]);

    // Relay recovers and the person is in the room: treat it as connected now.
    relay.state.statsMode = "present";
    tick = await processQueueTick(lostAt + 55000, { waitForPersist: false, retryCleanup: false });
    assert.equal(tick.expired.some((item) => item.call_id === callId), false);
    call = engine.callById(callId);
    assert.equal(call.state, "bridged");
    assert.equal(call.staff_reconnect_expires_at, null);
    assert.equal(call.staff_reconnect_retry_until, null);
    assert.ok(call.staff_connected_at);
    assert.equal(relay.state.statsRequests.length, 3);
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    await teardown(saved);
  }
});

test("relay stays unreachable: caller is returned only after the 30 s extra window", async () => {
  const saved = await setup();
  try {
    const engine = getEngine();
    const callId = await bridgedInbound("down");
    const lostAt = Date.now();
    await staffLost(callId, "agt_maya", lostAt);
    relay.state.browsers = [];
    relay.state.statsMode = "fail";

    let tick = await processQueueTick(lostAt + 45000, { waitForPersist: false, retryCleanup: false });
    assert.equal(tick.expired.some((item) => item.call_id === callId), false);
    assert.equal(engine.callById(callId).state, "bridged");
    tick = await processQueueTick(lostAt + 70000, { waitForPersist: false, retryCleanup: false });
    assert.equal(tick.expired.some((item) => item.call_id === callId), false);
    assert.equal(engine.callById(callId).state, "bridged");
    assert.deepEqual(relay.state.statsRequests, [callId, callId]);

    // Past the extra window the stats check stops and the caller returns to line.
    tick = await processQueueTick(lostAt + 75001, { waitForPersist: false, retryCleanup: false });
    assert.ok(tick.expired.some((item) => item.call_id === callId && item.reason === "browser_lost_timeout"));
    const call = engine.callById(callId);
    assert.equal(call.state, "queued");
    assert.equal(call.staff_reconnect_retry_until, null);
    assert.equal(call.staff_reconnect_expires_at, null);
    assert.deepEqual(relay.state.statsRequests, [callId, callId]);
    assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "browser_lost_timeout");
  } finally {
    await teardown(saved);
  }
});

test("hold + reload + person present keeps the call held; Resume puts Maya back in talk", async () => {
  const saved = await setup();
  try {
    const engine = getEngine();
    const callId = await bridgedInbound("held");
    await submitEvent({ type: "call.hold", callId });
    let call = engine.callById(callId);
    assert.equal(call.state, "held");
    assert.equal(call.held, true);
    assert.equal(call.control_state.hold, "confirmed");
    assert.ok(
      relay.state.controls.some(
        (item) => item.room === callId && item.body.hold === true && item.body.talk.length === 0,
      ),
    );

    const lostAt = Date.now();
    await staffLost(callId, "agt_maya", lostAt);
    assert.equal(engine.callById(callId).staff_reconnect_expires_at, new Date(lostAt + 45000).toISOString());
    relay.state.browsers = [person("agt_maya")];
    const tick = await processQueueTick(lostAt + 45000, { waitForPersist: false, retryCleanup: false });
    assert.equal(tick.expired.some((item) => item.call_id === callId), false);
    call = engine.callById(callId);
    assert.equal(call.state, "held");
    assert.equal(call.held, true);
    assert.equal(call.staff_reconnect_expires_at, null);
    assert.equal(call.staff_reconnect_retry_until, null);
    assert.deepEqual(relay.state.statsRequests, [callId]);

    relay.state.controls = [];
    await submitEvent({ type: "call.unhold", callId });
    call = engine.callById(callId);
    assert.equal(call.state, "bridged");
    assert.equal(call.held, false);
    assert.equal(call.control_state.hold, "confirmed");
    const resume = relay.state.controls.find((item) => item.room === callId && item.body.hold === false);
    assert.ok(resume, "relay control sent for Resume");
    assert.deepEqual(resume.body.talk, ["agt_maya"]);
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    await teardown(saved);
  }
});

test("two people's calls at once: one reloads, only that room is checked, both stay bridged", async () => {
  const saved = await setup();
  try {
    const engine = getEngine();
    const mayaCall = await bridgedInbound("two-maya", "agt_maya");
    const luisCall = await bridgedInbound("two-luis", "agt_luis");
    const lostAt = Date.now();
    await staffLost(mayaCall, "agt_maya", lostAt);
    relay.state.browsers = [person("agt_maya")];

    const tick = await processQueueTick(lostAt + 45000, { waitForPersist: false, retryCleanup: false });
    assert.deepEqual(relay.state.statsRequests, [mayaCall]);
    assert.equal(tick.expired.some((item) => item.call_id === luisCall), false);
    const kept = engine.callById(mayaCall);
    assert.equal(kept.state, "bridged");
    assert.equal(kept.staff_reconnect_expires_at, null);
    assert.ok(kept.staff_connected_at);
    assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice, null);
    const other = engine.callById(luisCall);
    assert.equal(other.state, "bridged");
    assert.equal(other.staff_lost_at, null);
    assert.equal(other.staff_reconnect_expires_at, null);
    assert.equal(other.agent_id, "agt_luis");
    assert.equal(snapshotAgent(engine, "agt_luis").status, "Busy");
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    await teardown(saved);
  }
});
