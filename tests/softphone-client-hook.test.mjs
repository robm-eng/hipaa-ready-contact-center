import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");

function compile(relPath) {
  const file = path.join(root, relPath);
  const source = readFileSync(file, "utf8");
  return swc.transformSync(source, {
    filename: file,
    jsc: {
      parser: { syntax: "ecmascript", jsx: true },
      target: "es2022",
      transform: { react: { runtime: "automatic" } },
    },
    module: { type: "commonjs" },
  }).code;
}

function evaluate(relPath, deps = {}) {
  const code = compile(relPath);
  const module = { exports: {} };
  const localRequire = (id) => {
    if (Object.prototype.hasOwnProperty.call(deps, id)) return deps[id];
    throw new Error("unexpected import " + id + " from " + relPath);
  };
  new Function("require", "module", "exports", code)(
    localRequire,
    module,
    module.exports,
  );
  return module.exports;
}

// Small hook runtime: enough useState/useRef/useEffect/useCallback to mount
// the real hook module without a DOM.
function createRuntime() {
  const slots = [];
  let cursor = 0;
  let rendering = false;
  let dirty = false;
  const pending = [];

  const sameDeps = (previous, next) => {
    if (previous === undefined || next === undefined) return false;
    if (previous.length !== next.length) return false;
    return previous.every((value, index) => Object.is(value, next[index]));
  };

  const React = {
    useState(initial) {
      const index = cursor++;
      if (!slots[index]) {
        slots[index] = {
          kind: "state",
          value: typeof initial === "function" ? initial() : initial,
        };
      }
      const slot = slots[index];
      const setValue = (next) => {
        const value = typeof next === "function" ? next(slot.value) : next;
        if (Object.is(value, slot.value)) return;
        slot.value = value;
        dirty = true;
      };
      return [slot.value, setValue];
    },
    useRef(initial) {
      const index = cursor++;
      if (!slots[index]) slots[index] = { kind: "ref", current: initial };
      return slots[index];
    },
    useEffect(fn, deps) {
      const index = cursor++;
      const previous = slots[index];
      const changed =
        !previous ||
        previous.kind !== "effect" ||
        !sameDeps(previous.deps, deps);
      if (changed) pending.push({ index, fn, deps });
    },
    useCallback(fn, deps) {
      const index = cursor++;
      const previous = slots[index];
      const changed =
        !previous ||
        previous.kind !== "callback" ||
        !sameDeps(previous.deps, deps);
      if (changed) {
        slots[index] = {
          kind: "callback",
          fn,
          deps: deps ? [...deps] : deps,
        };
      }
      return slots[index].fn;
    },
  };

  function render(component, beforeEffects) {
    let result;
    let preEffects = typeof beforeEffects === "function" ? beforeEffects : null;
    for (let pass = 0; pass < 20; pass++) {
      cursor = 0;
      dirty = false;
      rendering = true;
      pending.length = 0;
      result = component();
      rendering = false;
      if (preEffects) {
        const run = preEffects;
        preEffects = null;
        run(result);
      }
      const effects = pending.splice(0);
      for (const effect of effects) {
        const previous = slots[effect.index];
        if (
          previous &&
          previous.kind === "effect" &&
          typeof previous.cleanup === "function"
        ) {
          previous.cleanup();
        }
        const cleanup = effect.fn();
        slots[effect.index] = {
          kind: "effect",
          deps: effect.deps ? [...effect.deps] : effect.deps,
          cleanup,
        };
      }
      if (!dirty) return result;
    }
    throw new Error("hook render did not settle");
  }

  function unmount() {
    for (let index = slots.length - 1; index >= 0; index--) {
      const slot = slots[index];
      if (slot && slot.kind === "effect" && typeof slot.cleanup === "function") {
        slot.cleanup();
        slot.cleanup = null;
      }
    }
  }

  return { React, render, unmount };
}

function fakePhoneState() {
  return {
    status: "idle",
    ready: false,
    mic: "prompt",
    busy: false,
    error: "",
    notice: "",
    devices: { microphones: [], speakers: [] },
    muted: false,
    localHold: false,
    selectedMic: "",
    selectedSpeaker: "",
    callId: null,
    lastClose: null,
    relayState: { caller: "waiting", mode: "none", peers: [] },
    stats: { rttMs: null, bufferMs: 0, lost: 0 },
  };
}

function makeFakeClientClass(log) {
  return class FakeSoftphoneClient {
    constructor(options) {
      this.options = options;
      this.listeners = new Set();
      this.state = fakePhoneState();
      log.push({ type: "construct", options, client: this });
    }
    subscribe(listener) {
      this.listeners.add(listener);
      return () => this.listeners.delete(listener);
    }
    getState() {
      return this.state;
    }
    getLevel() {
      return 0;
    }
    getStats() {
      return this.state.stats;
    }
    async activate() {
      return true;
    }
    async autoStart() {
      log.push({ type: "autoStart", client: this });
      return false;
    }
    async takeOver() {
      return true;
    }
    async connect() {
      return true;
    }
    disconnect() {}
    setMuted(on) {
      return Boolean(on);
    }
    setLocalHold(on) {
      const next = Boolean(on);
      log.push({ type: "setLocalHold", on: next, client: this });
      this.state = { ...this.state, localHold: next };
      for (const listener of [...this.listeners]) listener(this.getState());
      return next;
    }
    async chooseMic() {
      return { ok: true };
    }
    async chooseSpeaker() {
      return { ok: true };
    }
    async setAgentId(agentId) {
      log.push({ type: "setAgentId", agentId, client: this });
    }
    setActiveCall(callId) {
      log.push({ type: "setActiveCall", callId, client: this });
      return false;
    }
    async returnToCall(callId) {
      log.push({ type: "returnToCall", callId, client: this });
      return true;
    }
    release() {}
    destroy() {
      log.push({ type: "destroy", client: this });
    }
  };
}

test("useSoftphone passes agentId and sends the new person when working as changes", async () => {
  const runtime = createRuntime();
  const log = [];
  const FakeSoftphoneClient = makeFakeClientClass(log);
  const tickerLog = [];
  let tickerId = 0;
  const fakeTicker = {
    setTimeout: (fn, ms) => {
      tickerLog.push({ kind: "timeout", ms });
      return ++tickerId;
    },
    clearTimeout: (id) => {
      tickerLog.push({ kind: "clearTimeout", id });
    },
    setInterval: (fn, ms) => {
      tickerLog.push({ kind: "interval", ms });
      return ++tickerId;
    },
    clearInterval: (id) => {
      tickerLog.push({ kind: "clearInterval", id });
    },
  };
  const hookModule = evaluate("components/workspace/SoftphoneHook.js", {
    react: runtime.React,
    "../../lib/softphone-client/v4.mjs": {
      SoftphoneClient: FakeSoftphoneClient,
      sharedTicker: () => fakeTicker,
    },
  });
  assert.equal(typeof hookModule.useSoftphone, "function");

  const previousWindow = globalThis.window;
  globalThis.window = {
    addEventListener() {},
    removeEventListener() {},
  };
  let options = { agentId: "agt_maya", onCallEnded: () => {} };
  const renderHook = () => runtime.render(() => hookModule.useSoftphone(options));
  try {
    let phone = renderHook();
    const constructed = log.filter((entry) => entry.type === "construct");
    assert.equal(constructed.length, 1);
    assert.equal(constructed[0].options.agentId, "agt_maya");
    // The client and the hook pollers use the shared worker ticker, not page timers.
    assert.equal(constructed[0].options.setTimer, fakeTicker.setTimeout);
    assert.equal(constructed[0].options.clearTimer, fakeTicker.clearTimeout);
    const intervals = tickerLog.filter((entry) => entry.kind === "interval").map((entry) => entry.ms);
    assert.deepEqual(intervals, [120, 1000]);
    assert.equal(tickerLog.some((entry) => entry.kind === "timeout"), false);
    assert.equal(log.filter((entry) => entry.type === "setAgentId").length, 0);
    assert.equal(phone.status, "idle");
    assert.equal(phone.localHold, false);
    assert.equal(phone.screenState, "idle");
    assert.equal(phone.screenMessage, "");
    assert.equal(phone.gateActive, false);
    assert.equal(phone.gateV, null);
    assert.equal(phone.gateMessage, "");
    assert.equal(phone.lastClose, null);
    const client = constructed[0].client;
    client.state = {
      ...client.getState(),
      status: "live",
      screenState: "live",
      screenMessage: "You are live with the caller",
      gateActive: true,
      gateV: 7,
      gateMessage: "You are live with the caller",
    };
    for (const listener of [...client.listeners]) listener(client.getState());
    phone = renderHook();
    assert.equal(phone.screenState, "live");
    assert.equal(phone.screenMessage, "You are live with the caller");
    assert.equal(phone.gateActive, true);
    assert.equal(phone.gateV, 7);
    assert.equal(phone.gateMessage, "You are live with the caller");
    client.state = {
      ...client.getState(),
      status: "ready",
      callId: null,
      lastClose: { code: 4000, reason: "ended", state: "ended", message: "" },
    };
    for (const listener of [...client.listeners]) listener(client.getState());
    phone = renderHook();
    assert.equal(phone.lastClose?.code, 4000);
    assert.equal(phone.lastClose?.reason, "ended");
    for (const name of [
      "activate",
      "takeOver",
      "connect",
      "returnToCall",
      "disconnect",
      "setMuted",
      "setLocalHold",
      "chooseMic",
      "chooseSpeaker",
    ]) {
      assert.equal(typeof phone[name], "function", name + " is returned");
    }
    assert.equal(log.filter((entry) => entry.type === "setActiveCall").length, 1);
    assert.equal(log.filter((entry) => entry.type === "setActiveCall")[0].callId, null);
    const autoStarts = log.filter((entry) => entry.type === "autoStart");
    assert.equal(autoStarts.length, 1, "page load asks the client to auto-start once");
    assert.ok(
      log.indexOf(autoStarts[0]) >
        log.findIndex((entry) => entry.type === "setActiveCall"),
      "autoStart runs after the live-call handoff",
    );

    // The live call owned by this person is passed to the client on reload.
    options = { ...options, callId: "call-live" };
    phone = renderHook();
    let activeCalls = log.filter((entry) => entry.type === "setActiveCall");
    assert.equal(activeCalls.length, 2);
    assert.equal(activeCalls[1].callId, "call-live");
    assert.equal(activeCalls[1].client, constructed[0].client);
    await phone.returnToCall();
    const returns = log.filter((entry) => entry.type === "returnToCall");
    assert.equal(returns.length, 1);
    assert.equal(returns[0].callId, undefined);
    assert.equal(returns[0].client, constructed[0].client);

    // Rendering again with the same call does not repeat the handoff.
    phone = renderHook();
    assert.equal(log.filter((entry) => entry.type === "setActiveCall").length, 2);

    // The same person does not resend anything.
    phone = renderHook();
    assert.equal(log.filter((entry) => entry.type === "setAgentId").length, 0);
    assert.equal(log.filter((entry) => entry.type === "construct").length, 1);

    // Changing "working as" tells the same client about the new person.
    options = { agentId: "agt_luis", onCallEnded: options.onCallEnded };
    phone = renderHook();
    let switches = log.filter((entry) => entry.type === "setAgentId");
    assert.equal(switches.length, 1);
    assert.equal(switches[0].agentId, "agt_luis");
    assert.equal(switches[0].client, constructed[0].client);
    assert.equal(log.filter((entry) => entry.type === "construct").length, 1);
    await new Promise((resolve) => setTimeout(resolve, 0));
    const afterSwitch = log.filter((entry) => entry.type === "autoStart");
    assert.equal(afterSwitch.length, 2, "changing person asks the client to auto-start");
    assert.ok(
      log.indexOf(afterSwitch[1]) > log.indexOf(switches[0]),
      "autoStart runs after the person switch",
    );

    // Rendering again with the same person does not repeat the switch.
    phone = renderHook();
    assert.equal(log.filter((entry) => entry.type === "setAgentId").length, 1);

    // Clearing the picker sends null (nobody chosen).
    options = { agentId: "", onCallEnded: options.onCallEnded };
    phone = renderHook();
    switches = log.filter((entry) => entry.type === "setAgentId");
    assert.equal(switches.length, 2);
    assert.equal(switches[1].agentId, null);

    runtime.unmount();
    assert.equal(log.filter((entry) => entry.type === "destroy").length, 1);
    assert.equal(tickerLog.filter((entry) => entry.kind === "clearInterval").length, 2);
  } finally {
    runtime.unmount();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});

test("useSoftphone exposes local hold and applies a hold asked for before the client exists", () => {
  const runtime = createRuntime();
  const log = [];
  const FakeSoftphoneClient = makeFakeClientClass(log);
  let tickerId = 0;
  const fakeTicker = {
    setTimeout: () => ++tickerId,
    clearTimeout: () => {},
    setInterval: () => ++tickerId,
    clearInterval: () => {},
  };
  const hookModule = evaluate("components/workspace/SoftphoneHook.js", {
    react: runtime.React,
    "../../lib/softphone-client/v4.mjs": {
      SoftphoneClient: FakeSoftphoneClient,
      sharedTicker: () => fakeTicker,
    },
  });
  const previousWindow = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const options = { agentId: "agt_maya", onCallEnded: () => {} };
  try {
    let phone;
    // A child call bar runs its hold effect before this hook's client effect.
    phone = runtime.render(
      () => hookModule.useSoftphone(options),
      (value) => {
        assert.equal(typeof value.setLocalHold, "function");
        assert.equal(value.setLocalHold(true), true);
      },
    );
    assert.equal(log.filter((entry) => entry.type === "construct").length, 1);
    const applies = log.filter((entry) => entry.type === "setLocalHold");
    assert.equal(applies.length, 1);
    assert.equal(applies[0].on, true);
    assert.equal(applies[0].client, log.find((entry) => entry.type === "construct").client);
    assert.equal(phone.localHold, true);

    assert.equal(phone.setLocalHold(false), false);
    phone = runtime.render(() => hookModule.useSoftphone(options));
    assert.equal(phone.localHold, false);
    assert.equal(log.filter((entry) => entry.type === "setLocalHold").at(-1).on, false);

    assert.equal(phone.setLocalHold(true), true);
    phone = runtime.render(() => hookModule.useSoftphone(options));
    assert.equal(phone.localHold, true);
  } finally {
    runtime.unmount();
    if (previousWindow === undefined) delete globalThis.window;
    else globalThis.window = previousWindow;
  }
});
