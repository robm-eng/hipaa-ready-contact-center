import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");

function compile(file) {
  return swc.transformSync(readFileSync(file, "utf8"), {
    filename: file,
    jsc: {
      parser: { syntax: "ecmascript", jsx: true },
      target: "es2022",
      transform: { react: { runtime: "automatic" } },
    },
    module: { type: "commonjs" },
  }).code;
}

function sameDeps(previous, next) {
  if (previous === undefined || next === undefined) return false;
  if (previous.length !== next.length) return false;
  return previous.every((value, index) => Object.is(value, next[index]));
}

function createRuntime() {
  const instances = new Map();
  let current = null;
  let dirty = false;
  let effects = [];

  const React = {
    useState(initial) {
      const inst = current;
      const index = inst.cursor++;
      if (!(index in inst.slots)) {
        inst.slots[index] =
          typeof initial === "function" ? initial() : initial;
      }
      const setValue = (next) => {
        const value =
          typeof next === "function" ? next(inst.slots[index]) : next;
        if (Object.is(value, inst.slots[index])) return;
        inst.slots[index] = value;
        dirty = true;
      };
      return [inst.slots[index], setValue];
    },
    useRef(initial) {
      const inst = current;
      const index = inst.cursor++;
      if (!(index in inst.slots)) inst.slots[index] = { current: initial };
      return inst.slots[index];
    },
    useCallback(fn, deps) {
      const inst = current;
      const index = inst.cursor++;
      const previous = inst.slots[index];
      if (!previous || !sameDeps(previous.deps, deps)) {
        inst.slots[index] = { fn, deps: deps ? [...deps] : deps };
      }
      return inst.slots[index].fn;
    },
    useEffect(fn, deps) {
      const inst = current;
      const index = inst.cursor++;
      const previous = inst.slots[index];
      if (previous && sameDeps(previous.deps, deps)) return;
      const slot = {
        deps: deps ? [...deps] : deps,
        cleanup: previous?.cleanup,
      };
      inst.slots[index] = slot;
      effects.push({ slot, fn });
    },
  };

  function instance(pathKey, type) {
    let inst = instances.get(pathKey);
    if (!inst || inst.type !== type) {
      if (inst && typeof inst.cleanup === "function") inst.cleanup();
      inst = { type, slots: [], cursor: 0 };
      instances.set(pathKey, inst);
    }
    return inst;
  }

  function expand(node, pathKey) {
    if (node == null || typeof node !== "object") return node;
    if (Array.isArray(node)) {
      return node.map((child, index) =>
        expand(child, pathKey + "." + (child?.key ?? index)),
      );
    }
    if (typeof node.type === "function") {
      const inst = instance(pathKey, node.type);
      const previous = current;
      current = inst;
      inst.cursor = 0;
      let output;
      try {
        output = node.type(node.props ?? {});
      } finally {
        current = previous;
      }
      return expand(output, pathKey + ".out");
    }
    if (typeof node.type === "symbol") {
      return expand(node.props?.children ?? null, pathKey + ".frag");
    }
    const props = node.props ?? {};
    return {
      ...node,
      props: {
        ...props,
        children: expand(props.children, pathKey + ".children"),
      },
    };
  }

  function render(element) {
    let tree;
    for (let pass = 0; pass < 50; pass++) {
      dirty = false;
      effects = [];
      tree = expand(element, "root");
      const pending = effects.splice(0);
      for (const { slot, fn } of pending) {
        if (typeof slot.cleanup === "function") slot.cleanup();
        slot.cleanup = fn();
      }
      if (!dirty) return tree;
    }
    throw new Error("render did not settle");
  }

  function unmount() {
    for (const inst of instances.values()) {
      for (const slot of inst.slots) {
        if (slot && typeof slot === "object" && typeof slot.cleanup === "function") {
          slot.cleanup();
          slot.cleanup = null;
        }
      }
    }
    instances.clear();
  }

  return { React, render, unmount };
}

function makeLoader(runtime) {
  const jsx = (type, props, key) => ({ type, props: props || {}, key });
  const jsxRuntime = {
    Fragment: Symbol("Fragment"),
    jsx,
    jsxs: jsx,
    jsxDEV: jsx,
  };
  const Box = ({ title, children }) =>
    jsx("section", {
      className: "section",
      children: [jsx("h2", { children: title }), children],
    });
  const stubs = new Map([
    [
      path.join(root, "components/workspace/Kit.jsx"),
      {
        Icon: () => null,
        Timer: () => null,
        Box,
        State: ({ children }) => jsx("span", { children }),
        Badge: ({ children }) => jsx("span", { children }),
      },
    ],
    [
      // Measures the band in a browser; there is nothing to measure here.
      path.join(root, "components/workspace/band-fit.mjs"),
      { useBandFit() {} },
    ],
  ]);
  const cache = new Map();
  function load(file) {
    if (stubs.has(file)) return stubs.get(file);
    if (cache.has(file)) return cache.get(file).exports;
    if (file.endsWith(".mjs")) return require(file);
    if (file.endsWith(".css")) return {};
    const module = { exports: {} };
    cache.set(file, module);
    const localRequire = (id) => {
      if (id === "react") return runtime.React;
      if (id === "react/jsx-runtime") return jsxRuntime;
      if (id.startsWith(".")) {
        const base = path.resolve(path.dirname(file), id);
        for (const candidate of [
          base,
          base + ".jsx",
          base + ".mjs",
          base + ".js",
          base + ".css",
        ]) {
          if (existsSync(candidate) && statSync(candidate).isFile()) {
            return load(candidate);
          }
        }
      }
      return require(id);
    };
    new Function("require", "module", "exports", compile(file))(
      localRequire,
      module,
      module.exports,
    );
    return module.exports;
  }
  return { load, jsx };
}

function textOf(node) {
  if (node == null || typeof node === "boolean") return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  return textOf(node.props?.children);
}

function walk(node, visit) {
  if (node == null || typeof node !== "object") return;
  if (Array.isArray(node)) {
    for (const item of node) walk(item, visit);
    return;
  }
  visit(node);
  walk(node.props?.children, visit);
}

function findButton(tree, label) {
  let found = null;
  walk(tree, (node) => {
    if (
      !found &&
      node.type === "button" &&
      textOf(node).replace(/\s+/g, " ").trim() === label
    ) {
      found = node;
    }
  });
  return found;
}

function press(tree, label) {
  const button = findButton(tree, label);
  assert.ok(button, `button ${label} is rendered`);
  button.props.onClick();
}

async function flushMicrotasks() {
  for (let i = 0; i < 30; i++) await Promise.resolve();
}

function liveCall() {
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
  };
}

test("normal call keypad keeps typed digits and sends queued dtmf digits in order", async () => {
  const originalWindow = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  try {
    const runtime = createRuntime();
    const { load, jsx } = makeLoader(runtime);
    const CallBar = load(path.join(root, "components/workspace/CallBar.jsx")).default;
    const call = liveCall();
    const agent = {
      id: "agt_maya",
      kind: "agent",
      display_name: "Maya Chen",
      status: "Busy",
      endpoint_value: "",
      skills: [{ skill: "intake" }],
    };
    const posts = [];
    const d = {
      stage: call,
      call,
      agent,
      s: {
        agents: [agent],
        calls: [call],
        contacts: [],
        callbacks: [],
        queues: [{ id: "q_intake", name: "General Support" }],
        legs: [],
        settings: {},
      },
      reason: "Call in progress",
      post: async (url, body) => {
        posts.push({ url, body });
        return true;
      },
      disabled: false,
      live: true,
      phone: { status: "ready", muted: false, callId: "call-1" },
      softphoneOn: true,
    };
    const element = jsx(CallBar, { d, page: "work" });
    let tree = runtime.render(element);
    press(tree, "Keypad");
    tree = runtime.render(element);
    assert.ok(textOf(tree).includes("Digits go out as you press them"));
    press(tree, "1");
    press(tree, "2");
    press(tree, "#");
    await flushMicrotasks();
    assert.deepEqual(
      posts.map((entry) => entry.body),
      [
        { action: "dtmf", digits: "1" },
        { action: "dtmf", digits: "2#" },
      ],
    );
    assert.deepEqual(
      posts.map((entry) => entry.url),
      ["calls/call-1", "calls/call-1"],
    );
    tree = runtime.render(element);
    assert.ok(textOf(tree).includes("Typed 12#"));
    runtime.unmount();
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});

test("transfer call keypad keeps typed digits and sends queued dtmf digits in order", async () => {
  const runtime = createRuntime();
  const { load, jsx } = makeLoader(runtime);
  const TransferScreen = load(
    path.join(root, "components/transfers/TransferScreen.jsx"),
  ).default;
  const { buildRecord } = require(path.join(root, "components/transfers/record.mjs"));
  const { buildScene, STAFF, LINES, presenceAt } = require(
    path.join(root, "tests/helpers/transfer-fixtures.mjs"),
  );
  const NOW = Date.parse("2026-12-24T12:00:00.000Z");
  const built = buildScene("live", NOW);
  const record = buildRecord({
    call: built.call,
    staff: STAFF,
    lines: LINES,
    presence: presenceAt(NOW),
    viewerId: built.viewerId,
    now: NOW,
    panel: "keys",
  });
  const actions = [];
  const element = jsx(TransferScreen, {
    record,
    panel: "keys",
    onPanel: () => {},
    onAction: async (action) => {
      actions.push(action);
      return { ok: true };
    },
  });
  const tree = runtime.render(element);
  press(tree, "1");
  press(tree, "2");
  press(tree, "#");
  await flushMicrotasks();
  assert.deepEqual(actions, [
    { type: "dtmf", digits: "1" },
    { type: "dtmf", digits: "2#" },
  ]);
  const { transferRouteAction } = require(
    path.join(root, "components/transfers/wire.mjs"),
  );
  assert.deepEqual(transferRouteAction({ type: "dtmf", digits: "7" }), {
    action: "dtmf",
    digits: "7",
  });
  runtime.unmount();
});

test("CallBar has one call keypad and no dead keypad components", () => {
  const source = readFileSync(
    path.join(root, "components/workspace/CallBar.jsx"),
    "utf8",
  );
  assert.doesNotMatch(source, /\bPlainKeypad\b|\bSoftKeys\b|\bfunction Tones\b/);
  assert.equal((source.match(/aria-label="Digits typed"/g) || []).length, 1);
});

test("keypad keeps every digit on screen, sends one request at a time, joins waiting digits, and reports a failure", async () => {
  const originalWindow = globalThis.window;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const runtime = createRuntime();
    const { load, jsx } = makeLoader(runtime);
    const CallBar = load(path.join(root, "components/workspace/CallBar.jsx")).default;
    const call = liveCall();
    const agent = {
      id: "agt_maya",
      kind: "agent",
      display_name: "Maya Chen",
      status: "Busy",
      endpoint_value: "",
      skills: [{ skill: "intake" }],
    };
    const posts = [];
    let inFlight = 0;
    let mostInFlight = 0;
    let failNext = false;
    const d = {
      stage: call,
      call,
      agent,
      s: {
        agents: [agent],
        calls: [call],
        contacts: [],
        callbacks: [],
        queues: [{ id: "q_intake", name: "General Support" }],
        legs: [],
        settings: {},
      },
      reason: "Call in progress",
      post: async (url, body) => {
        if (body.action === "dtmf") {
          inFlight += 1;
          mostInFlight = Math.max(mostInFlight, inFlight);
          posts.push({ url, body });
          await sleep(300);
          inFlight -= 1;
          if (failNext) return false;
        }
        return true;
      },
      disabled: false,
      live: true,
      phone: { status: "ready", muted: false, callId: "call-1" },
      softphoneOn: true,
    };
    const element = jsx(CallBar, { d, page: "work" });
    let tree = runtime.render(element);
    press(tree, "Keypad");
    tree = runtime.render(element);
    for (const digit of ["4", "8", "2", "0", "9"]) {
      press(tree, digit);
      tree = runtime.render(element);
      assert.ok(
        textOf(tree).includes(`Typed ${["4", "8", "2", "0", "9"].slice(0, ["4", "8", "2", "0", "9"].indexOf(digit) + 1).join("")}`),
        `digit ${digit} shows on screen at once`,
      );
      await sleep(30);
    }
    await sleep(330);
    assert.deepEqual(
      posts.map((entry) => entry.body),
      [
        { action: "dtmf", digits: "4" },
        { action: "dtmf", digits: "8209" },
      ],
    );
    assert.equal(mostInFlight, 1, "only one dtmf request is in flight at a time");
    await sleep(330);
    failNext = true;
    press(tree, "7");
    tree = runtime.render(element);
    await sleep(330);
    tree = runtime.render(element);
    const typedIndex = textOf(tree).indexOf("Typed");
    assert.ok(typedIndex >= 0);
    assert.match(textOf(tree).slice(typedIndex), /could not be sent/i);
    assert.ok(textOf(tree).includes("Typed 482097"), "failed digits stay visible");
    runtime.unmount();
  } finally {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  }
});
