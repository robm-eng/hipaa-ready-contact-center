// F2 page test: when useDesk.post() cannot start a command, it never ends
// silently: it shows "That did not go through. Try again." in the existing
// error line, sends nothing, and returns false.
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

function createRuntime() {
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
    for (let pass = 0; pass < 20; pass++) {
      cursor = 0;
      dirty = false;
      const result = component();
      const effects = pending.splice(0);
      for (const effect of effects) {
        const previous = slots[effect.index];
        if (previous && previous.kind === "effect" && typeof previous.cleanup === "function") {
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

test("post() with no command slot shows the short error line and sends nothing", async () => {
  const runtime = createRuntime();
  const ticker = {
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const useDesk = evaluate("components/workspace/useDesk.js", {
    react: runtime.React,
    "../../lib/ui-state.mjs": require(path.join(root, "lib/ui-state.mjs")),
    "../../lib/staff-phone.mjs": require(path.join(root, "lib/staff-phone.mjs")),
    "../../lib/refusal-messages.mjs": require(path.join(root, "lib/refusal-messages.mjs")),
    "../../lib/page-version.mjs": require(path.join(root, "lib/page-version.mjs")),
    "../../lib/access-gate.mjs": require(path.join(root, "lib/access-gate.mjs")),
    "../../lib/access.mjs": require(path.join(root, "lib/access.mjs")),
    "../../lib/softphone-client/v4.mjs": { sharedTicker: () => ticker },
  });
  const previous = {
    window: globalThis.window,
    EventSource: globalThis.EventSource,
    fetch: globalThis.fetch,
  };
  const calls = [];
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.EventSource = class {
    constructor() {
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
    }
    close() {}
  };
  let mode = "fail-read";
  const statePayload = {
    snapshot: { agents: [], calls: [], queues: [], callbacks: [], settings: {} },
    mode: "demo",
  };
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || "GET" });
    if (String(url).endsWith("/api/state")) {
      if (mode === "ok-read") {
        return { ok: true, status: 200, json: async () => statePayload };
      }
      throw new Error("read unavailable");
    }
    if (String(url).endsWith("/api/calls")) {
      return { ok: true, status: 200, json: async () => statePayload };
    }
    return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
  };
  try {
    let desk = runtime.render(() => useDesk.useDesk());
    await new Promise((resolve) => setTimeout(resolve, 0));
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.disabled, true, "desk is not ready yet");

    const outbound = await desk.post(
      "calls",
      { action: "outbound", agentId: "agt_luis", destination: "+14155550182" },
      "Calling",
    );
    assert.equal(outbound, false);
    assert.equal(calls.some((entry) => entry.url.endsWith("/api/calls")), false, "no call command sent");
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.error, "That did not go through. Try again.");

    const answer = await desk.post(
      "calls",
      { action: "answer", agentId: "agt_luis", callId: "call_1" },
      "Answering",
    );
    assert.equal(answer, false);
    assert.equal(calls.some((entry) => entry.url.endsWith("/api/calls")), false, "no call command sent");
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.error, "That did not go through. Try again.");

    // Once the desk is ready again a press goes through normally and clears
    // the error line.
    mode = "ok-read";
    await desk.refresh();
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.disabled, false);
    const sent = await desk.post(
      "calls",
      { action: "outbound", agentId: "agt_luis", destination: "+14155550182" },
      "Calling",
    );
    assert.equal(sent, true);
    assert.equal(
      calls.filter((entry) => entry.url.endsWith("/api/calls") && entry.method === "POST").length,
      1,
    );
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.error, "");
    runtime.unmount();
  } finally {
    runtime.unmount();
    for (const [name, value] of [
      ["window", previous.window],
      ["EventSource", previous.EventSource],
      ["fetch", previous.fetch],
    ]) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  }
});

test("useDesk merges a partial press answer, refreshes the whole state, then asks since the version", async () => {
  const runtime = createRuntime();
  const ticker = {
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const useDesk = evaluate("components/workspace/useDesk.js", {
    react: runtime.React,
    "../../lib/ui-state.mjs": require(path.join(root, "lib/ui-state.mjs")),
    "../../lib/staff-phone.mjs": require(path.join(root, "lib/staff-phone.mjs")),
    "../../lib/refusal-messages.mjs": require(path.join(root, "lib/refusal-messages.mjs")),
    "../../lib/page-version.mjs": require(path.join(root, "lib/page-version.mjs")),
    "../../lib/access-gate.mjs": require(path.join(root, "lib/access-gate.mjs")),
    "../../lib/access.mjs": require(path.join(root, "lib/access.mjs")),
    "../../lib/softphone-client/v4.mjs": { sharedTicker: () => ticker },
  });
  const previous = {
    window: globalThis.window,
    EventSource: globalThis.EventSource,
    fetch: globalThis.fetch,
  };
  const viewer = { id: "person_admin", name: "Admin", kind: "person", role: "admin", agentId: null };
  const fullV1 = {
    version: 1,
    mode: "demo",
    viewer,
    snapshot: {
      calls: [
        { id: "call_other", state: "queued", created_at: "2026-12-25T11:59:00.000Z" },
        { id: "call_target", state: "queued", offered_agent_id: "agt_maya", created_at: "2026-12-25T11:58:00.000Z" },
      ],
      legs: [{ id: "leg_target_customer", work_item_id: "call_target" }],
      agents: [
        { id: "agt_maya", status: "Available" },
        { id: "agt_luis", status: "Available" },
      ],
      callbacks: [
        { id: "cb_other", agent_id: "agt_luis" },
        { id: "cb_old", agent_id: "agt_maya" },
      ],
      queues: [],
      settings: { autoRing: false },
    },
  };
  const partialV2 = {
    version: 2,
    partial: true,
    agentId: "agt_maya",
    mode: "demo",
    viewer,
    removedCallIds: [],
    removedCallbackIds: ["cb_old"],
    snapshot: {
      calls: [{ id: "call_target", state: "agent_ringing", agent_id: "agt_maya" }],
      legs: [{ id: "leg_target_agent", work_item_id: "call_target" }],
      agents: [{ id: "agt_maya", status: "Busy" }],
      callbacks: [{ id: "cb_new", agent_id: "agt_maya", offered_agent_id: "agt_maya" }],
    },
  };
  const fullV2 = {
    version: 2,
    mode: "demo",
    viewer,
    snapshot: {
      ...fullV1.snapshot,
      calls: [
        { id: "call_other", state: "queued", created_at: "2026-12-25T11:59:00.000Z" },
        { id: "call_target", state: "agent_ringing", agent_id: "agt_maya", created_at: "2026-12-25T11:58:00.000Z" },
      ],
      legs: [
        { id: "leg_target_customer", work_item_id: "call_target" },
        { id: "leg_target_agent", work_item_id: "call_target" },
      ],
      agents: [
        { id: "agt_maya", status: "Busy" },
        { id: "agt_luis", status: "Available" },
      ],
      callbacks: [
        { id: "cb_other", agent_id: "agt_luis" },
        { id: "cb_new", agent_id: "agt_maya", offered_agent_id: "agt_maya" },
      ],
    },
  };
  const requests = [];
  let stateReads = 0;
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.EventSource = class {
    constructor() {
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
    }
    close() {}
  };
  globalThis.fetch = async (url, init = {}) => {
    const headers = { ...(init.headers ?? {}) };
    requests.push({ url: String(url), method: init.method || "GET", headers });
    if (String(url).endsWith("/api/state")) {
      stateReads += 1;
      if (stateReads === 1) {
        return { ok: true, status: 200, json: async () => fullV1 };
      }
      if (headers["X-CC-Since"] === "2") {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            version: 2,
            unchanged: true,
            message: "nothing since version 2",
            viewer,
          }),
        };
      }
      return { ok: true, status: 200, json: async () => fullV2 };
    }
    if (String(url).endsWith("/api/calls")) {
      return { ok: true, status: 200, json: async () => partialV2 };
    }
    return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
  };
  try {
    let desk = runtime.render(() => useDesk.useDesk());
    await new Promise((resolve) => setTimeout(resolve, 0));
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.state.version, 1);

    const sent = await desk.post(
      "calls",
      { action: "answer", agentId: "agt_maya", callId: "call_target" },
      "Answering",
    );
    assert.equal(sent, true);
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.state.version, 2);
    assert.deepEqual(
      desk.state.snapshot.calls.map((call) => call.id).sort(),
      ["call_other", "call_target"],
      "partial answer kept the other call and merged the changed one",
    );
    assert.equal(
      desk.state.snapshot.calls.find((call) => call.id === "call_target").state,
      "agent_ringing",
    );
    assert.deepEqual(
      desk.state.snapshot.agents.map((agent) => agent.id).sort(),
      ["agt_luis", "agt_maya"],
    );
    assert.deepEqual(
      desk.state.snapshot.callbacks.map((callback) => callback.id).sort(),
      ["cb_new", "cb_other"],
      "this person's callbacks were replaced and others kept",
    );
    assert.equal(desk.stale, false);

    const beforeFullRefresh = requests.length;
    await desk.refresh();
    desk = runtime.render(() => useDesk.useDesk());
    const fullRefresh = requests.slice(beforeFullRefresh).find((item) => item.url.endsWith("/api/state"));
    assert.ok(fullRefresh);
    assert.equal(
      fullRefresh.headers["X-CC-Since"],
      undefined,
      "a partial answer makes the next refresh ask for the whole state",
    );
    assert.equal(desk.state.version, 2);
    assert.equal(
      desk.state.snapshot.legs.some((leg) => leg.id === "leg_target_customer"),
      true,
      "the full refresh brought the rest of the state",
    );

    const beforeUnchanged = requests.length;
    await desk.refresh();
    desk = runtime.render(() => useDesk.useDesk());
    const sinceRefresh = requests.slice(beforeUnchanged).find((item) => item.url.endsWith("/api/state"));
    assert.equal(sinceRefresh.headers["X-CC-Since"], "2", "nothing new asks since the version");
    assert.equal(desk.state.version, 2);
    assert.equal(desk.stale, false);
    runtime.unmount();
  } finally {
    runtime.unmount();
    for (const [name, value] of [
      ["window", previous.window],
      ["EventSource", previous.EventSource],
      ["fetch", previous.fetch],
    ]) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  }
});

function pageHarness() {
  const runtime = createRuntime();
  const ticker = {
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: () => 1,
    clearTimeout: () => {},
  };
  const useDesk = evaluate("components/workspace/useDesk.js", {
    react: runtime.React,
    "../../lib/ui-state.mjs": require(path.join(root, "lib/ui-state.mjs")),
    "../../lib/staff-phone.mjs": require(path.join(root, "lib/staff-phone.mjs")),
    "../../lib/refusal-messages.mjs": require(path.join(root, "lib/refusal-messages.mjs")),
    "../../lib/page-version.mjs": require(path.join(root, "lib/page-version.mjs")),
    "../../lib/access-gate.mjs": require(path.join(root, "lib/access-gate.mjs")),
    "../../lib/access.mjs": require(path.join(root, "lib/access.mjs")),
    "../../lib/softphone-client/v4.mjs": { sharedTicker: () => ticker },
  });
  return { runtime, useDesk };
}

const VIEWER = { id: "person_admin", name: "Admin", kind: "person", role: "admin", agentId: null };
const BASE_V1 = {
  version: 1,
  mode: "demo",
  viewer: VIEWER,
  snapshot: {
    calls: [
      { id: "call_other", state: "queued", created_at: "2026-12-25T11:59:00.000Z" },
      {
        id: "call_target",
        state: "queued",
        offered_agent_id: "agt_maya",
        created_at: "2026-12-25T11:58:00.000Z",
      },
    ],
    legs: [{ id: "leg_target_customer", work_item_id: "call_target" }],
    agents: [
      { id: "agt_maya", status: "Available" },
      { id: "agt_luis", status: "Available" },
    ],
    callbacks: [
      { id: "cb_other", agent_id: "agt_luis" },
      { id: "cb_old", agent_id: "agt_maya" },
    ],
    queues: [],
    settings: { autoRing: false },
  },
};

function withFetch(fn) {
  const previous = {
    window: globalThis.window,
    EventSource: globalThis.EventSource,
    fetch: globalThis.fetch,
  };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.EventSource = class {
    constructor() {
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
    }
    close() {}
  };
  globalThis.fetch = fn;
  return () => {
    for (const [name, value] of [
      ["window", previous.window],
      ["EventSource", previous.EventSource],
      ["fetch", previous.fetch],
    ]) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  };
}

test("post() accepts a 200 ok answer with no state and refreshes the whole state next", async () => {
  const { runtime, useDesk } = pageHarness();
  const requests = [];
  let stateReads = 0;
  const fullV2 = {
    ...BASE_V1,
    version: 2,
    snapshot: {
      ...BASE_V1.snapshot,
      calls: [
        BASE_V1.snapshot.calls[0],
        {
          ...BASE_V1.snapshot.calls[1],
          state: "agent_ringing",
          agent_id: "agt_maya",
        },
      ],
    },
  };
  const restore = withFetch(async (url, init = {}) => {
    const headers = { ...(init.headers ?? {}) };
    requests.push({ url: String(url), method: init.method || "GET", headers });
    if (String(url).endsWith("/api/state")) {
      stateReads += 1;
      return {
        ok: true,
        status: 200,
        json: async () => (stateReads === 1 ? BASE_V1 : fullV2),
      };
    }
    if (String(url).endsWith("/api/calls")) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (String(url).endsWith("/api/calls/press-report")) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
  });
  try {
    let desk = runtime.render(() => useDesk.useDesk());
    await new Promise((resolve) => setTimeout(resolve, 0));
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.state.version, 1);

    const sent = await desk.post(
      "calls",
      { action: "answer", agentId: "agt_maya", callId: "call_target" },
      "Answering",
    );
    assert.equal(sent, true, "a save with no state is still a success");
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.error, "");
    assert.equal(desk.stale, false);
    assert.equal(desk.state.version, 1, "the old screen state is kept until a refresh");

    const before = requests.length;
    await desk.refresh();
    desk = runtime.render(() => useDesk.useDesk());
    const refresh = requests
      .slice(before)
      .find((item) => item.url.endsWith("/api/state"));
    assert.ok(refresh);
    assert.equal(
      refresh.headers["X-CC-Since"],
      undefined,
      "no state answer asks for the whole state next",
    );
    assert.equal(desk.state.version, 2);
    assert.equal(
      desk.state.snapshot.calls.find((call) => call.id === "call_target").state,
      "agent_ringing",
    );
    runtime.unmount();
  } finally {
    runtime.unmount();
    restore();
  }
});

test("one press per call and kind while its reply is out, and a refusal frees it at once", async () => {
  const { runtime, useDesk } = pageHarness();
  const requests = [];
  const reports = [];
  let callMode = "deferred";
  let release = null;
  const restore = withFetch(async (url, init = {}) => {
    const href = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    requests.push({ url: href, method: init.method || "GET", body });
    if (href.endsWith("/api/state")) {
      return { ok: true, status: 200, json: async () => BASE_V1 };
    }
    if (href.endsWith("/api/calls/press-report")) {
      reports.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (href.endsWith("/api/calls")) {
      if (callMode === "deferred") {
        return new Promise((resolve) => {
          release = () =>
            resolve({ ok: true, status: 200, json: async () => ({ ok: true }) });
        });
      }
      return {
        ok: false,
        status: 409,
        json: async () => ({
          error: "Call is not queued",
          code: "stale",
          state: { ...BASE_V1, version: 3, partial: true },
        }),
      };
    }
    return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
  });
  try {
    let desk = runtime.render(() => useDesk.useDesk());
    await new Promise((resolve) => setTimeout(resolve, 0));
    desk = runtime.render(() => useDesk.useDesk());
    const first = desk.post(
      "calls",
      { action: "answer", agentId: "agt_maya", callId: "call_target" },
      "Answering",
    );
    const second = desk.post(
      "calls",
      { action: "answer", agentId: "agt_maya", callId: "call_target" },
      "Answering",
    );
    assert.equal(await second, false, "the duplicate press is ignored");
    assert.equal(
      requests.filter((r) => r.method === "POST" && r.url.endsWith("/api/calls")).length,
      1,
      "only one answer post leaves while the reply is out",
    );
    release();
    assert.equal(await first, true);
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.equal(reports.length, 0, "the ignored duplicate is not reported blocked");
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.error, "");

    callMode = "refuse";
    const refused = await desk.post(
      "calls",
      { action: "answer", agentId: "agt_maya", callId: "call_target" },
      "Answering",
    );
    assert.equal(refused, false);
    const before = requests.filter(
      (r) => r.method === "POST" && r.url.endsWith("/api/calls"),
    ).length;
    callMode = "deferred";
    const again = desk.post(
      "calls",
      { action: "answer", agentId: "agt_maya", callId: "call_target" },
      "Answering",
    );
    assert.equal(
      requests.filter((r) => r.method === "POST" && r.url.endsWith("/api/calls")).length,
      before + 1,
      "a refused press can be pressed again at once",
    );
    release();
    await again;
    runtime.unmount();
  } finally {
    runtime.unmount();
    restore();
  }
});

test("post() applies a 409 refusal's state part at once", async () => {
  const { runtime, useDesk } = pageHarness();
  const requests = [];
  let stateReads = 0;
  const partialV2 = {
    version: 2,
    partial: true,
    agentId: "agt_maya",
    mode: "demo",
    viewer: VIEWER,
    removedCallIds: [],
    removedCallbackIds: ["cb_old"],
    snapshot: {
      calls: [
        {
          id: "call_target",
          state: "agent_ringing",
          agent_id: "agt_maya",
        },
      ],
      legs: [{ id: "leg_target_agent", work_item_id: "call_target" }],
      agents: [{ id: "agt_maya", status: "Busy" }],
      callbacks: [{ id: "cb_new", agent_id: "agt_maya", offered_agent_id: "agt_maya" }],
    },
  };
  const restore = withFetch(async (url, init = {}) => {
    const headers = { ...(init.headers ?? {}) };
    requests.push({ url: String(url), method: init.method || "GET", headers });
    if (String(url).endsWith("/api/state")) {
      stateReads += 1;
      return { ok: true, status: 200, json: async () => BASE_V1 };
    }
    if (String(url).endsWith("/api/calls")) {
      return {
        ok: false,
        status: 409,
        json: async () => ({
          error: "Call is not queued",
          code: "stale",
          state: partialV2,
        }),
      };
    }
    if (String(url).endsWith("/api/calls/press-report")) {
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
  });
  try {
    let desk = runtime.render(() => useDesk.useDesk());
    await new Promise((resolve) => setTimeout(resolve, 0));
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.state.version, 1);

    const sent = await desk.post(
      "calls",
      { action: "answer", agentId: "agt_maya", callId: "call_target" },
      "Answering",
    );
    assert.equal(sent, false);
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.state.version, 2, "the refusal's state part is on screen at once");
    assert.equal(
      desk.state.snapshot.calls.find((call) => call.id === "call_target").state,
      "agent_ringing",
    );
    assert.equal(
      desk.state.snapshot.agents.find((agent) => agent.id === "agt_maya").status,
      "Busy",
    );
    assert.deepEqual(
      desk.state.snapshot.callbacks.map((callback) => callback.id).sort(),
      ["cb_new", "cb_other"],
      "the person's callbacks were replaced and others kept",
    );
    assert.equal(desk.stale, false, "a 409 refusal is not a lost connection");
    assert.equal(desk.error, "Call is not queued");
    const refresh = requests
      .slice(requests.findIndex((item) => item.method === "POST"))
      .find((item) => item.url.endsWith("/api/state"));
    assert.ok(refresh);
    assert.equal(
      refresh.headers["X-CC-Since"],
      undefined,
      "a state part makes the next refresh ask for the whole state",
    );
    assert.equal(stateReads, 2, "the page loaded once and refreshed once");
    runtime.unmount();
  } finally {
    runtime.unmount();
    restore();
  }
});
