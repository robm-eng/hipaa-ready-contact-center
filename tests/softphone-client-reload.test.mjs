import test from "node:test";
import assert from "node:assert/strict";
import { SoftphoneClient } from "../lib/softphone-client/v4.mjs";
import {
  AudioEngine,
  MIC_BLOCKED_MESSAGE,
  NEEDS_CLICK_MESSAGE,
} from "../lib/softphone-client/audio-engine.mjs";

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

async function waitFor(check, timeoutMs = 2000, label = "condition") {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("Timed out waiting for " + label);
}

function memoryStorage(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

class FakeSocket {
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.binaryType = "blob";
    this.protocol = "ccv1";
    this.sent = [];
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
  }
  send(data) {
    this.sent.push(data);
  }
  close(code, reason) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code: code ?? 1000, reason: reason ?? "" });
  }
  accept() {
    this.readyState = 1;
    this.protocol = "ccv1";
    this.onopen?.();
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code, reason: "" });
  }
}

function fakeEngine() {
  return {
    active: false,
    muted: false,
    sending: false,
    playing: false,
    destroyed: false,
    failNext: null,
    devices: {
      microphones: [{ id: "mic-1", label: "Headset" }],
      speakers: [{ id: "spk-1", label: "Speakers" }],
    },
    micDeviceId: "mic-1",
    bufferMs: 60,
    stats: { lost: 0 },
    level: 0.25,
    activateCalls: [],
    async activate(preferred) {
      this.activateCalls.push(preferred);
      if (this.failNext) {
        const next = this.failNext;
        this.failNext = null;
        return next;
      }
      this.active = true;
      return { ok: true, mic: "granted", message: "" };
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
    handleIncoming() {
      return true;
    },
    async refreshDevices() {
      return this.devices;
    },
    destroy() {
      this.destroyed = true;
    },
  };
}

function deferredSoundEngine() {
  const engine = fakeEngine();
  engine.ensureSoundCalls = [];
  engine.soundResolvers = [];
  engine.ensureSound = (options = {}) => {
    engine.ensureSoundCalls.push({ ...options });
    return new Promise((resolve) => engine.soundResolvers.push(resolve));
  };
  return engine;
}

function world(overrides = {}) {
  const presenceBodies = [];
  const tokenBodies = [];
  const sockets = [];
  const ended = [];
  const state = {
    presenceAnswer: overrides.presenceAnswer || { active: true },
    presenceStatus: overrides.presenceStatus || 0,
    tokenStatus: 200,
    tokenError: "denied",
    shared: overrides.shared || null,
  };
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url === "/api/softphone/presence") {
      presenceBodies.push(body);
      if (state.presenceStatus) {
        return {
          ok: false,
          status: state.presenceStatus,
          json: async () => ({}),
        };
      }
      if (state.shared) {
        const shared = state.shared;
        if (body.release === true) {
          if (shared.activeTab === body.tab) shared.activeTab = null;
          return { ok: true, status: 200, json: async () => ({ active: true, released: true }) };
        }
        if (body.takeover === true) {
          shared.activeTab = body.tab;
          return { ok: true, status: 200, json: async () => ({ active: true }) };
        }
        if (shared.activeTab && shared.activeTab !== body.tab) {
          return { ok: true, status: 200, json: async () => ({ active: false, reason: "other_tab" }) };
        }
        shared.activeTab = body.tab;
        return { ok: true, status: 200, json: async () => ({ active: true }) };
      }
      const answer = body.takeover ? { active: true } : state.presenceAnswer;
      return { ok: true, status: 200, json: async () => answer };
    }
    if (url === "/api/softphone/token") {
      tokenBodies.push(body);
      if (state.tokenStatus !== 200) {
        return {
          ok: false,
          status: state.tokenStatus,
          json: async () => ({ error: state.tokenError }),
        };
      }
      const n = tokenBodies.length;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          url: "wss://relay.example/v1/browser/" + body.callId,
          token: "token-" + n,
          room: body.callId,
        }),
      };
    }
    throw new Error("Unexpected request " + url);
  };
  const engine = overrides.engine || fakeEngine();
  const sessionStorage =
    overrides.sessionStorage ||
    memoryStorage({ "cc-softphone-tab": "tab-test" });
  const localStorage = overrides.localStorage || memoryStorage();
  const client = new SoftphoneClient({
    agentId: overrides.agentId === undefined ? "agt_maya" : overrides.agentId,
    fetchImpl,
    engine,
    sessionStorage,
    localStorage,
    permissions: overrides.permissions,
    gestureTarget: overrides.gestureTarget,
    createSocket: (url, protocols) => {
      const socket = new FakeSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
    onCallEnded: (info) => ended.push(info),
  });
  return { client, engine, state, presenceBodies, tokenBodies, sockets, ended, sessionStorage, localStorage };
}

test("a fresh page with microphone permission returns to the live call by itself", async () => {
  const prefs = memoryStorage({ "cc-softphone-mic-granted": "1" });
  const w = world({ localStorage: prefs });
  assert.equal(w.client.getState().status, "idle");
  assert.equal(w.tokenBodies.length, 0);

  w.client.setActiveCall("call-live");
  await waitFor(() => w.sockets.length === 1, 2000, "return socket");
  assert.equal(w.engine.activateCalls.length, 1, "microphone started without a click");
  assert.equal(w.tokenBodies.length, 1);
  assert.equal(w.tokenBodies[0].callId, "call-live");
  assert.ok(
    w.presenceBodies.some((body) => body.takeover === true),
    "phone claimed for this tab before joining",
  );
  w.sockets[0].accept();
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.client.getState().callId, "call-live");
  assert.equal(w.client.getState().ready, true);
  assert.equal(w.engine.sending, true);
  assert.equal(w.engine.playing, true);
  w.client.destroy();
});

test("auto return after reload never flashes Return to call while it joins", async () => {
  const prefs = memoryStorage({ "cc-softphone-mic-granted": "1" });
  const w = world({
    localStorage: prefs,
    presenceAnswer: { active: true, agentId: "agt_maya", ready: true },
  });
  const statuses = [];
  w.client.subscribe((snap) => statuses.push(snap.status));
  w.client.setActiveCall("call-live");
  assert.equal(w.client.getState().status, "connecting");
  await waitFor(() => w.sockets.length === 1, 2000, "return socket");
  assert.equal(statuses.includes("return"), false, `statuses: ${statuses.join(",")}`);
  assert.equal(w.client.getState().status, "connecting");
  w.sockets[0].accept();
  assert.equal(w.client.getState().status, "connected");
  w.client.destroy();
});

test("without a saved microphone permission the page shows Return to call, prewarms token and socket, and the click joins the same socket", async () => {
  const w = world();
  w.client.setActiveCall("call-wait");
  assert.equal(w.client.getState().status, "return");
  assert.equal(w.client.getState().ready, false);
  assert.equal(w.engine.activateCalls.length, 0, "microphone is not touched before the click");
  await waitFor(() => w.sockets.length === 1, 2000, "prewarmed socket");
  await flush();
  assert.equal(w.engine.activateCalls.length, 0, "microphone stays untouched while waiting");
  assert.equal(w.tokenBodies.length, 1, "token is fetched before the click");
  assert.equal(w.tokenBodies[0].callId, "call-wait");
  assert.ok(
    w.presenceBodies.some((body) => body.takeover === true),
    "presence is claimed for this tab before the click",
  );
  assert.equal(
    w.presenceBodies.some((body) => body.ready === true),
    false,
    "phone is not marked ready before the click",
  );

  // The warm socket may finish joining before the click. It must remain
  // text-only: no microphone, no frames, no playback and no Connected state.
  w.sockets[0].accept();
  w.sockets[0].onmessage({
    data: JSON.stringify({
      t: "state",
      caller: "connected",
      mode: "talk",
      peers: [{ user: "agt_maya", name: "Maya Chen" }],
      v: 7,
    }),
  });
  await flush();
  assert.equal(w.client.getState().status, "return");
  assert.equal(w.client.getState().ready, false);
  assert.equal(w.client.getState().callId, null);
  assert.equal(w.engine.activateCalls.length, 0, "still no microphone before the click");
  assert.equal(w.engine.sending, false, "warm socket sends no audio before the click");
  assert.equal(w.engine.playing, false, "warm socket starts no playback before the click");
  assert.equal(
    w.sockets[0].sent.filter((item) => item instanceof Uint8Array).length,
    0,
    "warm socket carries no sound frame before the click",
  );

  const returned = await w.client.returnToCall();
  assert.equal(returned, true);
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.client.getState().callId, "call-wait");
  assert.equal(w.client.getState().relayState.caller, "connected");
  assert.equal(w.client.getState().relayState.mode, "talk");
  assert.equal(w.client.getState().relayState.v, 7, "relay state from the warm socket is replayed");
  assert.equal(w.engine.activateCalls.length, 1);
  assert.equal(w.tokenBodies.length, 1, "click reuses the prewarmed token");
  assert.equal(w.sockets.length, 1, "click reuses the prewarmed socket");
  assert.ok(w.presenceBodies.some((body) => body.takeover === true));
  assert.equal(w.localStorage.getItem("cc-softphone-mic-granted"), "1");
  w.client.destroy();
});

test("a warm promotion is Connected only after the strict first-frame sound check passes", async () => {
  const engine = deferredSoundEngine();
  const w = world({ engine });
  w.client.setActiveCall("call-strict-warm");
  await waitFor(() => w.sockets.length === 1, 2000, "prewarmed socket");
  w.sockets[0].accept();
  assert.equal(await w.client.returnToCall(), true);
  await flush();
  assert.equal(w.client.getState().status, "connecting");
  assert.equal(w.client.getState().callId, "call-strict-warm");
  assert.equal(engine.ensureSoundCalls.length, 1);
  assert.equal(engine.ensureSoundCalls[0].requireMic, true);
  assert.equal(engine.ensureSoundCalls[0].requireFrame, true);
  assert.equal(engine.sending, true);
  assert.equal(engine.playing, true);

  engine.soundResolvers.shift()(true);
  await waitFor(
    () => w.client.getState().status === "connected",
    2000,
    "connected after sound proof",
  );
  assert.equal(w.client.getState().ready, true);
  w.client.destroy();
});

test("if the socket fails once after the click the warm call reconnects and checks sound again", async () => {
  const engine = deferredSoundEngine();
  const w = world({ engine });
  w.client.setActiveCall("call-strict-drop");
  await waitFor(() => w.sockets.length === 1, 2000, "prewarmed socket");
  w.sockets[0].accept();
  assert.equal(await w.client.returnToCall(), true);
  await flush();
  assert.equal(w.client.getState().status, "connecting");
  assert.equal(engine.ensureSoundCalls.length, 1);

  w.sockets[0].drop(1006);
  await waitFor(
    () => w.client.getState().status === "reconnecting",
    2000,
    "reconnecting after socket failure",
  );
  assert.equal(w.tokenBodies.length, 1);
  await waitFor(() => w.sockets.length === 2, 3000, "reconnected socket");
  assert.equal(w.tokenBodies.length, 2, "reconnect fetches a fresh token");
  w.sockets[1].accept();
  await flush();
  assert.equal(w.client.getState().status, "reconnecting");
  assert.equal(engine.ensureSoundCalls.length, 2);
  assert.equal(engine.ensureSoundCalls[1].requireFrame, true);

  engine.soundResolvers[0](true);
  await flush();
  assert.equal(w.client.getState().status, "reconnecting", "stale proof is ignored");
  engine.soundResolvers[1](true);
  await waitFor(
    () => w.client.getState().status === "connected",
    2000,
    "connected after reconnect sound proof",
  );
  assert.equal(w.sockets.length, 2);
  w.client.destroy();
});

test("a warm socket that drops before the click reconnects without starting sound", async () => {
  const w = world();
  w.client.setActiveCall("call-warm-drop");
  await waitFor(() => w.sockets.length === 1, 2000, "prewarmed socket");
  w.sockets[0].accept();
  w.sockets[0].drop(1006);
  await waitFor(() => w.sockets.length === 2, 3000, "second prewarm socket");
  assert.equal(w.tokenBodies.length, 2, "prewarm reconnects with a fresh token");
  assert.equal(w.client.getState().status, "return");
  assert.equal(w.engine.activateCalls.length, 0);
  w.sockets[1].accept();
  await flush();
  assert.equal(w.client.getState().status, "return");
  assert.equal(w.engine.sending, false);
  assert.equal(await w.client.returnToCall(), true);
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.sockets.length, 2);
  w.client.destroy();
});

test("the caller hanging up while prewarmed before the click clears Return to call", async () => {
  const w = world();
  w.client.setActiveCall("call-gone-warm");
  await waitFor(() => w.sockets.length === 1, 2000, "prewarmed socket");
  w.sockets[0].accept();
  w.sockets[0].onmessage({ data: JSON.stringify({ t: "bye", reason: "ended" }) });
  await flush();
  assert.equal(w.client.getState().status, "idle");
  assert.equal(w.client.getState().callId, null);
  assert.equal(w.client.getState().ready, false);
  assert.equal(w.engine.sending, false);
  assert.deepEqual(w.ended, [{ reason: "ended" }]);
  assert.equal(await w.client.returnToCall(), false);
  w.client.destroy();
});

test("two quick reloads before a click leave only the newest page joined to the call", async () => {
  const shared = { activeTab: null };
  const prefs = memoryStorage();
  const tab = memoryStorage({ "cc-softphone-tab": "tab-quick" });
  const oldPage = world({
    localStorage: prefs,
    sessionStorage: tab,
    shared,
  });
  await oldPage.client.activate();
  await oldPage.client.connect("call-quick");
  await waitFor(() => oldPage.sockets.length === 1, 2000, "old page socket");
  oldPage.sockets[0].accept();
  assert.equal(oldPage.client.getState().status, "connected");

  const firstReload = world({ localStorage: prefs, sessionStorage: tab, shared });
  firstReload.engine.failNext = {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  };
  firstReload.client.setActiveCall("call-quick");
  await waitFor(() => firstReload.sockets.length === 1, 2000, "first reload socket");
  const secondReload = world({ localStorage: prefs, sessionStorage: tab, shared });
  secondReload.engine.failNext = {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  };
  secondReload.client.setActiveCall("call-quick");
  await waitFor(() => secondReload.sockets.length === 1, 2000, "second reload socket");
  firstReload.client.destroy();
  oldPage.client.destroy();
  await flush();
  assert.equal(secondReload.client.getState().status, "return");
  assert.equal(secondReload.tokenBodies.length, 1);
  assert.equal(secondReload.sockets.length, 1);

  assert.equal(await secondReload.client.returnToCall(), true);
  secondReload.sockets[0].accept();
  assert.equal(secondReload.client.getState().status, "connected");
  assert.equal(secondReload.tokenBodies.length, 1, "click reuses the newest prewarm token");
  assert.equal(secondReload.engine.activateCalls.length, 2, "one auto attempt, then the click");
  secondReload.client.destroy();
});

test("a suspended browser keeps Return to call with no error and the click rejoins", async () => {
  const prefs = memoryStorage({ "cc-softphone-mic-granted": "1" });
  const w = world({ localStorage: prefs });
  w.engine.failNext = {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  };
  w.client.setActiveCall("call-click");
  await waitFor(() => w.engine.activateCalls.length === 1, 2000, "first auto attempt");
  await waitFor(() => w.sockets.length === 1, 2000, "prewarmed socket");
  await flush();
  assert.equal(w.client.getState().status, "return");
  assert.equal(w.client.getState().error, "");
  assert.equal(w.client.getState().ready, false);
  assert.equal(w.tokenBodies.length, 1, "prewarm fetched the token without a click");
  assert.equal(w.sockets.length, 1, "prewarm opened the relay socket without a click");
  assert.equal(prefs.getItem("cc-softphone-mic-granted"), "1");
  assert.equal(
    w.presenceBodies.some((body) => body.ready === true),
    false,
    "phone is not marked ready while waiting for a click",
  );

  const returned = await w.client.returnToCall();
  assert.equal(returned, true);
  await waitFor(() => w.sockets.length === 1, 2000, "socket after click");
  w.sockets[0].accept();
  assert.equal(w.engine.activateCalls.length, 2);
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.client.getState().error, "");
  assert.equal(w.tokenBodies.length, 1, "click reuses the prewarmed token");
  assert.equal(w.tokenBodies[0].callId, "call-click");
  w.client.destroy();
});

test("an auto-start that already failed under autoplay still shows Return to call for a live call", async () => {
  const prefs = memoryStorage({ "cc-softphone-mic-granted": "1" });
  const w = world({
    localStorage: prefs,
    permissions: { query: async () => ({ state: "granted" }) },
  });
  w.engine.failNext = {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  };
  await w.client.autoStart();
  await flush();
  assert.equal(w.client.getState().status, "idle");
  assert.equal(w.client.getState().mic, "prompt");
  assert.equal(w.engine.activateCalls.length, 1);

  w.client.setActiveCall("call-race");
  await waitFor(() => w.sockets.length === 1, 2000, "prewarmed socket");
  await flush();
  assert.equal(w.client.getState().status, "return");
  assert.equal(w.client.getState().error, "");
  assert.equal(w.client.getState().ready, false);
  assert.equal(w.engine.activateCalls.length, 1, "no second automatic microphone attempt");
  assert.equal(w.tokenBodies.length, 1, "prewarm fetched the token without a click");
  assert.equal(prefs.getItem("cc-softphone-mic-granted"), "1");

  const returned = await w.client.returnToCall();
  assert.equal(returned, true);
  await waitFor(() => w.sockets.length === 1, 2000, "socket after click");
  w.sockets[0].accept();
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.engine.activateCalls.length, 2);
  assert.equal(w.tokenBodies.length, 1, "click reuses the prewarmed token");
  assert.equal(w.tokenBodies[0].callId, "call-race");
  w.client.destroy();
});

test("a blocked microphone after reload shows the block, then Try again rejoins the call", async () => {
  const prefs = memoryStorage({ "cc-softphone-mic-granted": "1" });
  const w = world({ localStorage: prefs });
  w.engine.failNext = {
    ok: false,
    kind: "denied",
    mic: "denied",
    message: MIC_BLOCKED_MESSAGE,
  };
  w.client.setActiveCall("call-denied");
  await waitFor(() => w.client.getState().status === "mic-blocked", 2000, "mic blocked status");
  assert.equal(w.client.getState().error, MIC_BLOCKED_MESSAGE);
  assert.equal(prefs.getItem("cc-softphone-mic-granted"), null);
  assert.equal(w.tokenBodies.length, 0);

  const tried = await w.client.activate();
  assert.equal(tried, true);
  await waitFor(() => w.sockets.length === 1, 2000, "socket after Try again");
  w.sockets[0].accept();
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.client.getState().callId, "call-denied");
  assert.equal(w.tokenBodies[0].callId, "call-denied");
  assert.equal(prefs.getItem("cc-softphone-mic-granted"), "1");
  w.client.destroy();
});

test("mute survives a reload of the same call and is the first thing the new socket hears; a new call starts unmuted", async () => {
  const prefs = memoryStorage();
  const tab = memoryStorage({ "cc-softphone-tab": "tab-test" });
  const first = world({ localStorage: prefs, sessionStorage: tab });
  await first.client.activate();
  await first.client.connect("call-muted");
  await waitFor(() => first.sockets.length === 1, 2000, "first socket");
  first.sockets[0].accept();
  first.client.setMuted(true);
  assert.deepEqual(JSON.parse(tab.getItem("cc-softphone-call-mute")), {
    callId: "call-muted",
    muted: true,
  });
  assert.equal(prefs.getItem("cc-softphone-muted"), null);
  first.client.destroy();

  const reloaded = world({ localStorage: prefs, sessionStorage: tab });
  assert.equal(reloaded.client.getState().muted, false);
  reloaded.client.setActiveCall("call-muted");
  await waitFor(() => reloaded.sockets.length === 1, 2000, "reloaded socket");
  assert.equal(reloaded.client.getState().muted, true);
  assert.equal(reloaded.engine.muted, true);
  reloaded.sockets[0].accept();
  assert.equal(
    reloaded.sockets[0].sent[0],
    JSON.stringify({ t: "mute", on: true }),
  );
  assert.equal(reloaded.client.getState().status, "connected");
  assert.equal(
    reloaded.sockets[0].sent.filter((item) => item instanceof Uint8Array).length,
    0,
    "no sound is sent while still muted",
  );

  reloaded.client.disconnect();
  assert.equal(tab.getItem("cc-softphone-call-mute"), null);
  assert.equal(reloaded.client.getState().muted, false);
  assert.equal(reloaded.engine.muted, false);
  await reloaded.client.connect("call-next");
  await waitFor(() => reloaded.sockets.length === 2, 2000, "new call socket");
  reloaded.sockets[1].accept();
  assert.equal(reloaded.client.getState().muted, false);
  assert.equal(reloaded.engine.muted, false);
  assert.equal(
    reloaded.sockets[1].sent.includes(JSON.stringify({ t: "mute", on: true })),
    false,
    "a new call never sends a muted state",
  );
  assert.notEqual(
    reloaded.sockets[1].sent[0],
    JSON.stringify({ t: "mute", on: true }),
  );
  reloaded.client.setMuted(true);
  assert.deepEqual(JSON.parse(tab.getItem("cc-softphone-call-mute")), {
    callId: "call-next",
    muted: true,
  });
  // Switching straight to another call while muted starts that call unmuted.
  await reloaded.client.connect("call-third");
  await waitFor(() => reloaded.sockets.length === 3, 2000, "third call socket");
  reloaded.sockets[2].accept();
  assert.equal(reloaded.client.getState().muted, false);
  assert.equal(reloaded.engine.muted, false);
  assert.equal(
    reloaded.sockets[2].sent.includes(JSON.stringify({ t: "mute", on: true })),
    false,
  );
  assert.equal(tab.getItem("cc-softphone-call-mute"), null);
  reloaded.client.destroy();
});

test("when the caller hangs up during the gap the return screen clears and the microphone stays off", async () => {
  const tab = memoryStorage({
    "cc-softphone-tab": "tab-test",
    "cc-softphone-call-mute": JSON.stringify({ callId: "call-gone", muted: true }),
  });
  const w = world({ sessionStorage: tab });
  w.client.setActiveCall("call-gone");
  assert.equal(w.client.getState().status, "return");
  assert.equal(w.client.getState().muted, true);
  assert.equal(w.engine.muted, true);

  w.client.setActiveCall(null);
  assert.equal(w.client.getState().status, "idle");
  assert.equal(w.client.getState().muted, false);
  assert.equal(w.engine.muted, false);
  assert.equal(tab.getItem("cc-softphone-call-mute"), null);
  assert.equal(w.engine.activateCalls.length, 0);
  assert.equal(w.tokenBodies.length, 0, "cancelled prewarm fetches no token");
  assert.equal(w.sockets.length, 0, "cancelled prewarm opens no socket");
  assert.equal(
    w.presenceBodies.some((body) => body.takeover === true),
    false,
    "cancelled prewarm does not claim the phone",
  );
  await flush();
  assert.equal(w.tokenBodies.length, 0);
  assert.equal(w.sockets.length, 0);
  w.client.destroy();
});

test("a reloaded page takes over the live call while the old page's socket is still open", async () => {
  const shared = { activeTab: null };
  const prefs = memoryStorage({ "cc-softphone-mic-granted": "1" });
  const oldPage = world({
    localStorage: memoryStorage({ "cc-softphone-mic-granted": "1" }),
    sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-reload" }),
    shared,
  });
  await oldPage.client.activate();
  await oldPage.client.connect("call-reload-takeover");
  await waitFor(() => oldPage.sockets.length === 1, 2000, "old page socket");
  oldPage.sockets[0].accept();
  assert.equal(oldPage.client.getState().status, "connected");
  assert.equal(oldPage.engine.sending, true);
  assert.equal(oldPage.sockets[0].readyState, 1, "old socket is still open");

  // A reload is a new page for the same person with the same tab id and a
  // fresh document. It must claim the phone and start sound without waiting
  // for the old page's socket to end.
  const newPage = world({
    localStorage: prefs,
    sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-reload" }),
    shared,
  });
  newPage.client.setActiveCall("call-reload-takeover");
  await waitFor(() => newPage.sockets.length === 1, 2000, "new page socket");
  assert.equal(oldPage.sockets[0].readyState, 1, "old socket is still open when the new page joins");
  newPage.sockets[0].accept();
  assert.equal(newPage.client.getState().status, "connected");
  assert.equal(newPage.engine.sending, true);
  assert.equal(newPage.engine.playing, true);
  assert.ok(
    newPage.presenceBodies.some((body) => body.takeover === true),
    "the reloaded page claimed the phone before joining",
  );

  // The relay then tells the old page it was taken over.
  oldPage.sockets[0].close(4001, "taken_over");
  await waitFor(() => oldPage.client.getState().status === "other-tab", 2000, "old page other-tab");
  assert.equal(oldPage.engine.sending, false);
  assert.equal(oldPage.engine.playing, false);
  assert.deepEqual(oldPage.ended, [{ reason: "taken_over" }]);
  assert.equal(newPage.client.getState().status, "connected", "new page keeps the sound");
  newPage.client.destroy();
  oldPage.client.destroy();
});

test("two tabs: a second tab opens as another tab and does not steal the call; Use it here takes over", async () => {
  const prefs = memoryStorage();
  const shared = { activeTab: null };
  const first = world({
    localStorage: prefs,
    sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-a" }),
    shared,
  });
  await first.client.activate();
  await first.client.connect("call-two");
  await waitFor(() => first.sockets.length === 1, 2000, "first tab socket");
  first.sockets[0].accept();
  assert.equal(first.client.getState().status, "connected");
  assert.equal(first.engine.sending, true);

  const second = world({
    localStorage: prefs,
    sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-b" }),
    shared,
  });
  second.client.setActiveCall("call-two");
  await waitFor(() => second.client.getState().status === "other-tab", 2000, "second tab other-tab");
  assert.equal(second.sockets.length, 0, "second tab does not join the call");
  assert.equal(second.tokenBodies.length, 0, "second tab fetches no token before Use it here");
  assert.equal(
    second.presenceBodies.some((body) => body.takeover === true && body.tab === "tab-b"),
    false,
    "second tab does not take the phone on its own",
  );
  assert.equal(shared.activeTab, "tab-a");
  assert.equal(first.client.getState().status, "connected");
  assert.equal(first.engine.sending, true);

  // Use it here claims the phone and then joins the same call.
  assert.equal(await second.client.takeOver(), true);
  await second.client.connect("call-two");
  await waitFor(() => second.sockets.length === 1, 2000, "second tab socket");
  assert.ok(
    second.presenceBodies.some((body) => body.takeover === true && body.tab === "tab-b"),
    "Use it here claims presence",
  );
  second.sockets[0].accept();
  assert.equal(second.client.getState().status, "connected");
  assert.equal(second.engine.sending, true);
  assert.equal(second.engine.playing, true);

  // The relay closes the old tab's socket when the new tab joins the room.
  first.sockets[0].close(4001, "taken_over");
  await waitFor(() => first.client.getState().status === "other-tab", 2000, "old tab other-tab");
  assert.equal(first.engine.sending, false);
  assert.equal(first.engine.playing, false);
  assert.equal(first.client.getState().callId, null);
  assert.deepEqual(first.ended, [{ reason: "taken_over" }]);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(first.sockets.length, 1, "old tab does not reconnect");
  assert.equal(second.client.getState().status, "connected");
  assert.equal(second.engine.sending, true);
  assert.equal([first.engine, second.engine].filter((engine) => engine.sending).length, 1);
  first.client.destroy();
  second.client.destroy();
});

test("a second tab whose presence check fails does not prewarm, claim, or take the first tab's call", async () => {
  const prefs = memoryStorage();
  const shared = { activeTab: null };
  const first = world({
    localStorage: prefs,
    sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-a" }),
    shared,
  });
  await first.client.activate();
  await first.client.connect("call-fail-check");
  await waitFor(() => first.sockets.length === 1, 2000, "first tab socket");
  first.sockets[0].accept();
  assert.equal(first.client.getState().status, "connected");
  assert.equal(first.engine.sending, true);

  const second = world({
    localStorage: prefs,
    sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-b" }),
    shared,
    presenceStatus: 500,
  });
  second.client.setActiveCall("call-fail-check");
  try {
  await waitFor(() => second.presenceBodies.length >= 1, 2000, "second tab presence request");
  await flush();
  assert.equal(second.sockets.length, 0, "second tab opens no call socket");
  assert.equal(second.tokenBodies.length, 0, "second tab fetches no token");
  assert.equal(
    second.presenceBodies.some((body) => body.takeover === true),
    false,
    "second tab does not claim the phone after a failed check",
  );
  assert.equal(shared.activeTab, "tab-a");
  assert.equal(first.client.getState().status, "connected", "first tab keeps its call");
  assert.equal(first.engine.sending, true, "first tab keeps sending sound");
  assert.equal(first.sockets[0].readyState, 1, "first tab socket stays open");

  // Return to call after the click works as before once presence answers.
  second.state.presenceStatus = 0;
  assert.equal(await second.client.returnToCall(), true);
  await waitFor(() => second.sockets.length === 1, 2000, "second tab socket after click");
  second.sockets[0].accept();
  await waitFor(() => second.client.getState().status === "connected", 2000, "second tab connected after click");
  assert.ok(
    second.presenceBodies.some((body) => body.takeover === true),
    "Return to call claims the phone",
  );
  } finally {
    first.client.destroy();
    second.client.destroy();
  }
});

test("connecting to the same call twice shares one token request and one socket", async () => {
  const w = world();
  await w.client.activate();
  const first = w.client.connect("call-once");
  const second = w.client.connect("call-once");
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a, true);
  assert.equal(b, true);
  await waitFor(() => w.sockets.length === 1, 2000, "one socket");
  assert.equal(w.tokenBodies.length, 1, "one token request");
  w.sockets[0].accept();
  assert.equal(w.client.getState().status, "connected");
  const again = await w.client.connect("call-once");
  assert.equal(again, true);
  await flush();
  assert.equal(w.tokenBodies.length, 1);
  assert.equal(w.sockets.length, 1);
  assert.equal(w.client.getState().status, "connected");
  w.client.destroy();
});

// ---- audio engine: suspended context needs a click -------------------------

function makeAudioEnv({ states = [], resumeStarts = false } = {}) {
  const contexts = [];
  const tracks = [];
  const moduleCalls = [];
  const queue = [...states];
  class FakeAudioContext {
    constructor() {
      this.state = queue.length ? queue.shift() : "running";
      this.sampleRate = 48000;
      this.destination = {};
      this.closed = false;
      this.resumeCalls = 0;
      this.audioWorklet = {
        addModule: async (url) => {
          moduleCalls.push({ context: this, url });
        },
      };
      contexts.push(this);
    }
    createMediaStreamSource() {
      return { connect() {}, disconnect() {} };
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
      const track = {
        readyState: "live",
        stopped: false,
        stop() {
          this.stopped = true;
          this.readyState = "ended";
        },
        getSettings() {
          return { deviceId: "mic-1" };
        },
      };
      tracks.push(track);
      return { getTracks: () => [track], getAudioTracks: () => [track] };
    },
    async enumerateDevices() {
      return [];
    },
  };
  return { contexts, tracks, moduleCalls, mediaDevices, FakeAudioContext, FakeAudioWorkletNode };
}

test("audio engine prepare loads the context and worklets without resuming or opening the microphone, then activate reuses them", async () => {
  const env = makeAudioEnv({ states: ["suspended"], resumeStarts: true });
  const engine = new AudioEngine({
    AudioContext: env.FakeAudioContext,
    AudioWorkletNode: env.FakeAudioWorkletNode,
    mediaDevices: env.mediaDevices,
    workletBase: "/softphone",
  });
  assert.equal(engine.prepare(), true);
  assert.equal(engine.prepare(), true, "a second prepare is a no-op");
  await flush();
  assert.equal(env.contexts.length, 1, "one prepared AudioContext");
  assert.equal(env.contexts[0].resumeCalls, 0, "prepare never resumes sound");
  assert.equal(env.tracks.length, 0, "prepare never asks for the microphone");
  assert.deepEqual(
    env.moduleCalls.map((item) => item.context),
    [env.contexts[0], env.contexts[0]],
  );
  assert.deepEqual(
    env.moduleCalls.map((item) => item.url),
    ["/softphone/capture-worklet.js", "/softphone/playback-worklet.js"],
  );

  const result = await engine.activate();
  assert.equal(result.ok, true);
  assert.equal(env.contexts.length, 1, "click reuses the prepared context");
  assert.equal(env.contexts[0].resumeCalls, 1, "click resumes the prepared context");
  assert.equal(env.tracks.length, 1, "click opens the microphone once");
  assert.equal(env.moduleCalls.length, 2, "click loads no worklet module again");
  assert.equal(engine.context, env.contexts[0]);
  assert.equal(engine.playbackNode.context, env.contexts[0]);
  engine.destroy();
  assert.equal(env.contexts[0].closed, true);
});

test("audio engine reports needsClick when the AudioContext stays suspended, then starts cleanly on the next click", async () => {
  const env = makeAudioEnv({
    states: ["suspended"],
    resumeStarts: (ctx) => ctx.resumeCalls >= 2,
  });
  const timers = [];
  const engine = new AudioEngine({
    AudioContext: env.FakeAudioContext,
    AudioWorkletNode: env.FakeAudioWorkletNode,
    mediaDevices: env.mediaDevices,
    workletBase: "/softphone",
    setTimer: (fn) => {
      timers.push(fn);
      fn();
      return timers.length;
    },
    clearTimer: () => {},
  });
  const first = await engine.activate();
  assert.deepEqual(first, {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  });
  assert.equal(engine.micState, "prompt");
  assert.equal(engine.context, env.contexts[0], "prepared context is kept");
  assert.notEqual(engine.stream, null, "microphone stream is kept for the click");
  assert.notEqual(engine.playbackNode, null, "playback graph is kept for the click");
  assert.equal(env.contexts.length, 1);
  assert.equal(env.contexts[0].closed, false, "suspended context is not closed");
  assert.equal(env.tracks[0].stopped, false, "microphone track is not released");

  const second = await engine.activate();
  assert.equal(second.ok, true);
  assert.equal(second.mic, "granted");
  assert.equal(engine.micState, "granted");
  assert.equal(engine.context, env.contexts[0], "click resumes the same context");
  assert.equal(env.contexts.length, 1, "click creates no new AudioContext");
  assert.equal(env.contexts[0].closed, false);
  assert.equal(env.tracks.length, 1, "click reuses the prepared microphone stream");
  assert.equal(env.contexts[0].resumeCalls, 2, "click asks the same context to resume again");
  engine.destroy();
  assert.equal(env.contexts[0].closed, true);
});

test("audio engine accepts a suspended context when resume really starts it", async () => {
  const env = makeAudioEnv({ states: ["suspended"], resumeStarts: true });
  const engine = new AudioEngine({
    AudioContext: env.FakeAudioContext,
    AudioWorkletNode: env.FakeAudioWorkletNode,
    mediaDevices: env.mediaDevices,
    workletBase: "/softphone",
    setTimer: () => 1,
    clearTimer: () => {},
  });
  const result = await engine.activate();
  assert.equal(result.ok, true);
  assert.equal(engine.micState, "granted");
  assert.equal(env.contexts.length, 1);
  assert.equal(env.contexts[0].resumeCalls, 1);
  assert.equal(env.contexts[0].closed, false);
  engine.destroy();
});

test("second tab starting its microphone while a live call waits stays Another tab", async () => {
  const prefs = memoryStorage({ "cc-softphone-mic-granted": "1" });
  const shared = { activeTab: "tab-a" };
  const second = world({
    localStorage: prefs,
    sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-b" }),
    permissions: { query: async () => ({ state: "granted" }) },
    shared,
  });
  second.client.setActiveCall("call-two");
  await second.client.autoStart();
  await waitFor(() => second.client.getState().status === "other-tab", 2000, "second tab other-tab");
  assert.equal(shared.activeTab, "tab-a", "second tab does not take the phone");
  assert.equal(
    second.presenceBodies.some((body) => body.takeover === true),
    false,
    "second tab sends no takeover: " + JSON.stringify(second.presenceBodies),
  );
  assert.equal(second.sockets.length, 0);
  second.client.destroy();
});

test("a connection that cannot prove sound stays off connected, falls back to Return to call, and the click rejoins fresh", async () => {
  const prefs = memoryStorage({ "cc-softphone-mic-granted": "1" });
  const w = world({ localStorage: prefs });
  const seen = [];
  w.client.subscribe((state) => {
    if (seen.at(-1) !== state.status) seen.push(state.status);
  });
  let allowSound = false;
  const checks = [];
  w.engine.ensureSound = async (options) => {
    checks.push(options);
    return allowSound;
  };
  let abandoned = 0;
  w.engine.abandonSound = () => {
    abandoned += 1;
    w.engine.sending = false;
    w.engine.playing = false;
  };
  w.client.setActiveCall("call-silent");
  await waitFor(() => w.sockets.length === 1, 2000, "socket");
  w.sockets[0].accept();
  await waitFor(() => w.client.getState().status === "return", 2000, "return after failed sound check");
  assert.equal(seen.includes("connected"), false, "never looked connected: " + seen.join(","));
  assert.equal(checks.length, 1);
  assert.equal(checks[0].timeoutMs, 1000);
  assert.equal(checks[0].requireMic, true);
  assert.equal(checks[0].requireFrame, true);
  assert.equal(w.sockets[0].readyState, 3, "silent connection was closed");
  assert.equal(w.client.getState().callId, null);
  assert.equal(w.client.getState().ready, false);
  assert.equal(w.client.getState().error, "");
  assert.equal(abandoned, 1, "the failed sound graph is discarded");
  assert.equal(prefs.getItem("cc-softphone-mic-granted"), "1");

  allowSound = true;
  const returned = await w.client.returnToCall();
  assert.equal(returned, true);
  await waitFor(() => w.sockets.length === 2, 2000, "socket after Return to call");
  w.sockets[1].accept();
  await waitFor(() => w.client.getState().status === "connected", 2000, "connected after fresh sound");
  assert.equal(w.client.getState().callId, "call-silent");
  assert.equal(w.engine.activateCalls.length, 2, "the click builds a fresh engine");
  assert.equal(checks.length, 2);
  w.client.destroy();
});

test("connected waits for sound proof and never shows connected while verification is pending", async () => {
  const prefs = memoryStorage({ "cc-softphone-mic-granted": "1" });
  const w = world({ localStorage: prefs });
  let finish;
  let checks = 0;
  w.engine.ensureSound = () => {
    checks += 1;
    return new Promise((resolve) => {
      finish = resolve;
    });
  };
  w.engine.abandonSound = () => {};
  w.client.setActiveCall("call-pending");
  await waitFor(() => w.sockets.length === 1, 2000, "socket");
  w.sockets[0].accept();
  await waitFor(() => checks === 1, 2000, "sound check started");
  assert.equal(w.client.getState().status, "connecting");
  assert.equal(w.client.getState().callId, "call-pending");
  assert.equal(w.engine.sending, true);
  assert.equal(w.engine.playing, true);
  finish(true);
  await waitFor(() => w.client.getState().status === "connected", 2000, "connected after sound proof");
  w.client.destroy();
});

test("audio engine prove-sound needs context running, microphone track live and a first frame sent", async () => {
  const env = makeAudioEnv({ states: ["running"] });
  const engine = new AudioEngine({
    AudioContext: env.FakeAudioContext,
    AudioWorkletNode: env.FakeAudioWorkletNode,
    mediaDevices: env.mediaDevices,
    workletBase: "/softphone",
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: (id) => clearTimeout(id),
  });
  const first = await engine.activate();
  assert.equal(first.ok, true);
  assert.deepEqual(engine.soundHealth(), {
    contextRunning: true,
    micLive: true,
    framesSent: 0,
    lastFrameSentAt: null,
  });
  assert.equal(await engine.ensureSound({ timeoutMs: 25 }), false, "no frame yet means not sound-ready");

  engine.onMedia = () => true;
  engine.startSending();
  const waiting = engine.ensureSound({ timeoutMs: 500 });
  const block = new Float32Array(480);
  for (let i = 0; i < 40 && engine.framesSent === 0; i += 1) {
    engine._onCaptureMessage({ type: "block", samples: block, level: 0.1 });
  }
  assert.equal(await waiting, true, "first sent frame proves the outgoing path");
  assert.equal(engine.soundHealth().framesSent, 1);
  assert.ok(engine.soundHealth().lastFrameSentAt != null);

  env.tracks[0].readyState = "ended";
  assert.equal(
    await engine.ensureSound({ timeoutMs: 25 }),
    false,
    "an ended microphone track is not sound-ready",
  );
  engine.destroy();
});

function feedCaptureBlocks(engine, until = () => engine.framesSent === 0) {
  const block = new Float32Array(480);
  for (let i = 0; i < 40 && until(); i += 1) {
    engine._onCaptureMessage({ type: "block", samples: block, level: 0.1 });
  }
}

function makeSoundEngine({ states = ["running"], resumeStarts = false, timer } = {}) {
  const env = makeAudioEnv({ states, resumeStarts });
  const engine = new AudioEngine({
    AudioContext: env.FakeAudioContext,
    AudioWorkletNode: env.FakeAudioWorkletNode,
    mediaDevices: env.mediaDevices,
    workletBase: "/softphone",
    ...(timer || {}),
  });
  const ensureCalls = [];
  const realEnsure = engine.ensureSound.bind(engine);
  engine.ensureSound = async (options = {}) => {
    ensureCalls.push({ ...options });
    return realEnsure(options);
  };
  return { env, engine, ensureCalls };
}

test("no added wait at Answer or Resume when the page sound is already running", async () => {
  const sound = makeSoundEngine({ states: ["running"] });
  const w = world({ engine: sound.engine });
  await w.client.activate();
  assert.equal(w.client.getState().mic, "granted");
  await w.client.connect("call-answer");
  await waitFor(() => w.sockets.length === 1, 2000, "socket");
  w.sockets[0].accept();
  assert.equal(
    w.client.getState().status,
    "connected",
    "Connected at once when sound already runs",
  );
  assert.equal(sound.ensureCalls.length, 0, "no sound-proof wait on a normal Answer");
  assert.equal(sound.engine.framesSent, 0);

  // Hold and Resume on the connected page keep the same status and check.
  w.client.setLocalHold(true);
  assert.equal(w.client.getState().status, "connected");
  w.client.setLocalHold(false);
  assert.equal(w.client.getState().status, "connected");
  assert.equal(sound.ensureCalls.length, 0, "no fresh sound check on Resume");
  assert.equal(sound.engine.muted, false);
  feedCaptureBlocks(sound.engine);
  assert.ok(
    w.sockets[0].sent.some((item) => item instanceof Uint8Array),
    "frames flow to the socket after Answer and Resume",
  );
  w.client.destroy();
});

test("a reconnect still waits for a fresh sound frame before Connected", async () => {
  const sound = makeSoundEngine({ states: ["running"] });
  const w = world({ engine: sound.engine });
  await w.client.activate();
  await w.client.connect("call-reconnect");
  await waitFor(() => w.sockets.length === 1, 2000, "first socket");
  w.sockets[0].accept();
  assert.equal(w.client.getState().status, "connected");

  w.sockets[0].drop(1006);
  assert.equal(w.client.getState().status, "reconnecting");
  await waitFor(() => w.sockets.length === 2, 3000, "second socket");
  w.sockets[1].accept();
  assert.notEqual(w.client.getState().status, "connected");
  assert.equal(sound.ensureCalls.length, 1);
  assert.equal(sound.ensureCalls[0].requireFrame, true);
  feedCaptureBlocks(sound.engine);
  await waitFor(
    () => w.client.getState().status === "connected",
    2000,
    "connected after reconnect frame",
  );
  w.client.destroy();
});

test("_abandonContext clears resumePromise, framesSent and micTrack so the next click starts fresh", async () => {
  let env;
  env = makeAudioEnv({
    states: ["running", "suspended"],
    resumeStarts: (ctx) => env.contexts[0] !== ctx,
  });
  const engine = new AudioEngine({
    AudioContext: env.FakeAudioContext,
    AudioWorkletNode: env.FakeAudioWorkletNode,
    mediaDevices: env.mediaDevices,
    workletBase: "/softphone",
  });
  const first = await engine.activate();
  assert.equal(first.ok, true);
  assert.ok(engine.resumePromise, "first context has a resume promise");
  engine.onMedia = () => true;
  engine.startSending();
  feedCaptureBlocks(engine);
  assert.ok(engine.framesSent > 0);
  const firstTrack = engine.micTrack;
  assert.ok(firstTrack);

  engine.abandonSound();
  assert.equal(engine.context, null);
  assert.equal(engine.resumePromise, null, "old resumePromise is cleared");
  assert.equal(engine.framesSent, 0, "framesSent is cleared");
  assert.equal(engine.lastFrameSentAt, null);
  assert.equal(engine.micTrack, null, "micTrack is cleared");
  assert.equal(engine.stream, null);
  assert.deepEqual(engine.soundHealth(), {
    contextRunning: false,
    micLive: false,
    framesSent: 0,
    lastFrameSentAt: null,
  });
  assert.equal(firstTrack.readyState, "ended");
  assert.equal(firstTrack.stopped, true);

  const second = await engine.activate();
  assert.equal(second.ok, true, "next click makes and resumes a new context");
  assert.equal(env.contexts.length, 2);
  assert.notEqual(env.contexts[1], env.contexts[0]);
  assert.equal(env.contexts[1].resumeCalls, 1);
  assert.equal(engine.context, env.contexts[1]);
  assert.notEqual(engine.micTrack, null);
  assert.equal(
    await engine.ensureSound({ timeoutMs: 25, requireFrame: true }),
    false,
    "a stale frame count never proves the new context",
  );
  engine.onMedia = () => true;
  engine.startSending();
  feedCaptureBlocks(engine);
  assert.equal(await engine.ensureSound({ timeoutMs: 200, requireFrame: true }), true);
  engine.destroy();
});

test("muted before reload: after the click it returns connected and muted and sends no frame", async () => {
  const tab = memoryStorage({ "cc-softphone-tab": "tab-test" });
  const first = world({ sessionStorage: tab });
  await first.client.activate();
  await first.client.connect("call-muted");
  await waitFor(() => first.sockets.length === 1, 2000, "first socket");
  first.sockets[0].accept();
  first.client.setMuted(true);
  assert.deepEqual(JSON.parse(tab.getItem("cc-softphone-call-mute")), {
    callId: "call-muted",
    muted: true,
  });
  first.client.destroy();

  const prefs = memoryStorage({ "cc-softphone-mic-granted": "1" });
  const sound = makeSoundEngine({
    states: ["suspended", "suspended"],
    resumeStarts: (ctx) => ctx.resumeCalls >= 2,
    timer: {
      setTimer: (fn) => {
        fn();
        return 1;
      },
      clearTimer: () => {},
    },
  });
  const reloaded = world({ engine: sound.engine, localStorage: prefs, sessionStorage: tab });
  reloaded.client.setActiveCall("call-muted");
  await waitFor(
    () => reloaded.client.getState().status === "return",
    2000,
    "return after the automatic attempt needs a click",
  );
  assert.equal(reloaded.client.getState().muted, true);
  await waitFor(() => reloaded.sockets.length === 1, 2000, "prewarmed socket");
  assert.equal(reloaded.tokenBodies.length, 1, "prewarm fetched the token before the click");
  assert.equal(sound.engine.sending, false, "prewarm is silent before the click");
  assert.equal(sound.engine.framesSent, 0);
  assert.equal(await reloaded.client.returnToCall(), true);
  await waitFor(() => reloaded.sockets.length === 1, 2000, "socket after click");
  reloaded.sockets[0].accept();
  await waitFor(
    () => reloaded.client.getState().status === "connected",
    2000,
    "connected muted after click",
  );
  assert.equal(reloaded.client.getState().muted, true);
  assert.equal(reloaded.client.getState().ready, true);
  assert.equal(sound.engine.muted, true);
  assert.equal(sound.ensureCalls.length, 1);
  assert.equal(sound.ensureCalls[0].requireFrame, false, "no frame needed while muted");
  assert.equal(sound.engine.framesSent, 0);
  feedCaptureBlocks(sound.engine);
  assert.equal(sound.engine.framesSent, 0, "no frame is sent while muted");
  assert.equal(
    reloaded.sockets[0].sent.filter((item) => item instanceof Uint8Array).length,
    0,
    "socket carries no sound frame while muted",
  );
  assert.equal(
    reloaded.sockets[0].sent[0],
    JSON.stringify({ t: "mute", on: true }),
  );

  // Unmute resumes sending frames with no new sound check.
  reloaded.client.setMuted(false);
  feedCaptureBlocks(sound.engine);
  await waitFor(
    () => reloaded.sockets[0].sent.some((item) => item instanceof Uint8Array),
    1000,
    "frame after Unmute",
  );
  assert.equal(reloaded.client.getState().status, "connected");
  assert.equal(sound.ensureCalls.length, 1);
  reloaded.client.destroy();
});

test("held before reload: after the click it returns connected on hold and sends no frame", async () => {
  const prefs = memoryStorage({ "cc-softphone-mic-granted": "1" });
  const tab = memoryStorage({ "cc-softphone-tab": "tab-test" });
  const sound2 = makeSoundEngine({
    states: ["suspended", "suspended"],
    resumeStarts: (ctx) => ctx.resumeCalls >= 2,
    timer: {
      setTimer: (fn) => {
        fn();
        return 1;
      },
      clearTimer: () => {},
    },
  });
  const reloaded = world({ engine: sound2.engine, localStorage: prefs, sessionStorage: tab });
  // The call bar sees the server-held call and sets local hold before joining.
  reloaded.client.setLocalHold(true);
  reloaded.client.setActiveCall("call-held");
  await waitFor(
    () => reloaded.client.getState().status === "return",
    2000,
    "return after the automatic attempt needs a click",
  );
  assert.equal(reloaded.client.getState().localHold, true);
  await waitFor(() => reloaded.sockets.length === 1, 2000, "prewarmed socket");
  assert.equal(reloaded.tokenBodies.length, 1, "prewarm fetched the token before the click");
  assert.equal(sound2.engine.sending, false, "prewarm is silent before the click");
  assert.equal(sound2.engine.framesSent, 0);
  assert.equal(await reloaded.client.returnToCall(), true);
  await waitFor(() => reloaded.sockets.length === 1, 2000, "socket after click");
  reloaded.sockets[0].accept();
  await waitFor(
    () => reloaded.client.getState().status === "connected",
    2000,
    "connected on hold after click",
  );
  assert.equal(reloaded.client.getState().localHold, true);
  assert.equal(reloaded.client.getState().muted, false);
  assert.equal(reloaded.client.getState().ready, true);
  assert.equal(sound2.engine.muted, true);
  assert.equal(sound2.engine.playing, false);
  assert.equal(sound2.ensureCalls.length, 1);
  assert.equal(sound2.ensureCalls[0].requireFrame, false, "no frame needed while held");
  assert.equal(sound2.engine.framesSent, 0);
  feedCaptureBlocks(sound2.engine);
  assert.equal(sound2.engine.framesSent, 0, "no frame is sent while held");
  assert.equal(
    reloaded.sockets[0].sent.filter((item) => item instanceof Uint8Array).length,
    0,
    "socket carries no sound frame while held",
  );

  // Resume returns to sound with no new sound check.
  reloaded.client.setLocalHold(false);
  assert.equal(reloaded.client.getState().status, "connected");
  assert.equal(sound2.engine.muted, false);
  feedCaptureBlocks(sound2.engine);
  await waitFor(
    () => reloaded.sockets[0].sent.some((item) => item instanceof Uint8Array),
    1000,
    "frame after Resume",
  );
  assert.equal(sound2.ensureCalls.length, 1);
  reloaded.client.destroy();
});
