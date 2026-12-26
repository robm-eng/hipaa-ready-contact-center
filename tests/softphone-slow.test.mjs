import test, { before, after } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { signedInUser } from "./helpers/person.mjs";
import {
  resetRuntimeForTests,
  ensureRuntime,
  getEngine,
  drainSenderAt,
  flushSoftphonePresenceForTests,
  processQueueTick,
} from "./helpers/center-harness.mjs";
import { verifyRelayRequestSignature, signRelayRequest } from "../lib/softphone.mjs";
import { POST as presencePOST } from "../app/api/softphone/presence/route.js";
import { POST as relayEventsPOST } from "../app/api/softphone/relay-events/route.js";
import { GET as stateGET } from "../app/api/state/route.js";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";
import { POST as callsPOST } from "../app/api/calls/route.js";
import { POST as voiceWebhookPOST } from "../app/api/telnyx/voice/webhook/route.js";

const RELAY_SECRET = "test-relay-secret-for-slow-tests-only";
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
  "TELNYX_RUNTIME_BINDINGS",
  "EC_SQLDB_ROUTER_URL",
];

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 4000, label = "condition") {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error(`waitFor timed out: ${label}`);
    await sleep(20);
  }
}

// Edge SQLDB emulator: one serialized lane (every RPC runs one at a time) with
// a settable per-trip delay. Used at 0 ms for setup, then 4 s per trip.
async function startFakeEdge() {
  const db = new DatabaseSync(":memory:");
  let delayMs = 0;
  const rpcLog = [];
  let laneTail = Promise.resolve();
  const enqueueLane = (fn) => {
    const run = laneTail.then(fn, fn);
    laneTail = run.catch(() => {});
    return run;
  };
  const server = createServer(async (req, res) => {
    const receivedAt = performance.now();
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    let body = null;
    try {
      body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
    } catch {
      body = null;
    }
    const rpc = body?.json?.[0];
    const send = (result) => {
      try {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ json: [result] }));
      } catch {
        // client aborted (teardown)
      }
    };
    await enqueueLane(async () => {
      const startedAt = performance.now();
      const entry = {
        kind: rpc?.kind ?? "unknown",
        sql: String(rpc?.sql ?? ""),
        params: rpc?.params ?? null,
        statements: rpc?.kind === "batch" ? (rpc.statements ?? []).map((s) => s.sql) : [],
        receivedAt,
        startedAt,
        finishedAt: 0,
      };
      rpcLog.push(entry);
      try {
        if (delayMs > 0) await sleep(delayMs);
        if (!rpc) throw new Error("missing rpc");
        if (rpc.kind === "query") {
          const statement = db.prepare(rpc.sql);
          const results = statement.all(...(rpc.params ?? []));
          send({ results, meta: { changes: 0 } });
        } else if (rpc.kind === "exec") {
          db.exec(rpc.sql);
          send({ count: 1, duration: 0 });
        } else if (rpc.kind === "batch") {
          const statements = rpc.statements ?? [];
          db.exec("begin immediate");
          try {
            const batch = statements.map((s) => {
              const statement = db.prepare(s.sql);
              const before = Number(db.prepare("select total_changes() as c").get().c);
              let results = [];
              if (statement.columns().length > 0) results = statement.all(...(s.params ?? []));
              else statement.run(...(s.params ?? []));
              const after = Number(db.prepare("select total_changes() as c").get().c);
              return { results, meta: { changes: after - before } };
            });
            db.exec("commit");
            send({ batch });
          } catch (error) {
            try {
              db.exec("rollback");
            } catch {
              // ignore rollback failure
            }
            throw error;
          }
        } else {
          throw new Error(`unknown rpc kind: ${rpc.kind}`);
        }
      } catch (error) {
        send({ error: String(error?.message ?? error).slice(0, 200) });
      } finally {
        entry.finishedAt = performance.now();
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  return {
    rpcLog,
    url: `http://127.0.0.1:${port}`,
    setDelayMs(ms) {
      delayMs = ms;
    },
    clearLog() {
      rpcLog.length = 0;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
      db.close();
    },
  };
}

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
  const state = { controls: [], statsRequests: [], statsMode: "true" };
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
          res.writeHead(401, { "content-type": "application/json" }).end('{"error":"bad_signature"}');
          return;
        }
        state.controls.push({
          room: decodeURIComponent(controlMatch[1]),
          body: JSON.parse(rawBody),
        });
        res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true}');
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
          res.writeHead(401).end();
          return;
        }
        const room = decodeURIComponent(statsMatch[1]);
        state.statsRequests.push(room);
        const reply = () => {
          try {
            if (state.statsMode === "timeout") {
              res.writeHead(200, { "content-type": "application/json" }).end('{"telnyxConnected":true}');
            } else {
              res.writeHead(200, { "content-type": "application/json" })
                .end(JSON.stringify({ telnyxConnected: state.statsMode === "true" }));
            }
          } catch {
            // client already timed out
          }
        };
        if (state.statsMode === "timeout") {
          const timer = setTimeout(reply, 2300);
          timer.unref?.();
        } else {
          reply();
        }
        return;
      }
      if (req.method === "GET" && req.url === "/health") {
        res.writeHead(200, { "content-type": "application/json" }).end('{"ok":true,"version":"test"}');
        return;
      }
      res.writeHead(404).end();
    });
  });
  fake.state = state;
  return fake;
}

async function startFakeTelnyx() {
  const state = { requests: [], streamingDelayMs: 20 };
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
      state.requests.push({ method: req.method, path: req.url, body });
      const send = (status, data) => {
        res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
      };
      if (req.method === "GET" && req.url.startsWith("/v2/phone_numbers")) {
        return send(200, { data: [], meta: { total_pages: 1, total_results: 0 } });
      }
      if (req.method === "GET" && /\/v2\/connections\/[^/]+\/active_calls/.test(req.url)) {
        return send(200, { data: [] });
      }
      const action = /^\/v2\/calls\/([^/]+)\/actions\/([a-z_]+)$/.exec(req.url);
      if (req.method === "POST" && action) {
        if (action[2] === "streaming_start") {
          return setTimeout(() => send(200, { data: { stream_id: "stream-fake" } }), state.streamingDelayMs);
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

let relay;
let telnyx;
let keyPair;
let publicKeyBase64;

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

function apiReq(path, { method = "GET", cookie, body } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    "content-type": "application/json",
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  if (cookie) headers.cookie = cookie;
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

function relayEventReq(body) {
  const rawBody = JSON.stringify(body);
  const ts = Math.floor(Date.now() / 1000);
  const signed = signRelayRequest({ secret: RELAY_SECRET, timestamp: ts, rawBody });
  return new Request("http://127.0.0.1:3100/api/softphone/relay-events", {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
      "x-cc-ts": signed["x-cc-ts"],
      "x-cc-sig": signed["x-cc-sig"],
    },
    body: rawBody,
  });
}

async function withEnvironment(run) {
  const fakeEdge = await startFakeEdge();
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
  process.env.CC_OPERATOR_PASSWORD = "slow-test-operator-password";
  process.env.TELNYX_RUNTIME_BINDINGS = JSON.stringify([
    {
      type: "sqldb",
      binding: "DB",
      namespace_id: `slow-${Date.now()}-${Math.random().toString(16).slice(2)}`,
      actor_type: "telnyx_sqldb",
    },
  ]);
  process.env.EC_SQLDB_ROUTER_URL = fakeEdge.url;
  relay.state.controls = [];
  relay.state.statsRequests = [];
  relay.state.statsMode = "true";
  telnyx.state.requests = [];
  try {
    await resetRuntimeForTests();
    await ensureRuntime();
    const cookies = new Map();
    const operatorFor = async (agentId) => {
      if (!cookies.has(agentId)) {
        const signed = await signedInUser({
          username: `slow.${agentId}`,
          role: "admin",
          staffId: agentId,
        });
        cookies.set(agentId, signed.cookie);
      }
      return cookies.get(agentId);
    };
    await run(fakeEdge, operatorFor);
  } finally {
    fakeEdge.setDelayMs(0);
    await resetRuntimeForTests().catch(() => {});
    restoreEnv(saved);
    await resetRuntimeForTests().catch(() => {});
    await fakeEdge.close();
  }
}

async function setReady(operator, agentId, tab, ready = true) {
  const res = await presencePOST(
    apiReq("/api/softphone/presence", {
      method: "POST",
      cookie: await operator(agentId),
      body: { tab, ready, mic: "granted", agentId },
    }),
  );
  assert.equal(res.status, 200);
  return res.json();
}

function voiceEvent(id, event_type, payload) {
  return voiceWebhookPOST(signedVoicePost({ data: { id, event_type, payload } }));
}

function relayControlsFor(room) {
  return relay.state.controls.filter((item) => item.room === room);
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

test("slow database: incoming call rings, Answer saves before replying, relay connect bridges within 3 s and the call is never taken away", async () => {
  await withEnvironment(async (fakeEdge, operator) => {
    const agents = ["agt_maya", "agt_luis", "agt_priya"];
    for (const agentId of agents) {
      assert.deepEqual(await setReady(operator, agentId, `tab-${agentId}`), { active: true });
    }
    await flushSoftphonePresenceForTests();
    fakeEdge.clearLog();
    fakeEdge.setDelayMs(1000);

    // Caller enters the menu and presses 1.
    let res = await voiceEvent("slow-init-1", "call.initiated", {
      call_control_id: "cc-slow-1",
      direction: "incoming",
      from: "+14158675341",
      to: "+12025550111",
    });
    assert.equal(res.status, 200);
    res = await voiceEvent("slow-answered-1", "call.answered", {
      call_control_id: "cc-slow-1",
    });
    assert.equal(res.status, 200);
    res = await voiceEvent("slow-gather-1", "call.gather.ended", {
      call_control_id: "cc-slow-1",
      digits: "1",
      status: "valid",
    });
    assert.equal(res.status, 200);
    const engine = getEngine();
    const call = engine.findCallByControlId("cc-slow-1");
    assert.ok(call);
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.staff_audio, "browser");
    assert.ok(agents.includes(call.offered_agent_id));
    const offeredAgent = call.offered_agent_id;

    // Answer saves its Center turn before replying on the slow database.
    res = await callsPOST(
      apiReq("/api/calls", {
        method: "POST",
        cookie: await operator(offeredAgent),
        body: { action: "answer", callId: call.id, agentId: offeredAgent },
      }),
    );
    const answerAt = performance.now();
    assert.equal(res.status, 200);
    const answerSave = fakeEdge.rpcLog.find(
      (entry) =>
        entry.kind === "batch" &&
        entry.finishedAt > 0 &&
        entry.statements.some((statement) => /insert\s+into\s+center_records/i.test(statement)) &&
        entry.statements.some((statement) => /update\s+center_version/i.test(statement)),
    );
    assert.ok(answerSave, "Answer saved a Center batch");
    assert.ok(answerSave.finishedAt <= answerAt, "Answer state save finished before the reply");
    let live = engine.callById(call.id);
    assert.equal(live.state, "agent_answered");
    assert.equal(live.stream_state, "starting");

    // Streaming_start accepted by Telnyx: the 20 s limit starts from acceptance.
    await waitFor(() => {
      const current = engine.callById(call.id);
      return current.stream_started_at ? current : null;
    }, 8000, "stream acceptance");
    live = engine.callById(call.id);
    assert.equal(Date.parse(live.stream_expires_at) - Date.parse(live.stream_started_at), 20000);

    // Relay reports Telnyx connected: saved, bridged, within 3 s.
    const relayStart = Date.now();
    res = await relayEventsPOST(
      relayEventReq({ id: "slow-relay-1", room: call.id, event: "telnyx_connected", at: relayStart }),
    );
    assert.equal(res.status, 200);
    const relayBody = await res.json();
    assert.equal(relayBody.ok, true);
    const bridgedMs = Date.now() - relayStart;
    live = engine.callById(call.id);
    assert.equal(live.state, "bridged");
    assert.ok(live.connected_at);
    assert.ok(bridgedMs < 3000, `bridged in ${bridgedMs} ms after relay event`);

    // Advancing past the 20 s stream limit never takes the connected call away.
    await drainSenderAt();
    const tick = await processQueueTick(Date.now() + 25000, {
      retryCleanup: false,
    });
    assert.equal((tick.expired ?? []).length, 0);
    live = engine.callById(call.id);
    assert.equal(live.state, "bridged");
    assert.equal(engine.snapshot().agents.find((a) => a.id === offeredAgent).status, "Busy");
    assert.equal(engine.callById(call.id).state, "bridged");
    assert.equal(relayControlsFor(call.id).some((item) => item.body.end === true), false);
  });
});

test("slow database: idle tabs write only on a presence heartbeat; polls and no-op ticks make no database trips", async () => {
  await withEnvironment(async (fakeEdge, operator) => {
    await setReady(operator, "agt_maya", "tab-maya");
    await flushSoftphonePresenceForTests();
    // Startup kicks off one background webhook-event cleanup; let it finish
    // before counting so a busy machine cannot move it into the idle window.
    // Match the startup prune SELECT (finished, not the reset DELETE that
    // shares the table name) so the kickoff cannot land after clearLog.
    await waitFor(
      () =>
        fakeEdge.rpcLog.some(
          (entry) =>
            entry.kind === "query" &&
            entry.finishedAt > 0 &&
            /^\s*select\b/i.test(entry.sql) &&
            /webhook_events/i.test(entry.sql),
        ),
      4000,
      "startup webhook cleanup query",
    );

    // Warm the state poll caches once, then count a simulated idle minute.
    let res = await stateGET(apiReq("/api/state", { cookie: await operator("agt_maya") }));
    assert.equal(res.status, 200);
    fakeEdge.clearLog();

    for (let i = 0; i < 6; i += 1) {
      res = await stateGET(apiReq("/api/state", { cookie: await operator("agt_maya") }));
      assert.equal(res.status, 200);
    }
    for (let i = 0; i < 3; i += 1) {
      assert.deepEqual(await setReady(operator, "agt_maya", "tab-maya"), { active: true });
      // Each heartbeat must land in a new millisecond, or two identical
      // presence records would be one no-op saved turn.
      await sleep(2);
    }
    // Mirror the 2 s ticker for one minute.
    for (let tick = 0; tick < 30; tick += 1) {
      await processQueueTick(Date.now(), { retryCleanup: false });
    }
    const trips = fakeEdge.rpcLog.filter((entry) => entry.kind === "batch");
    const queries = fakeEdge.rpcLog.filter((entry) => entry.kind === "query");
    assert.equal(trips.length, 3, "one batch save per presence heartbeat");
    const strayQueries = queries.filter((entry) => !/test_runs/i.test(entry.sql));
    assert.equal(
      strayQueries.length,
      0,
      `the only queries are background test-run cleanup, none from polls or ticks; got: ${strayQueries
        .map((entry) => entry.sql.replace(/\s+/g, " ").slice(0, 160))
        .join(" | ")}`,
    );
    assert.equal(
      trips.every((entry) =>
        entry.statements.some((statement) => /center_records/i.test(statement)),
      ),
      true,
    );
  });
});
