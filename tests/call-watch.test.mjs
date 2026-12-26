import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans } from "../lib/center/calls.mjs";
import { callDeadlines, nextDeadline, tick } from "../lib/center/tick.mjs";
import {
  WATCH_INTERVAL_MS,
  WATCH_RETRY_BASE_MS,
  WATCH_RETRY_MAX_MS,
  WATCH_DEFER_MS,
  checkLegWatch,
  classifyCallStatus,
  classifyWatchError,
  legAskCacheSize,
  liveWatchLegs,
  resetLegAskCache,
  watchRetryDelayMs,
  watchTargets,
} from "../lib/center/watch.mjs";
import {
  classifyCallStatus as errorsClassifyCallStatus,
  classifyWatchError as errorsClassifyWatchError,
} from "../lib/telnyx-errors.mjs";
import { createTelnyxClient } from "../lib/telnyx-client.mjs";
import { reconcileWithTelnyx } from "../lib/reconcile.mjs";
import { createCenterCore } from "../lib/center/edge/core.mjs";
import { needsWrap, liveCall } from "../lib/ui-state.mjs";
import { AGENTS, QUEUES } from "../lib/seed-data.mjs";

const NOW = Date.parse("2026-12-25T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const LIVE_SETTINGS = {
  autoRing: false,
  softphone: true,
  mode: "live",
  connectionId: "conn1",
  fromNumber: "+12028675300",
};

function bridgedRecords(overrides = {}) {
  const settings = overrides.settings ?? LIVE_SETTINGS;
  return {
    settings,
    "agent:agt_maya": {
      ...AGENTS.find((agent) => agent.id === "agt_maya"),
      status: "Busy",
      signed_in: true,
      browser_present: true,
    },
    "queue:q_intake": { ...QUEUES[0] },
    "call:c1": {
      id: "c1",
      state: "bridged",
      direction: "inbound",
      queue_id: "q_intake",
      line_id: "q_intake",
      agent_id: "agt_maya",
      caller_label: "Jordan Alvarez",
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      staff_audio: "browser",
      connected_at: iso(NOW - 30_000),
      created_at: iso(NOW - 60_000),
      updated_at: iso(NOW - 30_000),
      waiting_since: iso(NOW - 60_000),
      queue_entered_at: iso(NOW - 60_000),
      parts: [],
      transfer: null,
      held: false,
    },
    "leg:l1": {
      id: "l1",
      work_item_id: "c1",
      leg_role: "customer",
      call_control_id: "cc-caller",
      state: "active",
      created_at: iso(NOW - 60_000),
      updated_at: iso(NOW - 30_000),
    },
    "leg:l2": {
      id: "l2",
      work_item_id: "c1",
      leg_role: "agent",
      endpoint_type: "browser",
      state: "active",
      created_at: iso(NOW - 60_000),
      updated_at: iso(NOW - 30_000),
    },
    ...overrides.records,
  };
}

function watchClient(handler) {
  const calls = [];
  return {
    calls,
    async request(method, path, body, options) {
      calls.push({ method, path, body, timeoutMs: options?.timeoutMs });
      return handler(path, { method, options });
    },
  };
}

async function openWatchCenter(records = bridgedRecords(), now = NOW) {
  let clockNow = now;
  const store = new MemoryStore({ records });
  const center = await openCenter({
    store,
    plans: callPlans(),
    clock: () => clockNow,
  });
  return {
    center,
    store,
    setNow(value) {
      clockNow = value;
      return value;
    },
  };
}

function commandsOf(center) {
  return Object.values(center.read()).filter(
    (row) => row && typeof row === "object" && typeof row.id === "string" && row.id.startsWith("cmd_"),
  );
}

test("watch deadlines: live calls with control ids get a per-leg call_watch deadline", () => {
  const records = bridgedRecords();
  const dueAt = Date.parse(records["call:c1"].connected_at) + WATCH_INTERVAL_MS;
  const deadlines = callDeadlines(records, NOW);
  assert.deepEqual(
    deadlines
      .filter((deadline) => deadline.kind === "call_watch")
      .map((deadline) => [deadline.legId, deadline.callControlId, deadline.at]),
    [["l1", "cc-caller", dueAt]],
  );
  assert.equal(nextDeadline(records, NOW).kind, "call_watch");
  assert.equal(nextDeadline(records, NOW).at, dueAt);

  // Stored watch state pins the next check time and retries.
  const withWatch = {
    ...records,
    "watch:l1": {
      legId: "l1",
      callId: "c1",
      callControlId: "cc-caller",
      nextCheckAt: NOW + 5_000,
      attempts: 1,
      lastOutcome: "error",
      lastCheckedAt: NOW - 10_000,
    },
  };
  const stored = callDeadlines(withWatch, NOW).find((deadline) => deadline.kind === "call_watch");
  assert.equal(stored.at, NOW + 5_000);
  assert.equal(
    watchTargets(withWatch, NOW).find((target) => target.legId === "l1").at,
    NOW + 5_000,
  );

  // Demo mode, no connection, ended legs and terminal calls are not watched.
  assert.deepEqual(
    callDeadlines(bridgedRecords({ settings: { ...LIVE_SETTINGS, mode: "demo" } }), NOW).filter(
      (deadline) => deadline.kind === "call_watch",
    ),
    [],
  );
  assert.deepEqual(
    callDeadlines(bridgedRecords({ settings: { ...LIVE_SETTINGS, connectionId: "" } }), NOW).filter(
      (deadline) => deadline.kind === "call_watch",
    ),
    [],
  );
  const endedLeg = bridgedRecords();
  endedLeg["leg:l1"].state = "ended";
  assert.deepEqual(watchTargets(endedLeg, NOW), []);
  const endedCall = bridgedRecords();
  endedCall["call:c1"].state = "ended";
  assert.deepEqual(watchTargets(endedCall, NOW), []);

  // Possibly-open legs belong to hangup recheck, never live watch.
  const possiblyOpenLeg = bridgedRecords();
  possiblyOpenLeg["leg:l1"].possibly_open = true;
  assert.deepEqual(watchTargets(possiblyOpenLeg, NOW), []);
  assert.deepEqual(liveWatchLegs(possiblyOpenLeg), []);
  const possiblyOpenCall = bridgedRecords();
  possiblyOpenCall["call:c1"].state = "ended";
  possiblyOpenCall["call:c1"].hangup_possibly_open = true;
  assert.deepEqual(liveWatchLegs(possiblyOpenCall), []);
  assert.deepEqual(watchTargets(possiblyOpenCall, NOW), []);
});

test("call status and error classification follows the Retrieve Call Status API", () => {
  assert.equal(classifyCallStatus, errorsClassifyCallStatus);
  assert.equal(classifyWatchError, errorsClassifyWatchError);
  assert.equal(classifyCallStatus({ data: { is_alive: true } }), "alive");
  assert.equal(classifyCallStatus({ data: { is_alive: false } }), "ended");
  // Dial is asynchronous and reports is_alive:false while the call is still live.
  assert.equal(classifyCallStatus({ data: { is_alive: false, state: "parked" } }), "alive");
  assert.equal(classifyCallStatus({ data: { state: "active" } }), "alive");
  assert.equal(classifyCallStatus({ data: { state: "hangup" } }), "ended");
  assert.equal(
    classifyCallStatus({ data: { is_alive: false, state: "hangup_completed" } }),
    "ended",
  );
  assert.equal(
    classifyCallStatus({ data: { is_alive: true, state: "ended" } }),
    "ended",
  );
  assert.equal(classifyCallStatus({ data: [] }), "unknown");
  assert.equal(classifyCallStatus({ data: null }), "unknown");
  assert.equal(classifyCallStatus({ data: {} }), "unknown");
  assert.equal(classifyCallStatus(null), "unknown");

  assert.equal(classifyWatchError({ status: 404 }), "ended");
  assert.equal(classifyWatchError({ code: "90018", status: 422 }), "ended");
  assert.equal(classifyWatchError({ status: 400, details: "Call has already ended" }), "ended");
  assert.equal(classifyWatchError({ status: 504, code: "TELNYX_TIMEOUT" }), "error");
  assert.equal(classifyWatchError({ status: 500 }), "error");
});

test("watch leg question: checkLegWatch asks Telnyx at most once a minute per leg", async () => {
  resetLegAskCache();
  const client = watchClient(() => ({
    data: { call_control_id: "cc-minute", state: "active", is_alive: true },
  }));
  const target = { legId: "l1", callId: "c1", callControlId: "cc-minute" };
  const first = await checkLegWatch(client, target, { now: NOW });
  assert.equal(first.outcome, "alive");
  assert.equal(first.callState, "active");
  assert.equal(first.cached, undefined);
  assert.equal(client.calls.length, 1);

  const cached = await checkLegWatch(client, target, { now: NOW + 59_999 });
  assert.equal(cached.outcome, "alive");
  assert.equal(cached.callState, "active");
  assert.equal(cached.cached, true);
  assert.equal(client.calls.length, 1, "no second Telnyx question inside one minute");

  const later = await checkLegWatch(client, target, { now: NOW + 60_000 });
  assert.equal(later.outcome, "alive");
  assert.equal(later.cached, undefined);
  assert.equal(client.calls.length, 2, "asks again after a minute");
  resetLegAskCache();
});

test("watch leg question: failed and unknown answers are never cached", async () => {
  resetLegAskCache();
  let mode = "error";
  let asks = 0;
  const client = {
    sharedLegAskCache: true,
    async request() {
      asks += 1;
      if (mode === "error") throw Object.assign(new Error("boom"), { status: 500 });
      if (mode === "unknown") return { data: null };
      return { data: { call_control_id: "cc-fail", state: "active", is_alive: true } };
    },
  };
  const target = { legId: "l-fail", callId: "c-fail", callControlId: "cc-fail" };
  const first = await checkLegWatch(client, target, { now: NOW });
  assert.equal(first.outcome, "error");
  assert.equal(legAskCacheSize(), 0, "an error answer is not remembered");

  mode = "unknown";
  const second = await checkLegWatch(client, target, { now: NOW });
  assert.equal(second.outcome, "unknown");
  assert.equal(second.cached, undefined);
  assert.equal(asks, 2, "the retry asked Telnyx again");
  assert.equal(legAskCacheSize(), 0, "an unknown answer is not remembered");

  mode = "alive";
  const third = await checkLegWatch(client, target, { now: NOW + 1 });
  assert.equal(third.outcome, "alive");
  assert.equal(asks, 3);
  assert.equal(legAskCacheSize(), 1, "only alive/ended answers are remembered");
  resetLegAskCache();
});

test("watch leg question: cache drops entries older than a minute", async () => {
  resetLegAskCache();
  const client = {
    sharedLegAskCache: true,
    async request() {
      return { data: { state: "active", is_alive: true } };
    },
  };
  for (let i = 0; i < 5; i += 1) {
    await checkLegWatch(
      client,
      { legId: `l-${i}`, callId: `c-${i}`, callControlId: `cc-grow-${i}` },
      { now: NOW },
    );
  }
  assert.equal(legAskCacheSize(), 5);
  await checkLegWatch(
    client,
    { legId: "l-new", callId: "c-new", callControlId: "cc-grow-new" },
    { now: NOW + 60_000 },
  );
  assert.equal(legAskCacheSize(), 1, "old entries were dropped when the minute passed");
  resetLegAskCache();
});

test("watch leg question: separate real Telnyx clients share one process cache", async () => {
  resetLegAskCache();
  let requests = 0;
  const env = { TELNYX_API_KEY: "test-key-not-real" };
  const fetchImpl = async () => {
    requests += 1;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      async text() {
        return JSON.stringify({ data: { state: "active", is_alive: true } });
      },
    };
  };
  const firstClient = createTelnyxClient({ env, fetchImpl });
  const secondClient = createTelnyxClient({ env, fetchImpl });
  const target = {
    legId: "l-real",
    callId: "c-real",
    callControlId: "cc-real-shared-cache-test",
  };
  const first = await checkLegWatch(firstClient, target, { now: 1_000_000 });
  assert.equal(first.outcome, "alive");
  const second = await checkLegWatch(secondClient, target, { now: 1_050_000 });
  assert.equal(second.outcome, "alive");
  assert.equal(second.cached, true);
  assert.equal(requests, 1);
  await checkLegWatch(secondClient, target, { now: 1_060_000 });
  assert.equal(requests, 2);
  resetLegAskCache();
});

test("watch retries back off from 5s to the 60s cap", () => {
  assert.equal(WATCH_RETRY_BASE_MS, 5_000);
  assert.equal(WATCH_RETRY_MAX_MS, 60_000);
  assert.deepEqual(
    [1, 2, 3, 4, 5, 10].map(watchRetryDelayMs),
    [5_000, 10_000, 20_000, 40_000, 60_000, 60_000],
  );
});

test("tick: a missed hangup on a bridged call ends it, frees the agent and ends the relay", async () => {
  const { center, store } = await openWatchCenter();
  const dueAt = Date.parse(center.read()["call:c1"].connected_at) + WATCH_INTERVAL_MS;
  const client = watchClient(() => ({
    data: { call_control_id: "cc-caller", state: "hangup", is_alive: false },
  }));
  const result = await tick(center, dueAt, { watchClient: client });
  assert.equal(result.ran, true);
  assert.equal(result.stalled.length, 0);
  assert.deepEqual(client.calls, [
    { method: "GET", path: "/calls/cc-caller", body: undefined, timeoutMs: 2000 },
  ]);
  assert.equal(result.due.some((deadline) => deadline.kind === "call_watch"), true);

  const records = center.read();
  assert.equal(records["call:c1"], undefined);
  const history = records["history:c1"];
  assert.ok(history, "reconciled call moved to finished history");
  assert.equal(history.call.state, "ended");
  assert.equal(history.call.failure_reason, "reconciled_call_ended_at_telnyx");
  assert.ok(history.call.reconciled_at);
  assert.equal(records["agent:agt_maya"].status, "Available");
  assert.equal(records["watch:l1"], undefined);
  assert.equal(
    commandsOf(center).some(
      (row) => row.kind === "relay_control" && row.callId === "c1" && row.body?.end === true,
    ),
    true,
    "browser call relay ended",
  );
  assert.equal(result.nextAt, null);
  // The ended call is durable in the store, not just memory.
  assert.equal((await store.load()).records["call:c1"], undefined);
});

test("tick: a pstn peer leg is hung up when the other leg is confirmed ended", async () => {
  const records = bridgedRecords();
  records["call:c1"].staff_audio = "pstn";
  records["leg:l2"] = {
    id: "l2",
    work_item_id: "c1",
    leg_role: "agent",
    endpoint_type: "pstn",
    call_control_id: "cc-agent",
    state: "active",
    created_at: iso(NOW - 60_000),
    updated_at: iso(NOW - 30_000),
  };
  const { center } = await openWatchCenter(records);
  const dueAt = Date.parse(records["call:c1"].connected_at) + WATCH_INTERVAL_MS;
  const client = watchClient((path) =>
    path.endsWith("/cc-caller")
      ? { data: { call_control_id: "cc-caller", is_alive: false } }
      : { data: { call_control_id: "cc-agent", is_alive: true } },
  );
  const result = await tick(center, dueAt, { watchClient: client });
  assert.equal(result.ran, true);
  assert.equal(center.read()["call:c1"], undefined);
  assert.equal(center.read()["agent:agt_maya"].status, "Available");
  const hangups = commandsOf(center).filter((row) => row.command === "hangup");
  assert.equal(hangups.length, 1);
  assert.equal(hangups[0].params.callControlId, "cc-agent");
});

test("tick: an alive leg keeps the call and checks again in two minutes", async () => {
  const { center } = await openWatchCenter();
  const dueAt = Date.parse(center.read()["call:c1"].connected_at) + WATCH_INTERVAL_MS;
  const client = watchClient(() => ({
    data: { call_control_id: "cc-caller", state: "active", is_alive: true },
  }));
  const result = await tick(center, dueAt, { watchClient: client });
  assert.equal(result.ran, true);
  assert.equal(client.calls.length, 1);
  const records = center.read();
  assert.equal(records["call:c1"].state, "bridged");
  assert.equal(records["agent:agt_maya"].status, "Busy");
  assert.deepEqual(records["watch:l1"], {
    legId: "l1",
    callId: "c1",
    callControlId: "cc-caller",
    nextCheckAt: dueAt + WATCH_INTERVAL_MS,
    attempts: 0,
    lastCheckedAt: dueAt,
    lastOutcome: "alive",
  });
  assert.equal(result.nextAt, dueAt + WATCH_INTERVAL_MS);

  // Nothing is due before the next check, so no network request or turn.
  const early = await tick(center, dueAt + 1_000, { watchClient: client });
  assert.equal(early.ran, false);
  assert.equal(client.calls.length, 1);
});

test("tick: an error or unknown status leaves the call alone and backs off", async () => {
  const { center, setNow } = await openWatchCenter();
  const dueAt = Date.parse(center.read()["call:c1"].connected_at) + WATCH_INTERVAL_MS;
  const client = watchClient(() => {
    throw Object.assign(new Error("Telnyx API GET /calls/cc-caller failed: request_failed"), {
      status: 500,
      details: "request_failed",
    });
  });
  const first = await tick(center, dueAt, { watchClient: client });
  assert.equal(first.ran, true);
  assert.equal(first.stalled.length, 0);
  let records = center.read();
  assert.equal(records["call:c1"].state, "bridged");
  assert.equal(records["agent:agt_maya"].status, "Busy");
  assert.equal(records["watch:l1"].attempts, 1);
  assert.equal(records["watch:l1"].lastOutcome, "error");
  assert.equal(records["watch:l1"].nextCheckAt, dueAt + 5_000);
  assert.equal(first.nextAt, dueAt + 5_000);

  setNow(dueAt + 5_000);
  const second = await tick(center, dueAt + 5_000, { watchClient: client });
  assert.equal(second.ran, true);
  records = center.read();
  assert.equal(records["call:c1"].state, "bridged");
  assert.equal(records["watch:l1"].attempts, 2);
  assert.equal(records["watch:l1"].nextCheckAt, dueAt + 5_000 + 10_000);

  // An unknown response (for example a fake/empty body) must never end a call.
  const unknownCenter = await openWatchCenter();
  const unknownDue = Date.parse(unknownCenter.center.read()["call:c1"].connected_at) + WATCH_INTERVAL_MS;
  const unknownClient = watchClient(() => ({ data: [] }));
  await tick(unknownCenter.center, unknownDue, { watchClient: unknownClient });
  const afterUnknown = unknownCenter.center.read();
  assert.equal(afterUnknown["call:c1"].state, "bridged");
  assert.equal(afterUnknown["agent:agt_maya"].status, "Busy");
  assert.equal(afterUnknown["watch:l1"].lastOutcome, "unknown");
  assert.equal(afterUnknown["watch:l1"].attempts, 1);
});

test("tick: due watch checks are capped at 8 per tick, 4 at a time, and the rest defer 5s", async () => {
  const records = {
    settings: LIVE_SETTINGS,
    "queue:q_intake": { ...QUEUES[0] },
  };
  for (let index = 0; index < 10; index += 1) {
    const id = `c${String(index).padStart(2, "0")}`;
    const legId = `l${String(index).padStart(2, "0")}`;
    records[`call:${id}`] = {
      id,
      state: "bridged",
      direction: "inbound",
      queue_id: "q_intake",
      line_id: "q_intake",
      agent_id: null,
      staff_audio: "pstn",
      caller_label: `Caller ${index}`,
      caller_number: `+1212555${String(index).padStart(4, "0")}`,
      destination_number: "+12028675300",
      connected_at: iso(NOW - 300_000),
      created_at: iso(NOW - 600_000),
      updated_at: iso(NOW - 300_000),
      waiting_since: iso(NOW - 600_000),
      queue_entered_at: iso(NOW - 600_000),
      parts: [],
      transfer: null,
      held: false,
    };
    records[`leg:${legId}`] = {
      id: legId,
      work_item_id: id,
      leg_role: "customer",
      call_control_id: `cc-${index}`,
      state: "active",
      created_at: iso(NOW - 600_000),
      updated_at: iso(NOW - 300_000),
    };
  }
  const { center } = await openWatchCenter(records);
  let active = 0;
  let maxActive = 0;
  const paths = [];
  const client = {
    async request(method, path) {
      assert.equal(method, "GET");
      paths.push(path);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 8));
      active -= 1;
      const callControlId = decodeURIComponent(path.split("/").pop());
      return { data: { call_control_id: callControlId, state: "active", is_alive: true } };
    },
  };
  const result = await tick(center, NOW, { watchClient: client });
  assert.equal(result.ran, true);
  assert.equal(paths.length, 8);
  assert.equal(maxActive <= 4, true, `max concurrency ${maxActive}`);
  assert.equal(maxActive >= 2, true, "checks run concurrently within the bound");

  const checked = center.read();
  const deferredLegs = [];
  for (let index = 0; index < 10; index += 1) {
    const legId = `l${String(index).padStart(2, "0")}`;
    const watch = checked[`watch:${legId}`];
    assert.ok(watch, `watch record for ${legId}`);
    if (watch.lastOutcome === "deferred") {
      deferredLegs.push({ legId, callControlId: `cc-${index}` });
      assert.equal(watch.nextCheckAt, NOW + WATCH_DEFER_MS);
    } else {
      assert.equal(watch.lastOutcome, "alive");
      assert.equal(watch.nextCheckAt, NOW + WATCH_INTERVAL_MS);
    }
  }
  assert.equal(deferredLegs.length, 2);
  assert.equal(result.nextAt, NOW + WATCH_DEFER_MS);

  const before = paths.length;
  const second = await tick(center, NOW + WATCH_DEFER_MS, { watchClient: client });
  assert.equal(second.ran, true);
  const secondPaths = paths.slice(before).map((path) => decodeURIComponent(path.split("/").pop()));
  assert.deepEqual(secondPaths.sort(), deferredLegs.map((item) => item.callControlId).sort());
  // The earlier eight checks are still due first at NOW + WATCH_INTERVAL_MS.
  assert.equal(second.nextAt, NOW + WATCH_INTERVAL_MS);
});

test("startup reconcile checks each live leg and only ends calls with an ended leg", async () => {
  const saved = process.env.TELNYX_API_KEY;
  process.env.TELNYX_API_KEY = "test-key-not-real";
  try {
    const records = {
      settings: LIVE_SETTINGS,
      "call:c1": { id: "c1", state: "bridged", connected_at: iso(NOW - 10_000) },
      "call:c2": { id: "c2", state: "bridged", connected_at: iso(NOW - 10_000) },
      "call:c3": { id: "c3", state: "bridged", connected_at: iso(NOW - 10_000) },
      "leg:l1": {
        id: "l1",
        work_item_id: "c1",
        leg_role: "customer",
        call_control_id: "cc-live",
        state: "active",
      },
      "leg:l2": {
        id: "l2",
        work_item_id: "c2",
        leg_role: "customer",
        call_control_id: "cc-dead",
        state: "active",
      },
      "leg:l3": {
        id: "l3",
        work_item_id: "c3",
        leg_role: "customer",
        call_control_id: "cc-error",
        state: "active",
      },
    };
    const submitted = [];
    const calls = Object.entries(records)
      .filter(([key]) => key.startsWith("call:"))
      .map(([, value]) => value);
    const legs = Object.entries(records)
      .filter(([key]) => key.startsWith("leg:"))
      .map(([, value]) => value);
    const app = {
      ask: async (name) => {
        if (name !== "state") throw new Error(`unexpected question: ${name}`);
        return { snapshot: { settings: records.settings, calls, legs } };
      },
      submit: async (event) => {
        submitted.push(event);
        return { version: 1 };
      },
    };
    const paths = [];
    const client = {
      async request(method, path) {
        paths.push(path);
        if (path === "/calls/cc-live") {
          return { data: { call_control_id: "cc-live", state: "active", is_alive: true } };
        }
        if (path === "/calls/cc-dead") {
          throw Object.assign(new Error("Telnyx API GET /calls/cc-dead failed: Call not found"), {
            status: 404,
            details: "Call not found",
          });
        }
        throw Object.assign(new Error("Telnyx API GET /calls/cc-error failed: request_failed"), {
          status: 500,
          details: "request_failed",
        });
      },
    };
    const result = await reconcileWithTelnyx(app, { client });
    assert.equal(result.ok, true);
    assert.deepEqual(result.reconciled, ["c2"]);
    assert.equal(result.checked, 3);
    assert.equal(paths.includes("/connections/conn1/active_calls"), false);
    assert.deepEqual(paths.slice().sort(), [
      "/calls/cc-dead",
      "/calls/cc-error",
      "/calls/cc-live",
    ]);
    assert.equal(submitted.length, 1);
    assert.equal(submitted[0].type, "call.reconcileCall");
    assert.equal(submitted[0].callId, "c2");
    assert.equal(submitted[0].reason, "reconciled_missing_at_telnyx");

    // All alive or unreachable: nothing is reconciled.
    const aliveSubmitted = [];
    const aliveApp = { ...app, submit: async (event) => aliveSubmitted.push(event) };
    const alive = await reconcileWithTelnyx(aliveApp, {
      client: watchClient(() => ({
        data: { call_control_id: "x", state: "active", is_alive: true },
      })),
    });
    assert.deepEqual(alive.reconciled, []);
    assert.equal(aliveSubmitted.length, 0);
  } finally {
    if (saved === undefined) delete process.env.TELNYX_API_KEY;
    else process.env.TELNYX_API_KEY = saved;
  }
});

test("reconciled connected calls are not kept in wrap-up", () => {
  const reconciled = {
    state: "ended",
    connected_at: iso(NOW - 30_000),
    reconciled_at: iso(NOW),
  };
  assert.equal(needsWrap(reconciled), false);
  assert.equal(liveCall(reconciled), false);
  assert.equal(needsWrap({ ...reconciled, reconciled_at: undefined }), true);
});

class FakeActorStorage {
    constructor() {
      this.map = new Map();
    }
    async get(key) {
      return this.map.get(key);
    }
    async put(key, value) {
      this.map.set(key, value);
    }
    async delete(key) {
      return this.map.delete(key);
    }
    async list({ prefix = "", startAfter, limit = 1000 } = {}) {
      const keys = [...this.map.keys()]
        .filter((key) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter))
        .sort()
        .slice(0, limit);
      return new Map(keys.map((key) => [key, this.map.get(key)]));
    }
    async transaction(fn) {
      const snapshot = new Map(this.map);
      const txn = {
        get: async (key) => this.map.get(key),
        put: async (key, value) => {
          this.map.set(key, value);
        },
        delete: async (key) => this.map.delete(key),
        list: async (options) => this.list(options),
      };
      try {
        return await fn(txn);
      } catch (error) {
        this.map = snapshot;
        throw error;
      }
    }
  }

  test("edge center alarm runs the watch check and stores the next deadline", async () => {
    const records = bridgedRecords();
    const dueAt = Date.parse(records["call:c1"].connected_at) + WATCH_INTERVAL_MS;
    const storage = new FakeActorStorage();
    const client = watchClient(() => ({
      data: { call_control_id: "cc-caller", state: "hangup", is_alive: false },
    }));
    const core = createCenterCore({
      storage,
      clock: () => NOW,
      watchClient: client,
    });
    await core.submit({ type: "app.bootstrap", internal: true, records });
    const work = await core.work(NOW);
    assert.equal(work.hasWork, true);
    assert.equal(work.nextAt, dueAt);
    const alarm = await core.alarm(dueAt);
    assert.equal(alarm.ran, true);
    assert.equal(alarm.nextAt, null);
    assert.equal(client.calls.length, 1);
    assert.equal(client.calls[0].path, "/calls/cc-caller");
    const { records: after } = await core.changes(0);
    const call = after["call:c1"] ?? after["history:c1"]?.call;
    assert.equal(call.state, "ended");
    assert.equal(call.failure_reason, "reconciled_call_ended_at_telnyx");
    assert.equal(after["agent:agt_maya"].status, "Available");
  });
