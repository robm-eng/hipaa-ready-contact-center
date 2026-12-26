// F3: a Call/Answer press that gets no HTTP answer (network error or the 30 s
// limit) or cannot start is reported in the background to /api/calls/press-report;
// the site validates, rate-limits (20/min per person), logs call_press_unanswered
// and writes one audit row; POST /api/calls logs call_press_received after sign-in.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { POST as callsPOST } from "../app/api/calls/route.js";
import { POST as pressReportPOST } from "../app/api/calls/press-report/route.js";
import { listAudit } from "../lib/auth.mjs";
import { resetRuntimeForTests } from "./helpers/center-harness.mjs";
import { signedInUser } from "./helpers/person.mjs";
import { resetPressReportLimitsForTests } from "../lib/call-press.mjs";

const require = createRequire(import.meta.url);
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs = 4000) {
  const start = Date.now();
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await sleep(20);
  }
}

function captureLogs() {
  const entries = [];
  const original = console.log;
  console.log = (line) => {
    try {
      entries.push(JSON.parse(String(line)));
    } catch {}
  };
  return {
    entries,
    restore() {
      console.log = original;
    },
  };
}

const PASSWORD = "f3-test-operator-password";

function req(url, { body, cookie } = {}) {
  const headers = { host: "127.0.0.1:3100", "content-type": "application/json" };
  if (cookie) headers.cookie = cookie;
  return new Request("http://127.0.0.1:3100" + url, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  });
}

const validReport = {
  pressId: "p_test-press-0001",
  action: "outbound",
  agentId: "agt_luis",
  kind: "timeout",
  startedAt: Date.now() - 30000,
  ms: 30000,
};

test("press-report route needs sign-in and is ignored when malformed", async () => {
  const saved = process.env.CC_OPERATOR_PASSWORD;
  process.env.CC_OPERATOR_PASSWORD = PASSWORD;
  const logs = captureLogs();
  try {
    await resetRuntimeForTests();
    resetPressReportLimitsForTests();
    const signed = await signedInUser({ username: "press.report.admin", role: "admin" });
    const cookie = signed.cookie;
    const anon = await pressReportPOST(req("/api/calls/press-report", { body: validReport }));
    assert.equal(anon.status, 401);
    const bad = await pressReportPOST(
      req("/api/calls/press-report", {
        cookie,
        body: { ...validReport, pressId: "no spaces allowed!" },
      }),
    );
    assert.equal(bad.status, 200);
    assert.deepEqual(await bad.json(), { ok: true, ignored: true });
    const missing = await pressReportPOST(
      req("/api/calls/press-report", { cookie, body: { ...validReport, action: "decline" } }),
    );
    assert.deepEqual(await missing.json(), { ok: true, ignored: true });
    assert.equal(logs.entries.some((e) => e.msg === "call_press_unanswered"), false);
    // valid report logs once and audits once with no phone numbers
    const ok = await pressReportPOST(req("/api/calls/press-report", { cookie, body: validReport }));
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    const line = await waitFor(() => logs.entries.find((e) => e.msg === "call_press_unanswered"));
    assert.equal(line.pressId, validReport.pressId);
    assert.equal(line.kind, "timeout");
    assert.equal(line.ms, 30000);
    assert.equal(JSON.stringify(line).includes("+1"), false);
    const rows = await waitFor(async () => {
      const found = (await listAudit()).filter((r) => r.action === "call.press_unanswered");
      return found.length ? found : null;
    });
    assert.equal(rows.length, 1);
    assert.match(rows[0].detail, /press=p_test-press-0001/);
  } finally {
    logs.restore();
    if (saved === undefined) delete process.env.CC_OPERATOR_PASSWORD;
    else process.env.CC_OPERATOR_PASSWORD = saved;
  }
});

test("press-report route allows at most 20 a minute per person", async () => {
  const saved = process.env.CC_OPERATOR_PASSWORD;
  process.env.CC_OPERATOR_PASSWORD = PASSWORD;
  const logs = captureLogs();
  try {
    await resetRuntimeForTests();
    resetPressReportLimitsForTests();
    const signed = await signedInUser({ username: "press.report.limit", role: "admin" });
    const cookie = signed.cookie;
    let accepted = 0;
    let last;
    for (let i = 0; i < 21; i++) {
      last = await pressReportPOST(
        req("/api/calls/press-report", {
          cookie,
          body: { ...validReport, pressId: `p_limit-${String(i).padStart(4, "0")}` },
        }),
      );
      if (last.status === 200) accepted += 1;
    }
    assert.equal(accepted, 20);
    assert.equal(last.status, 429);
    assert.equal((await last.json()).code, "PRESS_REPORT_THROTTLED");
    const lines = await waitFor(() => {
      const found = logs.entries.filter((e) => e.msg === "call_press_unanswered");
      return found.length === 20 ? found : null;
    });
    assert.equal(lines.length, 20);
    await sleep(50);
    assert.equal(logs.entries.filter((e) => e.msg === "call_press_unanswered").length, 20);
  } finally {
    logs.restore();
    if (saved === undefined) delete process.env.CC_OPERATOR_PASSWORD;
    else process.env.CC_OPERATOR_PASSWORD = saved;
  }
});

test("POST /api/calls logs call_press_received after sign-in and ignores bad press ids", async () => {
  const saved = process.env.CC_OPERATOR_PASSWORD;
  process.env.CC_OPERATOR_PASSWORD = PASSWORD;
  const logs = captureLogs();
  try {
    await resetRuntimeForTests();
    const signed = await signedInUser({
      username: "press.received.admin",
      role: "admin",
      staffId: "agt_missing",
    });
    const cookie = signed.cookie;
    const res = await callsPOST(
      req("/api/calls", {
        cookie,
        body: {
          action: "outbound",
          agentId: "agt_missing",
          destination: "+14155550182",
          pressId: "p_received-0001",
        },
      }),
    );
    assert.equal(res.status, 404);
    const line = await waitFor(() => logs.entries.find((e) => e.msg === "call_press_received"));
    assert.deepEqual(
      { action: line.action, agentId: line.agentId, pressId: line.pressId },
      { action: "outbound", agentId: "agt_missing", pressId: "p_received-0001" },
    );
    assert.equal(JSON.stringify(line).includes("4155550182"), false);
    const receivedAt = logs.entries.findIndex((e) => e.msg === "call_press_received");
    const refusedAt = logs.entries.findIndex((e) => e.msg === "call_press_refused");
    assert.ok(refusedAt === -1 || receivedAt < refusedAt);
    logs.entries.length = 0;
    await callsPOST(
      req("/api/calls", {
        cookie,
        body: { action: "outbound", agentId: "agt_missing", pressId: "bad id!" },
      }),
    );
    await sleep(30);
    assert.equal(logs.entries.some((e) => e.msg === "call_press_received"), false);
  } finally {
    logs.restore();
    if (saved === undefined) delete process.env.CC_OPERATOR_PASSWORD;
    else process.env.CC_OPERATOR_PASSWORD = saved;
  }
});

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

const statePayload = {
  snapshot: { agents: [], calls: [], queues: [], callbacks: [], settings: {} },
  mode: "demo",
};

test("page reports blocked, timeout, network error; retries once online; call works if reporting fails", async () => {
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
  const reports = [];
  let stateMode = "fail-read";
  let callMode = "ok";
  let reportMode = "ok";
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
    const href = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: href, method: init.method || "GET", body });
    if (href.endsWith("/api/state")) {
      if (stateMode === "ok-read") return { ok: true, status: 200, json: async () => statePayload };
      throw new TypeError("read unavailable");
    }
    if (href.endsWith("/api/calls/press-report")) {
      if (reportMode === "fail") throw new TypeError("Failed to fetch");
      reports.push(body);
      return { ok: true, status: 200, json: async () => ({ ok: true }) };
    }
    if (href.endsWith("/api/calls")) {
      if (callMode === "timeout") throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
      if (callMode === "network") throw new TypeError("Failed to fetch");
      return { ok: true, status: 200, json: async () => statePayload };
    }
    return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
  };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
  try {
    let desk = runtime.render(() => useDesk.useDesk());
    await flush();
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.disabled, true);

    // 1. blocked: desk not ready -> no call request, blocked report sent
    const blocked = await desk.post(
      "calls",
      { action: "outbound", agentId: "agt_luis", destination: "+14155550182" },
      "Calling",
    );
    assert.equal(blocked, false);
    assert.equal(calls.some((c) => c.url.endsWith("/api/calls")), false);
    await flush();
    assert.equal(reports.length, 1);
    assert.equal(reports[0].kind, "blocked");
    assert.equal(reports[0].action, "outbound");
    assert.equal(reports[0].agentId, "agt_luis");
    assert.match(reports[0].pressId, /^[A-Za-z0-9_-]{8,64}$/);
    assert.equal(JSON.stringify(reports[0]).includes("4155550182"), false);

    // 2. ready; timeout on Call -> report timeout with the same press id sent
    stateMode = "ok-read";
    await desk.refresh();
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.disabled, false);
    callMode = "timeout";
    const timedOut = await desk.post(
      "calls",
      { action: "outbound", agentId: "agt_luis", destination: "+14155550182" },
      "Calling",
    );
    assert.equal(timedOut, false);
    await flush();
    assert.equal(reports.length, 2);
    assert.equal(reports[1].kind, "timeout");
    const sentCall = calls.filter((c) => c.url.endsWith("/api/calls") && c.method === "POST").at(-1);
    assert.equal(sentCall.body.pressId, reports[1].pressId);
    assert.equal(JSON.stringify(reports[1]).includes("4155550182"), false);
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.pending, "");
    assert.ok(desk.error);

    // 3. network error on Answer -> no_answer report
    callMode = "network";
    const netErr = await desk.post(
      "calls",
      { action: "answer", agentId: "agt_luis", callId: "call_1" },
      "Answering",
    );
    assert.equal(netErr, false);
    await flush();
    assert.equal(reports.length, 3);
    assert.equal(reports[2].kind, "no_answer");
    assert.equal(reports[2].action, "answer");

    // 4. reporting fails -> kept in memory and retried on next successful /api/state read
    stateMode = "ok-read";
    await desk.refresh();
    desk = runtime.render(() => useDesk.useDesk());
    reportMode = "fail";
    callMode = "network";
    const offline = await desk.post(
      "calls",
      { action: "outbound", agentId: "agt_luis", destination: "+14155550182" },
      "Calling",
    );
    assert.equal(offline, false);
    await flush();
    assert.equal(reports.length, 3, "report did not arrive while offline");
    const retryPress = calls.filter((c) => c.url.endsWith("/api/calls") && c.method === "POST").at(-1).body.pressId;
    reportMode = "ok";
    await desk.refresh();
    await flush();
    assert.equal(reports.length, 4, "report retried after next successful state read");
    assert.equal(reports[3].pressId, retryPress);
    await desk.refresh();
    await flush();
    assert.equal(reports.length, 4, "report sent once, not repeated");

    // 5. a call still works when reporting fails, and queued reports cap at 10
    reportMode = "fail";
    callMode = "ok";
    const ok = await desk.post(
      "calls",
      { action: "outbound", agentId: "agt_luis", destination: "+14155550182" },
      "Calling",
    );
    assert.equal(ok, true);
    desk = runtime.render(() => useDesk.useDesk());
    assert.equal(desk.error, "");
    assert.ok(desk.state?.snapshot);
    // 12 unanswered presses while reporting is down, then one comes back
    callMode = "network";
    const pressIds = [];
    for (let i = 0; i < 12; i++) {
      await desk.post(
        "calls",
        { action: "outbound", agentId: "agt_luis", destination: "+14155550182" },
        "Calling",
      );
      pressIds.push(
        calls.filter((c) => c.url.endsWith("/api/calls") && c.method === "POST").at(-1).body.pressId,
      );
    }
    callMode = "ok";
    const okAgain = await desk.post(
      "calls",
      { action: "outbound", agentId: "agt_luis", destination: "+14155550182" },
      "Calling",
    );
    assert.equal(okAgain, true, "pending failed reports never block a call");
    await flush();
    assert.equal(reports.length, 4, "nothing sent while reporting is down");
    reportMode = "ok";
    await desk.refresh();
    await flush();
    assert.equal(reports.length, 14, "at most 10 queued reports are sent");
    const sentIds = reports.slice(4).map((r) => r.pressId);
    assert.deepEqual(sentIds, pressIds.slice(2), "oldest reports dropped, newest kept");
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

test("F4: press-report accepts gateway with numeric status and ignores bad status", async () => {
  const saved = process.env.CC_OPERATOR_PASSWORD;
  process.env.CC_OPERATOR_PASSWORD = PASSWORD;
  const logs = captureLogs();
  try {
    await resetRuntimeForTests();
    resetPressReportLimitsForTests();
    const signed = await signedInUser({ username: "press.report.gateway", role: "admin" });
    const cookie = signed.cookie;
    const gateway = { ...validReport, pressId: "p_gateway-0001", kind: "gateway", status: 502 };
    for (const bad of [
      { ...gateway, status: undefined },
      { ...gateway, status: "502" },
      { ...gateway, status: 99 },
      { ...gateway, status: 600 },
      { ...gateway, status: 502.5 },
    ]) {
      const res = await pressReportPOST(req("/api/calls/press-report", { cookie, body: bad }));
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { ok: true, ignored: true });
    }
    await sleep(30);
    assert.equal(logs.entries.some((e) => e.msg === "call_press_unanswered"), false);
    const ok = await pressReportPOST(req("/api/calls/press-report", { cookie, body: gateway }));
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true });
    const line = await waitFor(() => logs.entries.find((e) => e.msg === "call_press_unanswered"));
    assert.equal(line.kind, "gateway");
    assert.equal(line.status, 502);
    const rows = await waitFor(async () => {
      const found = (await listAudit()).filter((r) => r.action === "call.press_unanswered");
      return found.length ? found : null;
    });
    assert.match(rows[0].detail, /kind=gateway/);
    assert.match(rows[0].detail, /status=502/);
    // OK answer without our JSON also counts as gateway (status 200)
    const ok200 = await pressReportPOST(
      req("/api/calls/press-report", {
        cookie,
        body: { ...gateway, pressId: "p_gateway-0002", status: 200 },
      }),
    );
    assert.deepEqual(await ok200.json(), { ok: true });
    // non-gateway kinds stay accepted and drop the extra status field
    const plain = await pressReportPOST(
      req("/api/calls/press-report", {
        cookie,
        body: { ...validReport, pressId: "p_plain-0001", status: 502 },
      }),
    );
    assert.deepEqual(await plain.json(), { ok: true });
    const lines = await waitFor(() => {
      const found = logs.entries.filter((e) => e.msg === "call_press_unanswered");
      return found.length === 3 ? found : null;
    });
    assert.equal(lines[2].kind, "timeout");
    assert.equal(lines[2].status, undefined);
  } finally {
    logs.restore();
    if (saved === undefined) delete process.env.CC_OPERATOR_PASSWORD;
    else process.env.CC_OPERATOR_PASSWORD = saved;
  }
});

test("F4: page reports gateway answers with status, keeps own-site errors quiet, and keeps/drops report retries correctly", async () => {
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
  const reports = [];
  const reportAttempts = [];
  let callMode = "ok";
  let reportStatus = 200;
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
    const href = String(url);
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: href, method: init.method || "GET", body });
    if (href.endsWith("/api/state")) {
      return { ok: true, status: 200, json: async () => statePayload };
    }
    if (href.endsWith("/api/calls/press-report")) {
      reportAttempts.push(body);
      if (reportStatus === "throw") throw new TypeError("Failed to fetch");
      if (reportStatus === 503) {
        return { ok: false, status: 503, json: async () => ({ error: "unavailable" }) };
      }
      if (reportStatus === 429) {
        return { ok: false, status: 429, json: async () => ({ error: "slow down" }) };
      }
      if (reportStatus === 400) {
        return { ok: false, status: 400, json: async () => ({ error: "bad" }) };
      }
      reports.push(body);
      return { ok: true, status: reportStatus, json: async () => ({ ok: true }) };
    }
    if (href.endsWith("/api/calls")) {
      if (callMode === "gateway502html") {
        return {
          ok: false,
          status: 502,
          json: async () => {
            throw new SyntaxError("Unexpected token <");
          },
        };
      }
      if (callMode === "gateway502json") {
        return { ok: false, status: 502, json: async () => ({ message: "Bad Gateway" }) };
      }
      if (callMode === "own400") {
        return { ok: false, status: 400, json: async () => ({ error: "Bad request", code: "BAD_REQUEST" }) };
      }
      if (callMode === "okhtml") {
        return {
          ok: true,
          status: 200,
          json: async () => {
            throw new SyntaxError("Unexpected token <");
          },
        };
      }
      if (callMode === "okempty") {
        return { ok: true, status: 200, json: async () => ({}) };
      }
      return { ok: true, status: 200, json: async () => statePayload };
    }
    return { ok: false, status: 404, json: async () => ({ error: "not found" }) };
  };
  const flush = () => new Promise((resolve) => setTimeout(resolve, 5));
  let desk;
  const ready = async () => {
    await desk.refresh();
    desk = runtime.render(() => useDesk.useDesk());
  };
  const press = () =>
    desk.post("calls", { action: "outbound", agentId: "agt_luis", destination: "+14155550182" }, "Calling");
  const lastCallPressId = () =>
    calls.filter((c) => c.url.endsWith("/api/calls") && c.method === "POST").at(-1).body.pressId;
  try {
    desk = runtime.render(() => useDesk.useDesk());
    await flush();
    await ready();
    assert.equal(desk.disabled, false);

    // 1. Edge 502 HTML (not our JSON) -> gateway + 502
    callMode = "gateway502html";
    assert.equal(await press(), false);
    await flush();
    assert.equal(reports.length, 1);
    assert.equal(reports[0].kind, "gateway");
    assert.equal(reports[0].status, 502);
    assert.equal(reports[0].pressId, lastCallPressId());

    // 2. our own site error (JSON with error) -> not reported here
    await ready();
    callMode = "own400";
    assert.equal(await press(), false);
    await flush();
    assert.equal(reports.length, 1, "own-site JSON error is not reported as gateway");
    assert.ok(desk.error);

    // 3. Edge 502 JSON without our error shape -> gateway + 502
    await ready();
    callMode = "gateway502json";
    assert.equal(await press(), false);
    await flush();
    assert.equal(reports.length, 2);
    assert.equal(reports[1].kind, "gateway");
    assert.equal(reports[1].status, 502);

    // 4. OK answer without our JSON (HTML body) -> gateway + 200
    await ready();
    callMode = "okhtml";
    assert.equal(await press(), false);
    await flush();
    assert.equal(reports.length, 3);
    assert.equal(reports[2].kind, "gateway");
    assert.equal(reports[2].status, 200);

    // 5. OK JSON answer without our snapshot -> gateway + 200
    await ready();
    callMode = "okempty";
    assert.equal(await press(), false);
    await flush();
    assert.equal(reports.length, 4);
    assert.equal(reports[3].kind, "gateway");
    assert.equal(reports[3].status, 200);

    // 6. report endpoint 5xx -> report kept and retried on next state read
    await ready();
    reportStatus = 503;
    callMode = "gateway502html";
    assert.equal(await press(), false);
    await flush();
    assert.equal(reports.length, 4, "503 keeps the report");
    assert.ok(reportAttempts.length >= 5, "report was attempted and kept");
    reportStatus = 200;
    await ready();
    await flush();
    assert.equal(reports.length, 5, "kept report retried after next successful state read");
    assert.equal(reports[4].pressId, lastCallPressId());

    // 7. report endpoint 4xx -> report dropped, not retried
    await ready();
    reportStatus = 429;
    assert.equal(await press(), false);
    await flush();
    const attemptsAfter429 = reportAttempts.length;
    reportStatus = 200;
    await ready();
    await flush();
    assert.equal(reports.length, 5, "4xx report is dropped");
    assert.equal(reportAttempts.length, attemptsAfter429, "dropped report is not retried");

    await ready();
    reportStatus = 400;
    assert.equal(await press(), false);
    await flush();
    const attemptsAfter400 = reportAttempts.length;
    reportStatus = 200;
    await ready();
    await flush();
    assert.equal(reports.length, 5, "400 report is dropped");
    assert.equal(reportAttempts.length, attemptsAfter400);

    // 8. report endpoint network failure -> report kept and retried
    await ready();
    reportStatus = "throw";
    assert.equal(await press(), false);
    await flush();
    assert.equal(reports.length, 5, "network failure keeps the report");
    reportStatus = 200;
    await ready();
    await flush();
    assert.equal(reports.length, 6, "kept report retried online");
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
