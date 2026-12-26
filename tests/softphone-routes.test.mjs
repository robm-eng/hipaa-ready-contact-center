import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { OPERATOR_COOKIE, createSessionToken } from "../lib/operator-gate.mjs";
import { signedInUser } from "./helpers/person.mjs";
import {
  resetRuntimeForTests,
  ensureRuntime,
  getEngine,
  flushSoftphonePresenceForTests,
  processQueueTick,
  drainSenderAt,
  restartRuntimeForTests,
  readCenterRecords,
  seedCenterRecords,
  getCallWithLegs,
  getFinishedStateForViewer,
} from "./helpers/center-harness.mjs";
import { redactText } from "../lib/redact.mjs";
import { decodeClientState, encodeClientState } from "../lib/client-state.mjs";
import {
  verifyBrowserToken,
  verifyRelayRequestSignature,
  signRelayRequest,
} from "../lib/softphone.mjs";
import { POST as presencePOST } from "../app/api/softphone/presence/route.js";
import { POST as tokenPOST } from "../app/api/softphone/token/route.js";
import { POST as relayEventsPOST } from "../app/api/softphone/relay-events/route.js";
import { GET as stateGET } from "../app/api/state/route.js";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";
import { POST as callsPOST } from "../app/api/calls/route.js";
import { POST as callPOST } from "../app/api/calls/[id]/route.js";
import { POST as voiceWebhookPOST } from "../app/api/telnyx/voice/webhook/route.js";

const RELAY_SECRET = "test-relay-secret-for-route-tests-only";
const ENV_KEYS = [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "TELNYX_API_BASE_URL",
  "SOFTPHONE_RELAY_URL",
  "SOFTPHONE_RELAY_SECRET",
  "SOFTPHONE",
  "TELNYX_ALLOWED_DESTINATIONS",
  "CC_OPERATOR_PASSWORD",
];

let relay;
let telnyx;
let keyPair;
let publicKeyBase64;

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
    badSignatures: 0,
    controlAttempts: 0,
    failNext: false,
    failAll: false,
    controlDelayMs: 0,
    statsMode: "true",
    statsRequests: [],
    heldStats: [],
  };
  const fake = await listen((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      const match = /^\/v1\/rooms\/([^/]+)\/control$/.exec(req.url);
      if (req.method === "POST" && match) {
        const check = verifyRelayRequestSignature({
          secret: RELAY_SECRET,
          timestamp: req.headers["x-cc-ts"],
          signature: req.headers["x-cc-sig"],
          rawBody,
        });
        if (!check.ok) {
          state.badSignatures += 1;
          res.writeHead(401, { "content-type": "application/json" }).end("{\"error\":\"bad_signature\"}");
          return;
        }
        state.controlAttempts += 1;
        if (state.failAll || state.failNext) {
          state.failNext = false;
          res.writeHead(500, { "content-type": "application/json" }).end("{\"error\":\"relay_down\"}");
          return;
        }
        state.controls.push({
          room: decodeURIComponent(match[1]),
          body: JSON.parse(rawBody),
          rawBody,
        });
        const respondControl = () =>
          res.writeHead(200, { "content-type": "application/json" }).end("{\"ok\":true}");
        if (state.controlDelayMs > 0) setTimeout(respondControl, state.controlDelayMs);
        else respondControl();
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
        if (state.statsMode === "hold") {
          state.heldStats.push({ room, res });
          return;
        }
        if (state.statsMode === "timeout") {
          const timer = setTimeout(() => {
            try {
              res.writeHead(200, { "content-type": "application/json" }).end('{"telnyxConnected":true}');
            } catch {
              // client already timed out
            }
          }, 2300);
          timer.unref?.();
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(
          JSON.stringify({ telnyxConnected: state.statsMode === "true" }),
        );
        return;
      }
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" }).end("{\"ok\":true,\"version\":\"test\"}");
        return;
      }
      res.writeHead(404).end();
    });
  });
  fake.state = state;
  return fake;
}

async function startFakeTelnyx() {
  const state = {
    requests: [],
    dialCount: 0,
    activeCalls: [],
    streamingDelayMs: 30,
    streamingFail: false,
    streamingHang: false,
    streamingRefuseCount: 0,
    playbackStopStatus: 200,
    actionDelayMs: 0,
    playbackStopDelayMs: 0,
  };
  const fake = await listen((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const rawBody = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = rawBody ? JSON.parse(rawBody) : null;
      } catch {
        body = null;
      }
      state.requests.push({ method: req.method, path: req.url, body, at: Date.now() });
      const send = (status, data) => {
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
      };
      if (req.method === "GET" && req.url.startsWith("/v2/phone_numbers")) {
        return send(200, { data: [], meta: { total_pages: 1, total_results: 0 } });
      }
      if (req.method === "GET" && /\/v2\/connections\/[^/]+\/active_calls/.test(req.url)) {
        return send(200, {
          data: state.activeCalls.map((call_control_id) => ({ call_control_id })),
        });
      }
      if (req.method === "POST" && req.url === "/v2/calls") {
        state.dialCount += 1;
        return send(200, {
          data: { call_control_id: `cc-out-${state.dialCount}`, call_leg_id: `leg-${state.dialCount}` },
        });
      }
      const action = /^\/v2\/calls\/([^/]+)\/actions\/([a-z_]+)$/.exec(req.url);
      if (req.method === "POST" && action) {
        const name = action[2];
        if (name === "streaming_start") {
          if (state.streamingRefuseCount > 0) {
            state.streamingRefuseCount -= 1;
            return send(422, { errors: [{ detail: "call is still playing" }] });
          }
          if (state.streamingFail) return send(500, { errors: [{ detail: "stream failed" }] });
          if (state.streamingHang) return; // never answers; the client must time out
          return setTimeout(() => send(200, { data: { stream_id: "stream-fake" } }), state.streamingDelayMs);
        }
        if (name === "playback_stop") {
          const reply = () => {
            if (state.playbackStopStatus !== 200) {
              send(state.playbackStopStatus, { errors: [{ detail: "nothing playing" }] });
            } else {
              send(200, { data: { result: "ok" } });
            }
          };
          if (state.playbackStopDelayMs > 0) {
            return setTimeout(reply, state.playbackStopDelayMs);
          }
          return reply();
        }
        if (state.actionDelayMs > 0) {
          const timer = setTimeout(() => send(200, { data: { result: "ok" } }), state.actionDelayMs);
          timer.unref?.();
          return;
        }
        return send(200, { data: { result: "ok" } });
      }
      if (req.method === "GET") return send(200, { data: [], meta: { total_pages: 1 } });
      return send(404, { errors: [{ detail: "unknown fake telnyx route" }] });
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

async function setupLive() {
  const saved = saveEnv();
  process.env.TELNYX_API_KEY = "test-key-not-real";
  process.env.TELNYX_PUBLIC_KEY = publicKeyBase64;
  process.env.TELNYX_CONNECTION_ID = "conn-fake";
  process.env.TELNYX_FROM_NUMBER = "+12025550111";
  process.env.TELNYX_API_BASE_URL = `${telnyx.url}/v2`;
  process.env.SOFTPHONE_RELAY_URL = relay.url.replace("http://", "ws://");
  process.env.SOFTPHONE_RELAY_SECRET = RELAY_SECRET;
  delete process.env.SOFTPHONE;
  delete process.env.TELNYX_ALLOWED_DESTINATIONS;
  process.env.CC_OPERATOR_PASSWORD = "softphone-test-operator-password";
  relay.state.controls = [];
  relay.state.badSignatures = 0;
  relay.state.controlAttempts = 0;
  relay.state.failNext = false;
  relay.state.failAll = false;
  relay.state.controlDelayMs = 0;
  relay.state.statsMode = "true";
  relay.state.statsRequests = [];
  relay.state.heldStats = [];
  telnyx.state.requests = [];
  telnyx.state.dialCount = 0;
  telnyx.state.activeCalls = [];
  telnyx.state.streamingDelayMs = 30;
  telnyx.state.streamingFail = false;
  telnyx.state.streamingHang = false;
  telnyx.state.streamingRefuseCount = 0;
  telnyx.state.playbackStopStatus = 200;
  telnyx.state.actionDelayMs = 0;
  telnyx.state.playbackStopDelayMs = 0;
  await resetRuntimeForTests();
  await ensureRuntime();
  return saved;
}

async function makeAgent(username, agentId, role = "agent") {
  const signed = await signedInUser({
    username,
    displayName: username,
    role,
    staffId: agentId,
  });
  return { user: signed.person ?? signed.user ?? null, token: signed.cookie };
}

function apiReq(path, { method = "GET", token, body } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    "content-type": "application/json",
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  if (token) headers.cookie = token;
  return new Request(`http://127.0.0.1:3100${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function signedVoicePost(event) {
  const rawBody = JSON.stringify(event);
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = crypto
    .sign(null, Buffer.from(`${timestamp}|${rawBody}`), keyPair.privateKey)
    .toString("base64");
  return new Request("http://127.0.0.1:3100/api/telnyx/voice/webhook", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
      "telnyx-timestamp": timestamp,
      "telnyx-signature-ed25519": signature,
    },
    body: rawBody,
  });
}

function relayEventReq(body, { headers = true, secret = RELAY_SECRET, timestamp, signature } = {}) {
  const rawBody = typeof body === "string" ? body : JSON.stringify(body);
  const ts = timestamp ?? Math.floor(Date.now() / 1000);
  const signed = headers
    ? signRelayRequest({ secret, timestamp: ts, rawBody })
    : {};
  const requestHeaders = { host: "127.0.0.1:3100", "content-type": "application/json" };
  if (headers) {
    requestHeaders["x-cc-ts"] = signed["x-cc-ts"];
    requestHeaders["x-cc-sig"] = signature ?? signed["x-cc-sig"];
  }
  return new Request("http://127.0.0.1:3100/api/softphone/relay-events", {
    method: "POST",
    headers: requestHeaders,
    body: rawBody,
  });
}

async function waitFor(fn, timeoutMs = 2500) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function timingLineFor(lines, callId) {
  return lines.find((line) => {
    if (!line.includes('"msg":"softphone_connect_timing"')) return false;
    try {
      return JSON.parse(line).sessionId === redactText(callId);
    } catch {
      return false;
    }
  });
}

function telnyxActions(name) {
  return telnyx.state.requests.filter(
    (item) => item.method === "POST" && item.path.includes(`/actions/${name}`),
  );
}

function relayControlsFor(room) {
  return relay.state.controls.filter((item) => item.room === room);
}

async function waitForCommandsSettled(timeoutMs = 5000) {
  // Finished rows are pruned in the same commit as the fact they produced
  // (for example call.hangupConfirmed), so an empty outbox is settled too.
  await waitFor(async () => {
    const records = await readCenterRecords();
    const rows = Object.entries(records).filter(([key]) => key.startsWith("cmd:"));
    return rows.every(([, row]) =>
      ["sent", "failed", "failed_unknown", "superseded", "expired"].includes(row.phase),
    );
  }, timeoutMs);
}
async function bridgeIncomingCall(agent, tag, from) {
  let res = await voiceWebhookPOST(
    signedVoicePost({
      data: {
        id: `evt-${tag}-init`,
        event_type: "call.initiated",
        payload: {
          call_control_id: `cc-${tag}`,
          direction: "incoming",
          from,
          to: "+12025550111",
        },
      },
    }),
  );
  assert.equal(res.status, 200);
  await drainSenderAt();
  res = await voiceWebhookPOST(
    signedVoicePost({
      data: {
        id: `evt-${tag}-gather`,
        event_type: "call.gather.ended",
        payload: { call_control_id: `cc-${tag}`, digits: "1", status: "valid" },
      },
    }),
  );
  assert.equal(res.status, 200);
  await drainSenderAt();
  const engine = getEngine();
  const call = engine.findCallByControlId(`cc-${tag}`);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.offered_agent_id, agent.agentId);
  res = await callsPOST(
    apiReq("/api/calls", {
      method: "POST",
      token: agent.token,
      body: { action: "answer", callId: call.id },
    }),
  );
  assert.equal(res.status, 200);
  await drainSenderAt();
  await waitFor(() =>
    telnyxActions("streaming_start").some((item) => item.path === `/v2/calls/cc-${tag}/actions/streaming_start`),
  );
  res = await voiceWebhookPOST(
    signedVoicePost({
      data: {
        id: `evt-${tag}-stream`,
        event_type: "streaming.started",
        payload: { call_control_id: `cc-${tag}` },
      },
    }),
  );
  assert.equal(res.status, 200);
  await drainSenderAt();
  assert.equal(engine.callById(call.id).state, "bridged");
  return engine.callById(call.id);
}

function callAction(token, callId, body) {
  return callPOST(
    apiReq(`/api/calls/${callId}`, { method: "POST", token, body }),
    { params: Promise.resolve({ id: callId }) },
  );
}

before(async () => {
  keyPair = crypto.generateKeyPairSync("ed25519");
  publicKeyBase64 = keyPair.publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
  relay = await startFakeRelay();
  telnyx = await startFakeTelnyx();
});

after(async () => {
  await new Promise((resolve) => relay.server.close(resolve));
  await new Promise((resolve) => telnyx.server.close(resolve));
});

test("softphone routes: presence tab guard, relay-events signature and duplicate checks", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.presence", "agt_maya");
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-a", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { active: true });
    await flushSoftphonePresenceForTests();
    let records = await readCenterRecords();
    let row = records["presence:agt_maya"];
    assert.ok(row);
    assert.equal(row.tab, "tab-a");
    assert.equal(row.ready, true);
    assert.equal(row.mic, "granted");

    res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-b", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { active: false, reason: "other_tab" });
    records = await readCenterRecords();
    assert.equal(records["presence:agt_maya"].tab, "tab-a");

    res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-b", ready: true, mic: "granted", takeover: true },
      }),
    );
    assert.deepEqual(await res.json(), { active: true });
    await flushSoftphonePresenceForTests();
    records = await readCenterRecords();
    assert.equal(records["presence:agt_maya"].tab, "tab-b");

    res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-b", ready: true, mic: "bogus" },
      }),
    );
    assert.equal(res.status, 400);

    // A stale other tab loses the guard without a takeover. The stored Center
    // record is the truth, so age it there.
    const staleAt = Date.now() - 120000;
    await seedCenterRecords({
      "presence:agt_maya": {
        tab: "tab-old",
        ready: true,
        mic: "granted",
        epoch: null,
        seq: null,
        last_seen_ms: staleAt,
        updated_at: new Date(staleAt).toISOString(),
      },
    });
    res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-c", ready: false, mic: "prompt" },
      }),
    );
    assert.deepEqual(await res.json(), { active: true });
    await flushSoftphonePresenceForTests();
    records = await readCenterRecords();
    row = records["presence:agt_maya"];
    assert.equal(row.tab, "tab-c");
    assert.equal(row.ready, false);
    assert.equal(row.mic, "prompt");

    // relay-events fails closed without a signature and rejects bad bodies.
    res = await relayEventsPOST(relayEventReq({ id: "evt-1", room: "room-1", event: "telnyx_connected" }, { headers: false }));
    assert.equal(res.status, 401);
    res = await relayEventsPOST(relayEventReq({ id: "evt-1", room: "room-1", event: "telnyx_connected" }, { signature: "deadbeef" }));
    assert.equal(res.status, 401);
    res = await relayEventsPOST(relayEventReq("not json"));
    assert.equal(res.status, 400);
    res = await relayEventsPOST(relayEventReq({ id: "evt-1", room: "room-1", event: "bogus_event" }));
    assert.equal(res.status, 400);

    const staffEvent = { id: "evt-staff-1", room: "room-1", event: "staff_connected", user: "agt_maya", at: Date.now() };
    res = await relayEventsPOST(relayEventReq(staffEvent));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, duplicate: false });
    res = await relayEventsPOST(relayEventReq(staffEvent));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, duplicate: true });
    const seen = await waitFor(async () => {
      const records = await readCenterRecords();
      return records["dedupe:relay:evt-staff-1"] ? [records["dedupe:relay:evt-staff-1"]] : null;
    });
    assert.equal(seen.length, 1);

    // Unconfigured relay fails closed with 503.
    delete process.env.SOFTPHONE_RELAY_URL;
    res = await relayEventsPOST(relayEventReq(staffEvent));
    assert.equal(res.status, 503);
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("presence release beacon frees the tab and never touches a ringing call", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.release", "agt_maya");
    const operator = maya.token;
    const presence = (body) =>
      presencePOST(
        apiReq("/api/softphone/presence", {
          method: "POST",
          token: operator,
          body: { agentId: "agt_maya", mic: "granted", ...body },
        }),
      );
    let res = await presence({ tab: "tab-a", ready: true });
    assert.deepEqual(await res.json(), { active: true });
    await flushSoftphonePresenceForTests();

    // A call rings Maya's tab.
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-release-init",
          event_type: "call.initiated",
          payload: {
            call_control_id: "cc-release-1",
            direction: "incoming",
            from: "+14158675360",
            to: "+12025550111",
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-release-gather",
          event_type: "call.gather.ended",
          payload: { call_control_id: "cc-release-1", digits: "1", status: "valid" },
        },
      }),
    );
    assert.equal(res.status, 200);
    const call = getEngine().findCallByControlId("cc-release-1");
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.offered_agent_id, "agt_maya");

    // Another tab cannot release the active tab.
    res = await presence({ tab: "tab-other", release: true });
    assert.deepEqual(await res.json(), { active: false, reason: "other_tab" });

    // The active tab lets go: memory says not ready, the call is untouched.
    res = await presence({ tab: "tab-a", release: true });
    assert.deepEqual(await res.json(), { active: true, released: true });
    const entry = getEngine().getBrowserPresence("agt_maya");
    assert.equal(entry.tab, "tab-a");
    assert.equal(entry.ready, false);
    assert.equal(getEngine().callById(call.id).state, "agent_ringing");
    assert.equal(getEngine().callById(call.id).offered_agent_id, "agt_maya");
    await flushSoftphonePresenceForTests();
    let records = await readCenterRecords();
    assert.equal(records["presence:agt_maya"].tab, "tab-a");
    assert.equal(records["presence:agt_maya"].ready, false);

    // During the short release grace another tab does not steal the call...
    res = await presence({ tab: "tab-b", ready: true });
    assert.deepEqual(await res.json(), { active: false, reason: "other_tab" });
    records = await readCenterRecords();
    assert.equal(records["presence:agt_maya"].tab, "tab-a");

    // ...the same tab can come straight back after its reload...
    res = await presence({ tab: "tab-a", ready: true });
    assert.deepEqual(await res.json(), { active: true });
    await flushSoftphonePresenceForTests();
    records = await readCenterRecords();
    assert.equal(records["presence:agt_maya"].tab, "tab-a");
    assert.equal(records["presence:agt_maya"].ready, true);

    // ...and a second tab takes over only with an explicit takeover.
    await presence({ tab: "tab-a", release: true });
    res = await presence({ tab: "tab-b", ready: true, takeover: true });
    assert.deepEqual(await res.json(), { active: true });
    await flushSoftphonePresenceForTests();
    records = await readCenterRecords();
    assert.equal(records["presence:agt_maya"].tab, "tab-b");
    assert.equal(records["presence:agt_maya"].ready, true);
    res = await presence({ tab: "tab-a", release: true });
    assert.deepEqual(await res.json(), { active: false, reason: "other_tab" });
    assert.equal(getEngine().callById(call.id).state, "agent_ringing");
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("stream timeout asks relay stats: connected room bridges, unconnected room returns the call, stats timeout requeues", async () => {
  const saved = await setupLive();
  try {
    const tokens = new Map();
    for (const agentId of ["agt_maya", "agt_luis", "agt_priya"]) {
      const signed = await makeAgent(`sp.${agentId}.stats`, agentId);
      tokens.set(agentId, signed.token);
    }
    const tokenFor = (agentId) => tokens.get(agentId);
    for (const agentId of ["agt_maya", "agt_luis", "agt_priya"]) {
      const res = await presencePOST(
        apiReq("/api/softphone/presence", {
          method: "POST",
          token: tokenFor(agentId),
          body: { tab: `tab-${agentId}`, ready: true, mic: "granted", agentId },
        }),
      );
      assert.equal(res.status, 200);
    }
    await flushSoftphonePresenceForTests();

    async function incomingCall(tag, from) {
      let res = await voiceWebhookPOST(
        signedVoicePost({
          data: {
            id: `evt-stats-${tag}-init`,
            event_type: "call.initiated",
            payload: {
              call_control_id: `cc-stats-${tag}`,
              direction: "incoming",
              from,
              to: "+12025550111",
            },
          },
        }),
      );
      assert.equal(res.status, 200);
      res = await voiceWebhookPOST(
        signedVoicePost({
          data: {
            id: `evt-stats-${tag}-gather`,
            event_type: "call.gather.ended",
            payload: { call_control_id: `cc-stats-${tag}`, digits: "1", status: "valid" },
          },
        }),
      );
      assert.equal(res.status, 200);
      const call = getEngine().findCallByControlId(`cc-stats-${tag}`);
      assert.equal(call.state, "agent_ringing");
      return call;
    }

    async function answerAndAccept(call) {
      const agentId = call.offered_agent_id;
      const res = await callsPOST(
        apiReq("/api/calls", {
          method: "POST",
          token: tokenFor(agentId),
          body: { action: "answer", callId: call.id, agentId },
        }),
      );
      assert.equal(res.status, 200);
      await waitFor(() => getEngine().callById(call.id).stream_started_at);
      // The answer route saves first; let the background sender finish any
      // queued rows before the test drives a tick with the sender paused.
      await drainSenderAt();
      return agentId;
    }

    const engine = getEngine();

    // 1. Relay says Telnyx is connected: the call bridges instead of being taken away.
    relay.state.statsMode = "true";
    const callA = await incomingCall("a", "+14158675361");
    await answerAndAccept(callA);
    relay.state.statsRequests = [];
    let tick = await processQueueTick(Date.now() + 25000, {
      waitForPersist: false,
      retryCleanup: false,
    });
    assert.equal(tick.expired.some((item) => item.call_id === callA.id), false);
    assert.equal(engine.callById(callA.id).state, "bridged");
    assert.ok(engine.callById(callA.id).connected_at);
    assert.ok(relay.state.statsRequests.includes(callA.id));
    assert.equal(relayControlsFor(callA.id).some((item) => item.body.end === true), false);

    // 2. Relay says not connected: caller goes back in line to the next ready person.
    relay.state.statsMode = "false";
    const callB = await incomingCall("b", "+14158675362");
    const agentB = await answerAndAccept(callB);
    relay.state.statsRequests = [];
    tick = await processQueueTick(Date.now() + 25000, {
      waitForPersist: false,
      retryCleanup: false,
    });
    assert.ok(tick.expired.some((item) => item.call_id === callB.id && item.reason === "stream_timeout"));
    assert.ok(relay.state.statsRequests.includes(callB.id));
    const afterB = engine.callById(callB.id);
    assert.notEqual(afterB.state, "bridged");
    assert.notEqual(afterB.state, "ended");
    assert.equal(afterB.state, "agent_ringing");
    assert.ok(afterB.avoid_agent_ids.includes(agentB));
    assert.notEqual(afterB.offered_agent_id, agentB);
    assert.equal(afterB.offered_agent_id, "agt_priya", "offered to the next ready person");
    assert.equal(afterB.agent_id, "agt_priya");
    const releasedB = engine.snapshot().agents.find((agent) => agent.id === agentB);
    assert.equal(releasedB.status, "Available");
    assert.equal(releasedB.softphone_notice?.code, "stream_failed");

    // 3. Relay stats time out (2 s limit): logged and treated as not connected.
    relay.state.statsMode = "timeout";
    const callC = await incomingCall("c", "+14158675363");
    const agentC = await answerAndAccept(callC);
    relay.state.statsRequests = [];
    const logs = [];
    const originalLog = console.log;
    console.log = (line) => logs.push(String(line));
    let elapsed;
    try {
      const startedAt = Date.now();
      tick = await processQueueTick(Date.now() + 25000, {
        waitForPersist: false,
        retryCleanup: false,
      });
      elapsed = Date.now() - startedAt;
    } finally {
      console.log = originalLog;
    }
    assert.ok(elapsed >= 1900, `waited for the relay stats timeout (${elapsed} ms)`);
    assert.ok(elapsed < 4000, `gave up at the 2 s limit (${elapsed} ms)`);
    assert.ok(relay.state.statsRequests.includes(callC.id));
    assert.ok(tick.expired.some((item) => item.call_id === callC.id && item.reason === "stream_timeout"));
    const afterC = engine.callById(callC.id);
    assert.notEqual(afterC.state, "bridged");
    assert.ok(afterC.avoid_agent_ids.includes(agentC));
    assert.notEqual(afterC.offered_agent_id, agentC);
    const releasedC = engine.snapshot().agents.find((agent) => agent.id === agentC);
    assert.equal(releasedC.status, "Available");
    assert.equal(releasedC.softphone_notice?.code, "stream_failed");
    const warnings = logs
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch {
          return null;
        }
      })
      .filter((entry) => entry?.msg === "relay_stats_check_failed");
    assert.ok(warnings.length >= 1, "stats timeout was logged");
    assert.equal(fakeRelayBadSignatures(), 0);
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

function fakeRelayBadSignatures() {
  return relay.state.badSignatures;
}

test("incoming call through routes: ring, token, answer, streaming, hangup, wrap-up, caller hangup", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.in", "agt_maya");
    const luis = await makeAgent("sp.luis.in", "agt_luis");

    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);

    res = await stateGET(apiReq("/api/state", { token: maya.token }));
    assert.equal(res.status, 200);
    const publicState = await res.json();
    assert.equal(publicState.softphone.enabled, true);
    assert.equal(publicState.snapshot.settings.softphone, true);

    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-in-init-1",
          event_type: "call.initiated",
          payload: {
            call_control_id: "cc-in-1",
            direction: "incoming",
            from: "+14158675309",
            to: "+12025550111",
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    let engine = getEngine();
    let call = engine.snapshot().calls[0];
    assert.ok(call);
    const firstCallId = call.id;
    assert.equal(call.state, "ivr");
    assert.equal(telnyxActions("answer").length, 1);
    assert.equal(telnyxActions("gather_using_speak").length, 0);
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-in-answered-1",
          event_type: "call.answered",
          payload: { call_control_id: "cc-in-1" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    call = engine.callById(firstCallId);
    assert.equal(call.ivr_prompted, true);
    assert.equal(telnyxActions("gather_using_speak").length, 1);

    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-in-gather-1",
          event_type: "call.gather.ended",
          payload: { call_control_id: "cc-in-1", digits: "1", status: "valid" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    call = engine.callById(call.id);
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.staff_audio, "browser");
    assert.equal(call.offered_agent_id, "agt_maya");
    const agentLeg = engine.snapshot().legs.find((leg) => leg.work_item_id === call.id && leg.leg_role === "agent");
    assert.equal(agentLeg.endpoint_type, "browser");
    assert.equal(agentLeg.state, "ringing");
    assert.equal(telnyxActions("answer").length, 1, "browser offer must not dial a phone");

    // Ringing warms the relay room with an empty talk list.
    const offerControls = relayControlsFor(call.id);
    assert.equal(offerControls.length, 2);
    const warmControl = offerControls.find((item) => item.body.hold === false);
    const lineHoldControl = offerControls.find((item) => item.body.hold === true);
    assert.ok(warmControl && lineHoldControl);
    assert.deepEqual(lineHoldControl.body.talk, []);
    const { v: warmVersion, ...warmBody } = warmControl.body;
    assert.ok(Number.isInteger(warmVersion) && warmVersion >= 1e12, "warm relay version is clock-based");
    assert.deepEqual(warmBody, {
      talk: [],
      consult: [],
      listen: [],
      hold: false,
      end: false,
    });

    // Token: another agent is refused; the offered agent gets a short-lived address.
    res = await tokenPOST(apiReq("/api/softphone/token", { method: "POST", token: luis.token, body: { callId: call.id, tab: "tab-luis" } }));
    assert.equal(res.status, 403);
    res = await tokenPOST(apiReq("/api/softphone/token", { method: "POST", token: maya.token, body: { callId: call.id, tab: "tab-maya" } }));
    assert.equal(res.status, 200);
    const tokenBody = await res.json();
    assert.equal(tokenBody.room, call.id);
    assert.match(tokenBody.url, new RegExp(`^ws://127\\.0\\.0\\.1:${relay.port}/v1/browser/${encodeURIComponent(call.id)}$`));
    const verified = verifyBrowserToken(tokenBody.token, { secret: RELAY_SECRET, room: call.id });
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.user, "agt_maya");
    assert.equal(JSON.stringify(tokenBody).includes(RELAY_SECRET), false);

    // Answer: relay control goes out now, streaming_start runs in the background.
    res = await callsPOST(
      apiReq("/api/calls", { method: "POST", token: maya.token, body: { action: "answer", callId: call.id } }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    call = engine.callById(call.id);
    assert.equal(call.state, "agent_answered");
    assert.equal(call.stream_state, "starting");
    let controls = relayControlsFor(call.id);
    assert.equal(relay.state.badSignatures, 0);
    const answerControl = controls.find((item) => item.body.talk?.[0] === "agt_maya");
    assert.ok(answerControl);
    const { v: firstVersion, ...firstControl } = answerControl.body;
    assert.ok(Number.isInteger(firstVersion) && firstVersion >= 1e12, "relay version is clock-based");
    assert.ok(firstVersion > warmControl.body.v, "talk version is newer than warm version");
    assert.deepEqual(firstControl, {
      talk: ["agt_maya"],
      consult: [],
      listen: [],
      hold: false,
      waiting: false,
      speaking: false,
      end: false,
    });
    const streamReq = telnyxActions("streaming_start")[0];
    assert.ok(streamReq, "the caller stream opens at line entry");
    assert.equal(streamReq.path, "/v2/calls/cc-in-1/actions/streaming_start");
    assert.equal(streamReq.body.stream_track, "inbound_track");
    assert.equal(streamReq.body.stream_bidirectional_mode, "rtp");
    assert.equal(streamReq.body.stream_bidirectional_codec, "PCMU");
    assert.equal(streamReq.body.stream_bidirectional_target_legs, "self");
    assert.equal(streamReq.body.command_id, call.stream_command_id);
    assert.match(
      streamReq.body.stream_url,
      new RegExp(`^ws://127\\.0\\.0\\.1:${relay.port}/v1/telnyx/${encodeURIComponent(call.id)}\\?exp=\\d+&k=[0-9a-f]+$`),
    );

    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-in-stream-1",
          event_type: "streaming.started",
          payload: { call_control_id: "cc-in-1", stream_id: "stream-fake" },
        },
      }),
    );
    assert.equal(res.status, 200);
    call = engine.callById(call.id);
    assert.equal(call.state, "bridged");
    assert.ok(call.connected_at);

    // Staff hang up: relay end, hang up customer leg, wrap-up required.
    res = await callPOST(
      apiReq(`/api/calls/${call.id}`, { method: "POST", token: maya.token, body: { action: "hangup" } }),
      { params: Promise.resolve({ id: call.id }) },
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    call = engine.callById(call.id);
    assert.equal(call.state, "ended");
    controls = relayControlsFor(call.id);
    const endControl = controls.find((item) => item.body.end === true);
    assert.ok(endControl);
    assert.ok(endControl.body.v > firstVersion);
    assert.ok(telnyxActions("hangup").some((item) => item.path === "/v2/calls/cc-in-1/actions/hangup"));
    assert.equal(engine.snapshot().agents.find((a) => a.id === "agt_maya").status, "Busy");

    res = await callPOST(
      apiReq(`/api/calls/${call.id}`, {
        method: "POST",
        token: maya.token,
        body: { action: "dispose", disposition: "Resolved", notes: "Finished" },
      }),
      { params: Promise.resolve({ id: call.id }) },
    );
    assert.equal(res.status, 200);
    const finishedCall = (await getCallWithLegs(call.id))?.call ?? engine.callById(call.id);
    assert.equal(finishedCall.disposition, "Resolved");
    assert.equal(engine.snapshot().agents.find((a) => a.id === "agt_maya").status, "Available");

    res = await tokenPOST(apiReq("/api/softphone/token", { method: "POST", token: maya.token, body: { callId: call.id, tab: "tab-maya" } }));
    assert.equal(res.status, 409);

    // Second incoming call: caller hangs up while bridged, then wrap-up.
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-in-init-2",
          event_type: "call.initiated",
          payload: {
            call_control_id: "cc-in-2",
            direction: "incoming",
            from: "+14158675310",
            to: "+12025550111",
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-in-gather-2",
          event_type: "call.gather.ended",
          payload: { call_control_id: "cc-in-2", digits: "1", status: "valid" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    call = engine.snapshot().calls.find((item) => item.id !== firstCallId && item.queue_id === "q_intake");
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.offered_agent_id, "agt_maya");
    res = await callsPOST(
      apiReq("/api/calls", { method: "POST", token: maya.token, body: { action: "answer", callId: call.id } }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    await waitFor(() =>
      telnyxActions("streaming_start").some((item) => item.path === "/v2/calls/cc-in-2/actions/streaming_start"),
    );
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-in-stream-2",
          event_type: "streaming.started",
          payload: { call_control_id: "cc-in-2" },
        },
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(engine.callById(call.id).state, "bridged");

    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-in-hangup-2",
          event_type: "call.hangup",
          payload: { call_control_id: "cc-in-2", hangup_cause: "normal_clearing" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    call = engine.callById(call.id);
    assert.equal(call.state, "ended");
    assert.equal(engine.snapshot().agents.find((a) => a.id === "agt_maya").softphone_notice?.code, "caller_hangup");
    assert.equal(relayControlsFor(call.id).at(-1).body.end, true);

    res = await callPOST(
      apiReq(`/api/calls/${call.id}`, {
        method: "POST",
        token: maya.token,
        body: { action: "dispose", disposition: "Resolved", notes: "Caller hung up" },
      }),
      { params: Promise.resolve({ id: call.id }) },
    );
    assert.equal(res.status, 200);
    assert.equal(engine.snapshot().agents.find((a) => a.id === "agt_maya").status, "Available");
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("outgoing call through routes: dials only the customer, streams on answer, caller hangup, wrap-up", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.out", "agt_maya");
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);

    const destination = "+14158675311";
    res = await callsPOST(
      apiReq("/api/calls", { method: "POST", token: maya.token, body: { action: "outbound", destination } }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    const body = await res.json();
    const engine = getEngine();
    let call = engine.snapshot().calls.find((item) => item.destination_number === destination);
    assert.ok(call);
    assert.equal(call.direction, "outbound");
    assert.equal(call.staff_audio, "browser");
    assert.equal(call.state, "customer_dialing");
    const dials = telnyx.state.requests.filter((item) => item.method === "POST" && item.path === "/v2/calls");
    assert.equal(dials.length, 1, "only the customer is dialed");
    assert.equal(dials[0].body.to, destination);
    assert.equal(dials[0].body.from, "+12025550111");
    assert.equal(dials[0].body.connection_id, "conn-fake");
    assert.match(
      dials[0].body.stream_url,
      new RegExp(`^ws://127\\.0\\.0\\.1:${relay.port}/v1/telnyx/${encodeURIComponent(call.id)}\\?exp=\\d+&k=[0-9a-f]+$`),
    );
    assert.equal(dials[0].body.stream_track, "inbound_track");
    assert.equal(dials[0].body.stream_bidirectional_mode, "rtp");
    assert.equal(dials[0].body.stream_bidirectional_codec, "PCMU");
    assert.equal(dials[0].body.stream_bidirectional_target_legs, "self");
    const customerLeg = engine.snapshot().legs.find((leg) => leg.work_item_id === call.id && leg.leg_role === "customer");
    assert.equal(customerLeg.call_control_id, "cc-out-1");
    const warmControl = await waitFor(() => relayControlsFor(call.id)[0]);
    assert.deepEqual(warmControl.body.talk, []);

    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-out-answered-1",
          event_type: "call.answered",
          payload: {
            call_control_id: "cc-out-1",
            direction: "outgoing",
            client_state: encodeClientState({ role: "customer", sessionId: call.id }),
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    call = engine.callById(call.id);
    assert.equal(call.stream_state, "starting");
    assert.equal(call.stream_via_dial, true);
    let controls = relayControlsFor(call.id);
    const answerControl = controls.find((item) => item.body.talk?.[0] === "agt_maya");
    assert.ok(answerControl);
    const { v: firstVersion, ...firstControl } = answerControl.body;
    assert.ok(Number.isInteger(firstVersion) && firstVersion >= 1e12, "relay version is clock-based");
    assert.ok(firstVersion > warmControl.body.v, "talk version is newer than warm version");
    assert.deepEqual(firstControl, {
      talk: ["agt_maya"],
      consult: [],
      listen: [],
      hold: false,
      waiting: false,
      speaking: false,
      end: false,
    });
    assert.equal(telnyxActions("streaming_start").length, 0, "the dial request carried the stream");
    // Fresh outgoing leg never had speech queued on it: playback_stop is skipped (B2).
    assert.equal(
      telnyxActions("playback_stop").some(
        (item) => item.path === "/v2/calls/cc-out-1/actions/playback_stop",
      ),
      false,
      "outgoing answer skips playback_stop when the caller leg is known silent",
    );
    assert.equal(engine.callById(call.id).stream_stop_skipped, true);

    // Relay reports telnyx_connected; duplicate delivery is ignored.
    const connectedEvent = {
      id: "evt-out-connected-1",
      room: call.id,
      event: "telnyx_connected",
      user: null,
      at: Date.now(),
    };
    res = await relayEventsPOST(relayEventReq(connectedEvent));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, duplicate: false });
    await drainSenderAt();
    call = engine.callById(call.id);
    assert.equal(call.state, "bridged");
    assert.ok(call.connected_at);
    res = await relayEventsPOST(relayEventReq(connectedEvent));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, duplicate: true });

    // Caller hangs up.
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-out-hangup-1",
          event_type: "call.hangup",
          payload: { call_control_id: "cc-out-1", hangup_cause: "normal_clearing" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    call = engine.callById(call.id);
    assert.equal(call.state, "ended");
    controls = relayControlsFor(call.id);
    // Warm, outbound answer, telnyx_connected talk replay, then the end control.
    assert.equal(controls.length, 4);
    const talkReplay = controls.find((item) => item !== answerControl && item.body.talk?.[0] === "agt_maya");
    assert.ok(talkReplay);
    assert.equal(talkReplay.body.hold, false);
    const endControl = controls.find((item) => item.body.end === true);
    assert.ok(endControl);
    assert.ok(endControl.body.v > answerControl.body.v);
    assert.equal(engine.snapshot().agents.find((a) => a.id === "agt_maya").softphone_notice?.code, "caller_hangup");

    res = await callPOST(
      apiReq(`/api/calls/${call.id}`, {
        method: "POST",
        token: maya.token,
        body: { action: "dispose", disposition: "Resolved", notes: "Outbound done" },
      }),
      { params: Promise.resolve({ id: call.id }) },
    );
    assert.equal(res.status, 200);
    assert.equal(engine.snapshot().agents.find((a) => a.id === "agt_maya").status, "Available");
    assert.ok(body);
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("operator session works as a chosen staff member for a full incoming and outgoing call", async () => {
  // Legacy promise: the shared-password operator session choosing any staff member exists only with sign-in off.
  const prevPersonLogin = process.env.CC_PERSON_LOGIN;
  process.env.CC_PERSON_LOGIN = "0";
  const saved = await setupLive();
  try {
    const operator = `${OPERATOR_COOKIE}=${encodeURIComponent(createSessionToken(process.env.CC_OPERATOR_PASSWORD))}`;
    const maya = await makeAgent("sp.maya.op", "agt_maya");
    const luis = await makeAgent("sp.luis.op", "agt_luis");

    // Operator with no chosen staff member is asked to choose one.
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: operator,
        body: { tab: "op-tab", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 400);

    // An agent login can only ever act as itself, even if the body names another.
    res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: luis.token,
        body: { tab: "luis-tab", ready: false, mic: "prompt", agentId: "agt_maya" },
      }),
    );
    assert.equal(res.status, 200);
    await flushSoftphonePresenceForTests();
    let records = await readCenterRecords();
    let presenceRows = Object.entries(records)
      .filter(([key]) => key.startsWith("presence:") && key !== "presence:grace")
      .map(([key, value]) => ({ agent_id: key.slice("presence:".length), ...value }));
    assert.equal(presenceRows.length, 1);
    assert.equal(presenceRows[0].agent_id, "agt_luis");
    assert.equal(presenceRows[0].ready, false);

    // The shared operator login works as the person chosen in "working as".
    res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: operator,
        body: { tab: "op-tab", ready: true, mic: "granted", agentId: "agt_maya" },
      }),
    );
    assert.equal(res.status, 200);
    await flushSoftphonePresenceForTests();
    records = await readCenterRecords();
    assert.equal(records["presence:agt_maya"].ready, true);

    // Incoming call rings Maya in the browser.
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-op-in-init",
          event_type: "call.initiated",
          payload: {
            call_control_id: "cc-op-in",
            direction: "incoming",
            from: "+14158675320",
            to: "+12025550111",
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-op-in-gather",
          event_type: "call.gather.ended",
          payload: { call_control_id: "cc-op-in", digits: "1", status: "valid" },
        },
      }),
    );
    assert.equal(res.status, 200);
    let engine = getEngine();
    let call = engine.snapshot().calls[0];
    assert.ok(call);
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.offered_agent_id, "agt_maya");

    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: operator,
        body: { callId: call.id, tab: "op-tab" },
      }),
    );
    assert.equal(res.status, 400);
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: luis.token,
        body: { callId: call.id, tab: "luis-tab", agentId: "agt_maya" },
      }),
    );
    assert.equal(res.status, 403);
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: operator,
        body: { callId: call.id, tab: "op-tab", agentId: "agt_maya" },
      }),
    );
    assert.equal(res.status, 200);
    const tokenBody = await res.json();
    assert.equal(tokenBody.room, call.id);
    const verified = verifyBrowserToken(tokenBody.token, { secret: RELAY_SECRET, room: call.id });
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.user, "agt_maya");

    res = await callsPOST(
      apiReq("/api/calls", {
        method: "POST",
        token: operator,
        body: { action: "answer", callId: call.id, agentId: "agt_maya" },
      }),
    );
    assert.equal(res.status, 200);
    await waitFor(() =>
      telnyxActions("streaming_start").some((item) => item.path === "/v2/calls/cc-op-in/actions/streaming_start"),
    );
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-op-in-stream",
          event_type: "streaming.started",
          payload: { call_control_id: "cc-op-in" },
        },
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(engine.callById(call.id).state, "bridged");

    res = await callPOST(
      apiReq(`/api/calls/${call.id}`, {
        method: "POST",
        token: operator,
        body: { action: "hangup", agentId: "agt_maya" },
      }),
      { params: Promise.resolve({ id: call.id }) },
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    res = await callPOST(
      apiReq(`/api/calls/${call.id}`, {
        method: "POST",
        token: operator,
        body: { action: "dispose", disposition: "Resolved", notes: "Operator incoming", agentId: "agt_maya" },
      }),
      { params: Promise.resolve({ id: call.id }) },
    );
    assert.equal(res.status, 200);
    assert.equal(engine.snapshot().agents.find((a) => a.id === "agt_maya").status, "Available");

    // Outgoing call as the same chosen person.
    const destination = "+14158675321";
    res = await callsPOST(
      apiReq("/api/calls", {
        method: "POST",
        token: operator,
        body: { action: "outbound", destination, agentId: "agt_maya" },
      }),
    );
    assert.equal(res.status, 200);
    call = engine.snapshot().calls.find((item) => item.destination_number === destination);
    assert.ok(call);
    assert.equal(call.staff_audio, "browser");
    assert.equal(call.state, "customer_dialing");
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-op-out-answered",
          event_type: "call.answered",
          payload: {
            call_control_id: "cc-out-1",
            direction: "outgoing",
            client_state: encodeClientState({ role: "customer", sessionId: call.id }),
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    await waitFor(() => getEngine().callById(call.id).stream_answer_sent === true);
    res = await relayEventsPOST(
      relayEventReq({ id: "evt-op-out-connected", room: call.id, event: "telnyx_connected", user: null, at: Date.now() }),
    );
    assert.equal(res.status, 200);
    assert.equal(engine.callById(call.id).state, "bridged");

    res = await callPOST(
      apiReq(`/api/calls/${call.id}`, {
        method: "POST",
        token: operator,
        body: { action: "hangup", agentId: "agt_maya" },
      }),
      { params: Promise.resolve({ id: call.id }) },
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    res = await callPOST(
      apiReq(`/api/calls/${call.id}`, {
        method: "POST",
        token: operator,
        body: { action: "dispose", disposition: "Resolved", notes: "Operator outgoing", agentId: "agt_maya" },
      }),
      { params: Promise.resolve({ id: call.id }) },
    );
    assert.equal(res.status, 200);
    assert.equal(engine.snapshot().agents.find((a) => a.id === "agt_maya").status, "Available");
    assert.ok(maya);
  } finally {
    restoreEnv(saved);
    if (prevPersonLogin === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = prevPersonLogin;
    await resetRuntimeForTests();
  }
});

test("relay telnyx_lost only shows a reconnecting notice; streaming.failed returns or ends the call", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.lost", "agt_maya");
    const luis = await makeAgent("sp.luis.lost", "agt_luis");
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-lost-in-init",
          event_type: "call.initiated",
          payload: {
            call_control_id: "cc-lost-in",
            direction: "incoming",
            from: "+14158675330",
            to: "+12025550111",
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-lost-in-gather",
          event_type: "call.gather.ended",
          payload: { call_control_id: "cc-lost-in", digits: "1", status: "valid" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    const engine = getEngine();
    let call = engine.snapshot().calls[0];
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.offered_agent_id, "agt_maya");

    // Luis becomes ready so the caller can go to him if the stream really fails.
    res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: luis.token,
        body: { tab: "tab-luis", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);

    res = await callsPOST(
      apiReq("/api/calls", { method: "POST", token: maya.token, body: { action: "answer", callId: call.id } }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    await waitFor(() =>
      telnyxActions("streaming_start").some((item) => item.path === "/v2/calls/cc-lost-in/actions/streaming_start"),
    );
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: { id: "evt-lost-in-stream", event_type: "streaming.started", payload: { call_control_id: "cc-lost-in" } },
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(engine.callById(call.id).state, "bridged");

    // A dropped relay socket while connected changes only the notice.
    const lostEvent = { id: "evt-lost-1", room: call.id, event: "telnyx_lost", user: null, at: Date.now() };
    res = await relayEventsPOST(relayEventReq(lostEvent));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, duplicate: false });
    call = engine.callById(call.id);
    assert.equal(call.state, "bridged");
    let mayaAgent = engine.snapshot().agents.find((a) => a.id === "agt_maya");
    assert.equal(mayaAgent.status, "Busy");
    assert.equal(mayaAgent.softphone_notice.code, "sound_dropped");
    assert.equal(mayaAgent.softphone_notice.message, "Sound dropped. Reconnecting.");
    assert.equal(telnyxActions("hangup").length, 0);
    const lostControls = relayControlsFor(call.id);
    assert.ok(lostControls.length >= 3);
    assert.equal(lostControls.some((item) => item.body.end === true), false);
    res = await relayEventsPOST(relayEventReq(lostEvent));
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, duplicate: true });

    // telnyx_connected clears the notice and keeps the call connected.
    res = await relayEventsPOST(
      relayEventReq({ id: "evt-lost-back", room: call.id, event: "telnyx_connected", user: null, at: Date.now() }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    mayaAgent = engine.snapshot().agents.find((a) => a.id === "agt_maya");
    assert.equal(mayaAgent.softphone_notice, null);
    assert.equal(engine.callById(call.id).state, "bridged");

    // streaming.failed gives up: the caller goes back in line to the next ready person.
    const beforeFailCount = relayControlsFor(call.id).length;
    const beforeFailVersion = Math.max(
      ...relayControlsFor(call.id).map((item) => Number(item.body.v) || 0),
    );
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-lost-in-failed",
          event_type: "streaming.failed",
          payload: { call_control_id: "cc-lost-in", failure_reason: "stream_lost" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    call = engine.callById(call.id);
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.offered_agent_id, "agt_luis");
    mayaAgent = engine.snapshot().agents.find((a) => a.id === "agt_maya");
    assert.equal(mayaAgent.status, "Available");
    assert.equal(mayaAgent.softphone_notice.code, "stream_failed");
    assert.equal(mayaAgent.softphone_notice.message, "Sound dropped. The caller is back in line.");
    const newControls = relayControlsFor(call.id).slice(beforeFailCount);
    assert.ok(newControls.length >= 1);
    for (const item of newControls) {
      assert.ok(item.body.v > beforeFailVersion);
      assert.deepEqual(item.body.talk, []);
      assert.equal(item.body.end, false);
    }

    // Connected outbound stream failure ends the call with a plain notice.
    const destination = "+14158675322";
    res = await callsPOST(
      apiReq("/api/calls", { method: "POST", token: maya.token, body: { action: "outbound", destination } }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    call = engine.snapshot().calls.find((item) => item.destination_number === destination);
    assert.ok(call);
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-lost-out-answered",
          event_type: "call.answered",
          payload: {
            call_control_id: "cc-out-1",
            direction: "outgoing",
            client_state: encodeClientState({ role: "customer", sessionId: call.id }),
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    await waitFor(() => engine.callById(call.id).stream_answer_sent === true);
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: { id: "evt-lost-out-started", event_type: "streaming.started", payload: { call_control_id: "cc-out-1" } },
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(engine.callById(call.id).state, "bridged");
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-lost-out-failed",
          event_type: "streaming.failed",
          payload: { call_control_id: "cc-out-1", failure_reason: "stream_lost" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    call = (await getCallWithLegs(call.id))?.call ?? engine.callById(call.id);
    assert.equal(call.state, "ended");
    assert.equal(call.failure_reason, "stream_lost");
    mayaAgent = engine.snapshot().agents.find((a) => a.id === "agt_maya");
    assert.equal(mayaAgent.status, "Available");
    assert.equal(mayaAgent.softphone_notice.code, "stream_failed");
    assert.equal(
      mayaAgent.softphone_notice.message,
      "Sound dropped. The call ended. Check your connection and try again.",
    );
    assert.equal(relayControlsFor(call.id).at(-1).body.end, true);
    assert.ok(telnyxActions("hangup").some((item) => item.path === "/v2/calls/cc-out-1/actions/hangup"));
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("relay versions rise past a stale stored value and staff_lost shows then clears a notice", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.review", "agt_maya");
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);

    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-ver-init-1",
          event_type: "call.initiated",
          payload: {
            call_control_id: "cc-ver-1",
            direction: "incoming",
            from: "+14158675309",
            to: "+12025550111",
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-ver-gather-1",
          event_type: "call.gather.ended",
          payload: { call_control_id: "cc-ver-1", digits: "1", status: "valid" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    const engine = getEngine();
    const call = engine.snapshot().calls.find((item) => item.state === "agent_ringing");
    assert.ok(call);
    assert.equal(call.offered_agent_id, "agt_maya");

    res = await callsPOST(
      apiReq("/api/calls", { method: "POST", token: maya.token, body: { action: "answer", callId: call.id } }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    await waitFor(() =>
      telnyxActions("streaming_start").some((item) => item.path === "/v2/calls/cc-ver-1/actions/streaming_start"),
    );
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-ver-stream-1",
          event_type: "streaming.started",
          payload: { call_control_id: "cc-ver-1", stream_id: "stream-fake" },
        },
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(engine.callById(call.id).state, "bridged");

    // staff_lost on a connected call shows the reconnect notice; staff_connected clears it.
    res = await relayEventsPOST(
      relayEventReq({ id: "evt-ver-staff-lost", room: call.id, event: "staff_lost", user: "agt_maya", at: Date.now() }),
    );
    assert.equal(res.status, 200);
    let agent = engine.snapshot().agents.find((item) => item.id === "agt_maya");
    assert.equal(agent.softphone_notice.code, "browser_lost");
    assert.equal(agent.softphone_notice.message, "Your browser lost the call. Reconnecting.");
    assert.equal(engine.callById(call.id).state, "bridged");

    res = await relayEventsPOST(
      relayEventReq({ id: "evt-ver-staff-connected", room: call.id, event: "staff_connected", user: "agt_maya", at: Date.now() }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    agent = engine.snapshot().agents.find((item) => item.id === "agt_maya");
    assert.equal(agent.softphone_notice, null);

    // A reload restores an old relay_version from the last completed save;
    // the next control must still be higher than the one already sent.
    // Line hold, warm, Answer, then staff_connected replaying talk.
    const controlsBefore = relayControlsFor(call.id);
    assert.equal(controlsBefore.length, 4);
    const latestBefore = controlsBefore.reduce((a, b) =>
      Number(a.body.v) > Number(b.body.v) ? a : b,
    );
    assert.deepEqual(latestBefore.body.talk, ["agt_maya"]);
    const sentVersion = latestBefore.body.v;
    assert.ok(Number.isInteger(sentVersion) && sentVersion >= 1e12);
    const storedBefore = (await readCenterRecords())[`call:${call.id}`];
    assert.equal(storedBefore.relay_version, sentVersion);

    const current = (await readCenterRecords())[`call:${call.id}`];
    await seedCenterRecords({ [`call:${call.id}`]: { ...current, relay_version: 5 } });
    res = await callPOST(
      apiReq(`/api/calls/${call.id}`, { method: "POST", token: maya.token, body: { action: "hangup" } }),
      { params: Promise.resolve({ id: call.id }) },
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    const controlsAfter = relayControlsFor(call.id);
    const endControl = controlsAfter.find((item) => item.body.end === true);
    assert.ok(endControl);
    assert.ok(endControl.body.v > sentVersion);
    const storedAfter = (await getCallWithLegs(call.id))?.call;
    assert.equal(storedAfter.relay_version, endControl.body.v);
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("outgoing call that fails before answer shows a plain reason from the hangup cause", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.fail", "agt_maya");
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);
    const engine = getEngine();
    const cases = [
      { cause: "user_busy", message: "The line was busy.", destination: "+14158675312" },
      { cause: "no_answer", message: "Nobody answered.", destination: "+14158675313" },
      { cause: "timeout", message: "Nobody answered.", destination: "+14158675314" },
      { cause: "call_rejected", message: "The call could not be completed.", destination: "+14158675315" },
      // Undocumented aliases are ignored (https://developers.telnyx.com/api-reference/callbacks/call-hangup).
      { cause: "busy", message: "The call could not be completed.", destination: "+14158675316" },
      { cause: "line_busy", message: "The call could not be completed.", destination: "+14158675317" },
      { cause: "no_answer_timeout", message: "The call could not be completed.", destination: "+14158675318" },
      { cause: "ring_timeout", message: "The call could not be completed.", destination: "+14158675319" },
      { cause: "expired", message: "The call could not be completed.", destination: "+14158675320" },
    ];
    for (const item of cases) {
      res = await callsPOST(
        apiReq("/api/calls", {
          method: "POST",
          token: maya.token,
          body: { action: "outbound", destination: item.destination },
        }),
      );
      assert.equal(res.status, 200, item.cause);
      await drainSenderAt();
      const call = engine.snapshot().calls.find((c) => c.destination_number === item.destination);
      assert.ok(call, item.cause);
      const customerLeg = engine
        .snapshot()
        .legs.find((leg) => leg.work_item_id === call.id && leg.leg_role === "customer");
      assert.ok(customerLeg?.call_control_id, item.cause);
      const beforeControls = relayControlsFor(call.id).length;
      res = await voiceWebhookPOST(
        signedVoicePost({
          data: {
            id: `evt-out-fail-${item.cause}`,
            event_type: "call.hangup",
            payload: { call_control_id: customerLeg.call_control_id, hangup_cause: item.cause },
          },
        }),
      );
      assert.equal(res.status, 200, item.cause);
      await drainSenderAt();
      const ended = (await getCallWithLegs(call.id))?.call ?? engine.callById(call.id);
      assert.equal(ended.state, "ended", item.cause);
      const agent = engine.snapshot().agents.find((a) => a.id === "agt_maya");
      assert.equal(agent.status, "Available", item.cause);
      assert.equal(agent.softphone_notice?.message, item.message, item.cause);
      assert.notEqual(agent.softphone_notice?.message, "The caller hung up.", item.cause);
      const controls = relayControlsFor(call.id);
      assert.equal(controls.length, beforeControls + 1, item.cause);
      assert.equal(controls.at(-1).body.end, true, item.cause);
    }
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("old phone path still works when SOFTPHONE_RELAY_URL is unset", async () => {
  const saved = saveEnv();
  try {
    delete process.env.TELNYX_API_KEY;
    delete process.env.TELNYX_PUBLIC_KEY;
    delete process.env.TELNYX_CONNECTION_ID;
    delete process.env.TELNYX_API_BASE_URL;
    delete process.env.SOFTPHONE_RELAY_URL;
    delete process.env.SOFTPHONE_RELAY_SECRET;
    delete process.env.SOFTPHONE;
    await resetRuntimeForTests();
    await ensureRuntime();
    const admin = await makeAgent("sp.admin.old", null, "admin");
    const res = await stateGET(apiReq("/api/state", { token: admin.token }));
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.softphone.enabled, false);
    assert.equal(body.snapshot.settings.softphone, false);
    const engine = getEngine();
    const legacy = engine.startOutbound({ agentId: "agt_maya", destination: "+14155550181" });
    assert.ok(legacy.commands.some((command) => command.type === "dial" && command.role === "agent"));
    assert.equal(legacy.commands.some((command) => command.type === "relay_control" || command.type === "stream_start"), false);
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("caller hangup right after call.initiated leaves no ghost call, also after a restart", async () => {
  const saved = await setupLive();
  try {
    const initiated = {
      data: {
        id: "evt-c-init-1",
        event_type: "call.initiated",
        payload: {
          call_control_id: "cc-c-ghost-1",
          direction: "incoming",
          from: "+14158675312",
          to: "+12025550111",
        },
      },
    };
    const hangup = {
      data: {
        id: "evt-c-hang-1",
        event_type: "call.hangup",
        payload: { call_control_id: "cc-c-ghost-1", hangup_cause: "normal_clearing" },
      },
    };
    // The caller hangs up right after call.initiated is saved, before any
    // agent answers.
    let res = await voiceWebhookPOST(signedVoicePost(initiated));
    assert.equal(res.status, 200);
    const callId = getEngine().findCallByControlId("cc-c-ghost-1")?.id;
    assert.ok(callId);
    res = await voiceWebhookPOST(signedVoicePost(hangup));
    assert.equal(res.status, 200);
    await drainSenderAt();
    const endedCallsFor = async () => {
      const finished = await getFinishedStateForViewer({ role: "admin" });
      return finished.calls.filter((item) => item.id === callId);
    };
    let ended = await endedCallsFor();
    assert.equal(ended.length, 1);
    assert.equal(ended[0].state, "ended");
    assert.equal(getEngine().snapshot().calls.filter((item) => item.id === callId).length, 0);
    assert.equal(
      getEngine().snapshot().agents.find((agent) => agent.id === "agt_maya").status,
      "Available",
    );

    // Restart: the persisted call keeps its control id. Replaying the same
    // call.initiated must not create a second call.
    await restartRuntimeForTests();
    ended = await endedCallsFor();
    assert.equal(ended.length, 1);
    assert.equal(ended[0].state, "ended");
    const replay = await voiceWebhookPOST(signedVoicePost(initiated));
    assert.equal(replay.status, 200);
    assert.equal((await replay.json()).duplicate, true);
    ended = await endedCallsFor();
    assert.equal(ended.length, 1);
    assert.equal(ended[0].state, "ended");
    assert.equal(getEngine().snapshot().calls.length, 0);
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("every fast voice event repeated after a restart acts only once", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.replay", "agt_maya");
    const luis = await makeAgent("sp.luis.replay", "agt_luis");
    for (const [agent, tab] of [[maya, "tab-maya"], [luis, "tab-luis"]]) {
      const res = await presencePOST(
        apiReq("/api/softphone/presence", {
          method: "POST",
          token: agent.token,
          body: { tab, ready: true, mic: "granted" },
        }),
      );
      assert.equal(res.status, 200);
    }

    const restartRuntime = () => restartRuntimeForTests();

    // Call 1: outbound, answer, stream started -> bridged; then hangup.
    const destination = "+14158675315";
    let res = await callsPOST(
      apiReq("/api/calls", { method: "POST", token: maya.token, body: { action: "outbound", destination } }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    const engine = getEngine();
    const callId = engine.snapshot().calls.find((item) => item.destination_number === destination).id;
    const customerControlId = "cc-out-1";
    const clientState = encodeClientState({ role: "customer", sessionId: callId });
    const events = {
      initiated: {
        data: {
          id: "evt-rep-init-1",
          event_type: "call.initiated",
          payload: { call_control_id: customerControlId, direction: "outgoing", client_state: clientState },
        },
      },
      answered: {
        data: {
          id: "evt-rep-ans-1",
          event_type: "call.answered",
          payload: { call_control_id: customerControlId, direction: "outgoing", client_state: clientState },
        },
      },
      dtmf: {
        data: {
          id: "evt-rep-dtmf-1",
          event_type: "call.dtmf.received",
          payload: { call_control_id: customerControlId, digits: "1" },
        },
      },
      gather: {
        data: {
          id: "evt-rep-gather-1",
          event_type: "call.gather.ended",
          payload: { call_control_id: customerControlId, digits: "1", status: "valid", client_state: clientState },
        },
      },
      streamed: {
        data: {
          id: "evt-rep-streamed-1",
          event_type: "streaming.started",
          payload: { call_control_id: customerControlId, client_state: clientState },
        },
      },
      hangup: {
        data: {
          id: "evt-rep-hangup-1",
          event_type: "call.hangup",
          payload: { call_control_id: customerControlId, hangup_cause: "normal_clearing" },
        },
      },
    };
    for (const key of ["initiated", "answered"]) {
      res = await voiceWebhookPOST(signedVoicePost(events[key]));
      assert.equal(res.status, 200, key);
    }
    await drainSenderAt();
    await waitFor(() => getEngine().callById(callId)?.stream_answer_sent === true);
    for (const key of ["dtmf", "gather", "streamed"]) {
      res = await voiceWebhookPOST(signedVoicePost(events[key]));
      assert.equal(res.status, 200, key);
    }
    await drainSenderAt();
    await waitFor(() => getEngine().callById(callId)?.state === "bridged");
    const connectedAt = engine.callById(callId).connected_at;
    const controlsBefore = relayControlsFor(callId).length;
    const streamStartsBefore = telnyxActions("streaming_start").length;
    assert.equal(controlsBefore, 2);
    assert.equal(streamStartsBefore, 0);

    telnyx.state.activeCalls = ["cc-out-1"];
    await restartRuntime();
    assert.equal(getEngine().callById(callId).state, "bridged");
    const requestsBefore = telnyx.state.requests.length;
    for (const key of ["initiated", "answered", "dtmf", "gather", "streamed"]) {
      res = await voiceWebhookPOST(signedVoicePost(events[key]));
      assert.equal(res.status, 200, key);
    }
    const replayed = getEngine().callById(callId);
    assert.equal(replayed.state, "bridged");
    assert.equal(replayed.connected_at, connectedAt);
    assert.equal(relayControlsFor(callId).length, controlsBefore, "no extra relay control");
    assert.equal(telnyx.state.requests.length, requestsBefore, "no extra Telnyx command");
    assert.equal(telnyxActions("streaming_start").length, streamStartsBefore);
    assert.equal(
      getEngine().snapshot().agents.find((agent) => agent.id === "agt_maya").status,
      "Busy",
    );

    // Hangup once, restart, replay hangup: nothing more happens.
    res = await voiceWebhookPOST(signedVoicePost(events.hangup));
    assert.equal(res.status, 200);
    await drainSenderAt();
    assert.equal(getEngine().callById(callId).state, "ended");
    const controlsAfterHangup = relayControlsFor(callId).length;
    telnyx.state.activeCalls = [];
    await restartRuntime();
    assert.equal(getEngine().callById(callId).state, "ended");
    const requestsAfterHangup = telnyx.state.requests.length;
    res = await voiceWebhookPOST(signedVoicePost(events.hangup));
    assert.equal(res.status, 200);
    assert.equal(getEngine().callById(callId).state, "ended");
    assert.equal(relayControlsFor(callId).length, controlsAfterHangup);
    assert.equal(telnyx.state.requests.length, requestsAfterHangup);
    assert.equal(getEngine().snapshot().calls.length, 1);

    // Call 2: streaming.failed ends the call once; a replay after a restart does nothing.
    const destination2 = "+14158675316";
    res = await callsPOST(
      apiReq("/api/calls", { method: "POST", token: luis.token, body: { action: "outbound", destination: destination2 } }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    const callId2 = getEngine().snapshot().calls.find((item) => item.destination_number === destination2).id;
    const call2Record = async () => (await getCallWithLegs(callId2))?.call ?? null;
    const state2 = encodeClientState({ role: "customer", sessionId: callId2 });
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-rep-ans-2",
          event_type: "call.answered",
          payload: { call_control_id: "cc-out-2", direction: "outgoing", client_state: state2 },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    assert.equal((await call2Record())?.stream_answer_sent, true);
    const failedEvent = {
      data: {
        id: "evt-rep-streamfail-2",
        event_type: "streaming.failed",
        payload: { call_control_id: "cc-out-2", failure_reason: "test_failure", client_state: state2 },
      },
    };
    res = await voiceWebhookPOST(signedVoicePost(failedEvent));
    assert.equal(res.status, 200);
    await drainSenderAt();
    assert.equal((await call2Record())?.state, "ended");
    const luisNotice = getEngine().snapshot().agents.find((agent) => agent.id === "agt_luis").softphone_notice;
    assert.equal(luisNotice.code, "stream_failed");
    assert.equal(luisNotice.message, "Could not connect the call. Check your connection and try again.");
    const controls2 = relayControlsFor(callId2).length;
    await restartRuntime();
    assert.equal((await call2Record())?.state, "ended");
    const requests2 = telnyx.state.requests.length;
    res = await voiceWebhookPOST(signedVoicePost(failedEvent));
    assert.equal(res.status, 200);
    await drainSenderAt();
    assert.equal((await call2Record())?.state, "ended");
    assert.equal(relayControlsFor(callId2).length, controls2);
    assert.equal(telnyx.state.requests.length, requests2);
    const liveIds = getEngine().snapshot().calls.map((item) => item.id);
    const finished = await getFinishedStateForViewer({ role: "admin" });
    const allIds = new Set([...liveIds, ...finished.calls.map((item) => item.id)]);
    assert.equal(allIds.size, 2);
    assert.equal(allIds.has(callId), true);
    assert.equal(allIds.has(callId2), true);
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("queue tick expires offers and runs queue work before waiting on relay stats", async () => {
  const saved = await setupLive();
  try {
    const tokens = new Map();
    for (const agentId of ["agt_maya", "agt_luis", "agt_priya"]) {
      const signed = await makeAgent(`sp.${agentId}.order`, agentId);
      tokens.set(agentId, signed.token);
    }
    const tokenFor = (agentId) => tokens.get(agentId);
    for (const agentId of ["agt_maya", "agt_luis", "agt_priya"]) {
      const res = await presencePOST(
        apiReq("/api/softphone/presence", {
          method: "POST",
          token: tokenFor(agentId),
          body: { tab: `tab-${agentId}`, ready: true, mic: "granted", agentId },
        }),
      );
      assert.equal(res.status, 200);
    }
    await flushSoftphonePresenceForTests();

    async function ringIncoming(tag, from) {
      let res = await voiceWebhookPOST(
        signedVoicePost({
          data: {
            id: `evt-order-${tag}-init`,
            event_type: "call.initiated",
            payload: {
              call_control_id: `cc-order-${tag}`,
              direction: "incoming",
              from,
              to: "+12025550111",
            },
          },
        }),
      );
      assert.equal(res.status, 200);
      res = await voiceWebhookPOST(
        signedVoicePost({
          data: {
            id: `evt-order-${tag}-gather`,
            event_type: "call.gather.ended",
            payload: { call_control_id: `cc-order-${tag}`, digits: "1", status: "valid" },
          },
        }),
      );
      assert.equal(res.status, 200);
      const call = getEngine().findCallByControlId(`cc-order-${tag}`);
      assert.equal(call.state, "agent_ringing");
      return call;
    }

    const callD = await ringIncoming("d", "+14158675341");
    const agentD = callD.offered_agent_id;
    let res = await callsPOST(
      apiReq("/api/calls", {
        method: "POST",
        token: tokenFor(agentD),
        body: { action: "answer", callId: callD.id, agentId: agentD },
      }),
    );
    assert.equal(res.status, 200);
    await waitFor(() => getEngine().callById(callD.id).stream_started_at);

    const callE = await ringIncoming("e", "+14158675342");
    const agentE = callE.offered_agent_id;

    relay.state.statsMode = "hold";
    relay.state.heldStats = [];
    relay.state.statsRequests = [];
    relay.state.controls = [];
    const now = Date.now() + 26000;
    let tickDone = false;
    const tickPromise = processQueueTick(now, { waitForPersist: false, retryCleanup: false }).then(
      (tick) => {
        tickDone = true;
        return tick;
      },
    );
    await waitFor(() => relay.state.statsRequests.includes(callD.id));
    // While the relay stats reply for call D is held, the offer expiry for
    // call E already ran and its relay control was sent.
    assert.equal(tickDone, false);
    assert.ok(
      relay.state.controls.some((item) => item.room === callE.id),
      "offer expiry control was sent before the stats check finished",
    );
    assert.equal(getEngine().snapshot().agents.find((a) => a.id === agentE).status, "Available");
    assert.notEqual(getEngine().callById(callE.id).agent_id, agentE);

    for (const held of relay.state.heldStats) {
      held.res
        .writeHead(200, { "content-type": "application/json" })
        .end(JSON.stringify({ telnyxConnected: false }));
    }
    const tick = await tickPromise;
    assert.ok(tick.expired.some((item) => item.call_id === callD.id && item.reason === "stream_timeout"));
    assert.ok(tick.expired.some((item) => item.call_id === callE.id && item.reason === "offer_timeout"));
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("decline after warm ring resets talk and offers the next ready person, who then bridges", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.decline", "agt_maya");
    const luis = await makeAgent("sp.luis.decline", "agt_luis");
    for (const [agent, tab] of [[maya, "tab-maya-decline"], [luis, "tab-luis-decline"]]) {
      const r = await presencePOST(
        apiReq("/api/softphone/presence", {
          method: "POST",
          token: agent.token,
          body: { tab, ready: true, mic: "granted" },
        }),
      );
      assert.equal(r.status, 200);
    }
    let res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-decline-init",
          event_type: "call.initiated",
          payload: {
            call_control_id: "cc-decline-in",
            direction: "incoming",
            from: "+14158675391",
            to: "+12025550111",
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-decline-gather",
          event_type: "call.gather.ended",
          payload: { call_control_id: "cc-decline-in", digits: "1", status: "valid" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    const engine = getEngine();
    const call = engine.snapshot().calls.find((item) => item.caller_number === "+14158675391");
    assert.ok(call);
    assert.equal(call.offered_agent_id, "agt_maya");
    assert.ok(
      telnyxActions("streaming_start").some((item) => item.path.includes("/cc-decline-in/")),
      "line entry started the caller stream",
    );
    const offerControls = relayControlsFor(call.id);
    const warmControl = offerControls.find(
      (item) => item.body.hold === false && Array.isArray(item.body.talk) && item.body.talk.length === 0,
    );
    assert.ok(warmControl, "offer warmed the relay room with no talk");
    assert.deepEqual(warmControl.body.talk, []);

    res = await callsPOST(
      apiReq("/api/calls", {
        method: "POST",
        token: maya.token,
        body: { action: "decline", callId: call.id },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    const controls = relayControlsFor(call.id);
    const afterDecline = controls.filter((item) => item.body.v > warmControl.body.v);
    assert.ok(afterDecline.length >= 2, "decline reset the room and offered the next person");
    assert.equal(afterDecline.every((item) => item.body.talk.length === 0), true);
    const resetControl = afterDecline.find((item) => item.body.talk.length === 0 && item.body.hold === true);
    const luisWarm = afterDecline.find(
      (item) =>
        item.body.hold === false &&
        Array.isArray(item.body.talk) &&
        item.body.talk.length === 0 &&
        item.body.v > warmControl.body.v,
    );
    assert.ok(resetControl && resetControl.body.v > warmControl.body.v);
    assert.ok(luisWarm && luisWarm.body.v > resetControl.body.v);
    let current = engine.callById(call.id);
    assert.equal(current.state, "agent_ringing");
    assert.equal(current.agent_id, "agt_luis");
    assert.equal(current.offered_agent_id, "agt_luis");
    assert.ok(current.declined_agent_ids.includes("agt_maya"));
    const mayaAgent = engine.snapshot().agents.find((a) => a.id === "agt_maya");
    assert.equal(mayaAgent.status, "Available");
    assert.equal(mayaAgent.softphone_notice.code, "declined");
    assert.equal(engine.snapshot().agents.find((a) => a.id === "agt_luis").status, "Busy");

    res = await callsPOST(
      apiReq("/api/calls", {
        method: "POST",
        token: luis.token,
        body: { action: "answer", callId: call.id },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    const answerControl = relayControlsFor(call.id)
      .filter((item) => item.body.talk?.[0] === "agt_luis")
      .sort((a, b) => Number(a.body.v) - Number(b.body.v))
      .at(-1);
    assert.ok(answerControl, "answer opened talk for luis");
    assert.deepEqual(answerControl.body.talk, ["agt_luis"]);
    assert.equal(answerControl.body.hold, false);
    assert.ok(answerControl.body.v > luisWarm.body.v);
    assert.ok(
      telnyxActions("streaming_start").some((item) => item.path.includes("/cc-decline-in/")),
    );
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-decline-stream",
          event_type: "streaming.started",
          payload: { call_control_id: "cc-decline-in" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    assert.equal(engine.callById(call.id).state, "bridged");
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("POST /api/calls/[id] replies under 100 ms while its Telnyx command takes 2 s", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.reply.ctrl", "agt_maya");
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya-reply-ctrl", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-reply-ctrl-init",
          event_type: "call.initiated",
          payload: {
            call_control_id: "cc-reply-ctrl-1",
            direction: "incoming",
            from: "+14158675371",
            to: "+12025550111",
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-reply-ctrl-gather",
          event_type: "call.gather.ended",
          payload: { call_control_id: "cc-reply-ctrl-1", digits: "1", status: "valid" },
        },
      }),
    );
    assert.equal(res.status, 200);
    const call = getEngine().findCallByControlId("cc-reply-ctrl-1");
    assert.equal(call.state, "agent_ringing");
    res = await callsPOST(
      apiReq("/api/calls", {
        method: "POST",
        token: maya.token,
        body: { action: "answer", callId: call.id },
      }),
    );
    assert.equal(res.status, 200);
    await waitFor(() =>
      telnyxActions("streaming_start").some((item) => item.path.includes("/cc-reply-ctrl-1/")),
    );
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-reply-ctrl-stream",
          event_type: "streaming.started",
          payload: { call_control_id: "cc-reply-ctrl-1" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await waitFor(() => getEngine().callById(call.id)?.state === "bridged");

    telnyx.state.actionDelayMs = 2000;
    const t0 = Date.now();
    res = await callAction(maya.token, call.id, { action: "hangup" });
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.ok(elapsed < 100, `call action reply took ${elapsed} ms`);
    await waitForCommandsSettled();
  } finally {
    telnyx.state.actionDelayMs = 0;
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("POST /api/softphone/relay-events replies under 100 ms while its relay control takes 2 s", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.reply.relay", "agt_maya");
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya-reply-relay", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-reply-relay-init",
          event_type: "call.initiated",
          payload: {
            call_control_id: "cc-reply-relay-1",
            direction: "incoming",
            from: "+14158675372",
            to: "+12025550111",
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-reply-relay-gather",
          event_type: "call.gather.ended",
          payload: { call_control_id: "cc-reply-relay-1", digits: "1", status: "valid" },
        },
      }),
    );
    assert.equal(res.status, 200);
    const call = getEngine().findCallByControlId("cc-reply-relay-1");
    assert.equal(call.state, "agent_ringing");
    await drainSenderAt();
    assert.ok(relayControlsFor(call.id).length >= 1);

    relay.state.controlDelayMs = 2000;
    telnyx.state.actionDelayMs = 2000;
    const t0 = Date.now();
    res = await relayEventsPOST(
      relayEventReq({
        id: "evt-reply-relay-staff",
        room: call.id,
        event: "staff_connected",
        user: "agt_maya",
        at: Date.now(),
      }),
    );
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true, duplicate: false });
    assert.ok(elapsed < 100, `relay event reply took ${elapsed} ms`);
    await drainSenderAt();
  } finally {
    relay.state.controlDelayMs = 0;
    telnyx.state.actionDelayMs = 0;
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("POST /api/telnyx/voice/webhook replies under 100 ms while its Telnyx commands take 2 s", async () => {
  const saved = await setupLive();
  try {
    telnyx.state.actionDelayMs = 2000;
    const t0 = Date.now();
    const res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-reply-hook-init",
          event_type: "call.initiated",
          payload: {
            call_control_id: "cc-reply-hook-1",
            direction: "incoming",
            from: "+14158675373",
            to: "+12025550111",
          },
        },
      }),
    );
    const elapsed = Date.now() - t0;
    assert.equal(res.status, 200);
    assert.equal((await res.json()).received, true);
    assert.ok(elapsed < 100, `voice webhook reply took ${elapsed} ms`);
    await waitForCommandsSettled();
  } finally {
    telnyx.state.actionDelayMs = 0;
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("outgoing timing: dial carries stream settings, no talk control before answer, connected within 2.5 s", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.outtiming", "agt_maya");
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya-outtiming", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);
    const destination = "+14158675393";
    const startedAt = Date.now();
    res = await callsPOST(
      apiReq("/api/calls", {
        method: "POST",
        token: maya.token,
        body: { action: "outbound", destination },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    const engine = getEngine();
    const outbound = engine.snapshot().calls.find((item) => item.destination_number === destination);
    assert.ok(outbound);
    const dial = telnyx.state.requests.find((item) => item.method === "POST" && item.path === "/v2/calls");
    assert.ok(dial);
    assert.equal(dial.body.stream_track, "inbound_track");
    assert.equal(dial.body.stream_bidirectional_mode, "rtp");
    assert.equal(dial.body.stream_bidirectional_codec, "PCMU");
    assert.equal(dial.body.stream_bidirectional_target_legs, "self");
    assert.match(
      dial.body.stream_url,
      new RegExp(`^ws://127\\.0\\.0\\.1:${relay.port}/v1/telnyx/${encodeURIComponent(outbound.id)}\\?exp=\\d+&k=[0-9a-f]+$`),
    );
    const warm = relayControlsFor(outbound.id);
    assert.equal(warm.length, 1);
    assert.deepEqual(warm[0].body.talk, []);
    assert.ok(warm[0].body.v >= 1e12);
    const waited = Date.now() - startedAt;
    assert.ok(waited < 2000, `outbound start took ${waited} ms`);

    // Answer control takes 2 s; Telnyx reports the dial-carried stream started.
    relay.state.controlDelayMs = 2000;
    telnyx.state.streamingDelayMs = 2000;
    const t0 = Date.now();
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-outtiming-answered",
          event_type: "call.answered",
          payload: {
            call_control_id: "cc-out-1",
            direction: "outgoing",
            client_state: encodeClientState({ role: "customer", sessionId: outbound.id }),
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    assert.equal(telnyxActions("streaming_start").length, 0, "no streaming_start when the dial carried the stream");

    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-outtiming-stream",
          event_type: "streaming.started",
          payload: { call_control_id: "cc-out-1" },
        },
      }),
    );
    assert.equal(res.status, 200);
    const connectedMs = Date.now() - t0;
    assert.equal(engine.callById(outbound.id).state, "bridged");
    assert.ok(connectedMs <= 2500, `connected ${connectedMs} ms after pickup`);
    assert.ok(engine.callById(outbound.id).connected_at);

    await drainSenderAt();
    const controls = relayControlsFor(outbound.id);
    assert.equal(controls.length, 2, "warm control plus the talk control after the customer answered");
    const talk = controls.filter((item) => item.body.talk?.[0] === "agt_maya");
    assert.equal(talk.length, 1);
    assert.equal(talk[0].body.hold, false);
    assert.ok(talk[0].body.v > warm[0].body.v);
  } finally {
    relay.state.controlDelayMs = 0;
    telnyx.state.streamingDelayMs = 30;
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("outgoing early streaming.started before call.answered does not bridge; call.answered bridges", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.earlystream", "agt_maya");
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya-earlystream", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);
    const destination = "+14158675394";
    res = await callsPOST(
      apiReq("/api/calls", {
        method: "POST",
        token: maya.token,
        body: { action: "outbound", destination },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    const engine = getEngine();
    const outbound = engine.snapshot().calls.find((item) => item.destination_number === destination);
    assert.ok(outbound);
    const warm = relayControlsFor(outbound.id);
    assert.equal(warm.length, 1);

    // Telnyx reports the dial-carried stream before the customer answers.
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-earlystream-started",
          event_type: "streaming.started",
          payload: { call_control_id: "cc-out-1" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    let current = engine.callById(outbound.id);
    assert.equal(current.state, "customer_dialing");
    assert.equal(current.stream_state, "started");
    assert.equal(current.connected_at, null);

    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-earlystream-answered",
          event_type: "call.answered",
          payload: {
            call_control_id: "cc-out-1",
            direction: "outgoing",
            client_state: encodeClientState({ role: "customer", sessionId: outbound.id }),
          },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    current = engine.callById(outbound.id);
    assert.equal(current.state, "bridged");
    assert.ok(current.connected_at);
    assert.equal(telnyxActions("streaming_start").length, 0);
    const controls = relayControlsFor(outbound.id);
    assert.equal(controls.length, 2);
    const talk = controls.find((item) => item.body.talk?.[0] === "agt_maya");
    assert.ok(talk);
    assert.deepEqual(talk.body.talk, ["agt_maya"]);
    assert.equal(talk.body.hold, false);
    assert.ok(talk.body.v > warm[0].body.v);
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("browser hold and resume through routes: relay control bodies, failure rollback, hangup while held, next call normal", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.hold", "agt_maya");
    maya.agentId = "agt_maya";
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);
    const engine = getEngine();
    const mayaStatus = () => engine.snapshot().agents.find((a) => a.id === "agt_maya").status;

    const call = await bridgeIncomingCall(maya, "hold-1", "+14158675351");
    const latestControl = (id) =>
      relayControlsFor(id)
        .slice()
        .sort((a, b) => Number(a.body.v) - Number(b.body.v))
        .at(-1);
    const answerControl = relayControlsFor(call.id)
      .filter((item) => item.body.talk?.[0] === "agt_maya")
      .sort((a, b) => Number(a.body.v) - Number(b.body.v))
      .at(-1);
    assert.ok(answerControl);
    assert.equal(answerControl.body.talk[0], "agt_maya");
    assert.equal(answerControl.body.hold, false);
    assert.equal(telnyx.state.requests.some((item) => /conference/i.test(item.path)), false);

    // Hold: relay control with nobody in talk and hold true; call state flips.
    res = await callAction(maya.token, call.id, { action: "hold" });
    assert.equal(res.status, 200);
    await drainSenderAt();
    let live = engine.callById(call.id);
    assert.equal(live.state, "held");
    assert.equal(live.control_state.hold, "confirmed");
    assert.equal(live.hold_pending, null);
    const holdControl = latestControl(call.id);
    assert.ok(holdControl.body.v > answerControl.body.v);
    assert.deepEqual(
      { talk: holdControl.body.talk, consult: holdControl.body.consult, listen: holdControl.body.listen, hold: holdControl.body.hold, end: holdControl.body.end },
      { talk: [], consult: [], listen: [], hold: true, end: false },
    );
    assert.equal(telnyx.state.requests.some((item) => /conference/i.test(item.path)), false);

    // Resume: staff back in talk, hold false, version rises.
    res = await callAction(maya.token, call.id, { action: "unhold" });
    assert.equal(res.status, 200);
    await drainSenderAt();
    live = engine.callById(call.id);
    assert.equal(live.state, "bridged");
    assert.equal(live.control_state.hold, "confirmed");
    const unholdControl = latestControl(call.id);
    assert.ok(unholdControl.body.v > holdControl.body.v);
    assert.deepEqual(
      { talk: unholdControl.body.talk, hold: unholdControl.body.hold, end: unholdControl.body.end },
      { talk: ["agt_maya"], hold: false, end: false },
    );

    // Relay refuses Hold: the route saves and replies, then the failure is
    // applied: call stays bridged and hold is marked failed.
    const controlsBeforeFailedHold = relayControlsFor(call.id).length;
    relay.state.failAll = true;
    const holdFailBase = Date.now();
    res = await callAction(maya.token, call.id, { action: "hold" });
    assert.equal(res.status, 200);
    await drainSenderAt(holdFailBase);
    for (const offset of [250, 750, 1750, 3750, 5750]) {
      await drainSenderAt(holdFailBase + offset);
    }
    live = engine.callById(call.id);
    assert.equal(live.state, "bridged");
    assert.equal(live.control_state.hold, "failed");
    assert.equal(live.hold_pending, null);
    assert.equal(relayControlsFor(call.id).length, controlsBeforeFailedHold);
    relay.state.failAll = false;

    // Hold again works, then the caller hangs up while held.
    res = await callAction(maya.token, call.id, { action: "hold" });
    assert.equal(res.status, 200);
    await drainSenderAt();
    assert.equal(engine.callById(call.id).state, "held");
    res = await voiceWebhookPOST(
      signedVoicePost({
        data: {
          id: "evt-hold-1-hangup",
          event_type: "call.hangup",
          payload: { call_control_id: "cc-hold-1", hangup_cause: "normal_clearing" },
        },
      }),
    );
    assert.equal(res.status, 200);
    await drainSenderAt();
    live = engine.callById(call.id);
    assert.equal(live.state, "ended");
    assert.equal(latestControl(call.id).body.end, true);
    assert.equal(
      engine.snapshot().legs.filter((leg) => leg.work_item_id === call.id && leg.state !== "ended").length,
      0,
    );
    res = await callAction(maya.token, call.id, {
      action: "dispose",
      disposition: "Resolved",
      notes: "Caller hung up on hold",
    });
    assert.equal(res.status, 200);
    assert.equal(mayaStatus(), "Available");

    // Staff hangs up while held, then disposes.
    const second = await bridgeIncomingCall(maya, "hold-2", "+14158675352");
    res = await callAction(maya.token, second.id, { action: "hold" });
    assert.equal(res.status, 200);
    await drainSenderAt();
    assert.equal(engine.callById(second.id).state, "held");
    res = await callAction(maya.token, second.id, { action: "hangup" });
    assert.equal(res.status, 200);
    await drainSenderAt();
    live = engine.callById(second.id);
    assert.equal(live.state, "ended");
    assert.equal(latestControl(second.id).body.end, true);
    assert.ok(
      telnyxActions("hangup").some((item) => item.path === "/v2/calls/cc-hold-2/actions/hangup"),
    );
    res = await callAction(maya.token, second.id, {
      action: "dispose",
      disposition: "Resolved",
      notes: "Staff hung up on hold",
    });
    assert.equal(res.status, 200);
    assert.equal(mayaStatus(), "Available");

    // The next call starts normal: staff in talk, not held.
    const third = await bridgeIncomingCall(maya, "hold-3", "+14158675353");
    const thirdControl = latestControl(third.id);
    assert.deepEqual(
      { talk: thirdControl.body.talk, hold: thirdControl.body.hold, end: thirdControl.body.end },
      { talk: ["agt_maya"], hold: false, end: false },
    );
    res = await callAction(maya.token, third.id, { action: "hangup" });
    assert.equal(res.status, 200);
    await drainSenderAt();
    res = await callAction(maya.token, third.id, {
      action: "dispose",
      disposition: "Resolved",
      notes: "Done",
    });
    assert.equal(res.status, 200);
    assert.equal(mayaStatus(), "Available");
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("browser keypad through routes: send_dtmf in order on the customer leg, last_dtmf, inactive call rejected", async () => {
  const saved = await setupLive();
  try {
    const maya = await makeAgent("sp.maya.keys", "agt_maya");
    maya.agentId = "agt_maya";
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);
    const engine = getEngine();
    const call = await bridgeIncomingCall(maya, "keys-1", "+14158675361");

    for (const digit of ["4", "8", "2"]) {
      res = await callAction(maya.token, call.id, { action: "dtmf", digits: digit });
      assert.equal(res.status, 200);
      await drainSenderAt();
    }
    let sent = telnyxActions("send_dtmf");
    assert.equal(sent.length, 3);
    assert.deepEqual(
      sent.map((item) => item.body.digits),
      ["4", "8", "2"],
    );
    assert.equal(sent.every((item) => item.path === "/v2/calls/cc-keys-1/actions/send_dtmf"), true);
    let live = engine.callById(call.id);
    assert.equal(live.last_dtmf, "2");
    assert.equal(live.control_state.dtmf, "confirmed");

    // Batched digits from fast typing arrive in one ordered send_dtmf.
    res = await callAction(maya.token, call.id, { action: "dtmf", digits: "90#" });
    assert.equal(res.status, 200);
    await drainSenderAt();
    sent = telnyxActions("send_dtmf");
    assert.equal(sent.length, 4);
    assert.equal(sent.at(-1).body.digits, "90#");
    assert.equal(engine.callById(call.id).last_dtmf, "90#");
    assert.equal(telnyx.state.requests.some((item) => /conference/i.test(item.path)), false);

    res = await callAction(maya.token, call.id, { action: "dtmf", digits: "" });
    assert.equal(res.status, 400);

    res = await callAction(maya.token, call.id, { action: "hangup" });
    assert.equal(res.status, 200);
    await drainSenderAt();
    res = await callAction(maya.token, call.id, { action: "dtmf", digits: "1" });
    assert.equal(res.status, 409);
    const sentAfter = telnyxActions("send_dtmf").length;
    assert.equal(sentAfter, 4);
  } finally {
    restoreEnv(saved);
    await resetRuntimeForTests();
  }
});

test("token route: renew and listenOnly flags, role check through call:listen, ownership skipped for listeners", async () => {
  // Legacy promise: shared-password operator listener checks exist only with sign-in off.
  const prevPersonLogin = process.env.CC_PERSON_LOGIN;
  process.env.CC_PERSON_LOGIN = "0";
  const prevSupervision = process.env.CC_SUPERVISION;
  process.env.CC_SUPERVISION = "1";
  const saved = await setupLive();
  try {
    const operator = `${OPERATOR_COOKIE}=${encodeURIComponent(createSessionToken(process.env.CC_OPERATOR_PASSWORD))}`;
    const maya = await makeAgent("sp.maya.tokenflags", "agt_maya");
    maya.agentId = "agt_maya";
    const luis = await makeAgent("sp.luis.tokenflags", "agt_luis");
    luis.agentId = "agt_luis";
    const sup = await makeAgent("sp.sup.tokenflags", "agt_sup", "supervisor");
    let res = await presencePOST(
      apiReq("/api/softphone/presence", {
        method: "POST",
        token: maya.token,
        body: { tab: "tab-maya", ready: true, mic: "granted" },
      }),
    );
    assert.equal(res.status, 200);
    const call = await bridgeIncomingCall(maya, "tokflags", "+14158675361");

    // Unknown call is refused before minting, even for a listener.
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: sup.token,
        body: { callId: "call-missing", tab: "sup-tab", agentId: "agt_sup", listenOnly: true },
      }),
    );
    assert.equal(res.status, 404);

    // Normal owner token is unchanged: no flags in the payload, no listenOnly in the reply.
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: maya.token,
        body: { callId: call.id, tab: "tab-maya" },
      }),
    );
    assert.equal(res.status, 200);
    let body = await res.json();
    assert.equal("listenOnly" in body, false);
    let verified = verifyBrowserToken(body.token, { secret: RELAY_SECRET, room: call.id });
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.user, "agt_maya");
    assert.equal("renew" in verified.payload, false);
    assert.equal("listenOnly" in verified.payload, false);

    // Owner renewal gets renew:true and still refuses someone else on the call.
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: maya.token,
        body: { callId: call.id, tab: "tab-maya", renew: true },
      }),
    );
    assert.equal(res.status, 200);
    body = await res.json();
    verified = verifyBrowserToken(body.token, { secret: RELAY_SECRET, room: call.id });
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.renew, true);
    assert.equal("listenOnly" in verified.payload, false);
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: luis.token,
        body: { callId: call.id, tab: "tab-luis", renew: true },
      }),
    );
    assert.equal(res.status, 403);

    // An agent role cannot listen: the call:listen permission refuses it.
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: luis.token,
        body: { callId: call.id, tab: "tab-luis", listenOnly: true },
      }),
    );
    assert.equal(res.status, 403);

    // A supervisor cannot listen without a call.supervision session entry.
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: sup.token,
        body: { callId: call.id, tab: "sup-tab", agentId: "agt_sup", listenOnly: true },
      }),
    );
    assert.equal(res.status, 403);

    const currentCall = (await getCallWithLegs(call.id))?.call ?? call;
    await seedCenterRecords({
      [`call:${call.id}`]: {
        ...currentCall,
        supervision: [
          {
            id: "sv_sup_test",
            supervisor_id: "agt_sup",
            name: "Supervisor",
            mode: "listen",
            target_id: null,
            state: "active",
            started_at: new Date().toISOString(),
            socket: 11,
            joined_at: null,
          },
        ],
      },
    });

    // A supervisor with a listening entry gets a listenOnly ticket on that call.
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: sup.token,
        body: { callId: call.id, tab: "sup-tab", agentId: "agt_sup", listenOnly: true },
      }),
    );
    assert.equal(res.status, 200, await res.clone().text());
    body = await res.json();
    assert.equal(body.listenOnly, true);
    assert.equal(body.room, call.id);
    verified = verifyBrowserToken(body.token, { secret: RELAY_SECRET, room: call.id });
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.user, "agt_sup");
    assert.equal(verified.payload.listenOnly, true);
    assert.equal("renew" in verified.payload, false);

    // Listener renewal sends both flags; both are carried in the token and reply.
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: sup.token,
        body: { callId: call.id, tab: "sup-tab", agentId: "agt_sup", listenOnly: true, renew: true },
      }),
    );
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.listenOnly, true);
    verified = verifyBrowserToken(body.token, { secret: RELAY_SECRET, room: call.id });
    assert.equal(verified.ok, true);
    assert.equal(verified.payload.renew, true);
    assert.equal(verified.payload.listenOnly, true);

    // Operator listener still needs an agent id.
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: operator,
        body: { callId: call.id, tab: "op-tab", listenOnly: true },
      }),
    );
    assert.equal(res.status, 400);
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: operator,
        body: { callId: call.id, tab: "op-tab", agentId: "agt_sup", listenOnly: true },
      }),
    );
    assert.equal(res.status, 200);
    body = await res.json();
    assert.equal(body.listenOnly, true);
    verified = verifyBrowserToken(body.token, { secret: RELAY_SECRET, room: call.id });
    assert.equal(verified.payload.user, "agt_sup");
    assert.equal(verified.payload.listenOnly, true);

    // Ended calls are closed to normal and listener tokens alike.
    res = await callAction(maya.token, call.id, { action: "hangup" });
    assert.equal(res.status, 200);
    res = await tokenPOST(
      apiReq("/api/softphone/token", {
        method: "POST",
        token: sup.token,
        body: { callId: call.id, tab: "sup-tab", agentId: "agt_sup", listenOnly: true },
      }),
    );
    assert.equal(res.status, 409);
    body = await res.json();
    assert.equal(body.code, "CALL_ENDED");
  } finally {
    restoreEnv(saved);
    if (prevPersonLogin === undefined) delete process.env.CC_PERSON_LOGIN;
    else process.env.CC_PERSON_LOGIN = prevPersonLogin;
    if (prevSupervision === undefined) delete process.env.CC_SUPERVISION;
    else process.env.CC_SUPERVISION = prevSupervision;
    await resetRuntimeForTests();
  }
});
