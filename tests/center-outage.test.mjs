// Point 6 of connect-3: Center unreachable for 1, 5 or 30 seconds.
// A press is refused in plain words and never applied twice; a refresh keeps
// the last state and says Reconnecting; a Telnyx webhook gets 5xx so Telnyx
// sends it again, and the resend applies once.
import test, { after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;

const { POST: callsPOST } = await import("../app/api/calls/route.js");
const { GET: stateGET } = await import("../app/api/state/route.js");
const { POST: voiceWebhookPOST } = await import(
  "../app/api/telnyx/voice/webhook/route.js"
);
const { closeApp, ensureApp } = await import("../lib/center/app.mjs");
const { listenLocalCenter } = await import("../lib/center/edge/local.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { createUserSessionToken } = await import("../lib/operator-gate.mjs");
const { REQUEST_NOT_SENT_MESSAGE } = await import("../lib/refusal-messages.mjs");

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const swc = require("next/dist/build/swc");
const REAL_FETCH = globalThis.fetch.bind(globalThis);

const BASE = "http://127.0.0.1:3100";
const CENTER_SECRET = "outage-center-secret";
const SESSION_SECRET = "outage-session-secret";
const NOW = Date.now();
const ISO = (ms) => new Date(ms).toISOString();
const OUTAGES = [1, 5, 30];

const ENV_KEYS = [
  "CC_PERSON_LOGIN",
  "CC_SESSION_SECRET",
  "CC_OPERATOR_PASSWORD",
  "CENTER_URL",
  "CENTER_SECRET",
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
];
const savedEnv = {};
for (const key of ENV_KEYS) savedEnv[key] = process.env[key];

after(async () => {
  await closeApp().catch(() => {});
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
});

beforeEach(async () => {
  await closeApp().catch(() => {});
  process.env.CC_PERSON_LOGIN = "1";
  process.env.CC_SESSION_SECRET = SESSION_SECRET;
  delete process.env.CC_OPERATOR_PASSWORD;
  delete process.env.CENTER_URL;
  delete process.env.CENTER_SECRET;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
});

function outageRecords() {
  const records = seedCallRecords({
    settings: { softphone: false, autoRing: false, mode: "demo" },
  });
  records["person:person_outage"] = {
    id: "person_outage",
    username: "outage.admin",
    display_name: "Outage Admin",
    role: "admin",
    staff_id: "agt_maya",
    active: true,
    password_hash: "hash",
    password_salt: "salt",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: ISO(NOW - 1000),
    updated_at: ISO(NOW - 1000),
  };
  records["session:sess_outage"] = {
    id: "sess_outage",
    user_id: "person_outage",
    created_at: ISO(NOW - 1000),
    expires_at: ISO(NOW + 12 * 60 * 60 * 1000),
    idle_at: ISO(NOW - 1000),
    revoked_at: null,
  };
  records["agent:agt_maya"] = {
    ...(records["agent:agt_maya"] ?? { id: "agt_maya" }),
    status: "Available",
    endpoint_type: "pstn",
    endpoint_value: "+14155550199",
  };
  records["call:call_outage"] = {
    id: "call_outage",
    state: "queued",
    direction: "inbound",
    queue_id: "q_intake",
    caller_label: "Outage Caller",
    caller_number: "+14155550181",
    created_at: ISO(NOW - 1000),
    queue_entered_at: ISO(NOW - 1000),
    offered_agent_id: "agt_maya",
    skill: "intake",
    disposition: null,
  };
  return records;
}

function sessionCookie() {
  const token = createUserSessionToken(
    { sessionId: "sess_outage", expiresAtMs: NOW + 12 * 60 * 60 * 1000 },
    process.env,
  );
  return `cc_access_session=${encodeURIComponent(token)}`;
}

async function callStateOf(world, callId) {
  const { records } = await world.local.core.changes(0);
  return records[`call:${callId}`]?.state ?? null;
}

function answerRequest(cookie) {
  return new Request(`${BASE}/api/calls`, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
      ...(cookie ? { cookie } : {}),
    },
    body: JSON.stringify({
      action: "answer",
      callId: "call_outage",
      agentId: "agt_maya",
    }),
  });
}

function webhookRequest(event) {
  return new Request(`${BASE}/api/telnyx/voice/webhook`, {
    method: "POST",
    headers: {
      host: "127.0.0.1:3100",
      "content-type": "application/json",
    },
    body: JSON.stringify(event),
  });
}

async function openRemoteCenter() {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-outage-"));
  const local = await listenLocalCenter({
    file: path.join(dir, "center.json"),
    secret: CENTER_SECRET,
  });
  await local.core.submit({
    type: "app.bootstrap",
    internal: true,
    records: outageRecords(),
  });
  // Count state saves: a transaction that writes Center state records. The
  // local stand-in's sender books its own outbox command progress (r:cmd:*,
  // r:meta) in separate turns after the webhook turn answers; those are not a
  // second application of the webhook.
  let saves = 0;
  const realTransaction = local.centerStorage.transaction.bind(local.centerStorage);
  local.centerStorage.transaction = (fn) => {
    const keys = [];
    return realTransaction(async (txn) => {
      const put = txn.put.bind(txn);
      const del = txn.delete.bind(txn);
      txn.put = async (key, value) => {
        keys.push(String(key));
        return put(key, value);
      };
      txn.delete = async (key) => {
        keys.push(String(key));
        return del(key);
      };
      return fn(txn);
    }).then((result) => {
      const stateSave = keys.some(
        (key) => !key.startsWith("r:cmd:") && key !== "r:meta" && key !== "__center_version",
      );
      if (stateSave) saves += 1;
      return result;
    });
  };
  process.env.CENTER_URL = local.url;
  process.env.CENTER_SECRET = CENTER_SECRET;
  return {
    local,
    dir,
    get saves() {
      return saves;
    },
    resetSaves() {
      saves = 0;
    },
    async cleanup() {
      delete process.env.CENTER_URL;
      delete process.env.CENTER_SECRET;
      await closeApp().catch(() => {});
      await local.stop().catch(() => {});
      await rm(dir, { recursive: true, force: true }).catch(() => {});
    },
  };
}

// A controllable fetch in front of the real Center: while the fake clock is
// inside the outage window every request fails like a stopped Center, and
// every request attempt is recorded so retries can be inspected.
function outageGate() {
  const state = {
    now: 0,
    offlineUntil: -Infinity,
    attempts: [],
  };
  const fetchImpl = async (url, init = {}) => {
    let body = null;
    if (typeof init.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = null;
      }
    }
    state.attempts.push({
      at: state.now,
      url: String(url),
      method: init.method || "GET",
      body,
      eventId: body?.event?.id ?? null,
    });
    if (state.now < state.offlineUntil) {
      throw new TypeError("fetch failed");
    }
    return REAL_FETCH(url, init);
  };
  return { state, fetchImpl };
}

// --- useDesk hook harness (same pattern as call-press-page.test.mjs) --------

function compile(relPath) {
  const file = path.join(ROOT, relPath);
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

async function renderUntil(runtime, useDesk, predicate, label) {
  const deadline = Date.now() + 3000;
  for (;;) {
    const desk = runtime.render(() => useDesk.useDesk());
    if (predicate(desk)) return desk;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// --- tests ------------------------------------------------------------------

test("Center unreachable for 1, 5 or 30 seconds: a press is refused in plain words, saves nothing, then applies once after recovery", async () => {
  for (const seconds of OUTAGES) {
    const world = await openRemoteCenter();
    const gate = outageGate();
    const previousFetch = globalThis.fetch;
    try {
      globalThis.fetch = gate.fetchImpl;
      await closeApp();
      const app = await ensureApp({ fetchImpl: gate.fetchImpl });
      // The site has loaded once before the outage, so its records copy and
      // switch check are already fresh when the press arrives.
      await app.ask("state", { viewer: { role: "admin" }, light: true });
      const cookie = sessionCookie();
      const start = gate.state.now;
      gate.state.offlineUntil = start + seconds * 1000;

      const failed = await callsPOST(answerRequest(cookie));
      const failedBody = await failed.json();
      assert.equal(failed.status, 503, `${seconds}s outage press status`);
      assert.equal(failedBody.error, REQUEST_NOT_SENT_MESSAGE);
      assert.equal(failedBody.code, "CENTER_UNAVAILABLE");
      const outagePresses = gate.state.attempts.filter((a) =>
        a.url.endsWith("/press"),
      );
      assert.equal(outagePresses.length, 2, "the remote client retries once");
      assert.equal(
        outagePresses[0].eventId,
        outagePresses[1].eventId,
        "the retry keeps one event id",
      );
      assert.equal(world.saves, 0, "unreachable press saves nothing");
      const v0 = (await world.local.core.changes(0)).version;
      assert.equal(
        await callStateOf(world, "call_outage"),
        "queued",
      );

      // Still unreachable one millisecond before the outage ends.
      gate.state.now = gate.state.offlineUntil - 1;
      gate.state.attempts.length = 0;
      const still = await callsPOST(answerRequest(cookie));
      assert.equal(still.status, 503, `${seconds}s: still refused at the edge`);
      assert.equal((await still.json()).error, REQUEST_NOT_SENT_MESSAGE);
      assert.equal(world.saves, 0);
      assert.equal((await world.local.core.changes(0)).version, v0);

      // Center reachable again: one press, one save, one version step.
      gate.state.now = gate.state.offlineUntil + 1;
      gate.state.attempts.length = 0;
      world.resetSaves();
      const ok = await callsPOST(answerRequest(cookie));
      assert.equal(ok.status, 200, `${seconds}s recovery press status`);
      const okBody = await ok.json();
      assert.ok(okBody.snapshot, "recovered press carries the state");
      assert.equal(
        gate.state.attempts.filter((a) => a.url.endsWith("/press")).length,
        1,
        "one successful trip after recovery",
      );
      assert.equal(world.saves, 1, "one save after recovery");
      assert.ok(
        (await world.local.core.changes(0)).version >= v0 + 1,
        "one version step after recovery",
      );
      assert.equal(
        await callStateOf(world, "call_outage"),
        "agent_ringing",
      );
    } finally {
      globalThis.fetch = previousFetch;
      await world.cleanup();
    }
  }
});

test("a press whose answer is lost retries with the same event id and Center saves it once", async () => {
  const world = await openRemoteCenter();
  const previousFetch = globalThis.fetch;
  let dropFirstAnswer = true;
  const attempts = [];
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    let body = null;
    if (typeof init.body === "string" && init.body) {
      try {
        body = JSON.parse(init.body);
      } catch {
        body = null;
      }
    }
    attempts.push({ url: u, eventId: body?.event?.id ?? null });
    if (u.endsWith("/press") && dropFirstAnswer) {
      dropFirstAnswer = false;
      const applied = await REAL_FETCH(url, init);
      await applied.text();
      throw Object.assign(new Error("Center answer timed out"), {
        name: "TimeoutError",
      });
    }
    return REAL_FETCH(url, init);
  };
  try {
    globalThis.fetch = fetchImpl;
    await closeApp();
    await ensureApp({ fetchImpl });
    const cookie = sessionCookie();
    const v0 = (await world.local.core.changes(0)).version;
    const response = await callsPOST(answerRequest(cookie));
    assert.equal(response.status, 200, await response.clone().text());
    const presses = attempts.filter((a) => a.url.endsWith("/press"));
    assert.equal(presses.length, 2, "the remote client retries once");
    assert.equal(presses[0].eventId, presses[1].eventId, "same event id on retry");
    assert.ok(presses[0].eventId, "the press event carries an id");
    assert.equal(world.saves, 1, "Center saved the press once");
    // The sender later books its own outbox progress turns, which move the
    // overall version without applying the press again. The press turn's own
    // version is recorded on its dedupe row.
    assert.equal(
      world.local.core.read()[`dedupe:${presses[0].eventId}`]?.version,
      v0 + 1,
      "the press applied as one version step",
    );
    assert.equal(
      await callStateOf(world, "call_outage"),
      "agent_ringing",
      "the duplicate retry did not apply a second time",
    );
  } finally {
    globalThis.fetch = previousFetch;
    await world.cleanup();
  }
});

test("page during Center outage for 1, 5 or 30 seconds keeps last state, says Reconnecting, fails press in plain words, then catches up", async () => {
  const workspace = await readFile(
    path.join(ROOT, "components/workspace/Workspace.jsx"),
    "utf8",
  );
  assert.match(
    workspace,
    /\{stale && !pending && \([\s\S]{0,120}Reconnecting/,
    "the stale notice says Reconnecting",
  );

  for (const seconds of OUTAGES) {
    const world = await openRemoteCenter();
    const gate = outageGate();
    const previousFetch = globalThis.fetch;
    const previousWindow = globalThis.window;
    const previousEventSource = globalThis.EventSource;
    const runtime = createRuntime();
    const ticker = {
      setInterval: () => 1,
      clearInterval: () => {},
      setTimeout: () => 1,
      clearTimeout: () => {},
    };
    try {
      globalThis.fetch = gate.fetchImpl;
      await closeApp();
      await ensureApp({ fetchImpl: gate.fetchImpl });
      const cookie = sessionCookie();
      const siteCalls = [];

      const siteFetch = async (url, init = {}) => {
        const pathname = String(url);
        if (pathname === "/api/state") {
          const headers = {
            host: "127.0.0.1:3100",
            ...(init.headers ?? {}),
            cookie,
          };
          const response = await stateGET(
            new Request(`${BASE}/api/state`, { method: "GET", headers }),
          );
          const data = await response.clone().json().catch(() => null);
          siteCalls.push({
            path: pathname,
            method: "GET",
            status: response.status,
            data,
            since: headers["X-CC-Since"] ?? headers["x-cc-since"] ?? null,
          });
          return response;
        }
        if (pathname === "/api/calls") {
          const headers = {
            host: "127.0.0.1:3100",
            "content-type": "application/json",
            cookie,
          };
          const response = await callsPOST(
            new Request(`${BASE}/api/calls`, {
              method: "POST",
              headers,
              body: init.body,
            }),
          );
          const data = await response.clone().json().catch(() => null);
          siteCalls.push({
            path: pathname,
            method: "POST",
            status: response.status,
            data,
          });
          return response;
        }
        const response = Response.json({ error: "not found" }, { status: 404 });
        siteCalls.push({ path: pathname, method: init.method || "GET", status: 404 });
        return response;
      };

      globalThis.fetch = siteFetch;
      globalThis.window = { addEventListener() {}, removeEventListener() {} };
      globalThis.EventSource = class {
        constructor() {
          this.onopen = null;
          this.onmessage = null;
          this.onerror = null;
        }
        close() {}
      };
      const useDesk = evaluate("components/workspace/useDesk.js", {
        react: runtime.React,
        "../../lib/ui-state.mjs": require(path.join(ROOT, "lib/ui-state.mjs")),
        "../../lib/staff-phone.mjs": require(path.join(ROOT, "lib/staff-phone.mjs")),
        "../../lib/refusal-messages.mjs": require(
          path.join(ROOT, "lib/refusal-messages.mjs"),
        ),
        "../../lib/page-version.mjs": require(path.join(ROOT, "lib/page-version.mjs")),
        "../../lib/access-gate.mjs": require(path.join(ROOT, "lib/access-gate.mjs")),
        "../../lib/access.mjs": require(path.join(ROOT, "lib/access.mjs")),
        "../../lib/softphone-client/v4.mjs": { sharedTicker: () => ticker },
      });

      let desk = await renderUntil(
        runtime,
        useDesk,
        (value) => Boolean(value.state),
        "first workspace load",
      );
      assert.equal(desk.stale, false);
      const first = desk.state;
      const v0 = first.version;
      assert.equal(
        first.snapshot.calls.find((call) => call.id === "call_outage").state,
        "queued",
      );
      assert.equal(
        first.snapshot.agents.find((agent) => agent.id === "agt_maya").status,
        "Available",
      );

      const start = gate.state.now;
      gate.state.offlineUntil = start + seconds * 1000;

      // Refresh while Center is unreachable: last state kept, stale set.
      await desk.refresh();
      desk = runtime.render(() => useDesk.useDesk());
      assert.equal(desk.stale, true, `${seconds}s: stale after failed refresh`);
      assert.equal(desk.error, "");
      assert.equal(desk.state, first, "the page keeps the exact last state");
      assert.equal(desk.state.version, v0);
      assert.equal(
        desk.state.snapshot.calls.find((call) => call.id === "call_outage").state,
        "queued",
      );
      const failedRead = [...siteCalls]
        .reverse()
        .find((entry) => entry.path === "/api/state");
      assert.equal(failedRead.status, 503);
      assert.equal(failedRead.data.code, "CENTER_UNAVAILABLE");

      // Press Answer while Center is unreachable: plain words, no state loss,
      // nothing saved, and the retry keeps one event id.
      const sent = await desk.post(
        "calls",
        { action: "answer", callId: "call_outage", agentId: "agt_maya" },
        "Answering",
      );
      desk = runtime.render(() => useDesk.useDesk());
      assert.equal(sent, false, `${seconds}s: unreachable press returns false`);
      assert.equal(desk.error, REQUEST_NOT_SENT_MESSAGE);
      assert.equal(desk.stale, true);
      assert.equal(desk.state, first, "failed press keeps the last state");
      const failedPress = [...siteCalls]
        .reverse()
        .find((entry) => entry.path === "/api/calls");
      assert.equal(failedPress.status, 503);
      assert.equal(failedPress.data.error, REQUEST_NOT_SENT_MESSAGE);
      const pressAttempts = gate.state.attempts.filter((a) =>
        a.url.endsWith("/press"),
      );
      assert.equal(pressAttempts.length, 2);
      assert.equal(pressAttempts[0].eventId, pressAttempts[1].eventId);
      assert.equal(world.saves, 0, "the unreachable press saved nothing");
      assert.equal(
        await callStateOf(world, "call_outage"),
        "queued",
      );

      // Still unreachable just before the outage ends.
      gate.state.now = gate.state.offlineUntil - 1;
      await desk.refresh();
      desk = runtime.render(() => useDesk.useDesk());
      assert.equal(desk.stale, true);
      assert.equal(desk.state, first);

      // Center reachable again: one refresh catches up and clears Reconnecting.
      gate.state.now = gate.state.offlineUntil + 1;
      const readsBefore = siteCalls.length;
      await desk.refresh();
      desk = runtime.render(() => useDesk.useDesk());
      assert.equal(desk.stale, false, `${seconds}s: stale clears on recovery`);
      assert.equal(desk.state.version, v0);
      assert.equal(
        desk.state.snapshot.calls.find((call) => call.id === "call_outage").state,
        "queued",
      );
      const recoveredRead = siteCalls
        .slice(readsBefore)
        .find((entry) => entry.path === "/api/state");
      assert.equal(recoveredRead.status, 200);
      assert.equal(recoveredRead.data.unchanged, true);
      assert.equal(recoveredRead.data.message, `nothing since version ${v0}`);
      assert.equal(
        recoveredRead.since,
        String(v0),
        "the refresh asks since the version it already has",
      );

      // Pressing again after recovery applies once and clears the error line.
      world.resetSaves();
      const retried = await desk.post(
        "calls",
        { action: "answer", callId: "call_outage", agentId: "agt_maya" },
        "Answering",
      );
      desk = runtime.render(() => useDesk.useDesk());
      assert.equal(retried, true, `${seconds}s: retry after recovery succeeds`);
      assert.equal(desk.error, "");
      assert.equal(desk.stale, false);
      assert.equal(desk.state.version, v0 + 1);
      assert.equal(
        desk.state.snapshot.calls.find((call) => call.id === "call_outage").state,
        "agent_ringing",
      );
      assert.equal(world.saves, 1, "one save for the recovered press");
      assert.equal(
        await callStateOf(world, "call_outage"),
        "agent_ringing",
      );
    } finally {
      runtime.unmount();
      if (previousFetch === undefined) delete globalThis.fetch;
      else globalThis.fetch = previousFetch;
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
      if (previousEventSource === undefined) delete globalThis.EventSource;
      else globalThis.EventSource = previousEventSource;
      await world.cleanup();
    }
  }
});

test("Telnyx voice webhook during a 1, 5 or 30 second Center outage gets 5xx and the resend after recovery applies once", async () => {
  for (const seconds of OUTAGES) {
    const world = await openRemoteCenter();
    const gate = outageGate();
    const previousFetch = globalThis.fetch;
    try {
      globalThis.fetch = gate.fetchImpl;
      await closeApp();
      await ensureApp({ fetchImpl: gate.fetchImpl });
      const eventId = `evt-outage-${seconds}`;
      const controlId = `cc-outage-${seconds}`;
      const event = {
        data: {
          id: eventId,
          event_type: "call.initiated",
          payload: {
            call_control_id: controlId,
            direction: "incoming",
            from: "+14155550181",
            to: "+12028675300",
          },
        },
      };
      const v0 = (await world.local.core.changes(0)).version;
      gate.state.offlineUntil = gate.state.now + seconds * 1000;

      const failed = await voiceWebhookPOST(webhookRequest(event));
      assert.equal(failed.status, 500, `${seconds}s webhook outage status`);
      assert.equal((await failed.json()).error, "webhook_processing_failed");
      const attempts = gate.state.attempts.filter((a) =>
        a.url.endsWith("/submit"),
      );
      assert.equal(attempts.length, 2, "the remote client retries once");
      assert.equal(attempts[0].eventId, eventId);
      assert.equal(attempts[1].eventId, eventId);
      assert.equal(world.saves, 0, "failed webhook saved nothing");
      assert.equal((await world.local.core.changes(0)).version, v0);
      assert.equal(
        JSON.stringify(world.local.core.read()).includes(controlId),
        false,
        "failed webhook left no call record",
      );

      // Center reachable again: Telnyx resends the same event id, applied once.
      gate.state.now = gate.state.offlineUntil + 1;
      const resend = await voiceWebhookPOST(webhookRequest(event));
      assert.equal(resend.status, 200, `${seconds}s resend status`);
      const resendBody = await resend.json();
      assert.equal(resendBody.received, true);
      assert.equal(resendBody.duplicate, false);
      assert.equal(world.saves, 1, "the resend saved once");
      const records = world.local.core.read();
      assert.equal(
        records[`dedupe:${eventId}`]?.version,
        v0 + 1,
        "the webhook applied as one version step",
      );
      const legs = Object.entries(records).filter(
        ([key, value]) =>
          key.startsWith("leg:") && JSON.stringify(value).includes(controlId),
      );
      assert.equal(legs.length, 1, "one leg record");
      const calls = Object.entries(records).filter(
        ([key, value]) =>
          key.startsWith("call:") && key === `call:${legs[0][1].work_item_id}`,
      );
      assert.equal(calls.length, 1, "one call record");
      assert.ok(records[`dedupe:${eventId}`], "dedupe record remembers the event");

      // The resend creates commands; let the Sender finish booking their
      // begin-send and result turns before taking the version to compare.
      await world.local.senderIdle();
      const vBeforeThird = (await world.local.core.changes(0)).version;
      const third = await voiceWebhookPOST(webhookRequest(event));
      assert.equal(third.status, 200);
      assert.equal((await third.json()).duplicate, true);
      await world.local.senderIdle();
      assert.equal((await world.local.core.changes(0)).version, vBeforeThird);
      assert.equal(world.saves, 1, "a duplicate delivery saves nothing");
    } finally {
      globalThis.fetch = previousFetch;
      await world.cleanup();
    }
  }
});

test("a webhook whose first try applied but got no reply returns 5xx; Telnyx's resend is a duplicate and applies nothing twice", async () => {
  const world = await openRemoteCenter();
  const previousFetch = globalThis.fetch;
  let submitAttempts = 0;
  let healthy = false;
  const fetchImpl = async (url, init = {}) => {
    const u = String(url);
    if (u.endsWith("/submit")) {
      submitAttempts += 1;
      if (!healthy && submitAttempts === 1) {
        const applied = await REAL_FETCH(url, init);
        await applied.text();
        throw Object.assign(new Error("Center reply timed out"), {
          name: "TimeoutError",
        });
      }
      if (!healthy) throw new TypeError("fetch failed");
    }
    return REAL_FETCH(url, init);
  };
  try {
    globalThis.fetch = fetchImpl;
    await closeApp();
    await ensureApp({ fetchImpl });
    const eventId = "evt-outage-lost-reply";
    const controlId = "cc-outage-lost-reply";
    const event = {
      data: {
        id: eventId,
        event_type: "call.initiated",
        payload: {
          call_control_id: controlId,
          direction: "incoming",
          from: "+14155550182",
          to: "+12028675300",
        },
      },
    };
    const v0 = (await world.local.core.changes(0)).version;
    const failed = await voiceWebhookPOST(webhookRequest(event));
    assert.equal(failed.status, 500);
    assert.equal(submitAttempts, 2, "remote retries once with the same event id");
    assert.equal(world.saves, 1, "Center applied the first try once");
    const firstRecords = world.local.core.read();
    assert.equal(
      firstRecords[`dedupe:${eventId}`]?.version,
      v0 + 1,
      "the webhook applied as one version step",
    );
    assert.equal(JSON.stringify(firstRecords).includes(controlId), true);
    // The webhook's commands wake the sender; let it finish its own outbox
    // progress turns before comparing the version across the duplicate resend.
    await world.local.senderIdle();
    const vBeforeResend = (await world.local.core.changes(0)).version;

    healthy = true;
    const resend = await voiceWebhookPOST(webhookRequest(event));
    assert.equal(resend.status, 200);
    const body = await resend.json();
    assert.equal(body.received, true);
    assert.equal(body.duplicate, true);
    assert.equal(submitAttempts, 3);
    assert.equal(world.saves, 1, "the resend did not apply the event again");
    await world.local.senderIdle();
    assert.equal((await world.local.core.changes(0)).version, vBeforeResend);
    const records = world.local.core.read();
    const legs = Object.entries(records).filter(
      ([key, value]) =>
        key.startsWith("leg:") && JSON.stringify(value).includes(controlId),
    );
    assert.equal(legs.length, 1, "one leg record");
    const calls = Object.entries(records).filter(
      ([key]) => key === `call:${legs[0][1].work_item_id}`,
    );
    assert.equal(calls.length, 1, "one call record");
  } finally {
    globalThis.fetch = previousFetch;
    await world.cleanup();
  }
});
