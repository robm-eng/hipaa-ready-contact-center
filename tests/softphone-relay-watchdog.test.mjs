import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { callDeadlines, nextDeadline, tick } from "../lib/center/tick.mjs";
import { verifyRelayRequestSignature } from "../lib/softphone.mjs";

const RELAY_SECRET = "relay-watchdog-test-secret";
const ENV_KEYS = ["SOFTPHONE_RELAY_URL", "SOFTPHONE_RELAY_SECRET"];
const INTERVAL_MS = 120000;
const RECOVERY_WAIT_MS = 45000;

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
    statsRequests: [],
    statsMode: "true",
    callerSilentSeconds: 0,
    badSignatures: 0,
  };
  const fake = await listen((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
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
        const mode = state.statsMode;
        if (mode === "fail") {
          res.writeHead(500, { "content-type": "application/json" }).end('{"error":"relay_down"}');
          return;
        }
        const connected = mode === "true" || mode === "silent";
        const silent =
          mode === "silent" ? 30 : mode === "true" ? state.callerSilentSeconds : null;
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({
            telnyxConnected: connected,
            browsers: [],
            callerSoundSilentSeconds: silent,
          }),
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

function enableRelayEnv() {
  const saved = saveEnv();
  process.env.SOFTPHONE_RELAY_URL = relay.url;
  process.env.SOFTPHONE_RELAY_SECRET = RELAY_SECRET;
  relay.state.statsRequests = [];
  relay.state.statsMode = "true";
  relay.state.callerSilentSeconds = 0;
  relay.state.badSignatures = 0;
  return saved;
}

async function openWatchCenter() {
  let now = Date.now();
  const store = new MemoryStore({
    records: seedCallRecords({
      settings: { autoRing: false, softphone: true, mode: "demo" },
    }),
  });
  const center = await openCenter({
    store,
    plans: callPlans(),
    clock: () => now,
  });
  await center.submit({
    type: "call.setBrowserPresence",
    agentId: "agt_maya",
    patch: { tab: "tab-maya", ready: true, mic: "granted", epoch: "e1", seq: 1 },
    now,
  });
  return {
    center,
    store,
    now: () => now,
    setNow(value) {
      now = value;
      return now;
    },
  };
}

function onlyCallId(center) {
  const keys = Object.keys(center.read()).filter((key) => key.startsWith("call:"));
  assert.equal(keys.length, 1);
  return keys[0].slice("call:".length);
}

async function bridgedInbound(h, tag) {
  const controlId = `cc-${tag}`;
  await h.center.submit({
    type: "call.inboundInitiated",
    callControlId: controlId,
    from: "+14155550181",
    to: "+12028675300",
    now: h.now(),
  });
  const callId = onlyCallId(h.center);
  await h.center.submit({
    type: "call.inboundAnswered",
    sessionId: callId,
    callControlId: controlId,
    now: h.now(),
  });
  await h.center.submit({
    type: "call.routeIvr",
    callId,
    digits: "1",
    options: { attempt: 0 },
  });
  await h.center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  await h.center.submit({ type: "call.onStreamStarted", callId, now: h.now() });
  const call = h.center.read()[`call:${callId}`];
  assert.equal(call.state, "bridged");
  assert.equal(call.stream_state, "started");
  assert.equal(call.stream_line, true, "inbound line call keeps its line stream open");
  return callId;
}

async function bridgedOutbound(h, controlId) {
  await h.center.submit({
    type: "call.startOutbound",
    input: { agentId: "agt_maya", destination: "+14155550191" },
  });
  const callId = onlyCallId(h.center);
  await h.center.submit({
    type: "call.onCustomerAnswered",
    sessionId: callId,
    callControlId: controlId,
  });
  await h.center.submit({ type: "call.onStreamStarted", callId, now: h.now() });
  const call = h.center.read()[`call:${callId}`];
  assert.equal(call.state, "bridged");
  assert.equal(call.direction, "outbound");
  assert.equal(call.stream_state, "started");
  return callId;
}

function commandRows(center) {
  return Object.values(center.read())
    .filter((row) => row && (row.kind === "command" || row.kind === "relay_control"))
    .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
}

function streamStarts(center) {
  return commandRows(center).filter(
    (row) => row.command === "stream_start" || row.params?.type === "stream_start",
  );
}

function maxSeq(center) {
  return Math.max(
    0,
    ...Object.values(center.read())
      .map((row) => Number(row?.seq ?? 0))
      .filter(Number.isFinite),
  );
}

function snapshotAgent(center, agentId) {
  return center.read()[`agent:${agentId}`];
}

function watchClient(handler) {
  const calls = [];
  return {
    calls,
    async request(method, path, body, options) {
      calls.push({ method, path, timeoutMs: options?.timeoutMs });
      return handler(path);
    },
  };
}

function aliveLegWatch() {
  return watchClient(() => ({ data: { is_alive: true, state: "active" } }));
}

function endedLegWatch() {
  return watchClient(() => {
    throw Object.assign(new Error("Call not found"), { status: 404 });
  });
}

function unavailableLegWatch() {
  return watchClient(() => {
    throw Object.assign(new Error("Telnyx unavailable"), {
      status: 503,
      code: "TELNYX_UPSTREAM",
    });
  });
}

async function threeFailedRecoveries(h, callId, tag) {
  const call = h.center.read()[`call:${callId}`];
  relay.state.statsMode = "silent";
  h.setNow(Date.parse(call.relay_check_at));
  let ran = await tick(h.center, h.now());
  assert.equal(ran.ran, true);
  let current = h.center.read()[`call:${callId}`];
  assert.equal(current.state, "bridged");
  assert.equal(current.relay_recover_attempts, 1);
  for (const expected of [2, 3]) {
    h.setNow(Date.parse(current.relay_recover_expires_at));
    ran = await tick(h.center, h.now());
    assert.equal(ran.ran, true);
    current = h.center.read()[`call:${callId}`];
    assert.equal(current.state, "bridged");
    assert.equal(current.relay_recover_attempts, expected);
    assert.equal(current.stream_state, "starting");
  }
  assert.equal(tag, undefined);
  return {
    expiresAt: Date.parse(current.relay_recover_expires_at),
    attempts: current.relay_recover_attempts,
  };
}

before(async () => {
  relay = await startFakeRelay();
});

after(async () => {
  await new Promise((resolve) => relay.server.close(resolve));
});

test("relay watchdog: bridged browser call gets a 2-minute check, healthy stats reschedule and keep the call", async () => {
  const saved = enableRelayEnv();
  try {
    const h = await openWatchCenter();
    const startedAt = h.now();
    const callId = await bridgedInbound(h, "healthy");
    assert.equal(Date.parse(h.center.read()[`call:${callId}`].relay_check_at), startedAt + INTERVAL_MS);
    const deadlines = callDeadlines(h.center.read(), startedAt).filter(
      (deadline) => deadline.kind === "relay_check",
    );
    assert.deepEqual(
      deadlines.map((deadline) => [deadline.callId, deadline.at]),
      [[callId, startedAt + INTERVAL_MS]],
    );
    const connectedAt = h.center.read()[`call:${callId}`].connected_at;

    const startsBefore = streamStarts(h.center).length;
    h.setNow(startedAt + INTERVAL_MS - 1);
    const early = await tick(h.center, h.now());
    assert.equal(early.ran, false);
    assert.equal(relay.state.statsRequests.length, 0);

    // Sound has been heard recently (below the clear-silence threshold).
    relay.state.callerSilentSeconds = 5;
    h.setNow(startedAt + INTERVAL_MS);
    const ran = await tick(h.center, h.now());
    assert.equal(ran.ran, true);
    assert.deepEqual(relay.state.statsRequests, [callId]);
    const call = h.center.read()[`call:${callId}`];
    assert.equal(call.state, "bridged");
    assert.equal(call.stream_state, "started");
    assert.equal(call.agent_id, "agt_maya");
    assert.equal(call.connected_at, connectedAt);
    assert.equal(call.relay_recover_attempts, 0);
    assert.equal(call.relay_check_failures, 0);
    assert.equal(call.relay_check_at, new Date(h.now() + INTERVAL_MS).toISOString());
    assert.equal(streamStarts(h.center).length, startsBefore);
    assert.equal(snapshotAgent(h.center, "agt_maya").softphone_notice, null);
    const next = nextDeadline(h.center.read(), h.now());
    assert.equal(next.kind, "relay_check");
    assert.equal(next.at, h.now() + INTERVAL_MS);
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    restoreEnv(saved);
  }
});

test("relay watchdog: sound program unavailable for 10 minutes during talk changes nothing", async () => {
  const saved = enableRelayEnv();
  try {
    const h = await openWatchCenter();
    const startedAt = h.now();
    const callId = await bridgedInbound(h, "outage");
    const initial = h.center.read()[`call:${callId}`];
    const initialStarts = streamStarts(h.center).length;
    const seqBefore = maxSeq(h.center);
    relay.state.statsMode = "fail";

    h.setNow(startedAt + INTERVAL_MS);
    const endAt = startedAt + INTERVAL_MS + 10 * 60 * 1000;
    const waits = [];
    let ticks = 0;
    while (h.now() <= endAt) {
      const ran = await tick(h.center, h.now());
      assert.equal(ran.ran, true);
      assert.equal(
        ran.result.expired.some((item) => item.call_id === callId),
        false,
        "a failed stats check never expires the call",
      );
      const call = h.center.read()[`call:${callId}`];
      assert.equal(call.state, "bridged");
      assert.equal(call.agent_id, "agt_maya");
      assert.equal(call.connected_at, initial.connected_at);
      assert.equal(call.stream_state, "started");
      assert.equal(call.stream_started_at, initial.stream_started_at);
      assert.equal(call.stream_command_id, initial.stream_command_id);
      assert.equal(call.relay_recover_attempts, 0);
      assert.equal(call.relay_recover_expires_at, null);
      assert.ok(call.relay_check_failures >= 1);
      const nextAt = Date.parse(call.relay_check_at);
      const wait = nextAt - h.now();
      assert.ok(wait >= 5000 && wait <= 120000, `backoff wait ${wait} ms stays bounded`);
      waits.push(wait);
      h.setNow(nextAt);
      ticks += 1;
      assert.ok(ticks < 40, "ten minutes uses bounded checks, not a hot loop");
    }
    assert.ok(relay.state.statsRequests.length >= 3);
    assert.ok(waits.at(-1) <= 120000);
    assert.equal(streamStarts(h.center).length, initialStarts);
    assert.equal(
      commandRows(h.center).filter((row) => Number(row.seq ?? 0) > seqBefore).length,
      0,
      "no stream_start, stream_stop, hangup or relay control is sent",
    );
    const maya = snapshotAgent(h.center, "agt_maya");
    assert.equal(maya.status, "Busy");
    assert.equal(maya.softphone_notice, null);

    // When the sound program answers again the call is untouched and the
    // failure count resets.
    relay.state.statsMode = "true";
    const callBeforeHealthy = h.center.read()[`call:${callId}`];
    h.setNow(Date.parse(callBeforeHealthy.relay_check_at));
    const healthy = await tick(h.center, h.now());
    assert.equal(healthy.ran, true);
    const call = h.center.read()[`call:${callId}`];
    assert.equal(call.state, "bridged");
    assert.equal(call.relay_check_failures, 0);
    assert.equal(call.relay_check_at, new Date(h.now() + INTERVAL_MS).toISOString());
    assert.equal(streamStarts(h.center).length, initialStarts);
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    restoreEnv(saved);
  }
});

test("relay watchdog: clear no caller sound recovers on the second try and continues with the same colleague", async () => {
  const saved = enableRelayEnv();
  try {
    const h = await openWatchCenter();
    const startedAt = h.now();
    const callId = await bridgedInbound(h, "recover-ok");
    const initial = h.center.read()[`call:${callId}`];
    const initialStarts = streamStarts(h.center);
    relay.state.statsMode = "silent";

    h.setNow(startedAt + INTERVAL_MS);
    const seqBeforeFirst = maxSeq(h.center);
    let ran = await tick(h.center, h.now());
    assert.equal(ran.ran, true);
    assert.deepEqual(relay.state.statsRequests, [callId]);
    let call = h.center.read()[`call:${callId}`];
    assert.equal(call.state, "bridged");
    assert.equal(call.agent_id, "agt_maya");
    assert.equal(call.connected_at, initial.connected_at);
    assert.equal(call.stream_state, "starting");
    assert.equal(call.relay_recover_attempts, 1);
    assert.equal(call.relay_recover_expires_at, new Date(h.now() + RECOVERY_WAIT_MS).toISOString());
    assert.equal(call.relay_check_at, null);
    const notice = snapshotAgent(h.center, "agt_maya").softphone_notice;
    assert.equal(notice.code, "sound_dropped");
    assert.equal(notice.message, "Sound dropped. Reconnecting.");

    const firstRecoveryStart = streamStarts(h.center).at(-1);
    assert.equal(streamStarts(h.center).length, initialStarts.length + 1);
    assert.notEqual(firstRecoveryStart.id, initialStarts.at(-1).id);
    assert.equal(firstRecoveryStart.params.commandId, firstRecoveryStart.id);
    assert.equal(firstRecoveryStart.params.callControlId, "cc-recover-ok");
    assert.equal(firstRecoveryStart.params.ring, false);
    assert.equal(call.stream_command_id, firstRecoveryStart.id);
    const newTypes = commandRows(h.center)
      .filter((row) => Number(row.seq ?? 0) > seqBeforeFirst)
      .map((row) => row.command ?? row.kind);
    assert.deepEqual(newTypes, ["stream_start"], "recovery sends stream_start without a relay control");

    // First recovery times out; the second try starts with a fresh command id
    // and the call stays with Maya.
    const firstExpires = Date.parse(call.relay_recover_expires_at);
    h.setNow(firstExpires);
    ran = await tick(h.center, h.now());
    assert.equal(ran.ran, true);
    assert.deepEqual(relay.state.statsRequests, [callId], "recovery timeouts do not query stats");
    call = h.center.read()[`call:${callId}`];
    assert.equal(call.state, "bridged");
    assert.equal(call.agent_id, "agt_maya");
    assert.equal(call.connected_at, initial.connected_at);
    assert.equal(call.stream_state, "starting");
    assert.equal(call.relay_recover_attempts, 2);
    assert.equal(call.relay_recover_expires_at, new Date(firstExpires + RECOVERY_WAIT_MS).toISOString());
    const secondRecoveryStart = streamStarts(h.center).at(-1);
    assert.notEqual(secondRecoveryStart.id, firstRecoveryStart.id);
    assert.equal(call.stream_command_id, secondRecoveryStart.id);
    assert.equal(ran.result.expired.some((item) => item.call_id === callId), false);

    // Sound comes back on the second try: same call, same colleague, notice cleared.
    const recoveredAt = firstExpires + 5000;
    h.setNow(recoveredAt);
    const recovered = await h.center.submit({ type: "call.onStreamStarted", callId });
    assert.equal(recovered.result.changed, true);
    call = h.center.read()[`call:${callId}`];
    assert.equal(call.state, "bridged");
    assert.equal(call.agent_id, "agt_maya");
    assert.equal(call.connected_at, initial.connected_at);
    assert.equal(call.stream_state, "started");
    assert.equal(call.stream_line, true);
    assert.equal(call.relay_recover_attempts, 0);
    assert.equal(call.relay_recover_expires_at, null);
    assert.equal(call.relay_check_at, new Date(recoveredAt + INTERVAL_MS).toISOString());
    assert.equal(streamStarts(h.center).length, initialStarts.length + 2);
    assert.equal(streamStarts(h.center).at(-1).id, secondRecoveryStart.id);
    assert.equal(snapshotAgent(h.center, "agt_maya").status, "Busy");
    assert.equal(snapshotAgent(h.center, "agt_maya").softphone_notice, null);
    assert.equal(nextDeadline(h.center.read(), recoveredAt).kind, "relay_check");
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    restoreEnv(saved);
  }
});

test("relay watchdog: final relay loss with customer leg alive returns the inbound caller to line with hold sound", async () => {
  const saved = enableRelayEnv();
  try {
    const h = await openWatchCenter();
    const callId = await bridgedInbound(h, "relay-final-in");
    const initial = h.center.read()[`call:${callId}`];
    const { expiresAt } = await threeFailedRecoveries(h, callId);
    const startsBeforeFinal = streamStarts(h.center).length;
    const legWatch = aliveLegWatch();

    h.setNow(expiresAt);
    const seqBeforeFinal = maxSeq(h.center);
    const ran = await tick(h.center, h.now(), { watchClient: legWatch });
    assert.equal(ran.ran, true);
    assert.equal(legWatch.calls.length, 1);
    assert.equal(legWatch.calls[0].path, `/calls/${encodeURIComponent("cc-relay-final-in")}`);
    assert.equal(
      ran.result.expired.some((item) => item.call_id === callId && item.reason === "relay_lost"),
      true,
    );

    const call = h.center.read()[`call:${callId}`];
    assert.equal(call.state, "queued");
    assert.equal(call.agent_id, null);
    assert.equal(call.connected_at, null);
    assert.equal(call.stream_line, true);
    assert.equal(call.relay_check_at, null);
    assert.equal(call.relay_recover_attempts, 0);
    assert.equal(call.relay_recover_expires_at, null);
    assert.equal(call.relay_leg_check_failures, 0);
    assert.ok(call.avoid_agent_ids.includes("agt_maya"));
    const maya = snapshotAgent(h.center, "agt_maya");
    assert.equal(maya.status, "Available");
    assert.equal(maya.softphone_notice.code, "stream_failed");
    assert.equal(
      maya.softphone_notice.message,
      "Sound did not come back. The caller is back in line.",
    );

    const finalCommands = commandRows(h.center).filter((row) => Number(row.seq ?? 0) > seqBeforeFinal);
    assert.equal(
      finalCommands.some((row) => row.command === "stream_stop"),
      false,
      "the line stream stays open so the caller can hear the hold sound",
    );
    assert.equal(
      finalCommands.some((row) => row.command === "stream_start"),
      false,
      "no further stream attempts after final failure",
    );
    assert.equal(streamStarts(h.center).length, startsBeforeFinal);
    const finalControl = finalCommands.find(
      (row) => (row.command ?? row.kind) === "relay_control" || row.kind === "relay_control",
    );
    assert.ok(finalControl);
    assert.deepEqual(finalControl.body.talk, []);
    assert.equal(finalControl.body.hold, true);
    assert.equal(finalControl.body.end, false);
    assert.equal(initial.agent_id, "agt_maya");
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    restoreEnv(saved);
  }
});

test("relay watchdog: final relay loss with live outbound caller never hangs up; staff told to hang up", async () => {
  const saved = enableRelayEnv();
  try {
    const h = await openWatchCenter();
    const callId = await bridgedOutbound(h, "cc-out-watch");
    const initial = h.center.read()[`call:${callId}`];
    const { expiresAt } = await threeFailedRecoveries(h, callId);
    const startsBeforeFinal = streamStarts(h.center).length;
    const legWatch = aliveLegWatch();

    h.setNow(expiresAt);
    const seqBeforeFinal = maxSeq(h.center);
    const ran = await tick(h.center, h.now(), { watchClient: legWatch });
    assert.equal(ran.ran, true);
    assert.equal(legWatch.calls.length, 1);
    assert.equal(legWatch.calls[0].path, `/calls/${encodeURIComponent("cc-out-watch")}`);
    assert.equal(ran.result.expired.some((item) => item.call_id === callId), false);

    const call = h.center.read()[`call:${callId}`];
    assert.equal(call.state, "bridged");
    assert.equal(call.agent_id, "agt_maya");
    assert.equal(call.connected_at, initial.connected_at);
    assert.equal(call.relay_recover_attempts, 0);
    assert.equal(call.relay_recover_expires_at, null);
    assert.equal(call.relay_check_at, null);
    assert.equal(call.relay_leg_check_failures, 0);
    const maya = snapshotAgent(h.center, "agt_maya");
    assert.equal(maya.status, "Busy");
    assert.equal(maya.softphone_notice.code, "sound_lost");
    assert.equal(
      maya.softphone_notice.message,
      "Sound did not come back. The line is still open. Hang up if you cannot hear the caller.",
    );
    const finalCommands = commandRows(h.center).filter((row) => Number(row.seq ?? 0) > seqBeforeFinal);
    assert.equal(
      finalCommands.some(
        (row) => row.command === "hangup" && row.params?.callControlId === "cc-out-watch",
      ),
      false,
      "the live caller is never hung up by the relay watchdog",
    );
    const endControl = finalCommands.find(
      (row) => (row.command ?? row.kind) === "relay_control" || row.kind === "relay_control",
    );
    assert.equal(endControl, undefined, "the sound program is not told the call ended");
    assert.equal(streamStarts(h.center).length, startsBeforeFinal);
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    restoreEnv(saved);
  }
});

test("relay watchdog: final relay loss with ended customer leg ends the call, frees Maya, and stops the relay", async () => {
  const saved = enableRelayEnv();
  try {
    const h = await openWatchCenter();
    const callId = await bridgedInbound(h, "relay-final-ended");
    const { expiresAt } = await threeFailedRecoveries(h, callId);
    const legWatch = endedLegWatch();

    h.setNow(expiresAt);
    const seqBeforeFinal = maxSeq(h.center);
    const ran = await tick(h.center, h.now(), { watchClient: legWatch });
    assert.equal(ran.ran, true);
    assert.equal(legWatch.calls.length, 1);
    assert.equal(
      ran.result.expired.some(
        (item) => item.call_id === callId && item.reason === "relay_lost_leg_ended",
      ),
      true,
    );
    const history = h.center.read()[`history:${callId}`];
    const call = history?.call ?? h.center.read()[`call:${callId}`];
    assert.equal(call.state, "ended");
    assert.equal(call.failure_reason, "relay_lost_leg_ended");
    assert.equal(call.relay_recover_attempts, 0);
    assert.equal(call.relay_recover_expires_at, null);
    const maya = snapshotAgent(h.center, "agt_maya");
    assert.equal(maya.status, "Available");
    const finalCommands = commandRows(h.center).filter((row) => Number(row.seq ?? 0) > seqBeforeFinal);
    assert.equal(
      finalCommands.some((row) => row.command === "hangup"),
      false,
      "do not send hangup for a leg Telnyx already reports ended",
    );
    const endControl = finalCommands.find(
      (row) => (row.command ?? row.kind) === "relay_control" || row.kind === "relay_control",
    );
    assert.ok(endControl);
    assert.equal(endControl.body.end, true);
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    restoreEnv(saved);
  }
});

test("relay watchdog: a failed Telnyx leg check at final recovery changes nothing and asks again later", async () => {
  const saved = enableRelayEnv();
  try {
    const h = await openWatchCenter();
    const callId = await bridgedInbound(h, "relay-leg-unclear");
    const initial = h.center.read()[`call:${callId}`];
    const { expiresAt } = await threeFailedRecoveries(h, callId);
    const startsBeforeFinal = streamStarts(h.center).length;
    const legWatch = unavailableLegWatch();

    h.setNow(expiresAt);
    const seqBeforeFinal = maxSeq(h.center);
    let ran = await tick(h.center, h.now(), { watchClient: legWatch });
    assert.equal(ran.ran, true);
    assert.equal(legWatch.calls.length, 1);
    assert.equal(ran.result.expired.some((item) => item.call_id === callId), false);
    let call = h.center.read()[`call:${callId}`];
    assert.equal(call.state, "bridged");
    assert.equal(call.agent_id, "agt_maya");
    assert.equal(call.connected_at, initial.connected_at);
    assert.equal(call.stream_state, "starting");
    assert.equal(call.relay_recover_attempts, 3);
    assert.equal(call.relay_leg_check_failures, 1);
    assert.equal(call.relay_recover_expires_at, new Date(expiresAt + 5000).toISOString());
    const maya = snapshotAgent(h.center, "agt_maya");
    assert.equal(maya.status, "Busy");
    assert.equal(maya.softphone_notice.code, "sound_dropped");
    assert.equal(
      commandRows(h.center).filter((row) => Number(row.seq ?? 0) > seqBeforeFinal).length,
      0,
      "an unclear leg check sends no stream, hangup, or relay command",
    );
    assert.equal(streamStarts(h.center).length, startsBeforeFinal);

    // A failed leg check is not cached: the retry asks Telnyx again, and
    // another unavailable answer extends the wait to 10 seconds.
    const retryAt = Date.parse(call.relay_recover_expires_at);
    h.setNow(retryAt);
    ran = await tick(h.center, h.now(), { watchClient: legWatch });
    assert.equal(ran.ran, true);
    assert.equal(legWatch.calls.length, 2);
    call = h.center.read()[`call:${callId}`];
    assert.equal(call.state, "bridged");
    assert.equal(call.agent_id, "agt_maya");
    assert.equal(call.relay_leg_check_failures, 2);
    assert.equal(call.relay_recover_expires_at, new Date(retryAt + 10000).toISOString());
    assert.equal(streamStarts(h.center).length, startsBeforeFinal);
    assert.equal(relay.state.badSignatures, 0);
  } finally {
    restoreEnv(saved);
  }
});
