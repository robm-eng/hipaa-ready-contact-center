import test from "node:test";
import assert from "node:assert/strict";
import { SoftphoneClient } from "../lib/softphone-client/v4.mjs";
import {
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

function fakeGestureTarget() {
  const listeners = new Map();
  return {
    listeners,
    addEventListener(type, fn, capture) {
      const key = type + ":" + Boolean(capture);
      if (!listeners.has(key)) listeners.set(key, new Set());
      listeners.get(key).add(fn);
    },
    removeEventListener(type, fn, capture) {
      const key = type + ":" + Boolean(capture);
      listeners.get(key)?.delete(fn);
    },
    count(type) {
      let n = 0;
      for (const [key, set] of listeners) {
        if (key.startsWith(type + ":")) n += set.size;
      }
      return n;
    },
    dispatch(event) {
      let prevented = false;
      const e = {
        defaultPrevented: false,
        preventDefault() {
          prevented = true;
          this.defaultPrevented = true;
        },
        stopPropagation() {},
        ...event,
      };
      for (const [key, set] of [...listeners]) {
        const type = key.split(":")[0];
        if (type !== e.type) continue;
        for (const fn of [...set]) fn(e);
      }
      return { event: e, prevented };
    },
  };
}

function world(overrides = {}) {
  const presenceBodies = [];
  const tokenBodies = [];
  const sockets = [];
  const state = {
    shared: overrides.shared || null,
    presenceAnswer: overrides.presenceAnswer || { active: true },
  };
  const fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url === "/api/softphone/presence") {
      presenceBodies.push(body);
      if (state.shared) {
        const shared = state.shared;
        if (body.release === true) {
          if (shared.activeTab === body.tab) shared.activeTab = null;
          return {
            ok: true,
            status: 200,
            json: async () => ({ active: true, released: true }),
          };
        }
        if (body.takeover === true) {
          shared.activeTab = body.tab;
          return { ok: true, status: 200, json: async () => ({ active: true }) };
        }
        if (shared.activeTab && shared.activeTab !== body.tab) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ active: false, reason: "other_tab" }),
          };
        }
        shared.activeTab = body.tab;
        return { ok: true, status: 200, json: async () => ({ active: true }) };
      }
      const answer = body.takeover ? { active: true } : state.presenceAnswer;
      return { ok: true, status: 200, json: async () => answer };
    }
    if (url === "/api/softphone/token") {
      tokenBodies.push(body);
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
    overrides.sessionStorage || memoryStorage({ "cc-softphone-tab": "tab-test" });
  const localStorage =
    overrides.localStorage ||
    memoryStorage({ "cc-softphone-mic-granted": "1" });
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
  });
  return {
    client,
    engine,
    state,
    presenceBodies,
    tokenBodies,
    sockets,
    sessionStorage,
    localStorage,
  };
}

test("autoStart starts by itself when the saved grant and browser permission both say granted", async () => {
  const gestureTarget = fakeGestureTarget();
  const w = world({
    permissions: { query: async () => ({ state: "granted" }) },
    gestureTarget,
  });
  assert.equal(w.client.getState().status, "idle");
  const started = await w.client.autoStart();
  assert.equal(started, true);
  await waitFor(() => w.client.getState().status === "ready", 2000, "ready");
  assert.equal(w.engine.activateCalls.length, 1);
  assert.equal(w.client.getState().ready, true);
  assert.ok(w.presenceBodies.some((body) => body.ready === true));
  assert.equal(w.presenceBodies.some((body) => body.takeover === true), false);
  assert.equal(gestureTarget.count("pointerdown"), 0);
  assert.equal(gestureTarget.count("keydown"), 0);
  w.client.destroy();
});

test("autoStart never asks the microphone without both a saved grant and granted browser permission", async () => {
  const cases = [
    {
      label: "no saved grant",
      localStorage: memoryStorage(),
      permissions: { query: async () => ({ state: "granted" }) },
    },
    {
      label: "permission prompt",
      localStorage: memoryStorage({ "cc-softphone-mic-granted": "1" }),
      permissions: { query: async () => ({ state: "prompt" }) },
    },
    {
      label: "permission denied",
      localStorage: memoryStorage({ "cc-softphone-mic-granted": "1" }),
      permissions: { query: async () => ({ state: "denied" }) },
    },
    {
      label: "permission query unsupported",
      localStorage: memoryStorage({ "cc-softphone-mic-granted": "1" }),
      permissions: {
        query: async () => {
          throw new Error("unsupported");
        },
      },
    },
    {
      label: "permissions API missing",
      localStorage: memoryStorage({ "cc-softphone-mic-granted": "1" }),
      permissions: null,
    },
    {
      label: "no signed-in person",
      agentId: null,
      localStorage: memoryStorage({ "cc-softphone-mic-granted": "1" }),
      permissions: { query: async () => ({ state: "granted" }) },
    },
  ];
  for (const item of cases) {
    const w = world({
      localStorage: item.localStorage,
      permissions: item.permissions,
      agentId: item.agentId,
    });
    const started = await w.client.autoStart();
    assert.equal(started, false, item.label);
    await flush();
    assert.equal(w.engine.activateCalls.length, 0, item.label + ": no mic call");
    assert.equal(w.presenceBodies.length, 0, item.label + ": no presence");
    assert.equal(w.client.getState().status, "idle", item.label + ": stays off");
    assert.equal(w.client.getState().error, "", item.label + ": no error");
    w.client.destroy();
  }
});

test("when sound needs a click, the first click starts the phone once without swallowing it", async () => {
  const gestureTarget = fakeGestureTarget();
  const w = world({
    permissions: { query: async () => ({ state: "granted" }) },
    gestureTarget,
  });
  w.engine.failNext = {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  };
  const started = await w.client.autoStart();
  assert.equal(started, false);
  assert.equal(w.engine.activateCalls.length, 1);
  assert.equal(w.client.getState().status, "idle");
  assert.equal(w.client.getState().ready, false);
  assert.equal(gestureTarget.count("pointerdown"), 1, "capture pointerdown listener");
  assert.equal(gestureTarget.count("keydown"), 1, "capture keydown listener");

  // Right click does not count.
  gestureTarget.dispatch({ type: "pointerdown", pointerType: "mouse", button: 2 });
  await flush();
  assert.equal(w.engine.activateCalls.length, 1);

  const click = gestureTarget.dispatch({ type: "pointerdown", pointerType: "mouse", button: 0 });
  assert.equal(click.prevented, false, "click is not swallowed");
  await waitFor(() => w.client.getState().status === "ready", 2000, "ready after click");
  assert.equal(w.engine.activateCalls.length, 2);
  assert.equal(w.client.getState().error, "");
  assert.equal(gestureTarget.count("pointerdown"), 0);
  assert.equal(gestureTarget.count("pointerup"), 0);
  assert.equal(gestureTarget.count("keydown"), 0);

  // More clicks do not start it again.
  gestureTarget.dispatch({ type: "pointerdown", pointerType: "mouse", button: 0 });
  gestureTarget.dispatch({ type: "keydown", key: "a" });
  await flush();
  assert.equal(w.engine.activateCalls.length, 2);
  w.client.destroy();
});

test("a touch pointerdown does not count and touch pointerup starts the phone", async () => {
  const gestureTarget = fakeGestureTarget();
  const w = world({
    permissions: { query: async () => ({ state: "granted" }) },
    gestureTarget,
  });
  w.engine.failNext = {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  };
  const started = await w.client.autoStart();
  assert.equal(started, false);
  assert.equal(w.engine.activateCalls.length, 1);
  assert.equal(gestureTarget.count("pointerdown"), 1);
  assert.equal(gestureTarget.count("pointerup"), 1, "touch pointerup listener");

  gestureTarget.dispatch({ type: "pointerdown", pointerType: "touch", button: 0 });
  await flush();
  assert.equal(w.engine.activateCalls.length, 1, "touch down does not activate");
  assert.equal(gestureTarget.count("pointerup"), 1, "listener stays armed for pointerup");

  const tap = gestureTarget.dispatch({ type: "pointerup", pointerType: "touch" });
  assert.equal(tap.prevented, false);
  await waitFor(() => w.client.getState().status === "ready", 2000, "ready after touch tap");
  assert.equal(w.engine.activateCalls.length, 2);
  assert.equal(gestureTarget.count("pointerdown"), 0);
  assert.equal(gestureTarget.count("pointerup"), 0);
  assert.equal(gestureTarget.count("keydown"), 0);
  w.client.destroy();
});

test("a pen pointerdown does not count and pen pointerup starts the phone", async () => {
  const gestureTarget = fakeGestureTarget();
  const w = world({
    permissions: { query: async () => ({ state: "granted" }) },
    gestureTarget,
  });
  w.engine.failNext = {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  };
  const started = await w.client.autoStart();
  assert.equal(started, false);
  assert.equal(w.engine.activateCalls.length, 1);

  gestureTarget.dispatch({ type: "pointerdown", pointerType: "pen", button: 0 });
  await flush();
  assert.equal(w.engine.activateCalls.length, 1, "pen down does not activate");

  gestureTarget.dispatch({ type: "pointerup", pointerType: "pen" });
  await waitFor(() => w.client.getState().status === "ready", 2000, "ready after pen tap");
  assert.equal(w.engine.activateCalls.length, 2);
  assert.equal(gestureTarget.count("pointerdown"), 0);
  assert.equal(gestureTarget.count("pointerup"), 0);
  assert.equal(gestureTarget.count("keydown"), 0);
  w.client.destroy();
});

test("a gesture that still needs a click waits for the next gesture without looping", async () => {
  const gestureTarget = fakeGestureTarget();
  const w = world({
    permissions: { query: async () => ({ state: "granted" }) },
    gestureTarget,
  });
  w.engine.failNext = {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  };
  await w.client.autoStart();
  assert.equal(w.engine.activateCalls.length, 1);

  w.engine.failNext = {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  };
  gestureTarget.dispatch({ type: "pointerdown", pointerType: "mouse", button: 0 });
  await waitFor(() => w.engine.activateCalls.length === 2, 2000, "first gesture attempt");
  await waitFor(() => gestureTarget.count("pointerdown") === 1, 2000, "listener re-armed");
  assert.equal(gestureTarget.count("pointerup"), 1);
  assert.equal(gestureTarget.count("keydown"), 1);
  assert.equal(w.client.getState().status, "idle");
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.equal(w.engine.activateCalls.length, 2, "no automatic retry without a new gesture");

  gestureTarget.dispatch({ type: "pointerup", pointerType: "touch" });
  await waitFor(() => w.client.getState().status === "ready", 2000, "ready after second gesture");
  assert.equal(w.engine.activateCalls.length, 3);
  assert.equal(gestureTarget.count("pointerdown"), 0);
  assert.equal(gestureTarget.count("pointerup"), 0);
  assert.equal(gestureTarget.count("keydown"), 0);
  w.client.destroy();
});

test("when sound needs a click, Esc and modifier keys are ignored and a typed digit is not swallowed", async () => {
  const gestureTarget = fakeGestureTarget();
  const w = world({
    permissions: { query: async () => ({ state: "granted" }) },
    gestureTarget,
  });
  w.engine.failNext = {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  };
  await w.client.autoStart();
  assert.equal(w.engine.activateCalls.length, 1);

  for (const event of [
    { type: "keydown", key: "Escape" },
    { type: "keydown", key: "Esc" },
    { type: "keydown", key: "Shift" },
    { type: "keydown", key: "Control" },
    { type: "keydown", key: "Alt" },
    { type: "keydown", key: "Meta" },
    { type: "keydown", key: "CapsLock" },
    { type: "keydown", key: "5", repeat: true },
  ]) {
    const out = gestureTarget.dispatch(event);
    assert.equal(out.prevented, false);
  }
  await flush();
  assert.equal(w.engine.activateCalls.length, 1);

  const key = gestureTarget.dispatch({ type: "keydown", key: "5" });
  assert.equal(key.prevented, false, "the digit key press passes through");
  await waitFor(() => w.client.getState().status === "ready", 2000, "ready after key");
  assert.equal(w.engine.activateCalls.length, 2);
  assert.equal(gestureTarget.count("pointerdown"), 0);
  assert.equal(gestureTarget.count("keydown"), 0);
  w.client.destroy();
});

test("autoStart does not steal the phone from another tab, and Use it here still works", async () => {
  const shared = { activeTab: "tab-a" };
  const w = world({
    shared,
    sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-b" }),
    permissions: { query: async () => ({ state: "granted" }) },
    gestureTarget: fakeGestureTarget(),
  });
  const started = await w.client.autoStart();
  assert.equal(started, true, "microphone started without a takeover");
  await waitFor(() => w.client.getState().status === "other-tab", 2000, "other tab");
  assert.equal(w.client.getState().ready, false);
  assert.equal(shared.activeTab, "tab-a");
  assert.equal(w.presenceBodies.some((body) => body.takeover === true), false);
  assert.equal(w.sockets.length, 0);

  const took = await w.client.takeOver();
  assert.equal(took, true);
  await waitFor(() => w.client.getState().status === "ready", 2000, "ready after takeover");
  assert.equal(shared.activeTab, "tab-b");
  w.client.destroy();
});

test("a reload into a live call keeps today's Return to call auto-return and never starts twice", async () => {
  const w = world({
    permissions: { query: async () => ({ state: "granted" }) },
    gestureTarget: fakeGestureTarget(),
  });
  w.client.setActiveCall("call-live");
  const started = await w.client.autoStart();
  assert.equal(started, false, "autoStart leaves the return flow alone");
  await waitFor(() => w.sockets.length === 1, 2000, "return socket");
  assert.equal(w.engine.activateCalls.length, 1);
  assert.equal(w.tokenBodies.length, 1);
  assert.equal(w.tokenBodies[0].callId, "call-live");
  assert.equal(w.presenceBodies.some((body) => body.takeover === true), true);
  w.sockets[0].accept();
  assert.equal(w.client.getState().status, "connected");
  w.client.destroy();
});

test("a reload into a live call where sound needs a click prewarms token and socket with no page gesture watcher", async () => {
  const gestureTarget = fakeGestureTarget();
  const w = world({
    permissions: { query: async () => ({ state: "granted" }) },
    gestureTarget,
  });
  w.engine.failNext = {
    ok: false,
    mic: "prompt",
    needsClick: true,
    message: NEEDS_CLICK_MESSAGE,
  };
  w.client.setActiveCall("call-click");
  await waitFor(() => w.engine.activateCalls.length === 1, 2000, "return attempt");
  await waitFor(() => w.sockets.length === 1, 2000, "prewarmed socket");
  await flush();
  assert.equal(w.client.getState().status, "return");
  assert.equal(w.client.getState().error, "");
  const started = await w.client.autoStart();
  assert.equal(started, false);
  assert.equal(w.engine.activateCalls.length, 1);
  assert.equal(gestureTarget.count("pointerdown"), 0);
  assert.equal(gestureTarget.count("keydown"), 0);
  assert.equal(w.tokenBodies.length, 1, "token is prewarmed before the click");
  assert.equal(w.sockets.length, 1, "relay socket is prewarmed before the click");

  const returned = await w.client.returnToCall();
  assert.equal(returned, true);
  w.sockets[0].accept();
  assert.equal(w.client.getState().status, "connected");
  assert.equal(w.engine.activateCalls.length, 2);
  assert.equal(w.tokenBodies.length, 1, "click reuses the prewarmed token");
  assert.equal(w.sockets.length, 1, "click reuses the prewarmed socket");
  w.client.destroy();
});

test("changing person keeps a ready phone ready for the new person without starting twice", async () => {
  const w = world({
    permissions: { query: async () => ({ state: "granted" }) },
    gestureTarget: fakeGestureTarget(),
  });
  await w.client.autoStart();
  await waitFor(() => w.client.getState().status === "ready", 2000, "ready");
  assert.equal(w.engine.activateCalls.length, 1);

  await w.client.setAgentId("agt_luis");
  await w.client.autoStart();
  await flush();
  assert.equal(w.engine.activateCalls.length, 1);
  assert.ok(["ready", "starting"].includes(w.client.getState().status));
  assert.equal(w.presenceBodies.at(-1).agentId, "agt_luis");
  assert.equal(w.presenceBodies.at(-1).ready, true);
  await waitFor(() => w.client.getState().status === "ready", 2000, "ready as luis");
  w.client.destroy();
});

test("changing person cancels a pending autoStart permission check and starts for the new person", async () => {
  let resolveQuery;
  let queries = 0;
  const permissions = {
    query: () => {
      queries += 1;
      if (queries === 1) {
        return new Promise((resolve) => {
          resolveQuery = resolve;
        });
      }
      return Promise.resolve({ state: "granted" });
    },
  };
  const w = world({ permissions, gestureTarget: fakeGestureTarget() });
  const oldRun = w.client.autoStart();
  await flush();
  assert.equal(queries, 1);

  await w.client.setAgentId("agt_luis");
  resolveQuery({ state: "granted" });
  assert.equal(await oldRun, false);
  await flush();
  assert.equal(w.engine.activateCalls.length, 0, "old person's start is dropped");

  const started = await w.client.autoStart();
  assert.equal(started, true);
  await waitFor(() => w.client.getState().status === "ready", 2000, "ready as luis");
  assert.equal(w.engine.activateCalls.length, 1);
  assert.ok(w.presenceBodies.every((body) => body.agentId === "agt_luis"));
  w.client.destroy();
});

test("a blocked microphone after autoStart shows the block and does not watch for gestures", async () => {
  const gestureTarget = fakeGestureTarget();
  const w = world({
    permissions: { query: async () => ({ state: "granted" }) },
    gestureTarget,
  });
  w.engine.failNext = {
    ok: false,
    kind: "denied",
    mic: "denied",
    message: MIC_BLOCKED_MESSAGE,
  };
  const started = await w.client.autoStart();
  assert.equal(started, false);
  assert.equal(w.client.getState().status, "mic-blocked");
  assert.equal(w.client.getState().error, MIC_BLOCKED_MESSAGE);
  assert.equal(gestureTarget.count("pointerdown"), 0);
  assert.equal(gestureTarget.count("keydown"), 0);
  assert.equal(w.localStorage.getItem("cc-softphone-mic-granted"), null);
  w.client.destroy();
});
