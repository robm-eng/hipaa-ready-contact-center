// Round 2 Part B: in-process SoftphoneClient + v4 relay integration.
// Bridges the client's fake WebSocket to the real RelayCore fake sockets.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { SoftphoneClient } from "../lib/softphone-client/v4.mjs";
import { encodeRenewed } from "../lib/softphone-client/protocol.mjs";
import { RelayCore } from "../relay/src/core.mjs";
import { boostStaffFrame } from "../relay/src/staff-gain.mjs";
import {
  makeBrowserToken,
  verifyControlHeaders,
} from "../relay/src/contract.mjs";
import {
  LIVE_MESSAGE,
  LISTENING_MESSAGE,
} from "../lib/softphone-client/v4.mjs";

const flush = async () => {
  for (let i = 0; i < 16; i++) await Promise.resolve();
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 1500, label = "condition") {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await sleep(5);
  }
  throw new Error("Timed out waiting for " + label);
}

function payloadFor(n) {
  const b = Buffer.alloc(160);
  for (let i = 0; i < 160; i++) b[i] = (n * 31 + i * 7) & 0xff;
  return b;
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

function fakeClock(start = 5000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { id, at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    async advance(ms) {
      const end = now + ms;
      for (let guard = 0; guard < 2000; guard++) {
        let next = null;
        for (const timer of timers.values()) {
          if (timer.at <= end && (!next || timer.at < next.at)) next = timer;
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

class FakeWs {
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
}

// Relay-side WebSocket stand-in: forwards sends/closes to the browser socket.
class RelaySideWs {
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

class BridgeClientSocket {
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
    this.failNextText = false;
    world.sockets.push(this);
  }

  send(data) {
    if (this.readyState !== 1) throw new Error("send on closed");
    const isBinary = typeof data !== "string";
    if (!isBinary && this.failNextText) {
      this.failNextText = false;
      throw new Error("send failed");
    }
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
    // Like a real network, the server sees browser messages after this stack.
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
    const text = String(d);
    if (this.world.dropNextGateState) {
      try {
        const message = JSON.parse(text);
        if (message.t === "state" && message.gate === true) {
          this.world.dropNextGateState = false;
          this.world.droppedGateStates += 1;
          return;
        }
      } catch {}
    }
    this._queueOrDeliver(text, false);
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

function makeEngine() {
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

function jsonRes(status, data) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

function makeWorld(options = {}) {
  const secret = crypto.randomBytes(32).toString("hex");
  const roomId = options.roomId || "room-v4";
  const appEvents = [];
  const appFetch = async (url, opts) => {
    const check = verifyControlHeaders(
      secret,
      opts.headers["x-cc-ts"],
      opts.headers["x-cc-sig"],
      opts.body,
    );
    appEvents.push({ url, body: JSON.parse(opts.body), validSig: check.ok });
    return { ok: true };
  };
  const core = new RelayCore({
    secret,
    appUrl: "https://app.test",
    log: () => {},
    fetchImpl: appFetch,
    gateRetryMs: options.gateRetryMs ?? 30,
    renewWindowMs: options.renewWindowMs ?? 2000,
  });
  const world = {
    secret,
    roomId,
    core,
    appEvents,
    tokenBodies: [],
    presenceBodies: [],
    sockets: [],
    relaySockets: [],
    clients: {},
    jti: 0,
    v: 0,
    dropNextGateState: false,
    droppedGateStates: 0,
  };

  world.fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url === "/api/softphone/presence") {
      world.presenceBodies.push(body);
      return jsonRes(200, { active: true });
    }
    if (url === "/api/softphone/token") {
      world.tokenBodies.push(body);
      if (!body || typeof body.callId !== "string") {
        return jsonRes(400, { error: "bad_token_request" });
      }
      world.jti += 1;
      const payload = {
        room: body.callId,
        user: body.agentId || "unknown",
        name: body.agentId || "unknown",
        tab: body.tab || "",
        exp: Math.floor(Date.now() / 1000) + 60,
        jti: "jti-" + world.jti,
      };
      if (body.renew === true) payload.renew = true;
      const token = makeBrowserToken(world.secret, payload);
      return jsonRes(200, {
        url: "wss://relay.example/v1/browser/" + encodeURIComponent(body.callId),
        token,
        room: body.callId,
        ...(body.listenOnly === true ? { listenOnly: true } : {}),
      });
    }
    throw new Error("Unexpected request " + url);
  };

  world.control = (body) => {
    if (body.v == null) world.v += 1;
    const v = body.v != null ? body.v : world.v;
    if (body.v != null) world.v = Math.max(world.v, body.v);
    return core.applyControl(roomId, {
      hold: false,
      end: false,
      talk: [],
      consult: [],
      listen: [],
      coach: [],
      gate: [],
      say: [],
      rec: null,
      ...body,
      v,
    });
  };

  world.connectClient = (userId, opts = {}) => {
    const clock = opts.clock || fakeClock();
    const engine = opts.engine || makeEngine();
    const key = opts.key || userId;
    const tab = opts.tab || "tab-" + userId;
    const client = new SoftphoneClient({
      agentId: userId,
      fetchImpl: world.fetchImpl,
      engine,
      sessionStorage: memoryStorage({ "cc-softphone-tab": tab }),
      localStorage: memoryStorage(),
      createSocket: (url, protocols) =>
        new BridgeClientSocket(world, url, protocols[1]),
      now: clock.now,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
      connectionOptions: opts.connectionOptions,
      onCallEnded: opts.onCallEnded || (() => {}),
    });
    const entry = { client, engine, clock, userId };
    world.clients[key] = entry;
    return entry;
  };

  world.socketFor = (userId) =>
    world.sockets.find((socket) => socket.user === userId);

  world.attachTelnyx = () => {
    const ws = new FakeWs();
    core.attachTelnyx(roomId, ws, {
      streamUrl: "wss://relay.test/v1/telnyx/" + roomId,
    });
    ws.recvJson({
      event: "start",
      start: { media_format: { encoding: "PCMU", sample_rate: 8000 } },
    });
    world.telnyx = ws;
    return ws;
  };

  world.telnyxMedia = (payload) => {
    world.telnyx.recvJson({
      event: "media",
      media: { payload: Buffer.from(payload).toString("base64") },
    });
  };

  world.cleanup = () => {
    for (const entry of Object.values(world.clients)) {
      try {
        entry.client.destroy();
      } catch {}
    }
    try {
      world.control({ end: true });
    } catch {}
  };

  return world;
}

test("client + relay: a new page of the same person takes over the socket and sound at once", async () => {
  const w = makeWorld();
  try {
    const first = w.connectClient("maya", { key: "first", tab: "tab-maya" });
    await first.client.activate();
    await first.client.connect(w.roomId);
    await waitFor(() => w.sockets.length === 1, 1500, "first socket");
    const oldSocket = w.sockets[0];
    oldSocket.accept();
    await waitFor(() => first.client.getState().status === "connected", 1500, "first connected");
    assert.equal(first.engine.sending, true);
    assert.equal(oldSocket.readyState, 1, "old socket is still open");

    const second = w.connectClient("maya", { key: "second", tab: "tab-maya" });
    await second.client.activate();
    await second.client.connect(w.roomId);
    await waitFor(() => w.sockets.length === 2, 1500, "second socket");
    const newSocket = w.sockets[1];
    assert.equal(oldSocket.readyState, 1, "old socket was still open before takeover");
    newSocket.accept();
    // The relay replaces the old socket at once, without waiting for it to close.
    assert.equal(oldSocket.readyState, 3, "old socket closed at once");
    await waitFor(() => second.client.getState().status === "connected", 1500, "second connected");
    assert.equal(second.engine.sending, true);
    assert.equal(second.engine.playing, true);
    await waitFor(() => first.client.getState().status === "other-tab", 1500, "old page other-tab");
    assert.equal(first.engine.sending, false);
    assert.equal(first.engine.playing, false);

    // The new page is now the room's browser: caller audio goes to it, not the old page.
    const t = w.attachTelnyx();
    assert.equal(w.control({ v: 1, talk: ["maya"], hold: false }).status, 200);
    w.telnyxMedia(payloadFor(9));
    await flush();
    assert.equal(second.engine.incoming.length, 1);
    assert.equal(first.engine.incoming.length, 0);
    // And staff sound from the new page reaches the caller.
    t.sent.length = 0;
    second.engine.onMedia(new Uint8Array(160).fill(0x44), 1, 20);
    await flush();
    const media = t.textSent().filter((m) => m.event === "media");
    assert.equal(media.length, 1);
    assert.deepEqual(
      Buffer.from(media[0].media.payload, "base64"),
      boostStaffFrame(Buffer.alloc(160, 0x44)),
    );
  } finally {
    w.cleanup();
  }
});

test("client + relay: gated state drops unsent sound, plays one tone, shows live, confirms exact v, then opens audio", async () => {
  const w = makeWorld({ gateRetryMs: 30 });
  try {
    const { client, engine } = w.connectClient("maya");
    const snapshots = [];
    client.subscribe((s) => snapshots.push(s));
    await client.activate();
    await client.connect(w.roomId);
    await flush();
    const socket = w.socketFor("maya");
    socket.accept();
    const t = w.attachTelnyx();
    assert.equal(
      w.control({ v: 1, talk: ["maya"], hold: false }).status,
      200,
    );

    // Caller audio reaches the browser before the gate.
    w.telnyxMedia(payloadFor(1));
    await flush();
    assert.equal(engine.incoming.length, 1);
    assert.equal(engine.incoming[0].seq, 0);

    // Gate maya at v=2; the browser must tone once, drop unsent sound, and
    // send the exact live v.
    assert.equal(
      w.control({ v: 2, talk: ["maya"], gate: ["maya"], hold: false }).status,
      200,
    );
    await flush();
    const live = snapshots.find(
      (s) =>
        s.status === "live" &&
        s.screenState === "live" &&
        s.screenMessage === LIVE_MESSAGE,
    );
    assert.ok(live, "live screen state was shown");
    assert.equal(live.gateActive, true);
    assert.equal(live.gateV, 2);
    assert.equal(live.gateMessage, LIVE_MESSAGE);
    assert.equal(live.relayState.v, 2);
    assert.equal(live.relayState.gate, true);
    assert.equal(live.relayState.gateMessage, LIVE_MESSAGE);
    assert.equal(engine.dropUnsentCalls, 1);
    assert.equal(engine.playToneCalls, 1);
    assert.equal(
      w.core.getRoom(w.roomId).gate.has("maya"),
      false,
      "relay confirmed exact v=2",
    );
    const liveEvents = w.appEvents.filter(
      (e) => e.body.event === "user_live" && e.body.user === "maya",
    );
    assert.equal(liveEvents.at(-1).body.v, 2);

    // Relay broadcasts gate:false, so the screen returns to connected.
    await flush();
    assert.equal(client.getState().status, "connected");
    assert.equal(client.getState().gateActive, false);
    assert.equal(client.getState().gateMessage, "");
    assert.equal(client.getState().relayState.gate, false);

    // Outgoing staff sound now reaches the caller leg with staff volume.
    t.sent.length = 0;
    engine.onMedia(new Uint8Array(160).fill(0x33), 1, 20);
    await flush();
    const media = t.textSent().filter((m) => m.event === "media");
    assert.equal(media.length, 1);
    assert.deepEqual(
      Buffer.from(media[0].media.payload, "base64"),
      boostStaffFrame(Buffer.alloc(160, 0x33)),
    );
  } finally {
    w.cleanup();
  }
});

test("client + relay: lost gate state is resent and a failed live send is retried with no duplicate tone or drop", async () => {
  const w = makeWorld({ gateRetryMs: 20 });
  try {
    const { client, engine } = w.connectClient("maya");
    const snapshots = [];
    client.subscribe((s) => snapshots.push(s));
    await client.activate();
    await client.connect(w.roomId);
    await flush();
    const socket = w.socketFor("maya");
    socket.accept();
    w.attachTelnyx();
    assert.equal(
      w.control({ v: 1, talk: ["maya"], hold: false }).status,
      200,
    );

    // Relay sends the gated state, but it is lost before reaching the client.
    w.dropNextGateState = true;
    assert.equal(
      w.control({ v: 2, talk: ["maya"], gate: ["maya"], hold: false }).status,
      200,
    );
    await flush();
    assert.equal(w.droppedGateStates, 1);
    assert.equal(client.getState().gateActive, false);
    assert.equal(engine.playToneCalls, 0);

    // Relay resends at gateRetryMs; the client now sees it, tones once, and
    // confirms that exact v.
    await waitFor(
      () =>
        w.core.getRoom(w.roomId).gate.has("maya") === false &&
        w.appEvents.some(
          (e) =>
            e.body.event === "user_live" &&
            e.body.user === "maya" &&
            e.body.v === 2,
        ),
      1000,
      "resend confirms gate v2",
    );
    assert.equal(engine.dropUnsentCalls, 1);
    assert.equal(engine.playToneCalls, 1);
    assert.equal(
      snapshots.some(
        (s) =>
          s.status === "live" &&
          s.screenState === "live" &&
          s.screenMessage === LIVE_MESSAGE,
      ),
      true,
    );

    // Leave talk, then gate again at v=4 but make the first live send fail.
    assert.equal(w.control({ v: 3, talk: [], hold: true }).status, 200);
    await flush();
    socket.failNextText = true;
    assert.equal(
      w.control({ v: 4, talk: ["maya"], gate: ["maya"], hold: false }).status,
      200,
    );
    await flush();
    assert.equal(client.getState().status, "live");
    assert.equal(client.getState().gateActive, true);
    assert.equal(client.getState().gateV, 4);
    assert.equal(w.core.getRoom(w.roomId).gate.get("maya"), 4);
    assert.equal(engine.dropUnsentCalls, 2);
    assert.equal(engine.playToneCalls, 2);

    // While live is unconfirmed, captured sound is not sent.
    const binaryBefore = socket.sentToRelay.filter((s) => s.binary).length;
    engine.onMedia(new Uint8Array(160).fill(0x44), 1, 30);
    await flush();
    assert.equal(
      socket.sentToRelay.filter((s) => s.binary).length,
      binaryBefore,
    );

    // The resend repeats gate:true with the same v; the client resends live
    // without another tone or drop, and the relay confirms.
    await waitFor(
      () =>
        w.core.getRoom(w.roomId).gate.has("maya") === false &&
        w.appEvents.some(
          (e) =>
            e.body.event === "user_live" &&
            e.body.user === "maya" &&
            e.body.v === 4,
        ),
      1000,
      "resend confirms gate v4",
    );
    assert.equal(engine.dropUnsentCalls, 2, "no duplicate drop for same v");
    assert.equal(engine.playToneCalls, 2, "no duplicate tone for same v");
    assert.equal(client.getState().status, "connected");
    assert.equal(client.getState().gateActive, false);
    assert.equal(
      w.core.roomStats(w.core.getRoom(w.roomId)).stats.confirmTimeouts,
      0,
    );
  } finally {
    w.cleanup();
  }
});

test("client + relay: renew mid-speech swaps sockets with no missing or repeated incoming frame", async () => {
  const clock = fakeClock(5000);
  const w = makeWorld({ renewWindowMs: 2000 });
  try {
    const { client, engine } = w.connectClient("maya", {
      clock,
      connectionOptions: { renewAfterMs: 1000, renewRetryMs: 300 },
    });
    const statuses = [];
    client.subscribe((s) => statuses.push(s.status));
    await client.activate();
    await client.connect(w.roomId);
    await flush();
    const oldSocket = w.socketFor("maya");
    oldSocket.accept();
    const t = w.attachTelnyx();
    assert.equal(
      w.control({ v: 1, talk: ["maya"], hold: false }).status,
      200,
    );

    // Caller audio on the old socket: relay seq 0, 1.
    w.telnyxMedia(payloadFor(1));
    await flush();
    w.telnyxMedia(payloadFor(2));
    await flush();
    assert.deepEqual(
      engine.incoming.map((f) => f.seq),
      [0, 1],
    );

    // Renewal starts from the timer; the old socket stays active.
    await clock.advance(1000);
    await flush();
    assert.equal(w.sockets.length, 2);
    const newSocket = w.sockets[1];
    assert.equal(newSocket.user, "maya");
    assert.deepEqual(w.tokenBodies.at(-1), {
      callId: w.roomId,
      tab: "tab-maya",
      agentId: "maya",
      renew: true,
    });
    assert.equal(client.getState().renew.state, "renewing");
    assert.equal(client.getState().status, "connected");
    assert.equal(client.getState().relayState.renewing, true);

    // Speech continues on the old socket while the renewal is pending.
    w.telnyxMedia(payloadFor(3));
    await flush();
    assert.deepEqual(
      engine.incoming.map((f) => f.seq),
      [0, 1, 2],
    );

    // New socket opens: it sends renewed first and is swapped in.
    newSocket.accept();
    await flush();
    assert.equal(
      newSocket.sentToRelay[0].text,
      encodeRenewed(),
      "renewed is the first thing the new socket sends",
    );
    assert.equal(oldSocket.closeInfo.code, 4001);
    assert.equal(oldSocket.closeInfo.reason, "replaced");
    assert.equal(
      w.appEvents.filter((e) => e.body.event === "staff_lost").length,
      0,
    );
    assert.equal(
      w.appEvents.filter(
        (e) => e.body.event === "staff_connected" && e.body.user === "maya",
      ).length,
      2,
    );
    assert.equal(client.getState().renew.state, "renewed");
    assert.equal(client.getState().status, "connected");
    assert.equal(client.getState().lastClose, null);

    // The relay restarts per-connection seq at 0; mapped seq stays continuous.
    w.telnyxMedia(payloadFor(4));
    await flush();
    w.telnyxMedia(payloadFor(5));
    await flush();
    assert.deepEqual(
      engine.incoming.map((f) => f.seq),
      [0, 1, 2, 3, 4],
    );
    for (let i = 0; i < 5; i++) {
      assert.deepEqual(
        Buffer.from(engine.incoming[i].payload),
        payloadFor(i + 1),
      );
    }
    assert.equal(client.getState().status, "connected");
    assert.equal(client.getState().renew.state, "renewed");
    assert.equal(client.getState().relayState.renewing, false);
    assert.equal(statuses.includes("reconnecting"), false);
    assert.equal(engine.startSendingCalls, 1, "capture not restarted on renew");
    assert.equal(
      engine.startPlaybackCalls,
      1,
      "playback not restarted on renew",
    );
  } finally {
    w.cleanup();
  }
});

test("client + relay: listen-only listener hears mixed sound and never sends media, mute, or live", async () => {
  const w = makeWorld();
  try {
    const maya = w.connectClient("maya");
    const sup = w.connectClient("sup");
    await maya.client.activate();
    await maya.client.connect(w.roomId);
    await flush();
    w.socketFor("maya").accept();

    const started = sup.client.connect(w.roomId, { listenOnly: true });
    assert.equal(sup.client.getState().status, "connecting");
    await started;
    await flush();
    assert.deepEqual(w.tokenBodies.at(-1), {
      callId: w.roomId,
      tab: "tab-sup",
      agentId: "sup",
      listenOnly: true,
    });
    assert.equal(sup.engine.activateCalls.length, 0, "microphone never opened");
    assert.equal(sup.engine.activatePlaybackCalls, 1);
    assert.equal(
      w.presenceBodies.filter((b) => b.agentId === "sup").length,
      0,
      "listener does not take over presence",
    );
    const supSocket = w.socketFor("sup");
    supSocket.accept();
    assert.equal(sup.client.getState().status, "listening");
    assert.equal(sup.client.getState().listenOnly, true);
    assert.equal(sup.client.getState().ready, false);
    assert.equal(sup.client.getState().screenState, "listening");
    assert.equal(sup.client.getState().screenMessage, LISTENING_MESSAGE);
    assert.equal(sup.engine.sending, false);
    assert.equal(sup.engine.playing, true);

    const t = w.attachTelnyx();
    assert.equal(
      w.control({ v: 1, talk: ["maya"], listen: ["sup"], hold: false }).status,
      200,
    );
    // Two caller frames prefill the mixed listener queue; a tick sends one.
    w.telnyxMedia(payloadFor(1));
    w.telnyxMedia(payloadFor(2));
    await waitFor(
      () => sup.engine.incoming.length >= 1,
      1500,
      "listener mixed audio",
    );
    assert.equal(sup.engine.incoming[0].payload.length, 160);

    // Even if capture callbacks fire, the listener never sends relay audio,
    // mute, or live.
    sup.engine.onMedia(new Uint8Array(160).fill(1), 1, 10);
    sup.client.setMuted(true);
    sup.client.setMuted(false);
    sup.client.setLocalHold(true);
    sup.client.setLocalHold(false);
    await flush();
    assert.equal(
      supSocket.sentToRelay.filter((s) => s.binary).length,
      0,
      "no binary frames from the listener",
    );
    const nonControl = supSocket.sentToRelay
      .filter((s) => !s.binary)
      .map((s) => s.text)
      .filter((text) => {
        try {
          const message = JSON.parse(text);
          return message.t !== "ping" && message.t !== "renewed";
        } catch {
          return true;
        }
      });
    assert.deepEqual(nonControl, [], "no mute or live messages from listener");
    const stats = w.core.roomStats(w.core.getRoom(w.roomId)).stats;
    assert.equal(stats.droppedNotTalk, 0, "relay received no listener audio");
    assert.equal(sup.engine.playToneCalls, 0);
    assert.equal(sup.engine.dropUnsentCalls, 0);
    assert.equal(sup.client.getState().status, "listening");
  } finally {
    w.cleanup();
  }
});
