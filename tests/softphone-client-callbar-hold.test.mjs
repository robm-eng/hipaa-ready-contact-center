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

function createHookRuntime() {
  const slots = [];
  let cursor = 0;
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
        !previous || previous.kind !== "effect" || !sameDeps(previous.deps, deps);
      if (changed) pending.push({ index, fn, deps });
    },
    useCallback(fn, deps) {
      const index = cursor++;
      const previous = slots[index];
      const changed =
        !previous || previous.kind !== "callback" || !sameDeps(previous.deps, deps);
      if (changed) {
        slots[index] = { kind: "callback", fn, deps: deps ? [...deps] : deps };
      }
      return slots[index].fn;
    },
  };

  function render(component) {
    let result;
    for (let pass = 0; pass < 30; pass++) {
      cursor = 0;
      dirty = false;
      pending.length = 0;
      result = component();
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

const Fragment = Symbol("Fragment");
function jsx(type, props, key) {
  return { type, props: props || {}, key };
}
const jsxRuntime = { Fragment, jsx, jsxs: jsx };

const model = require(path.join(root, "components/workspace/model.mjs"));
const barModule = require(path.join(root, "components/workspace/bar.mjs"));
const localHold = require(path.join(root, "lib/softphone-client/local-hold.mjs"));
const phoneLib = require(path.join(root, "lib/phone.mjs"));

function makeHarness(options = {}) {
  const runtime = createHookRuntime();
  const timers = [];
  let timerSeq = 0;
  const fakeTicker = {
    setTimeout(fn, ms) {
      const timer = { id: ++timerSeq, fn, ms, cleared: false };
      timers.push(timer);
      return timer.id;
    },
    clearTimeout(id) {
      const timer = timers.find((item) => item.id === id);
      if (timer) timer.cleared = true;
    },
    setInterval() {
      return ++timerSeq;
    },
    clearInterval() {},
  };
  const log = [];
  const postCalls = [];
  let postResult = options.postResult ?? true;
  const post = async (url, body) => {
    postCalls.push({ url, body });
    log.push("post:" + body.action);
    return postResult;
  };
  const phone = {
    status: "connected",
    ready: true,
    mic: "granted",
    callId: "call-1",
    muted: false,
    relayState: { caller: "connected", mode: "talk", peers: [] },
    devices: { microphones: [], speakers: [] },
    stats: { rttMs: null, bufferMs: 0, lost: 0 },
    holdCalls: [],
    setLocalHold(on) {
      phone.holdCalls.push(Boolean(on));
      log.push("localHold:" + Boolean(on));
      phone.localHold = Boolean(on);
      return Boolean(on);
    },
    setMuted() {},
  };
  const CallBar = evaluate("components/workspace/CallBar.jsx", {
    react: runtime.React,
    "react/jsx-runtime": jsxRuntime,
    "./Kit": { __esModule: true, Icon: () => null, Timer: () => null },
    // Measures the band in a browser; there is nothing to measure here.
    "./band-fit.mjs": { __esModule: true, useBandFit() {} },
    "./model.mjs": model,
    "./bar.mjs": barModule,
    "../../lib/phone.mjs": phoneLib,
    "../../lib/softphone-client/local-hold.mjs": localHold,
    "../../lib/softphone-client/ticker.mjs": { sharedTicker: () => fakeTicker },
    "./Recording": { RecordingStatus: () => null },
  });

  function baseCall(overrides = {}) {
    return {
      id: "call-1",
      state: "bridged",
      direction: "inbound",
      queue_id: "q_intake",
      skill: "intake",
      caller_label: "Fictional caller",
      caller_number: "+14155550181",
      created_at: "2026-12-23T12:00:00.000Z",
      queue_entered_at: "2026-12-23T12:00:00.000Z",
      connected_at: "2026-12-23T12:00:01.000Z",
      agent_id: "agt_maya",
      staff_audio: "browser",
      ...overrides,
    };
  }
  const agent = {
    id: "agt_maya",
    kind: "agent",
    display_name: "Maya Chen",
    status: "Busy",
    endpoint_value: "",
    skills: [{ skill: "intake" }],
  };
  let d = null;
  function setD(overrides = {}) {
    const call = overrides.call === undefined ? baseCall() : overrides.call;
    const stage = overrides.stage || call;
    d = {
      stage,
      call,
      wrap: overrides.wrap,
      agent,
      s: {
        agents: [agent],
        calls: call ? [call] : [],
        contacts: [],
        callbacks: [],
        queues: [{ id: "q_intake", name: "General Support" }],
        legs: [],
        settings: {},
      },
      reason: call ? "Call in progress" : "",
      post,
      disabled: false,
      live: true,
      phone: overrides.phone || phone,
      softphoneOn: overrides.softphoneOn ?? true,
    };
    return d;
  }
  setD();
  function view() {
    return runtime.render(() => {
      const out = CallBar.default({ d, page: "work" });
      return typeof out?.type === "function" ? out.type(out.props) : out;
    });
  }
  function button(tree, name) {
    const wanted = name.trim();
    const found = [];
    const textOf = (node) => {
      if (node == null || typeof node === "boolean") return "";
      if (typeof node === "string" || typeof node === "number") return String(node);
      if (Array.isArray(node)) return node.map(textOf).join("");
      return textOf(node.props?.children);
    };
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node)) {
        for (const item of node) walk(item);
        return;
      }
      if (node.type === "button" && textOf(node).replace(/\s+/g, " ").trim() === wanted) {
        found.push(node);
      }
      walk(node.props?.children);
    };
    walk(tree);
    return found[0] || null;
  }
  return {
    runtime,
    phone,
    timers,
    log,
    postCalls,
    setPostResult(value) {
      postResult = value;
    },
    setD,
    view,
    button,
    baseCall,
  };
}

test("CallBar Hold silences at once before the request, stays silent on Resume until the relay leaves hold", async () => {
  const h = makeHarness();
  let tree = h.view();
  const hold = h.button(tree, "Hold");
  assert.ok(hold, "Hold button is shown during a connected call");
  const clicking = hold.props.onClick();
  // Silence happens before the network request is awaited.
  assert.deepEqual(h.phone.holdCalls, [true]);
  assert.ok(
    h.log.indexOf("localHold:true") >= 0 &&
      h.log.indexOf("localHold:true") < h.log.indexOf("post:hold"),
    "local hold is applied before the hold request goes out",
  );
  assert.equal(await clicking, undefined);
  // Server confirms hold.
  h.setD({ call: h.baseCall({ state: "held" }), phone: { ...h.phone, relayState: { caller: "connected", mode: "hold", peers: [] } } });
  tree = h.view();
  assert.ok(h.button(tree, "Resume"), "Resume is shown while held");
  assert.deepEqual(h.phone.holdCalls, [true], "hold stays on while the server says held");

  // Resume: server bridges while relay still says hold -> keep local silence.
  const resuming = h.button(tree, "Resume").props.onClick();
  await resuming;
  assert.deepEqual(h.postCalls.at(-1).body, { action: "unhold" });
  h.setD({ call: h.baseCall({ state: "bridged" }), phone: { ...h.phone, relayState: { caller: "connected", mode: "hold", peers: [] } } });
  tree = h.view();
  assert.deepEqual(h.phone.holdCalls, [true], "Resume keeps local silence until the relay leaves hold");
  const waitTimer = h.timers.find((timer) => !timer.cleared);
  assert.ok(waitTimer, "a 5 s resume cap timer is scheduled");
  assert.ok(waitTimer.ms > 0 && waitTimer.ms <= 5010, "timer fits inside the 5 s cap");

  // Relay state changes to talk: sound comes back and the timer is cleared.
  h.setD({ call: h.baseCall({ state: "bridged" }), phone: { ...h.phone, relayState: { caller: "connected", mode: "talk", peers: [] } } });
  tree = h.view();
  assert.deepEqual(h.phone.holdCalls, [true, false]);
  assert.equal(waitTimer.cleared, true, "resume timer is cleared once sound returns");
  h.runtime.unmount();
});

test("CallBar Hold request failure undoes local hold, and Resume cap expires after 5 s", async () => {
  const h = makeHarness();
  h.setPostResult(false);
  let tree = h.view();
  const clicking = h.button(tree, "Hold").props.onClick();
  assert.deepEqual(h.phone.holdCalls, [true]);
  await clicking;
  tree = h.view();
  assert.deepEqual(h.phone.holdCalls, [true, false], "failed Hold request undoes local silence");
  assert.ok(h.button(tree, "Hold"), "button returns to Hold");
  assert.deepEqual(h.postCalls.at(-1).body, { action: "hold" });

  // Successful Hold, then Resume while relay stays on hold; the 5 s cap releases.
  h.setPostResult(true);
  tree = h.view();
  const clicking2 = h.button(tree, "Hold").props.onClick();
  assert.deepEqual(h.phone.holdCalls.at(-1), true);
  await clicking2;
  h.setD({ call: h.baseCall({ state: "held" }), phone: { ...h.phone, relayState: { caller: "connected", mode: "hold", peers: [] } } });
  tree = h.view();
  const resuming = h.button(tree, "Resume").props.onClick();
  await resuming;
  h.setD({ call: h.baseCall({ state: "bridged" }), phone: { ...h.phone, relayState: { caller: "connected", mode: "hold", peers: [] } } });
  tree = h.view();
  const timer = h.timers.filter((item) => !item.cleared).at(-1);
  assert.ok(timer);
  const realNow = Date.now;
  const base = realNow();
  Date.now = () => base + 5100;
  try {
    timer.fn();
  } finally {
    Date.now = realNow;
  }
  tree = h.view();
  assert.equal(h.phone.holdCalls.at(-1), false, "5 s cap releases local hold");
  assert.ok(h.button(tree, "Hold"));
  h.runtime.unmount();
});

test("CallBar clears local hold on call end, take-over and unmount", async () => {
  // Phone returns to ready with no call.
  {
    const h = makeHarness();
    let tree = h.view();
    await h.button(tree, "Hold").props.onClick();
    h.setD({ call: h.baseCall({ state: "held" }), phone: { ...h.phone, relayState: { caller: "connected", mode: "hold", peers: [] } } });
    tree = h.view();
    assert.deepEqual(h.phone.holdCalls, [true]);
    h.setD({ call: h.baseCall({ state: "held" }), phone: { ...h.phone, status: "ready", callId: null } });
    h.view();
    assert.equal(h.phone.holdCalls.at(-1), false, "call end clears local hold");
    h.runtime.unmount();
  }
  // Another tab took over.
  {
    const h = makeHarness();
    let tree = h.view();
    await h.button(tree, "Hold").props.onClick();
    h.setD({ call: h.baseCall({ state: "held" }), phone: { ...h.phone, relayState: { caller: "connected", mode: "hold", peers: [] } } });
    h.view();
    h.setD({ call: h.baseCall({ state: "held" }), phone: { ...h.phone, status: "other-tab", callId: null } });
    h.view();
    assert.equal(h.phone.holdCalls.at(-1), false, "take-over clears local hold");
    h.runtime.unmount();
  }
  // Unmount clears any local hold.
  {
    const h = makeHarness();
    const tree = h.view();
    await h.button(tree, "Hold").props.onClick();
    assert.deepEqual(h.phone.holdCalls, [true]);
    h.runtime.unmount();
    assert.deepEqual(h.phone.holdCalls, [true, false], "unmount clears local hold");
  }
});

test("CallBar shows On hold from the one save, then a failed Hold brings the call back with the words and lifts local hold without a press", async () => {
  const h = makeHarness();
  let tree = h.view();
  const clicking = h.button(tree, "Hold").props.onClick();
  assert.deepEqual(h.phone.holdCalls, [true], "Hold silences at once before the Room has the row");
  await clicking;
  // One-save reply already says held while the Room may not have the row yet.
  const held = h.baseCall({ state: "held", control_state: { hold: "confirmed" }, hold_pending: null });
  assert.equal(model.callWords(held).text, "On hold");
  h.setD({ call: held, phone: { ...h.phone, relayState: { caller: "connected", mode: "hold", peers: [] } } });
  tree = h.view();
  assert.ok(h.button(tree, "Resume"), "page shows Resume / On hold before the Room row");

  // The saved row fails for good: server restores bridged and sends the note.
  // Even if relay state still says hold, the failure notice lifts local hold.
  const failed = h.setD({
    call: h.baseCall({ state: "bridged", control_state: { hold: "failed" }, hold_pending: null }),
    phone: { ...h.phone, relayState: { caller: "connected", mode: "hold", peers: [] } },
  });
  failed.agent.softphone_notice = {
    code: "hold_failed",
    message: "The caller could not be put on hold. Try again.",
  };
  tree = h.view();
  assert.equal(h.phone.holdCalls.at(-1), false, "local hold lifts without a press");
  assert.equal(h.phone.localHold, false);
  assert.ok(h.button(tree, "Hold"), "page is back on the call");
  assert.equal(model.callWords(failed.stage).text, "Connected");
  assert.equal(
    failed.agent.softphone_notice.message,
    "The caller could not be put on hold. Try again.",
  );
  h.runtime.unmount();
});

test("CallBar failed Resume keeps the call held and local hold stays on", async () => {
  const h = makeHarness();
  h.setD({
    call: h.baseCall({ state: "held", control_state: { hold: "confirmed" }, hold_pending: null }),
    phone: { ...h.phone, relayState: { caller: "connected", mode: "hold", peers: [] } },
  });
  let tree = h.view();
  assert.ok(h.button(tree, "Resume"));
  await h.button(tree, "Resume").props.onClick();
  // Resume press saved bridged, then its row fails for good: state returns held.
  const failed = h.setD({
    call: h.baseCall({ state: "held", control_state: { hold: "failed" }, hold_pending: null }),
    phone: { ...h.phone, relayState: { caller: "connected", mode: "talk", peers: [] } },
  });
  failed.agent.softphone_notice = {
    code: "unhold_failed",
    message: "The caller is still on hold. Try again.",
  };
  tree = h.view();
  assert.ok(h.button(tree, "Resume"), "still held after failed Resume");
  assert.equal(h.phone.localHold, true, "local hold stays on");
  assert.equal(
    failed.agent.softphone_notice.message,
    "The caller is still on hold. Try again.",
  );
  h.runtime.unmount();
});
