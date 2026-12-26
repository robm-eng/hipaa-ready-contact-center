// Speed fixes: (A) a successful command frees the desk at once and event
// bursts collapse into one refresh; failures still wait for a fresh read.
// (B) requests that do not return finished calls must not copy them.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { signedInUser } from "./helpers/person.mjs";
import {
  ensureRuntime,
  getPublicState,
  resetRuntimeForTests,
  seedCenterRecords,
  seedHistory,
} from "./helpers/center-harness.mjs";
import { GET as stateGET } from "../app/api/state/route.js";
import { PAGE_VERSION_HEADER, pageVersion } from "../lib/page-version.mjs";
import { POST as agentPOST } from "../app/api/agent/route.js";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const flush = () => new Promise((resolve) => setImmediate(resolve));

function deferred() {
  let resolve;
  const promise = new Promise((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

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
  new Function("require", "module", "exports", code)(localRequire, module, module.exports);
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
        slots[index] = { kind: "state", value: typeof initial === "function" ? initial() : initial };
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
      const changed = !previous || previous.kind !== "effect" || !sameDeps(previous.deps, deps);
      if (changed) pending.push({ index, fn, deps });
    },
    useCallback(fn, deps) {
      const index = cursor++;
      const previous = slots[index];
      const changed = !previous || previous.kind !== "callback" || !sameDeps(previous.deps, deps);
      if (changed) slots[index] = { kind: "callback", fn, deps: deps ? [...deps] : deps };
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

test("successful press frees the button before the refresh returns and bursts collapse to one read", async () => {
  const runtime = createRuntime();
  const ticker = { setInterval: () => 1, clearInterval: () => {}, setTimeout: () => 1, clearTimeout: () => {} };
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
  const previous = { window: globalThis.window, EventSource: globalThis.EventSource, fetch: globalThis.fetch };
  const posts = [];
  let reads = 0;
  const gates = [];
  let stream = null;
  const payload = { snapshot: { agents: [], calls: [], queues: [], callbacks: [], settings: {} }, mode: "demo" };
  globalThis.window = { addEventListener() {}, removeEventListener() {} };
  globalThis.EventSource = class {
    constructor() {
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
      stream = this;
    }
    close() {}
  };
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.endsWith("/api/state")) {
      reads += 1;
      const gate = gates.shift();
      if (gate) await gate.promise;
      return { ok: true, status: 200, json: async () => payload };
    }
    posts.push({ url: target, body: JSON.parse(init.body || "{}") });
    if (target.endsWith("/api/calls")) {
      return { ok: false, status: 503, json: async () => ({ error: "call failed" }) };
    }
    return { ok: true, status: 200, json: async () => payload };
  };
  try {
    let desk = runtime.render(() => useDesk.useDesk());
    await flush();
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.disabled, false);

    // First press succeeds and the next press works while a refresh is slow.
    const gate = deferred();
    gates.push(gate);
    const first = await desk.post("agent", { status: "Away" }, "Changing availability");
    assert.equal(first, true);
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.pending, "", "pending clears when the reply arrives");
    assert.equal(desk.disabled, false, "desk is free before the background refresh returns");
    await sleep(35);
    assert.equal(gates.length, 0, "background refresh is in flight and waiting on the gate");
    const second = await desk.post("agent", { status: "Available" }, "Changing availability");
    assert.equal(second, true, "second press succeeds before the refresh returns");
    assert.equal(posts.length, 2);
    gate.resolve();
    await sleep(40);
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.error, "");

    // Four events in a burst cause one read, not four.
    const beforeBurst = reads;
    for (let i = 0; i < 4; i += 1) stream.onmessage({ data: "{}" });
    await sleep(60);
    assert.equal(reads - beforeBurst, 1, "burst collapses into one refresh");

    // Failure keeps today's behaviour: the desk stays blocked until a fresh
    // read completes.
    const slowRead = deferred();
    const freshRead = deferred();
    gates.push(slowRead, freshRead);
    const background = desk.refresh();
    await flush();
    const failed = desk.post("calls", { action: "hold", callId: "call_1" }, "Holding");
    await flush();
    const refused = await desk.post("agent", { status: "Busy" }, "Changing availability");
    assert.equal(refused, false, "desk stays blocked after a failure until a read succeeds");
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.error, "That did not go through. Try again.");
    slowRead.resolve();
    await flush();
    freshRead.resolve();
    assert.equal(await failed, false);
    await background;
    await flush();
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.pending, "");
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

test("GET /api/state and a status POST do not copy finished calls", async () => {
  const previous = {
    password: process.env.CC_OPERATOR_PASSWORD,
    key: process.env.TELNYX_API_KEY,
    publicKey: process.env.TELNYX_PUBLIC_KEY,
  };
  process.env.CC_OPERATOR_PASSWORD = "fix-speed-operator-password";
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  const originalClone = globalThis.structuredClone;
  const copies = [];
  try {
    await resetRuntimeForTests();
    await ensureRuntime();
    const now = new Date().toISOString();
    const t = new Date(Date.now() - 3 * 86400000).toISOString();
    const finished = [];
    for (let i = 0; i < 24; i += 1) {
      const id = `call_fin_${i}`;
      finished.push({
        id,
        call: {
          id,
          caller_number: "+14155550181",
          contact_id: "con_jordan",
          state: "ended",
          agent_id: "agt_maya",
          queue_id: "q_intake",
          created_at: t,
          connected_at: t,
          ended_at: t,
          disposition: "Resolved",
        },
        legs: [
          {
            id: `leg_fin_${i}`,
            work_item_id: id,
            call_control_id: `cc-fin-${i}`,
            leg_role: "customer",
            state: "ended",
            created_at: t,
            updated_at: t,
          },
        ],
        finishedAt: Date.parse(t),
      });
    }
    await seedHistory(finished);
    await seedCenterRecords({
      "call:call_live": {
        id: "call_live",
        direction: "inbound",
        caller_number: "+14155550182",
        caller_label: "Live Caller",
        contact_id: "con_jordan",
        state: "bridged",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        skill: "intake",
        created_at: now,
        connected_at: now,
        held: false,
        muted: false,
      },
      "leg:leg_live": {
        id: "leg_live",
        work_item_id: "call_live",
        call_control_id: "cc-live",
        leg_role: "customer",
        endpoint_type: "pstn",
        endpoint_value: "+14155550182",
        state: "bridged",
        created_at: now,
        updated_at: now,
      },
    });

    globalThis.structuredClone = (value, ...rest) => {
      if (
        Array.isArray(value) &&
        value.some(
          (item) =>
            item &&
            typeof item === "object" &&
            (String(item.id || "").startsWith("call_fin_") ||
              String(item.work_item_id || "").startsWith("call_fin_") ||
              String(item.id || "").startsWith("leg_fin_")),
        )
      ) {
        copies.push(new Error().stack || "");
      }
      return originalClone(value, ...rest);
    };
    const signed = await signedInUser({
      username: "speed.state.admin",
      role: "admin",
      staffId: "agt_maya",
    });
    const cookie = signed.cookie;
    const stateResponse = await stateGET(
      new Request("http://127.0.0.1:3100/api/state", {
        headers: {
          host: "127.0.0.1:3100",
          cookie,
          [PAGE_VERSION_HEADER]: pageVersion(),
        },
      }),
    );
    assert.equal(stateResponse.status, 200);
    const stateBody = await stateResponse.json();
    assert.deepEqual(stateBody.snapshot.calls.map((call) => call.id), ["call_live"]);
    assert.equal(stateBody.snapshot.calls.some((call) => call.id.startsWith("call_fin_")), false);
    assert.equal(stateBody.snapshot.legs.some((leg) => leg.id.startsWith("leg_fin_")), false);
    assert.deepEqual(copies, [], "GET /api/state copied finished calls");

    copies.length = 0;
    const statusResponse = await agentPOST(
      new Request("http://127.0.0.1:3100/api/agent", {
        method: "POST",
        headers: { host: "127.0.0.1:3100", "content-type": "application/json", cookie },
        body: JSON.stringify({ agentId: "agt_maya", status: "Busy" }),
      }),
    );
    assert.equal(statusResponse.status, 200);
    const statusBody = await statusResponse.json();
    assert.equal(statusBody.snapshot.agents.find((a) => a.id === "agt_maya").status, "Busy");
    assert.equal(statusBody.snapshot.calls.some((call) => call.id.startsWith("call_fin_")), false);
    assert.deepEqual(copies, [], "status POST copied finished calls");

    // The live state body keeps only live rows.
    const state = await getPublicState();
    assert.deepEqual(state.snapshot.calls.map((call) => call.id), ["call_live"]);
    assert.equal(state.snapshot.legs.some((leg) => leg.id.startsWith("leg_fin_")), false);
} finally {
    globalThis.structuredClone = originalClone;
    await resetRuntimeForTests().catch(() => {});
    for (const [name, value] of [
      ["CC_OPERATOR_PASSWORD", previous.password],
      ["TELNYX_API_KEY", previous.key],
      ["TELNYX_PUBLIC_KEY", previous.publicKey],
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});
