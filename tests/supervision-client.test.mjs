// Browser sound client rules for supervisor listening, coaching and joining.
// Uses made-up people and a stubbed /api/supervision route.
import test from "node:test";
import assert from "node:assert/strict";
import { SoftphoneClient } from "../lib/softphone-client/v4.mjs";
import { encodeLive, encodeMediaFrame, decodeMediaFrame } from "../lib/softphone-client/protocol.mjs";
import { AudioEngine } from "../lib/softphone-client/audio-engine.mjs";

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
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
    return this.sent.filter((s) => s instanceof Uint8Array).map((b) => decodeMediaFrame(b));
  }
}

function clientWorld(overrides = {}) {
  const clock = overrides.clock || fakeClock();
  const timeline = [];
  const tokenBodies = [];
  const sockets = [];
  const supervisionCalls = [];
  const ended = [];
  const engine = {
    activateCalls: 0,
    activatePlaybackCalls: 0,
    stopCaptureCalls: 0,
    trackStopCalls: 0,
    deny: false,
    stream: null,
    sending: false,
    playing: false,
    muted: false,
    dropUnsentCalls: 0,
    playToneCalls: 0,
    devices: { microphones: [], speakers: [] },
    stats: { lost: 0 },
    bufferMs: 0,
    level: 0,
    micDeviceId: "",
    async activate() {
      this.activateCalls += 1;
      timeline.push("mic");
      if (this.deny) {
        return { ok: false, mic: "denied", message: "Microphone access is blocked." };
      }
      const track = {
        stopped: false,
        stop() {
          if (this.stopped) return;
          this.stopped = true;
          engine.trackStopCalls += 1;
        },
      };
      this.stream = { getTracks: () => [track], getAudioTracks: () => [track] };
      return { ok: true, mic: "granted", message: "" };
    },
    async activatePlayback() {
      this.activatePlaybackCalls += 1;
      this.playing = true;
      return { ok: true, mic: "prompt", message: "" };
    },
    stopCapture() {
      this.stopCaptureCalls += 1;
      this.sending = false;
      if (this.stream) {
        for (const track of this.stream.getTracks()) {
          try { track.stop(); } catch {}
        }
        this.stream = null;
      }
    },
    playTone() { this.playToneCalls += 1; return true; },
    dropUnsent() { this.dropUnsentCalls += 1; },
    setMuted(on) { this.muted = Boolean(on); return this.muted; },
    startSending() { this.sending = true; },
    stopSending() { this.sending = false; },
    startPlayback() { this.playing = true; },
    stopPlayback() { this.playing = false; },
    handleIncoming() {},
    async chooseMic() { return { ok: true, mic: "granted", message: "" }; },
    async chooseSpeaker() { return { ok: true, message: "" }; },
    async refreshDevices() { return this.devices; },
    destroy() { this.destroyed = true; },
  };
  const state = {
    supervision: overrides.supervision || null,
  };
  const json = (status, body) => ({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  });
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url === "/api/softphone/presence") {
      return json(200, { active: true });
    }
    if (url === "/api/softphone/token") {
      tokenBodies.push(body);
      return json(200, {
        url: "wss://relay.example/v1/browser/" + body.callId,
        token: "token-" + tokenBodies.length,
        room: body.callId,
        ...(body.listenOnly ? { listenOnly: true } : {}),
      });
    }
    if (url === "/api/supervision") {
      timeline.push("supervision:" + body.action);
      supervisionCalls.push({
        body,
        trackStopped: engine.stream === null,
        trackStopCalls: engine.trackStopCalls,
        sending: engine.sending,
      });
      if (state.supervision) return state.supervision(body, { engine, state });
      if (body.action === "start") {
        return json(200, { ok: true, session: { id: "s-mine", callId: body.callId, mode: "listen", state: "starting" } });
      }
      if (body.action === "mode") {
        return json(200, { ok: true, session: { id: body.sessionId, callId: body.callId, mode: body.mode, state: "active" } });
      }
      if (body.action === "stop") return json(200, { ok: true });
    }
    throw new Error("Unexpected request " + url);
  };
  const client = new SoftphoneClient({
    agentId: "agt_priya",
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
  return { client, engine, clock, state, tokenBodies, sockets, supervisionCalls, ended, timeline };
}

async function started(overrides = {}) {
  const w = clientWorld(overrides);
  const res = await w.client.supervisionStart("call_jordan");
  await flush();
  assert.equal(res.ok, true);
  assert.equal(w.sockets.length, 1);
  w.sockets[0].accept();
  assert.equal(w.client.getState().status, "listening");
  return w;
}

async function coaching(overrides = {}) {
  const w = await started(overrides);
  const res = await w.client.supervisionMode("coach", { targetId: "agt_maya" });
  assert.equal(res.ok, true);
  w.sockets[0].deliverText({ t: "state", caller: "connected", mode: "coach", peers: [], v: 5, gate: false });
  return w;
}

const media = () => new Uint8Array(160).fill(3);

test("starting supervision never asks for the microphone and uses the listen-only socket", async () => {
  const w = clientWorld();
  const res = await w.client.supervisionStart("call_jordan");
  await flush();
  assert.equal(res.ok, true);
  assert.deepEqual(w.supervisionCalls[0].body, { action: "start", callId: "call_jordan" });
  assert.equal(w.engine.activateCalls, 0, "no microphone prompt when starting");
  assert.equal(w.engine.activatePlaybackCalls, 1);
  assert.deepEqual(w.tokenBodies[0], {
    callId: "call_jordan",
    tab: "tab-test",
    agentId: "agt_priya",
    listenOnly: true,
  });
  const socket = w.sockets[0];
  socket.accept();
  const s = w.client.getState();
  assert.equal(s.status, "listening");
  assert.equal(s.listenOnly, true);
  assert.equal(s.supervision.active, true);
  assert.equal(s.supervision.sessionId, "s-mine");
  assert.equal(s.supervision.mode, "listen");
  assert.equal(s.supervision.armed, false);
  assert.equal(s.ready, false);
  // A listening supervisor never sends sound even if a coach/talk state arrives
  // before they pressed anything.
  socket.deliverText({ t: "state", caller: "connected", mode: "coach", peers: [], v: 2, gate: false });
  w.engine.onMedia(media(), 1, 10);
  assert.equal(socket.binarySent().length, 0);
  w.client.destroy();
});

test("coach asks the microphone first, then posts the mode, and sends only when relay mode says coach", async () => {
  const w = await started();
  const socket = w.sockets[0];
  const res = await w.client.supervisionMode("coach", { targetId: "agt_maya" });
  assert.equal(res.ok, true);
  // mic first, then the mode request
  const micAt = w.timeline.indexOf("mic");
  const modeAt = w.timeline.indexOf("supervision:mode");
  assert.ok(micAt >= 0 && modeAt > micAt, "microphone is asked before the mode is posted");
  assert.deepEqual(w.supervisionCalls[1].body, {
    action: "mode",
    callId: "call_jordan",
    sessionId: "s-mine",
    mode: "coach",
    targetId: "agt_maya",
  });
  let s = w.client.getState();
  assert.equal(s.supervision.mode, "coach");
  assert.equal(s.supervision.armed, true);
  assert.equal(s.status, "listening");
  // Relay still says listen: no outgoing audio yet.
  socket.deliverText({ t: "state", caller: "connected", mode: "listen", peers: [], v: 4, gate: false });
  w.engine.onMedia(media(), 1, 10);
  assert.equal(socket.binarySent().length, 0, "not sent until relay state says coach or talk");
  assert.equal(w.engine.sending, false);
  // Relay says coach for me: now frames flow.
  socket.deliverText({ t: "state", caller: "connected", mode: "coach", peers: [], v: 5, gate: false });
  w.engine.onMedia(media(), 2, 20);
  assert.equal(w.engine.sending, true);
  assert.equal(socket.binarySent().length, 1);
  w.client.destroy();
});

test("after reload, attach reconnects silently and never arms the microphone", async () => {
  const w = clientWorld();
  const res = await w.client.supervisionAttach("call_jordan", "s-mine", "coach", 3);
  await flush();
  assert.equal(res.ok, true);
  assert.equal(w.supervisionCalls.length, 0, "attach does not start or change a session");
  assert.equal(w.engine.activateCalls, 0);
  assert.equal(w.engine.activatePlaybackCalls, 1);
  assert.deepEqual(w.tokenBodies[0], {
    callId: "call_jordan",
    tab: "tab-test",
    agentId: "agt_priya",
    listenOnly: true,
  });
  const socket = w.sockets[0];
  socket.accept();
  socket.deliverText({ t: "state", caller: "connected", mode: "coach", peers: [], v: 5, gate: false });
  w.engine.onMedia(media(), 1, 10);
  assert.equal(socket.binarySent().length, 0, "not armed until the person presses Coach or Join");
  assert.equal(w.client.getState().supervision.active, true);
  assert.equal(w.client.getState().supervision.mode, "coach");
  assert.equal(w.client.getState().supervision.armed, false);
  w.client.destroy();
});

test("microphone denied stays listening with a plain microphone message and posts no mode", async () => {
  const w = await started();
  w.engine.deny = true;
  const coach = await w.client.supervisionMode("coach");
  assert.equal(coach.ok, false);
  assert.equal(coach.notice, "Allow the microphone to coach.");
  assert.equal(w.supervisionCalls.length, 1, "no mode request after mic denied");
  let s = w.client.getState();
  assert.equal(s.status, "listening");
  assert.equal(s.supervision.active, true);
  assert.equal(s.supervision.notice, "Allow the microphone to coach.");
  assert.equal(s.supervision.armed, false);
  const join = await w.client.supervisionMode("join");
  assert.equal(join.ok, false);
  assert.equal(join.notice, "Allow the microphone to join.");
  s = w.client.getState();
  assert.equal(s.supervision.notice, "Allow the microphone to join.");
  assert.equal(s.status, "listening");
  assert.equal(w.supervisionCalls.length, 1);
  w.sockets[0].deliverText({ t: "state", caller: "connected", mode: "coach", peers: [], v: 2, gate: false });
  w.engine.onMedia(media(), 1, 10);
  assert.equal(w.sockets[0].binarySent().length, 0);
  w.client.destroy();
});

test("coach to join is gated, shows the live message, sends live with the exact v, and reaches talk", async () => {
  const w = await coaching();
  const socket = w.sockets[0];
  // While coaching, sound flows to the coached staff member only.
  w.engine.onMedia(media(), 2, 20);
  assert.equal(socket.binarySent().length, 1, "coach frames flow before join");
  const res = await w.client.supervisionMode("join");
  assert.equal(res.ok, true);
  assert.equal(w.engine.activateCalls, 1, "microphone is not asked a second time while the track is live");
  socket.failNextText = true;
  socket.deliverText({ t: "state", caller: "connected", mode: "talk", peers: [], v: 77, gate: true });
  let s = w.client.getState();
  assert.equal(w.engine.dropUnsentCalls, 1);
  assert.equal(w.engine.playToneCalls, 1);
  assert.equal(s.gateActive, true);
  assert.equal(s.gateV, 77);
  assert.equal(s.gateMessage, "You are live with the caller");
  assert.equal(s.relayState.gate, true);
  w.engine.onMedia(media(), 3, 30);
  assert.equal(socket.binarySent().length, 1, "the only frame sent is the earlier coach frame");
  assert.equal(socket.textSent().includes(encodeLive(77)), false, "failed live send is not counted");
  socket.deliverText({ t: "state", caller: "connected", mode: "talk", peers: [], v: 77, gate: true });
  assert.ok(socket.textSent().includes(encodeLive(77)), "sends live with the exact v");
  w.engine.onMedia(media(), 4, 40);
  assert.equal(socket.binarySent().length, 2, "sound flows once live is sent");
  w.client.destroy();
});

test("going back to listen or leaving turns the microphone off and stops its track before the request", async () => {
  const w = await coaching();
  const socket = w.sockets[0];
  // Join so leaving/back to listen covers audible voice.
  await w.client.supervisionMode("join");
  socket.deliverText({ t: "state", caller: "connected", mode: "talk", peers: [], v: 8, gate: false });
  w.engine.onMedia(media(), 1, 10);
  assert.equal(socket.binarySent().length, 1);
  assert.equal(w.engine.stream !== null, true);

  const back = await w.client.supervisionListen();
  assert.equal(back.ok, true);
  const listenCall = w.supervisionCalls.at(-1);
  assert.deepEqual(listenCall.body, {
    action: "mode",
    callId: "call_jordan",
    sessionId: "s-mine",
    mode: "listen",
  });
  assert.equal(listenCall.trackStopped, true, "track stopped before the mode request");
  assert.equal(listenCall.trackStopCalls, 1);
  assert.equal(listenCall.sending, false, "not sending when the request starts");
  assert.equal(w.engine.stream, null);
  let s = w.client.getState();
  assert.equal(s.supervision.mode, "listen");
  assert.equal(s.supervision.armed, false);
  socket.deliverText({ t: "state", caller: "connected", mode: "listen", peers: [], v: 9, gate: false });
  w.engine.onMedia(media(), 2, 20);
  assert.equal(socket.binarySent().length, 1, "no sound after returning to listen");

  // Join again, then leave.
  await w.client.supervisionMode("join");
  socket.deliverText({ t: "state", caller: "connected", mode: "talk", peers: [], v: 10, gate: false });
  assert.equal(w.engine.stream !== null, true);
  const left = await w.client.supervisionLeave();
  assert.equal(left.ok, true);
  const stopCall = w.supervisionCalls.at(-1);
  assert.deepEqual(stopCall.body, { action: "stop", callId: "call_jordan", sessionId: "s-mine", reason: "left" });
  assert.equal(stopCall.trackStopped, true, "track stopped before the stop request");
  assert.equal(stopCall.trackStopCalls, 2);
  assert.equal(stopCall.sending, false);
  s = w.client.getState();
  assert.equal(s.supervision.active, false);
  assert.equal(s.listenOnly, false);
  w.client.destroy();
});

test("server drop to listen turns the microphone off and stops the track at once", async () => {
  const w = await coaching();
  const socket = w.sockets[0];
  assert.equal(w.engine.stream !== null, true);
  const frames = w.sockets[0].binarySent().length;
  // A snapshot drop and a relay drop are both handled; test snapshot observe.
  const callsBefore = w.supervisionCalls.length;
  w.client.supervisionObserve({ callId: "call_jordan", sessionId: "s-mine", mode: "listen", socket: 3 });
  assert.equal(w.engine.stream, null, "track stopped at once");
  assert.equal(w.engine.trackStopCalls, 1);
  assert.equal(w.engine.sending, false);
  let s = w.client.getState();
  assert.equal(s.supervision.mode, "listen");
  assert.equal(s.supervision.armed, false);
  assert.equal(s.supervision.active, true);
  assert.equal(w.supervisionCalls.length, callsBefore, "server drop posts nothing");
  socket.deliverText({ t: "state", caller: "connected", mode: "coach", peers: [], v: 6, gate: false });
  w.engine.onMedia(media(), 1, 10);
  assert.equal(w.sockets[0].binarySent().length, frames, "no sound after server drop");
  // Relay drop alone also stops the track.
  await w.client.supervisionMode("coach");
  socket.deliverText({ t: "state", caller: "connected", mode: "coach", peers: [], v: 7, gate: false });
  assert.equal(w.engine.stream !== null, true);
  socket.deliverText({ t: "state", caller: "connected", mode: "listen", peers: [], v: 8, gate: false });
  assert.equal(w.engine.stream, null, "relay state without coach/talk stops capture");
  s = w.client.getState();
  assert.equal(s.supervision.armed, false);
  w.client.destroy();
});

test("a stale listening snapshot from before the mode change does not stop the microphone", async () => {
  const w = await started();
  const socket = w.sockets[0];
  w.client.supervisionObserve({
    callId: "call_jordan",
    sessionId: "s-mine",
    mode: "listen",
    socket: 3,
    version: 12,
  });
  const res = await w.client.supervisionMode("coach", { targetId: "agt_maya" });
  assert.equal(res.ok, true);
  assert.equal(w.engine.stream !== null, true);
  // The screen effect reruns with the old listening snapshot before the
  // refresh brings the new version.
  w.client.supervisionObserve({
    callId: "call_jordan",
    sessionId: "s-mine",
    mode: "listen",
    socket: 3,
    version: 12,
  });
  assert.ok(w.engine.stream !== null, "stale snapshot does not stop the microphone");
  assert.equal(w.engine.trackStopCalls, 0);
  let s = w.client.getState();
  assert.equal(s.supervision.mode, "coach");
  assert.equal(s.supervision.armed, true);
  // The fresh snapshot confirms coach at the next version.
  w.client.supervisionObserve({
    callId: "call_jordan",
    sessionId: "s-mine",
    mode: "coach",
    socket: 3,
    version: 13,
  });
  // A later real server drop to listening stops the microphone at once.
  w.client.supervisionObserve({
    callId: "call_jordan",
    sessionId: "s-mine",
    mode: "listen",
    socket: 3,
    version: 14,
  });
  assert.equal(w.engine.stream, null, "track stopped on the real drop");
  assert.equal(w.engine.trackStopCalls, 1);
  s = w.client.getState();
  assert.equal(s.supervision.mode, "listen");
  assert.equal(s.supervision.armed, false);
  socket.deliverText({ t: "state", caller: "connected", mode: "coach", peers: [], v: 6, gate: false });
  w.engine.onMedia(media(), 1, 10);
  assert.equal(socket.binarySent().length, 0, "no sound after the drop");
  w.client.destroy();
});

test("a newer listening snapshot after the mode change is a real drop even before coach is seen", async () => {
  const w = await started();
  w.client.supervisionObserve({
    callId: "call_jordan",
    sessionId: "s-mine",
    mode: "listen",
    socket: 3,
    version: 12,
  });
  const res = await w.client.supervisionMode("coach", { targetId: "agt_maya" });
  assert.equal(res.ok, true);
  assert.ok(w.engine.stream !== null, "coach armed the microphone");
  w.client.supervisionObserve({
    callId: "call_jordan",
    sessionId: "s-mine",
    mode: "listen",
    socket: 3,
    version: 13,
  });
  assert.equal(w.engine.stream, null, "newer version means the server dropped it");
  assert.equal(w.engine.trackStopCalls, 1);
  assert.equal(w.client.getState().supervision.mode, "listen");
  w.client.destroy();
});

test("missing session from state before the snapshot showed it does not end a fresh start", async () => {
  const w = await started();
  const socket = w.sockets[0];
  w.client.supervisionObserve(null);
  let s = w.client.getState();
  assert.equal(s.supervision.active, true, "fresh session stays active until state sees it");
  assert.equal(s.status, "listening");
  assert.equal(s.listenOnly, true);
  // After the state has shown the session once, a missing session means ended.
  w.client.supervisionObserve({ callId: "call_jordan", sessionId: "s-mine", mode: "listen", socket: 2 });
  assert.equal(w.client.getState().supervision.active, true);
  w.client.supervisionObserve(null);
  s = w.client.getState();
  assert.equal(s.supervision.active, false);
  assert.equal(s.listenOnly, false);
  assert.equal(w.supervisionCalls.filter((c) => c.body.action === "stop").length, 0);
  w.client.destroy();
});

test("socket close 4001 or 4002 never posts stop; other unexpected closes post relay_lost and show the notice", async () => {
  for (const code of [4001, 4002]) {
    const w = await coaching();
    const socket = w.sockets[0];
    const before = w.supervisionCalls.length;
    socket.drop(code, code === 4001 ? "taken_over" : "renew_failed");
    await flush();
    const stops = w.supervisionCalls.slice(before).filter((c) => c.body.action === "stop");
    assert.equal(stops.length, 0, "no stop post on " + code);
    assert.equal(w.engine.stream, null, "track stopped on " + code);
    assert.equal(w.client.getState().supervision.lost, false);
    w.client.destroy();
  }

  const w = await coaching();
  const socket = w.sockets[0];
  const before = w.supervisionCalls.length;
  socket.drop(1006, "");
  await flush();
  const stops = w.supervisionCalls.slice(before).filter((c) => c.body.action === "stop");
  assert.equal(stops.length, 1);
  assert.deepEqual(stops[0].body, {
    action: "stop",
    callId: "call_jordan",
    sessionId: "s-mine",
    reason: "relay_lost",
  });
  assert.equal(stops[0].trackStopped, true, "track stopped before posting stop");
  assert.equal(stops[0].sending, false);
  assert.equal(w.engine.stream, null);
  const s = w.client.getState();
  assert.equal(s.supervision.active, false);
  assert.equal(s.supervision.lost, true);
  assert.equal(s.supervision.notice, "Connection lost. Listen again.");
  assert.ok(w.ended.some((e) => e.reason === "relay_lost"));
  w.client.destroy();
});

test("relay bye ends the session without posting relay_lost", async () => {
  const w = await coaching();
  const socket = w.sockets[0];
  const before = w.supervisionCalls.length;
  socket.deliverText({ t: "bye", reason: "ended" });
  socket.drop(4000, "ended");
  await flush();
  const stops = w.supervisionCalls.slice(before).filter((c) => c.body.action === "stop");
  assert.equal(stops.length, 0);
  assert.equal(w.engine.stream, null);
  assert.equal(w.client.getState().supervision.active, false);
  assert.equal(w.client.getState().supervision.notice, "This call ended.");
  w.client.destroy();
});

test("a lost or ended notice clears when dismissed or when listening starts again", async () => {
  const w = await coaching();
  w.sockets[0].drop(1006, "");
  await flush();
  assert.equal(w.client.getState().supervision.notice, "Connection lost. Listen again.");
  assert.equal(w.client.getState().supervision.lost, true);
  w.client.supervisionDismissNotice();
  let s = w.client.getState();
  assert.equal(s.supervision.notice, "");
  assert.equal(s.supervision.lost, false);
  assert.equal(s.supervision.error, "");
  w.client.destroy();

  const ended = await coaching();
  ended.sockets[0].deliverText({ t: "bye", reason: "ended" });
  ended.sockets[0].drop(4000, "ended");
  await flush();
  assert.equal(ended.client.getState().supervision.notice, "This call ended.");
  assert.equal(ended.client.getState().supervision.ended, true);
  const res = await ended.client.supervisionStart("call_jordan");
  await flush();
  assert.equal(res.ok, true);
  s = ended.client.getState();
  assert.equal(s.supervision.notice, "");
  assert.equal(s.supervision.ended, false);
  assert.equal(s.supervision.active, true);
  ended.client.destroy();
});

test("listener renewal near 50 minutes works with a shortened clock and a failed renew on the new socket keeps the old one", async () => {
  const w = await started({ connectionOptions: { renewAfterMs: 5000, renewRetryMs: 1000 } });
  await w.clock.advance(5000);
  await flush();
  assert.equal(w.sockets.length, 2);
  assert.deepEqual(w.tokenBodies.at(-1), {
    callId: "call_jordan",
    tab: "tab-test",
    agentId: "agt_priya",
    listenOnly: true,
    renew: true,
  });
  // Swap: accepting the new socket makes it current; old socket stays ignored.
  w.sockets[1].accept();
  await flush();
  assert.ok(w.sockets[1].textSent().includes(JSON.stringify({ t: "renewed" })));
  w.sockets[0].drop(4001, "replaced");
  await flush();
  assert.equal(w.client.getState().supervision.active, true);
  assert.equal(w.supervisionCalls.filter((c) => c.body.action === "stop").length, 0);

  // The next renew's new socket closes 4002; the old (current) socket and the
  // listening session stay alive, and no stop is posted.
  await w.clock.advance(5000);
  await flush();
  assert.equal(w.sockets.length, 3);
  w.sockets[2].drop(4002, "renew_failed");
  await flush();
  const s = w.client.getState();
  assert.equal(s.supervision.active, true, "session stays after a failed renew on the new socket");
  assert.equal(s.status, "listening");
  assert.equal(s.supervision.lost, false);
  assert.equal(w.supervisionCalls.filter((c) => c.body.action === "stop").length, 0);
  w.sockets[1].deliverText({ t: "state", caller: "connected", mode: "listen", peers: [], v: 2, gate: false });
  assert.equal(w.client.getState().supervision.active, true);
  w.client.destroy();
});

test("audio engine stopCapture stops the microphone track and keeps playback running", () => {
  const engine = new AudioEngine({ AudioContext: class {}, AudioWorkletNode: class {} });
  const track = {
    stopped: 0,
    stop() { this.stopped += 1; },
    onended: null,
  };
  let playbackPosts = 0;
  engine.stream = { getTracks: () => [track], getAudioTracks: () => [track] };
  engine.micTrack = track;
  engine.sending = true;
  engine.playing = true;
  engine.accumLen = 5;
  engine.sourceNode = { disconnect() {} };
  engine.captureNode = { disconnect() {}, port: { onmessage: null, postMessage() {} } };
  engine.playbackNode = { port: { postMessage() { playbackPosts += 1; } } };
  engine.stopCapture();
  assert.equal(track.stopped, 1, "track stopped");
  assert.equal(track.onended, null);
  assert.equal(engine.stream, null);
  assert.equal(engine.captureNode, null);
  assert.equal(engine.sourceNode, null);
  assert.equal(engine.sending, false);
  assert.equal(engine.accumLen, 0);
  assert.equal(engine.playing, true, "playback keeps running");
  assert.notEqual(engine.playbackNode, null);
  assert.equal(playbackPosts, 0);
  engine.destroy();
});
