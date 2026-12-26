// Full in-process journey world: fake Telnyx, the real Center app on a
// MemoryStore, the real RelayCore behind a signed loopback control server,
// v4 browser clients on bridge sockets, and relay events through the signed
// route. Fake sockets live here so tests can share one copy.
import assert from "node:assert/strict";
import crypto from "node:crypto";
import http from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

export function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

export function jsonRes(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

export class FakeWs {
  constructor() {
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.sent = [];
    this.closed = null;
    this.handlers = {};
  }
  on(e, fn) {
    (this.handlers[e] ||= []).push(fn);
    return this;
  }
  emit(e, ...a) {
    for (const fn of this.handlers[e] || []) fn(...a);
  }
  send(d, o) {
    if (this.readyState !== 1) throw new Error("send on closed");
    this.sent.push({
      data: Buffer.isBuffer(d) ? Buffer.from(d) : d,
      binary: Boolean(o && o.binary),
    });
  }
  close(code, reason) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closed = { code, reason };
    this.emit("close", code, reason);
  }
  remoteClose(code = 1006) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit("close", code);
  }
  recv(d, bin = false) {
    this.emit("message", d, bin);
  }
  recvJson(o) {
    this.recv(typeof o === "string" ? o : JSON.stringify(o), false);
  }
  textSent() {
    return this.sent
      .filter((s) => !s.binary)
      .map((s) => {
        try {
          return JSON.parse(String(s.data));
        } catch {
          return String(s.data);
        }
      });
  }
  mediaSent() {
    return this.textSent()
      .filter((m) => m && m.event === "media")
      .map((m) => Buffer.from(m.media.payload, "base64"));
  }
  clearSent() {
    this.sent.length = 0;
  }
}

export class RelaySideWs {
  constructor(bridge) {
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.handlers = {};
    this.closed = null;
    this.bridge = bridge;
  }
  on(e, fn) {
    (this.handlers[e] ||= []).push(fn);
    return this;
  }
  emit(e, ...a) {
    for (const fn of this.handlers[e] || []) fn(...a);
  }
  send(d, o) {
    if (this.readyState !== 1) throw new Error("send on closed");
    this.bridge.relaySendToClient(d, Boolean(o && o.binary));
  }
  close(code, reason) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closed = { code, reason };
    this.emit("close", code, reason);
    this.bridge.relayCloseClient(code, reason);
  }
  remoteClose(code = 1006) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit("close", code);
  }
  recv(d, bin = false) {
    this.emit("message", d, bin);
  }
}

export class BridgeClientSocket {
  constructor(world, url, token) {
    this.world = world;
    this.url = url;
    this.token = token;
    let payload = null;
    try {
      payload = JSON.parse(
        Buffer.from(token.split(".")[0], "base64url").toString("utf8"),
      );
    } catch {}
    this.user = payload?.user || "";
    this.room = payload?.room || world.roomId;
    this.readyState = 0;
    this.protocol = "ccv1";
    this.binaryType = "arraybuffer";
    this.bufferedAmount = 0;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.relayWs = null;
    this.opened = false;
    this.queue = [];
    this.closeInfo = null;
    this.sentToRelay = [];
    world.sockets.push(this);
  }

  send(data) {
    if (this.readyState !== 1) throw new Error("send on closed");
    const isBinary = typeof data !== "string";
    let payload;
    if (isBinary) {
      if (data instanceof Uint8Array) payload = Buffer.from(data);
      else if (data instanceof ArrayBuffer) payload = Buffer.from(new Uint8Array(data));
      else payload = Buffer.from(data);
    } else {
      payload = String(data);
    }
    this.sentToRelay.push(
      isBinary ? { binary: true, payload } : { binary: false, text: payload },
    );
    const relayWs = this.relayWs;
    queueMicrotask(() => {
      if (relayWs && relayWs.readyState === 1) relayWs.recv(payload, isBinary);
    });
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    const relayWs = this.relayWs;
    const wasOpen = this.readyState === 1;
    this.readyState = 3;
    this.closeInfo = { code, reason };
    if (wasOpen && relayWs && relayWs.readyState === 1) {
      queueMicrotask(() => {
        if (relayWs.readyState === 1) relayWs.remoteClose(code);
      });
    }
    this.onclose?.({ code, reason });
  }

  accept() {
    if (this.readyState !== 0) return;
    const check = this.world.core.checkBrowser({
      roomId: this.room,
      token: this.token,
    });
    assert.equal(check.ok, true, "browser token accepted: " + JSON.stringify(check));
    this.readyState = 1;
    this.protocol = "ccv1";
    const relayWs = new RelaySideWs(this);
    this.relayWs = relayWs;
    this.world.relaySockets.push(relayWs);
    this.world.core.attachBrowser(this.room, relayWs, check.payload);
    this.opened = true;
    this.onopen?.();
    const queued = this.queue.splice(0);
    for (const item of queued) this._deliver(item.data, item.binary);
  }

  relaySendToClient(d, binary) {
    if (binary) {
      const buf = Buffer.isBuffer(d) ? d : Buffer.from(d);
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
      this._queueOrDeliver(ab, true);
      return;
    }
    this._queueOrDeliver(String(d), false);
  }

  relayCloseClient(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closeInfo = { code, reason };
    this.onclose?.({ code, reason });
  }

  _queueOrDeliver(data, binary) {
    if (!this.opened) {
      this.queue.push({ data, binary });
      return;
    }
    this._deliver(data, binary);
  }

  _deliver(data, binary) {
    if (this.readyState === 3) return;
    this.onmessage?.({ data });
  }
}

export function makeEngine() {
  return {
    active: false,
    muted: false,
    sending: false,
    playing: false,
    destroyed: false,
    activateCalls: [],
    activatePlaybackCalls: 0,
    playToneCalls: 0,
    dropUnsentCalls: 0,
    startSendingCalls: 0,
    startPlaybackCalls: 0,
    incoming: [],
    devices: { microphones: [], speakers: [] },
    micDeviceId: "",
    bufferMs: 0,
    stats: { lost: 0 },
    level: 0,
    async activate() {
      this.activateCalls.push(true);
      this.active = true;
      return { ok: true, mic: "granted", message: "" };
    },
    async activatePlayback() {
      this.activatePlaybackCalls += 1;
      this.playing = true;
      return { ok: true, mic: "prompt", message: "" };
    },
    playTone() {
      this.playToneCalls += 1;
      return true;
    },
    dropUnsent() {
      this.dropUnsentCalls += 1;
    },
    setMuted(on) {
      this.muted = Boolean(on);
      return this.muted;
    },
    startSending() {
      this.startSendingCalls += 1;
      this.sending = true;
    },
    stopSending() {
      this.sending = false;
    },
    startPlayback() {
      this.startPlaybackCalls += 1;
      this.playing = true;
    },
    stopPlayback() {
      this.playing = false;
    },
    handleIncoming(frame) {
      this.incoming.push(frame);
      return true;
    },
    async chooseMic() {
      return { ok: true, mic: "granted", message: "" };
    },
    async chooseSpeaker() {
      return { ok: true, message: "" };
    },
    async refreshDevices() {
      return this.devices;
    },
    destroy() {
      this.destroyed = true;
    },
  };
}

async function flushAsync(rounds = 40) {
  for (let i = 0; i < rounds; i++) {
    await Promise.resolve();
    if (i % 8 === 7) await new Promise((r) => setTimeout(r, 0));
  }
}

function listen(handler) {
  return new Promise((resolve, reject) => {
    const server = http.createServer(handler);
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, port: server.address().port });
    });
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

const ENV_KEYS = [
  "CC_LOCAL_DB_PATH",
  "CC_OPERATOR_PASSWORD",
  "CC_PERSON_LOGIN",
  "CC_SESSION_SECRET",
  "CENTER_URL",
  "CENTER_SECRET",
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
];

const CALLER_NUMBER = "+14155550181";
const SERVICE_NUMBER = "+12028675300";

export async function openWorld({ mode = "process", recording = false } = {}) {
  if (mode !== "process" && mode !== "remote") {
    throw new TypeError(`openWorld mode must be process or remote (got ${mode})`);
  }
  const saved = {};
  for (const key of ENV_KEYS) {
    saved[key] = process.env[key];
    delete process.env[key];
  }
  process.env.CC_LOCAL_DB_PATH = ":memory:";
  const secret = crypto.randomBytes(32).toString("hex");
  const pendingFetch = new Set();
  const relayEvents = [];

  const { RelayCore } = await import("../../relay/src/core.mjs");
  const { createFakeTelnyxServer } = await import("../../tools/fake-telnyx/server.mjs");
  const { MemoryStore } = await import("../../lib/center/store.mjs");
  const { seedCallRecords } = await import("../../lib/center/calls.mjs");
  const { openApp, closeApp } = await import("../../lib/center/app.mjs");
  const { executeSavedCommand } = await import("../../lib/center/execute.mjs");
  const { createTelnyxClient } = await import("../../lib/telnyx-client.mjs");
  const { mapWebhook } = await import("../../lib/center/webhooks.mjs");
  const { unsentCommands } = await import("../../lib/center/outbox.mjs");
  const { POST: relayEventsPOST } = await import(
    "../../app/api/softphone/relay-events/route.js"
  );
  const { POST: tokenPOST } = await import("../../app/api/softphone/token/route.js");
  const { POST: presencePOST } = await import(
    "../../app/api/softphone/presence/route.js"
  );
  const { POST: callsPOST } = await import("../../app/api/calls/route.js");
  const { POST: callPOST } = await import("../../app/api/calls/[id]/route.js");
  const { SoftphoneClient } = await import("../../lib/softphone-client/v4.mjs");
  const { sql } = await import("../../lib/db.mjs");
  const { signedInUser } = await import("./person.mjs");

  for (const table of ["auth_sessions", "login_attempts", "users"]) {
    await sql(`delete from ${table}`).catch(() => {});
  }

  const fake = await createFakeTelnyxServer();
  const coreRef = { current: null };

  const fetchImpl = (url, init) => {
    const body = typeof init?.body === "string" ? init.body : String(init?.body ?? "");
    if (String(url).endsWith("/api/softphone/relay-events")) {
      const run = (async () => {
        const req = new Request("http://127.0.0.1:3100/api/softphone/relay-events", {
          method: "POST",
          headers: {
            host: "127.0.0.1:3100",
            ...(init?.headers ?? {}),
          },
          body,
        });
        const res = await relayEventsPOST(req);
        let data = null;
        try {
          data = await res.clone().json();
        } catch {}
        relayEvents.push({ status: res.status, body: data });
        return res;
      })();
      pendingFetch.add(run);
      run.finally(() => pendingFetch.delete(run)).catch(() => {});
      return run;
    }
    return Promise.reject(new Error("Unexpected relay fetch " + url));
  };

  const core = new RelayCore({
    secret,
    appUrl: "http://127.0.0.1:3100",
    log: () => {},
    fetchImpl,
    gateRetryMs: 50,
    loadClip: () => null,
  });
  coreRef.current = core;

  let world = null;
  const control = await listen(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const match = /^\/v1\/rooms\/([^/]+)\/control$/.exec(url.pathname);
    if (req.method === "POST" && match) {
      const room = decodeURIComponent(match[1]);
      const rawBody = await readBody(req);
      const check = core.checkControl({ rawBody, headers: req.headers });
      if (!check.ok) {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: check.reason }));
        return;
      }
      let body = {};
      try {
        body = JSON.parse(rawBody || "{}");
      } catch {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: false, error: "invalid_json" }));
        return;
      }
      const out = core.applyControl(room, body);
      res.writeHead(out.status ?? 200, { "content-type": "application/json" });
      res.end(JSON.stringify(out.body ?? { ok: true }));
      return;
    }
    const stats = /^\/v1\/rooms\/([^/]+)\/stats$/.exec(url.pathname);
    if (req.method === "GET" && stats) {
      const roomId = decodeURIComponent(stats[1]);
      const room = core.rooms.get(roomId);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify(room ? core.roomStats(room) : { ok: true, telnyxConnected: false }));
      return;
    }
    if (url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404).end();
  });

  process.env.TELNYX_API_KEY = "test-key";
  process.env.APP_PUBLIC_URL = "https://app.example.test";
  process.env.SOFTPHONE_RELAY_URL = `http://127.0.0.1:${control.port}`;
  process.env.SOFTPHONE_RELAY_SECRET = secret;

  const settings = {
    softphone: true,
    autoRing: true,
    mode: "live",
    connectionId: "conn_fake_qa_0001",
    fromNumber: SERVICE_NUMBER,
    requireAcceptance: false,
  };
  const seedRecords = seedCallRecords({ settings });
  if (recording) {
    seedRecords["recording:settings"] = { recordCalls: true, noticeText: "", version: 1 };
  }
  const store = new MemoryStore({
    records: seedRecords,
    version: 1,
  });
  let app = null;
  let remote = null;
  let remoteDir = null;
  const telnyxClient = createTelnyxClient({
    env: { TELNYX_API_KEY: "test-key" },
    baseUrl: fake.url,
  });
  if (mode === "remote") {
    for (const table of ["call_history", "call_history_legs", "audit_log"]) {
      await sql(`delete from ${table}`).catch(() => {});
    }
    const { listenLocalCenter } = await import("../../lib/center/edge/local.mjs");
    const { SqliteHistoryStore } = await import("../../lib/history/store.mjs");
    const { createHistoryWriter } = await import("../../lib/history/writer.mjs");
    remoteDir = await mkdtemp(path.join(os.tmpdir(), "cc-world-"));
    const centerSecret = "world-center-secret";
    const historyStore = new SqliteHistoryStore();
    const historyWriter = createHistoryWriter({
      center: {
        submit: (event) => remote.centerActor.call("submit", event),
        ask: (name, args) => remote.centerActor.call("ask", name, args),
      },
      store: historyStore,
      clock: () => Date.now(),
    });
    // The hosted front delivers hold/resume controls to the relay room and
    // confirms them in the same trip; the remote local Center needs the same
    // room binding instead of its recording-only default.
    const remoteRooms = {
      idFromName(room) {
        return {
          applyControl(body) {
            const out = core.applyControl(room, body);
            return { status: out?.status ?? 200, body: out?.body ?? { ok: true } };
          },
        };
      },
    };
    remote = await listenLocalCenter({
      file: path.join(remoteDir, "center.json"),
      secret: centerSecret,
      autoAlarm: true,
      autoSender: true,
      dueHooks: [historyWriter.due],
      rooms: remoteRooms,
      execute: async (row) => {
        const deps = await remote.centerActor.call("ask", "sendDeps", {
          callId: row.callId,
        });
        return executeSavedCommand(row, {
          client: telnyxClient,
          call: deps?.call ?? null,
          legs: deps?.legs ?? [],
          settings: deps?.settings ?? {},
          liveReady: true,
          knownNumbers: fake.numbers,
        });
      },
    });
    await remote.centerActor.call("submit", {
      type: "app.bootstrap",
      internal: true,
      records: seedRecords,
    });
    process.env.CENTER_URL = remote.url;
    process.env.CENTER_SECRET = centerSecret;
    app = {
      center: {
        read: () => remote.core.read(),
        submit: (event) => remote.centerActor.call("submit", event),
      },
      sender: {
        runOnce: async (now) => {
          const at = now ?? Date.now();
          const result = await remote.senderOnce(at);
          // Call-scoped sender actors wake on the Center's own 10 ms timer.
          await new Promise((resolve) => setTimeout(resolve, 20));
          await remote.senderOnce(at);
          return result;
        },
      },
      historyStore,
      remote,
    };
  } else {
    const execute = (row) => {
      const records = app.center.read();
      const call = row.callId ? records[`call:${row.callId}`] ?? null : null;
      const legs = Object.values(records).filter(
        (value) =>
          value &&
          value.work_item_id === row.callId &&
          typeof value.leg_role === "string",
      );
      return executeSavedCommand(row, {
        client: telnyxClient,
        call,
        legs,
        settings: records.settings ?? {},
        liveReady: true,
        knownNumbers: fake.numbers,
      });
    };
    app = await openApp({
      store,
      clock: () => Date.now(),
      start: false,
      execute,
    });
  }

  const cookies = new Map();
  let userCounter = 0;
  async function cookieFor(agentId) {
    if (cookies.has(agentId)) return cookies.get(agentId);
    userCounter += 1;
    const signed = await signedInUser({
      username: `${agentId}.${userCounter}`,
      displayName: agentId,
      role: "agent",
      staffId: agentId,
    });
    cookies.set(agentId, signed.cookie);
    return signed.cookie;
  }

  let callId = null;
  let callerControlId = null;
  let toneIndex = 0;
  const clients = {};
  const sockets = [];
  const relaySockets = [];
  const { encodeUlawInt16 } = await import("../../relay/src/contract.mjs");

  function nextToneFrame() {
    const index = toneIndex++;
    const out = Buffer.alloc(160);
    for (let i = 0; i < 160; i++) {
      const t = (index * 160 + i) / 8000;
      const v = 0.2 * Math.sin(2 * Math.PI * 337 * t + index * 0.37);
      out[i] = encodeUlawInt16(Math.round(v * 32767));
    }
    return out;
  }

  async function settleFetch() {
    for (let i = 0; i < 20; i++) {
      const running = [...pendingFetch];
      if (running.length === 0) return;
      await Promise.allSettled(running);
      await flushAsync(4);
    }
  }

  async function pump() {
    for (let round = 0; round < 80; round++) {
      await settleFetch();
      const events = fake.drainWebhooks();
      for (const raw of events) {
        const mapped = mapWebhook(raw, app.center);
        // Webhook facts are internal events; sign-in on requires the tag.
        if (mapped) await app.center.submit({ ...mapped, internal: true });
      }
      await settleFetch();
      const result = await app.sender.runOnce(Date.now());
      await settleFetch();
      const now = Date.now();
      const dueUnsent = unsentCommands(app.center.read()).filter((row) => {
        if (row.nextAttemptAt != null && now < row.nextAttemptAt) return false;
        if (row.expiresAt != null && now >= row.expiresAt) return false;
        return row.phase === "due";
      });
      if (
        events.length === 0 &&
        (result?.rows ?? 0) === 0 &&
        fake.webhooks.length === 0 &&
        pendingFetch.size === 0 &&
        dueUnsent.length === 0
      ) {
        return;
      }
    }
    throw new Error("pump did not settle");
  }

  async function route(agentId, method, path, body) {
    const cookie = await cookieFor(agentId);
    const headers = {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
      cookie,
    };
    const req = new Request(`http://127.0.0.1:3100${path}`, {
      method,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (path === "/api/softphone/token") return tokenPOST(req);
    if (path === "/api/softphone/presence") return presencePOST(req);
    if (path === "/api/softphone/relay-events") return relayEventsPOST(req);
    if (path === "/api/calls") return callsPOST(req);
    const m = /^\/api\/calls\/([^/?]+)(\?.*)?$/.exec(path);
    if (m) {
      return callPOST(req, { params: Promise.resolve({ id: decodeURIComponent(m[1]) }) });
    }
    throw new Error(`Unknown route ${method} ${path}`);
  }

  async function connect(agentId, opts = {}) {
    if (clients[agentId]) return clients[agentId];
    const engine = opts.engine || makeEngine();
    const clientFetch = (url, init) =>
      route(agentId, "POST", String(url), init?.body ? JSON.parse(init.body) : {});
    const client = new SoftphoneClient({
      agentId,
      fetchImpl: clientFetch,
      engine,
      sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-" + agentId }),
      localStorage: memoryStorage(),
      createSocket: (url, protocols) => new BridgeClientSocket(world, url, protocols[1]),
      onCallEnded: opts.onCallEnded || (() => {}),
      ...(opts.connectionOptions ? { connectionOptions: opts.connectionOptions } : {}),
    });
    const entry = { client, engine, userId: agentId };
    clients[agentId] = entry;
    await client.activate();
    await flushAsync();
    await pump().catch(() => {});
    if (opts.join !== false && callId) {
      await client.connect(callId);
      await flushAsync();
      const pending = sockets.filter((s) => s.user === agentId);
      const socket = pending.at(-1);
      if (socket && socket.readyState === 0) socket.accept();
      await flushAsync();
      await pump().catch(() => {});
    }
    return entry;
  }

  async function join(agentId) {
    if (!callId) throw new Error("No call to join");
    const entry = await connect(agentId, { join: false });
    await entry.client.connect(callId);
    await flushAsync();
    const pending = sockets.filter((s) => s.user === agentId);
    const socket = pending.at(-1);
    if (socket && socket.readyState === 0) socket.accept();
    await flushAsync();
    await pump();
    return entry;
  }

  async function attachCallerStream() {
    const ws = new FakeWs();
    core.attachTelnyx(callId, ws, {
      streamUrl: "wss://relay.test/v1/telnyx/" + callId,
    });
    ws.recvJson({
      event: "start",
      start: { media_format: { encoding: "PCMU", sample_rate: 8000 } },
    });
    world.telnyx = ws;
    await pump();
    return ws;
  }

  async function callIn(options = {}) {
    const from = options.from || CALLER_NUMBER;
    const to = options.to || SERVICE_NUMBER;
    const call = fake.simulateInboundCall({ from, to });
    callerControlId = call.call_control_id;
    await pump();
    fake.pressDigits(callerControlId, options.digit ?? "1");
    await pump();
    const keys = Object.keys(app.center.read()).filter((k) => k.startsWith("call:"));
    callId = keys.at(-1)?.slice("call:".length) ?? null;
    if (!callId) throw new Error("call did not start");
    world.callId = callId;
    world.roomId = callId;
    // Streaming start never sends a webhook from fake Telnyx; attach the media
    // socket and let its start event reach Center through the signed route.
    if (!world.telnyx || world.telnyx.readyState !== 1) {
      const ws = new FakeWs();
      core.attachTelnyx(callId, ws, {
        streamUrl: "wss://relay.test/v1/telnyx/" + callId,
      });
      ws.recvJson({
        event: "start",
        start: { media_format: { encoding: "PCMU", sample_rate: 8000 } },
      });
      world.telnyx = ws;
      await pump();
    }
    return callId;
  }

  async function attachCaller() {
    if (world.telnyx) return world.telnyx;
    return attachCallerStream();
  }

  async function press(digit) {
    fake.pressDigits(callerControlId, String(digit));
    await pump();
  }

  async function callerSpeaks(ms = 40) {
    if (!world.telnyx) await attachCaller();
    const frames = Math.max(1, Math.round(ms / 20));
    for (let i = 0; i < frames; i++) {
      const frame = nextToneFrame();
      world.telnyx.recvJson({
        event: "media",
        media: { payload: frame.toString("base64") },
      });
      await flushAsync(8);
      await new Promise((r) => setTimeout(r, 1));
    }
  }

  function hears(agentId) {
    const entry = clients[agentId];
    if (!entry) return [];
    return entry.engine.incoming.map((f) => Buffer.from(f.payload ?? f));
  }

  function callerHears() {
    return world.telnyx ? world.telnyx.mediaSent() : [];
  }

  world = {
    secret,
    roomId: null,
    callId: null,
    fake,
    core,
    app,
    store,
    clients,
    sockets,
    relaySockets,
    relayEvents,
    attachTelnyx: attachCallerStream,
    attachCaller,
    route,
    pump,
    callIn,
    connect,
    join,
    press,
    callerSpeaks,
    hears,
    callerHears,
    hangUpCaller: async () => {
      fake.simulateHangup(callerControlId);
      await pump();
    },
    async close() {
      for (const entry of Object.values(clients)) {
        try {
          entry.client.destroy();
        } catch {}
      }
      try {
        core.applyControl(world.callId ?? "none", {
          v: 1e12,
          hold: false,
          talk: [],
          consult: [],
          listen: [],
          gate: [],
          say: [],
          end: true,
        });
      } catch {}
      await new Promise((resolve) => control.server.close(resolve));
      await closeApp();
      if (remote) await remote.stop().catch(() => {});
      if (remoteDir) {
        await rm(remoteDir, { recursive: true, force: true }).catch(() => {});
      }
      await fake.close();
      for (const key of ENV_KEYS) {
        if (saved[key] === undefined) delete process.env[key];
        else process.env[key] = saved[key];
      }
    },
  };
  return world;
}
