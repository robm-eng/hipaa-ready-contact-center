// Round 2 Part B: browser v4 softphone protocol, gates, listen-only, renewal,
// close states, and in-process client+relay integration.
import test from "node:test";
import assert from "node:assert/strict";
import {
  parseRelayMessage,
  encodeLive,
  encodeRenewed,
  encodeMediaFrame,
  decodeMediaFrame,
  CLOSE_RENEW_FAILED,
  RENEW_AFTER_MS,
  RENEW_RETRY_MS,
} from "../lib/softphone-client/protocol.mjs";
import { SoftphoneConnection } from "../lib/softphone-client/connection.mjs";
import { SoftphoneClient } from "../lib/softphone-client/v4.mjs";
import {
  AudioEngine,
  NEEDS_CLICK_MESSAGE,
} from "../lib/softphone-client/audio-engine.mjs";
import {
  LIVE_MESSAGE,
  LISTENING_MESSAGE,
  LEFT_MESSAGE,
  NOT_LIVE_MESSAGE,
  REMOVED_MESSAGE,
  NOT_ALLOWED_MESSAGE,
  RENEW_CLOSED_MESSAGE,
  TAKEN_OVER_MESSAGE,
  CALL_ENDED_MESSAGE,
  closeState,
} from "../lib/softphone-client/v4.mjs";

test("v4 protocol parses state v/gate only when present and coach mode", () => {
  assert.deepEqual(
    parseRelayMessage(
      JSON.stringify({
        t: "state",
        caller: "connected",
        mode: "coach",
        peers: [],
        v: 12,
        gate: true,
      }),
    ),
    {
      t: "state",
      caller: "connected",
      mode: "coach",
      peers: [],
      v: 12,
      gate: true,
    },
  );
  assert.deepEqual(
    parseRelayMessage(
      JSON.stringify({ t: "state", caller: "waiting", mode: "none", peers: [] }),
    ),
    { t: "state", caller: "waiting", mode: "none", peers: [] },
  );
  assert.deepEqual(
    parseRelayMessage(
      JSON.stringify({ t: "state", caller: "waiting", mode: "listen", peers: [], gate: false }),
    ),
    { t: "state", caller: "waiting", mode: "listen", peers: [], gate: false },
  );
});

test("v4 protocol bye reasons and browser control encoders", () => {
  for (const reason of ["left", "not_live", "replaced", "taken_over", "removed", "ended"]) {
    assert.equal(
      parseRelayMessage(JSON.stringify({ t: "bye", reason })).reason,
      reason,
    );
  }
  assert.equal(
    parseRelayMessage(JSON.stringify({ t: "bye", reason: "other" })).reason,
    "ended",
  );
  assert.equal(encodeLive(1735000000123), JSON.stringify({ t: "live", v: 1735000000123 }));
  assert.equal(encodeRenewed(), JSON.stringify({ t: "renewed" }));
  assert.equal(CLOSE_RENEW_FAILED, 4002);
  assert.equal(RENEW_AFTER_MS, 50 * 60 * 1000);
  assert.equal(RENEW_RETRY_MS, 10000);
});

// ---- connection renewal and sequence mapping ----

const flush = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

function fakeClock(start = 1000) {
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

class ConnSocket {
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.binaryType = "blob";
    this.protocol = "ccv1";
    this.bufferedAmount = 0;
    this.sent = [];
    this.closed = null;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
  }
  send(data) {
    this.sent.push(data);
  }
  close(code, reason) {
    this.closed = { code, reason };
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
  }
  accept() {
    if (this.readyState === 3) return;
    this.readyState = 1;
    this.protocol = "ccv1";
    this.onopen?.();
  }
  deliverText(object) {
    this.onmessage?.({ data: JSON.stringify(object) });
  }
  deliverBinary(frame) {
    const copy = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
    this.onmessage?.({ data: copy });
  }
  drop(code = 1006, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  textSent() {
    return this.sent.filter((s) => typeof s === "string");
  }
  binarySent() {
    return this.sent.filter((s) => s instanceof Uint8Array).map((b) => decodeMediaFrame(b));
  }
}

function connHarness(options = {}) {
  const clock = fakeClock();
  const sockets = [];
  const tokens = [];
  const events = [];
  const requests = [];
  const set = {
    tokenFail: null,
    tokenDelay: null,
  };
  const fetchToken = async (opts) => {
    requests.push(opts);
    if (set.tokenFail) {
      const failure = set.tokenFail;
      set.tokenFail = null;
      throw failure;
    }
    if (set.tokenDelay) await set.tokenDelay;
    tokens.push(opts ? opts.renew === true : false);
    return {
      url: "wss://relay.test/v1/browser/room-1",
      token: "tok-" + (tokens.length),
    };
  };
  const conn = new SoftphoneConnection({
    fetchToken,
    createSocket: (url, protocols) => {
      const socket = new ConnSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEvent: (event) => events.push(event),
    ...options,
  });
  return { conn, clock, sockets, events, requests, tokens, set };
}

test("renew opens an overlap socket, stays on the old socket until renewed, maps incoming seq continuously, and replays mute after renewed", async () => {
  const h = connHarness({ renewAfterMs: 5000 });
  h.conn.open();
  await flush();
  h.sockets[0].accept();
  h.conn.sendMute(true);
  // Incoming frames on the old socket start at raw seq 10 here to check mapping.
  h.sockets[0].deliverBinary(encodeMediaFrame(10, 100, new Uint8Array(160).fill(1)));
  h.sockets[0].deliverBinary(encodeMediaFrame(11, 120, new Uint8Array(160).fill(2)));
  assert.deepEqual(
    h.events.filter((e) => e.type === "media").map((e) => e.seq),
    [10, 11],
  );

  await h.clock.advance(4999);
  assert.equal(h.sockets.length, 1);
  assert.equal(h.events.some((e) => e.type === "renewing"), false);
  await h.clock.advance(1);
  await flush();
  assert.deepEqual(h.requests.at(-1), { renew: true });
  assert.equal(h.sockets.length, 2);
  assert.equal(h.events.at(-1).type, "renewing");
  assert.equal(h.conn.state, "connected", "old socket stays active while renew overlaps");

  // Old socket still sends media until the new socket renews.
  const payload = new Uint8Array(160).fill(9);
  assert.equal(h.conn.sendMedia(50, 140, payload), true);
  assert.equal(h.sockets[0].binarySent().at(-1).seq, 50);
  assert.equal(h.sockets[1].binarySent().length, 0);

  // Messages on the pending socket before it opens are ignored (including an
  // initial gated state).
  h.sockets[1].deliverText({ t: "state", caller: "connected", mode: "talk", peers: [], v: 99, gate: true });
  h.sockets[1].deliverBinary(encodeMediaFrame(0, 160, new Uint8Array(160).fill(3)));
  assert.equal(h.events.filter((e) => e.type === "message").length, 0);
  assert.equal(h.events.filter((e) => e.type === "media").length, 2);

  h.sockets[1].accept();
  assert.equal(h.sockets[1].textSent()[0], encodeRenewed(), "renewed goes first on the new socket");
  assert.equal(h.sockets[1].textSent()[1], JSON.stringify({ t: "mute", on: true }), "mute follows renewed");
  assert.equal(h.events.at(-1).type, "renewed");
  assert.equal(h.conn.state, "connected");
  assert.equal(
    h.events.filter(
      (e) =>
        e.type === "state" &&
        (e.state === "reconnecting" || e.state === "connecting"),
    ).length,
    1,
    "no extra connecting/reconnecting state during renew",
  );
  assert.equal(h.events.some((e) => e.type === "open"), true, "only initial open event");
  assert.equal(h.events.filter((e) => e.type === "open").length, 1);

  // New relay connection restarts raw seq at 0; emitted seq continues with no
  // missing or repeated frame.
  h.sockets[1].deliverBinary(encodeMediaFrame(0, 180, new Uint8Array(160).fill(4)));
  h.sockets[1].deliverBinary(encodeMediaFrame(1, 200, new Uint8Array(160).fill(5)));
  assert.deepEqual(
    h.events.filter((e) => e.type === "media").map((e) => e.seq),
    [10, 11, 12, 13],
  );

  // Old socket's late audio and 4001 replaced close are ignored after swap.
  h.sockets[0].deliverBinary(encodeMediaFrame(12, 220, new Uint8Array(160).fill(6)));
  h.sockets[0].drop(4001, "replaced");
  assert.deepEqual(
    h.events.filter((e) => e.type === "media").map((e) => e.seq),
    [10, 11, 12, 13],
  );
  assert.equal(h.events.some((e) => e.type === "closed"), false);
  assert.equal(h.events.some((e) => e.type === "terminal"), false);

  // Media now goes to the new socket with the same engine seq.
  assert.equal(h.conn.sendMedia(51, 240, payload), true);
  assert.equal(h.sockets[1].binarySent().at(-1).seq, 51);
  assert.equal(h.conn.snapshot().renewing, false);

  // Next renewal runs again after another renewAfterMs, not sooner.
  await h.clock.advance(4999);
  assert.equal(h.sockets.length, 2);
  await h.clock.advance(1);
  await flush();
  assert.equal(h.sockets.length, 3);
  assert.deepEqual(h.requests.at(-1), { renew: true });
  h.conn.close();
});

test("failed renew keeps the old socket alive, emits renew_failed, and retries without reconnecting", async () => {
  const h = connHarness({ renewAfterMs: 1000, renewRetryMs: 400 });
  h.conn.open();
  await flush();
  h.sockets[0].accept();
  await h.clock.advance(1000);
  await flush();
  assert.equal(h.sockets.length, 2);
  assert.equal(h.events.at(-1).type, "renewing");

  // Relay refuses the pending renew with 4002 after 5 s in real life; any
  // close before swap is a failed renew.
  h.sockets[1].drop(CLOSE_RENEW_FAILED, "renew_failed");
  assert.equal(h.conn.state, "connected", "old socket stays connected");
  assert.equal(h.conn.connected, true);
  assert.equal(h.sockets[0].readyState, 1);
  assert.equal(h.events.filter((e) => e.type === "renew_failed").length, 1);
  assert.equal(h.events.some((e) => e.type === "state" && e.state === "reconnecting"), false);
  assert.equal(h.events.some((e) => e.type === "closed"), false);

  // Old socket still sends and receives media.
  assert.equal(h.conn.sendMedia(1, 10, new Uint8Array(160)), true);
  h.sockets[0].deliverBinary(encodeMediaFrame(5, 20, new Uint8Array(160)));
  assert.equal(h.events.filter((e) => e.type === "media").at(-1).seq, 5);

  // Retry after renewRetryMs fetches a renew token again.
  const reqs = h.requests.length;
  await h.clock.advance(399);
  assert.equal(h.requests.length, reqs);
  await h.clock.advance(1);
  await flush();
  assert.equal(h.requests.length, reqs + 1);
  assert.deepEqual(h.requests.at(-1), { renew: true });
  assert.equal(h.sockets.length, 3);

  // Pending socket closing also fails only the renewal.
  h.sockets[2].drop(1006);
  assert.equal(h.events.filter((e) => e.type === "renew_failed").length, 2);
  assert.equal(h.conn.state, "connected");
  // Token error on the next retry fails only the renewal and schedules again.
  h.set.tokenFail = Object.assign(new Error("busy"), { status: 503 });
  await h.clock.advance(400);
  await flush();
  assert.equal(h.events.filter((e) => e.type === "renew_failed").length, 3);
  assert.equal(h.conn.state, "connected");
  assert.equal(h.sockets[0].readyState, 1);
  h.conn.close();
});

test("full close or force reconnect aborts an overlapping renew socket", async () => {
  const h = connHarness({ renewAfterMs: 1000, renewRetryMs: 100 });
  h.conn.open();
  await flush();
  h.sockets[0].accept();
  await h.clock.advance(1000);
  await flush();
  assert.equal(h.sockets.length, 2);
  h.conn.close();
  assert.equal(h.sockets[1].closed?.code, 1000);
  assert.equal(h.conn.state, "idle");
  await h.clock.advance(1000);
  await flush();
  assert.equal(h.sockets.length, 2, "no retry after close");

  const h2 = connHarness({
    renewAfterMs: 1000,
    pongTimeoutMs: 2000,
    pingIntervalMs: 500,
  });
  h2.conn.open();
  await flush();
  h2.sockets[0].accept();
  await h2.clock.advance(1000);
  await flush();
  assert.equal(h2.sockets.length, 2);
  // No pong from old socket triggers full reconnect; pending renew is aborted.
  await h2.clock.advance(2000);
  assert.equal(h2.sockets[1].closed?.code === 1000 || h2.sockets[1].readyState === 3, true);
  assert.equal(h2.conn.state, "reconnecting");
  h2.conn.close();
});

// ---- client harness for gate, listen, renew, and close states ----

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

class ClientSocket {
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.binaryType = "blob";
    this.protocol = "ccv1";
    this.bufferedAmount = 0;
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
    this.failNextText = false;
  }
  send(data) {
    if (typeof data === "string" && this.failNextText) {
      this.failNextText = false;
      throw new Error("send failed");
    }
    this.sent.push(data);
  }
  close(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
  }
  accept() {
    if (this.readyState === 3) return;
    this.readyState = 1;
    this.protocol = "ccv1";
    this.onopen?.();
  }
  deliverText(object) {
    this.onmessage?.({ data: JSON.stringify(object) });
  }
  deliverBinary(frame) {
    const copy = frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength);
    this.onmessage?.({ data: copy });
  }
  drop(code = 1006, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  textSent() {
    return this.sent.filter((s) => typeof s === "string");
  }
  binarySent() {
    return this.sent
      .filter((s) => s instanceof Uint8Array)
      .map((b) => decodeMediaFrame(b));
  }
}

function clientEngine() {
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
      this.sending = true;
    },
    stopSending() {
      this.sending = false;
    },
    startPlayback() {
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

function clientWorld(overrides = {}) {
  const clock = overrides.clock || fakeClock();
  const tokenBodies = [];
  const presenceBodies = [];
  const sockets = [];
  const ended = [];
  const snapshots = [];
  const state = {
    tokenStatus: 200,
    tokenListenOnly: false,
  };
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url === "/api/softphone/presence") {
      presenceBodies.push(body);
      return {
        ok: true,
        status: 200,
        json: async () => (body.takeover ? { active: true } : { active: true }),
      };
    }
    if (url === "/api/softphone/token") {
      tokenBodies.push(body);
      if (state.tokenStatus !== 200) {
        return {
          ok: false,
          status: state.tokenStatus,
          json: async () => ({ error: "denied" }),
        };
      }
      return {
        ok: true,
        status: 200,
        json: async () => ({
          url: "wss://relay.example/v1/browser/" + body.callId,
          token: "token-" + tokenBodies.length,
          room: body.callId,
          ...(state.tokenListenOnly ? { listenOnly: true } : {}),
        }),
      };
    }
    throw new Error("Unexpected request " + url);
  };
  const engine = overrides.engine || clientEngine();
  const client = new SoftphoneClient({
    agentId: "agt_maya",
    fetchImpl,
    engine,
    sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-test" }),
    localStorage: memoryStorage(),
    createSocket: (url, protocols) => {
      const socket = new ClientSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    connectionOptions: overrides.connectionOptions,
    onCallEnded: (info) => ended.push(info),
  });
  client.subscribe((snapshot) => snapshots.push(snapshot));
  return { client, engine, clock, state, tokenBodies, presenceBodies, sockets, ended, snapshots };
}

async function connectedClient(overrides = {}) {
  const w = clientWorld(overrides);
  if (!overrides.skipActivate) await w.client.activate();
  await w.client.connect(overrides.callId || "call-v4", overrides.connectOptions);
  await flush();
  if (overrides.waitSocket !== false) {
    assert.equal(w.sockets.length >= 1, true);
    w.sockets[w.sockets.length - 1].accept();
  }
  return w;
}

test("gated state drops unsent sound, plays one tone, shows the live state, confirms exact v, and blocks sound until sent", async () => {
  const w = await connectedClient();
  const socket = w.sockets[0];
  const payload = new Uint8Array(160).fill(7);
  w.engine.onMedia(payload, 1, 10);
  assert.equal(socket.binarySent().length, 1);
  socket.failNextText = true;
  socket.deliverText({
    t: "state",
    caller: "connected",
    mode: "talk",
    peers: [],
    v: 42,
    gate: true,
  });
  assert.equal(w.engine.dropUnsentCalls, 1);
  assert.equal(w.engine.playToneCalls, 1);
  assert.equal(w.client.getState().status, "live");
  assert.equal(w.client.getState().screenState, "live");
  assert.equal(w.client.getState().screenMessage, LIVE_MESSAGE);
  assert.equal(w.client.getState().gateActive, true);
  assert.equal(w.client.getState().gateV, 42);
  assert.equal(w.client.getState().gateMessage, LIVE_MESSAGE);
  assert.equal(w.client.getState().relayState.v, 42);
  assert.equal(w.client.getState().relayState.gate, true);
  assert.equal(w.client.getState().relayState.gateMessage, LIVE_MESSAGE);
  assert.equal(socket.textSent().includes(encodeLive(42)), false, "failed send is not recorded");
  // No outgoing sound while the live confirmation has not gone through.
  w.engine.onMedia(payload, 2, 20);
  assert.equal(socket.binarySent().length, 1);

  // A repeated gated state resends live but does not tone or drop again.
  socket.deliverText({
    t: "state",
    caller: "connected",
    mode: "talk",
    peers: [],
    v: 42,
    gate: true,
  });
  assert.equal(w.engine.dropUnsentCalls, 1);
  assert.equal(w.engine.playToneCalls, 1);
  assert.equal(socket.textSent().filter((s) => s === encodeLive(42)).length, 1);
  w.engine.onMedia(payload, 3, 30);
  assert.equal(socket.binarySent().length, 2, "sound flows after live sent");

  // A newer gate v drops, tones, and confirms the new v.
  socket.deliverText({
    t: "state",
    caller: "connected",
    mode: "talk",
    peers: [],
    v: 43,
    gate: true,
  });
  assert.equal(w.engine.dropUnsentCalls, 2);
  assert.equal(w.engine.playToneCalls, 2);
  assert.equal(socket.textSent().at(-1), encodeLive(43));
  assert.equal(w.client.getState().gateV, 43);
  assert.equal(w.client.getState().status, "live");

  // Gate false clears the live state and lets outgoing sound through again.
  socket.deliverText({
    t: "state",
    caller: "connected",
    mode: "talk",
    peers: [],
    v: 43,
    gate: false,
  });
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.client.getState().screenState, "connected");
  assert.equal(w.client.getState().gateActive, false);
  assert.equal(w.client.getState().gateV, null);
  assert.equal(w.client.getState().gateMessage, "");
  assert.equal(w.client.getState().relayState.gate, false);
  w.engine.onMedia(payload, 4, 40);
  assert.equal(socket.binarySent().length, 3);
  w.client.destroy();
});

test("listen-only explicit option uses playback only and never sends media, mute, or live", async () => {
  const w = clientWorld();
  const pending = w.client.connect("call-listen", { listenOnly: true });
  assert.equal(w.client.getState().status, "connecting");
  assert.equal(w.client.getState().listenOnly, true);
  await pending;
  await flush();
  assert.equal(w.sockets.length, 1);
  assert.deepEqual(w.tokenBodies[0], {
    callId: "call-listen",
    tab: "tab-test",
    agentId: "agt_maya",
    listenOnly: true,
  });
  assert.equal(w.engine.activateCalls.length, 0, "never asks for the microphone");
  assert.equal(w.engine.activatePlaybackCalls, 1);
  assert.equal(w.presenceBodies.length, 0, "no presence takeover");
  const socket = w.sockets[0];
  socket.accept();
  assert.equal(w.client.getState().status, "listening");
  assert.equal(w.client.getState().listenOnly, true);
  assert.equal(w.client.getState().ready, false);
  assert.equal(w.client.getState().screenState, "listening");
  assert.equal(w.client.getState().screenMessage, LISTENING_MESSAGE);
  assert.equal(w.engine.sending, false);
  assert.equal(w.engine.playing, true);

  // Listeners hear incoming sound.
  socket.deliverBinary(encodeMediaFrame(0, 20, new Uint8Array(160).fill(0x55)));
  assert.equal(w.engine.incoming.length, 1);
  assert.equal(w.engine.incoming[0].seq, 0);

  // A gated state is only recorded; no tone, drop, or live is sent.
  socket.deliverText({
    t: "state",
    caller: "connected",
    mode: "listen",
    peers: [],
    v: 9,
    gate: true,
  });
  assert.equal(w.client.getState().status, "listening");
  assert.equal(w.engine.playToneCalls, 0);
  assert.equal(w.engine.dropUnsentCalls, 0);
  assert.equal(w.client.getState().relayState.v, 9);
  assert.equal(w.client.getState().relayState.gate, true);
  assert.equal(w.client.getState().relayState.listenOnly, true);
  assert.equal(w.client.getState().gateMessage, "");

  // No outgoing binary, mute, or live message ever goes out.
  w.engine.onMedia(new Uint8Array(160).fill(1), 1, 30);
  w.client.setMuted(true);
  w.client.setMuted(false);
  w.client.setLocalHold(true);
  w.client.setLocalHold(false);
  assert.equal(socket.binarySent().length, 0);
  assert.equal(socket.textSent().filter((s) => !s.includes('"ping"')).length, 0);
  assert.equal(w.client.getState().gateActive, false);
  w.client.destroy();
});

test("token-only listen flag activates playback after token fetch without opening the microphone", async () => {
  const w = clientWorld();
  w.state.tokenListenOnly = true;
  const pending = w.client.connect("call-token-listen");
  await pending;
  assert.equal(w.client.getState().status, "connecting");
  await flush();
  assert.equal(w.sockets.length, 1);
  assert.deepEqual(w.tokenBodies[0], {
    callId: "call-token-listen",
    tab: "tab-test",
    agentId: "agt_maya",
  });
  assert.equal(w.engine.activateCalls.length, 0);
  assert.equal(w.engine.activatePlaybackCalls, 1);
  assert.equal(w.presenceBodies.length, 0);
  assert.equal(w.client.getState().listenOnly, true);
  w.sockets[0].accept();
  assert.equal(w.client.getState().status, "listening");
  assert.equal(w.client.getState().ready, false);
  assert.equal(w.engine.sending, false);
  assert.equal(w.engine.playing, true);
  w.client.destroy();
});

test("a call that ended before token fetch stops and remembers the close", async () => {
  const w = clientWorld();
  w.state.tokenStatus = 409;
  await w.client.activate();
  await w.client.connect("call-ended");
  await flush();
  const s = w.client.getState();
  assert.equal(w.sockets.length, 0);
  assert.equal(w.tokenBodies.length, 1);
  assert.equal(s.status, "ready");
  assert.equal(s.callId, null);
  assert.equal(s.error, "This call has ended.");
  assert.equal(s.lastClose?.reason, "ended");
  assert.equal(s.lastClose?.state, "call-ended");
  await w.clock.advance(10000);
  await flush();
  assert.equal(w.tokenBodies.length, 1, "does not retry an ended call");
  w.client.destroy();
});

test("close codes and bye reasons become plain screen states with the right payloads", async () => {
  // 4000 ended.
  {
    const w = await connectedClient({ callId: "c-ended" });
    w.sockets[0].drop(4000);
    const s = w.client.getState();
    assert.equal(s.error, "");
    assert.equal(s.status, "ready");
    assert.equal(s.screenState, "call-ended");
    assert.equal(s.screenMessage, CALL_ENDED_MESSAGE);
    assert.deepEqual(s.lastClose, {
      code: 4000,
      reason: "ended",
      state: "call-ended",
      message: CALL_ENDED_MESSAGE,
    });
    assert.deepEqual(w.ended, [{ reason: "ended" }]);
    w.client.destroy();
  }
  // 4001 takeover keeps the existing other-tab status and exact payload.
  {
    const w = await connectedClient({ callId: "c-take" });
    w.sockets[0].drop(4001, "taken_over");
    const s = w.client.getState();
    assert.equal(s.status, "other-tab");
    assert.equal(s.screenState, "taken-over");
    assert.equal(s.screenMessage, TAKEN_OVER_MESSAGE);
    assert.equal(s.lastClose.state, "taken-over");
    assert.deepEqual(w.ended, [{ reason: "taken_over" }]);
    w.client.destroy();
  }
  // 4002 failed renew.
  {
    const w = await connectedClient({ callId: "c-renew-fail" });
    w.sockets[0].drop(CLOSE_RENEW_FAILED, "renew_failed");
    const s = w.client.getState();
    assert.equal(s.status, "ready");
    assert.equal(s.screenState, "renew-failed");
    assert.equal(s.screenMessage, RENEW_CLOSED_MESSAGE);
    assert.equal(s.error, RENEW_CLOSED_MESSAGE);
    assert.deepEqual(w.ended, [{ reason: "renew_failed" }]);
    w.client.destroy();
  }
  // 4003 not allowed.
  {
    const w = await connectedClient({ callId: "c-not-allowed" });
    w.sockets[0].drop(4003);
    const s = w.client.getState();
    assert.equal(s.screenState, "not-allowed");
    assert.equal(s.screenMessage, NOT_ALLOWED_MESSAGE);
    assert.equal(s.error, NOT_ALLOWED_MESSAGE);
    assert.deepEqual(w.ended, [{ reason: NOT_ALLOWED_MESSAGE }]);
    w.client.destroy();
  }
  // bye left.
  {
    const w = await connectedClient({ callId: "c-left" });
    w.sockets[0].deliverText({ t: "bye", reason: "left" });
    const s = w.client.getState();
    assert.equal(s.status, "ready");
    assert.equal(s.screenState, "left");
    assert.equal(s.screenMessage, LEFT_MESSAGE);
    assert.equal(s.lastClose.reason, "left");
    assert.deepEqual(w.ended, [{ reason: "left" }]);
    w.client.destroy();
  }
  // bye not_live.
  {
    const w = await connectedClient({ callId: "c-not-live" });
    w.sockets[0].deliverText({ t: "bye", reason: "not_live" });
    const s = w.client.getState();
    assert.equal(s.screenState, "not-live");
    assert.equal(s.screenMessage, NOT_LIVE_MESSAGE);
    assert.equal(s.lastClose.reason, "not_live");
    assert.deepEqual(w.ended, [{ reason: "not_live" }]);
    w.client.destroy();
  }
  // bye removed keeps the existing message payload.
  {
    const w = await connectedClient({ callId: "c-removed" });
    w.sockets[0].deliverText({ t: "bye", reason: "removed" });
    const s = w.client.getState();
    assert.equal(s.screenState, "removed");
    assert.equal(s.screenMessage, REMOVED_MESSAGE);
    assert.equal(s.error, REMOVED_MESSAGE);
    assert.deepEqual(w.ended, [{ reason: REMOVED_MESSAGE }]);
    w.client.destroy();
  }
  // bye taken_over keeps the existing payload.
  {
    const w = await connectedClient({ callId: "c-bye-take" });
    w.sockets[0].deliverText({ t: "bye", reason: "taken_over" });
    const s = w.client.getState();
    assert.equal(s.screenState, "taken-over");
    assert.equal(s.status, "other-tab");
    assert.deepEqual(w.ended, [{ reason: "taken_over" }]);
    w.client.destroy();
  }
});

test("client renew keeps sound and status, ignores pre-swap gated state, and shows renew states", async () => {
  const clock = fakeClock();
  const w = clientWorld({
    clock,
    connectionOptions: { renewAfterMs: 5000, renewRetryMs: 1000 },
  });
  await w.client.activate();
  await w.client.connect("call-renew");
  await flush();
  assert.equal(w.sockets.length, 1);
  w.sockets[0].accept();
  w.engine.onMedia(new Uint8Array(160).fill(1), 1, 10);
  w.sockets[0].deliverBinary(encodeMediaFrame(10, 20, new Uint8Array(160).fill(2)));
  w.sockets[0].deliverBinary(encodeMediaFrame(11, 20, new Uint8Array(160).fill(2)));

  await clock.advance(5000);
  await flush();
  assert.equal(w.sockets.length, 2);
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.client.getState().renew.state, "renewing");
  assert.equal(w.client.getState().relayState.renewing, true);
  assert.deepEqual(w.tokenBodies.at(-1), {
    callId: "call-renew",
    tab: "tab-test",
    agentId: "agt_maya",
    renew: true,
  });
  assert.equal(w.client.getState().status, "connected", "no reconnecting during renew");
  assert.equal(w.engine.sending, true);
  assert.equal(w.engine.playing, true);

  // Initial gated state on the pending socket is ignored.
  w.sockets[1].deliverText({
    t: "state",
    caller: "connected",
    mode: "talk",
    peers: [],
    v: 99,
    gate: true,
  });
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.client.getState().gateActive, false);
  assert.equal(w.engine.playToneCalls, 0);

  w.sockets[1].accept();
  assert.equal(w.client.getState().renew.state, "renewed");
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.client.getState().lastClose, null);
  assert.equal(w.client.getState().relayState.renewing, false);
  assert.equal(w.sockets[1].textSent()[0], encodeRenewed());
  w.sockets[1].deliverBinary(encodeMediaFrame(0, 40, new Uint8Array(160).fill(3)));
  w.sockets[1].deliverBinary(encodeMediaFrame(1, 40, new Uint8Array(160).fill(3)));
  assert.deepEqual(
    w.engine.incoming.map((frame) => frame.seq),
    [10, 11, 12, 13],
  );

  // Reconnect failure keeps the old socket active and reports a plain renew state.
  w.client.connection.renewAfterMs = 5000;
  w.client.connection._clearRenewTimer();
  w.client.connection._scheduleRenew(w.client.connection.generation, 5000);
  await clock.advance(5000);
  await flush();
  assert.equal(w.sockets.length, 3);
  w.sockets[2].drop(CLOSE_RENEW_FAILED, "renew_failed");
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.client.getState().renew.state, "renew_failed");
  assert.equal(w.client.getState().renew.message.length > 0, true);
  assert.equal(w.client.getState().relayState.renewing, false);
  assert.equal(w.sockets[0].readyState, 1);
  // Retry opens another renew socket; accepting swaps and clears the failure.
  await clock.advance(1000);
  await flush();
  assert.equal(w.sockets.length, 4);
  w.sockets[3].accept();
  assert.equal(w.client.getState().renew.state, "renewed");
  assert.equal(w.client.getState().status, "connected");
  w.client.destroy();
});

// ---- audio engine: playback-only listener, gate tone, drop unsent ----------

function fakePlaybackAudioEnv({ initialState = "running", resumeStarts = true } = {}) {
  const contexts = [];
  let getUserMediaCalls = 0;
  class FakeAudioContext {
    constructor() {
      this.state = initialState;
      this.sampleRate = 48000;
      this.destination = {};
      this.currentTime = 0;
      this.audioWorklet = { addModule: async () => {} };
      this.oscillators = [];
      this.resumeCalls = 0;
      this.closed = false;
      contexts.push(this);
    }
    resume() {
      this.resumeCalls += 1;
      const starts =
        typeof resumeStarts === "function" ? resumeStarts(this) : resumeStarts;
      if (starts) {
        this.state = "running";
        return Promise.resolve();
      }
      return new Promise(() => {});
    }
    close() {
      this.closed = true;
      return Promise.resolve();
    }
    createOscillator() {
      const osc = {
        type: "",
        frequency: { value: 0 },
        started: null,
        stopped: null,
        connect() {},
        start(t) {
          this.started = t;
        },
        stop(t) {
          this.stopped = t;
        },
      };
      this.oscillators.push(osc);
      return osc;
    }
    createGain() {
      return {
        gain: {
          value: 1,
          setValueAtTime() {},
          exponentialRampToValueAtTime() {},
        },
        connect() {},
      };
    }
  }
  class FakeAudioWorkletNode {
    constructor(context, name) {
      this.context = context;
      this.name = name;
      this.port = { postMessage() {}, onmessage: null };
    }
    connect() {}
    disconnect() {}
  }
  const mediaDevices = {
    async getUserMedia() {
      getUserMediaCalls += 1;
      throw new Error("a listener must never open the microphone");
    },
    async enumerateDevices() {
      return [];
    },
  };
  return {
    contexts,
    mediaDevices,
    FakeAudioContext,
    FakeAudioWorkletNode,
    getUserMediaCalls: () => getUserMediaCalls,
  };
}

test("audio engine activatePlayback opens playback only, playTone is short, dropUnsent keeps seq", async () => {
  const env = fakePlaybackAudioEnv();
  const engine = new AudioEngine({
    AudioContext: env.FakeAudioContext,
    AudioWorkletNode: env.FakeAudioWorkletNode,
    mediaDevices: env.mediaDevices,
    workletBase: "/softphone",
    setTimer: () => 1,
    clearTimer: () => {},
  });
  const result = await engine.activatePlayback();
  assert.deepEqual(result, { ok: true, mic: "prompt", message: "" });
  assert.equal(env.getUserMediaCalls(), 0, "no microphone request");
  assert.equal(engine.stream, null);
  assert.equal(engine.captureNode, null);
  assert.equal(engine.sending, false);
  assert.equal(engine.micState, "prompt");
  assert.equal(engine.playbackNode.name, "cc-playback");

  assert.equal(engine.playTone(), true);
  const osc = env.contexts[0].oscillators[0];
  assert.equal(osc.type, "sine");
  assert.equal(osc.frequency.value, 880);
  assert.equal(osc.stopped - osc.started, 0.12);

  engine.seq = 42;
  engine.accumLen = 7;
  engine.dropUnsent();
  assert.equal(engine.accumLen, 0);
  assert.equal(engine.seq, 42, "gate drop keeps the next outgoing seq");
  assert.notEqual(engine.resampler, null);
  engine.destroy();
});

test("audio engine activatePlayback checks the real AudioContext with a 1 s limit, not the userActivation flag", async () => {
  // A suspended context whose resume never settles means no sound, even when
  // a test tool reports userActivation as active. Keep the prepared graph so
  // the next click only has to resume it.
  const env = fakePlaybackAudioEnv({
    initialState: "suspended",
    resumeStarts: (ctx) => ctx.resumeCalls >= 2,
  });
  const timers = [];
  const engine = new AudioEngine({
    AudioContext: env.FakeAudioContext,
    AudioWorkletNode: env.FakeAudioWorkletNode,
    mediaDevices: env.mediaDevices,
    userActivation: { isActive: true, hasBeenActive: true },
    setTimer: (fn, ms) => {
      timers.push(ms);
      fn();
      return timers.length;
    },
    clearTimer: () => {},
  });
  const result = await engine.activatePlayback();
  assert.deepEqual(result, {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  });
  assert.deepEqual(timers, [1000], "the real context state is given a 1 s limit");
  assert.equal(env.getUserMediaCalls(), 0);
  assert.equal(env.contexts.length, 1, "the context stays prepared");
  assert.equal(env.contexts[0].closed, false, "the suspended context is not closed");
  assert.equal(engine.context, env.contexts[0]);
  assert.equal(engine.playbackNode.name, "cc-playback");
  assert.equal(engine.playbackNode.context, env.contexts[0]);

  const retried = await engine.activatePlayback();
  assert.deepEqual(retried, { ok: true, mic: "prompt", message: "" });
  assert.equal(env.contexts.length, 1, "click reuses the prepared context");
  assert.equal(env.contexts[0].resumeCalls, 2, "click resumes the same context again");
  assert.equal(env.getUserMediaCalls(), 0);
  engine.destroy();

  // A context that really resumes passes even without a gesture flag.
  const resumedEnv = fakePlaybackAudioEnv({ initialState: "suspended", resumeStarts: true });
  const resumed = new AudioEngine({
    AudioContext: resumedEnv.FakeAudioContext,
    AudioWorkletNode: resumedEnv.FakeAudioWorkletNode,
    mediaDevices: resumedEnv.mediaDevices,
    userActivation: { isActive: false, hasBeenActive: false },
    setTimer: () => 1,
    clearTimer: () => {},
  });
  const ok = await resumed.activatePlayback();
  assert.equal(ok.ok, true);
  assert.equal(resumedEnv.contexts.length, 1);
  assert.equal(resumedEnv.contexts[0].resumeCalls, 1);
  resumed.destroy();
});

test("closeState table preserves every close code, reason and precedence rule", () => {
  const replaced = (code) => ({
    code: code || 4001,
    reason: "replaced",
    state: "replaced",
    message: "This call moved to a newer connection.",
    error: "",
    endedReason: "replaced",
  });
  const takenOver = (code) => ({
    code: code || 4001,
    reason: "taken_over",
    state: "taken-over",
    message: TAKEN_OVER_MESSAGE,
    error: "",
    endedReason: "taken_over",
  });
  const left = (code) => ({
    code: code || 4000,
    reason: "left",
    state: "left",
    message: LEFT_MESSAGE,
    error: "",
    endedReason: "left",
  });
  const notLive = (code) => ({
    code: code || 4000,
    reason: "not_live",
    state: "not-live",
    message: NOT_LIVE_MESSAGE,
    error: "",
    endedReason: "not_live",
  });
  const removed = (code) => ({
    code: code || 4000,
    reason: "removed",
    state: "removed",
    message: REMOVED_MESSAGE,
    error: REMOVED_MESSAGE,
    endedReason: REMOVED_MESSAGE,
  });
  const renewFailed = {
    code: CLOSE_RENEW_FAILED,
    reason: "renew_failed",
    state: "renew-failed",
    message: RENEW_CLOSED_MESSAGE,
    error: RENEW_CLOSED_MESSAGE,
    endedReason: "renew_failed",
  };
  const notAllowed = {
    code: 4003,
    reason: "not_allowed",
    state: "not-allowed",
    message: NOT_ALLOWED_MESSAGE,
    error: NOT_ALLOWED_MESSAGE,
    endedReason: NOT_ALLOWED_MESSAGE,
  };
  const ended = {
    code: 4000,
    reason: "ended",
    state: "call-ended",
    message: CALL_ENDED_MESSAGE,
    error: "",
    endedReason: "ended",
  };
  const other4xxx = (code, reason) => ({
    code,
    reason: reason || "ended",
    state: "call-ended",
    message: CALL_ENDED_MESSAGE,
    error: CALL_ENDED_MESSAGE,
    endedReason: CALL_ENDED_MESSAGE,
  });
  const cases = [
    [[undefined, undefined], null],
    [[null, null], null],
    [[3999, "busy"], null],
    [[5000, "busy"], null],
    [[4000.5, "busy"], null],
    [["4000", "busy"], null],
    [[undefined, "bogus"], null],
    [[4100, "replaced"], replaced(4100)],
    [[0, "replaced"], replaced(0)],
    [[4500, "replaced"], replaced(4500)],
    [[4500, "taken_over"], takenOver(4500)],
    [[4001, undefined], takenOver(4001)],
    [[4002, "taken_over"], takenOver(4002)],
    [[4001, "left"], takenOver(4001)],
    [[4001, "not_live"], takenOver(4001)],
    [[4002, "left"], left(4002)],
    [[undefined, "left"], left(undefined)],
    [[undefined, "not_live"], notLive(undefined)],
    [[4003, "not_live"], notLive(4003)],
    [[4002, "removed"], removed(4002)],
    [[undefined, "removed"], removed(undefined)],
    [[CLOSE_RENEW_FAILED, undefined], renewFailed],
    [[4002, "renew_failed"], renewFailed],
    [[4003, "ended"], notAllowed],
    [[4003, undefined], notAllowed],
    [[4000, undefined], ended],
    [[4000, "weird"], ended],
    [[4500, "ended"], ended],
    [[4999, "busy"], other4xxx(4999, "busy")],
    [[4004, undefined], other4xxx(4004, undefined)],
    [[4004, ""], other4xxx(4004, "")],
  ];
  for (const [input, expected] of cases) {
    assert.deepEqual(closeState(...input), expected, `closeState(${JSON.stringify(input)})`);
  }
});
