import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { historyPlans } from "../lib/history/plans.mjs";
import { pendingHistoryRows } from "../lib/history/read.mjs";
import { createHistoryWriter } from "../lib/history/writer.mjs";
import { createSender } from "../lib/center/sender.mjs";
import { callDeadlines, createTicker, nextDeadline, tick } from "../lib/center/tick.mjs";
import { createCenterCore } from "../lib/center/edge/core.mjs";
import { createFakeClock, createLocalCenter } from "../lib/center/edge/local.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import { AGENTS, QUEUES } from "../lib/seed-data.mjs";

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = new Date(NOW).toISOString();

function quietLogger() {
  return { warn() {}, info() {}, error() {} };
}

function closedRecords() {
  return seedCallRecords({
    agents: AGENTS.map((agent) => ({ ...agent, status: "Offline" })),
    queues: QUEUES.map((queue) => ({
      ...queue,
      business_hours: { days: [], open: "09:00", close: "17:00", timezone: "UTC" },
    })),
    settings: { autoRing: false, softphone: true, mode: "demo" },
  });
}

class AlarmStorage {
  constructor() {
    this.map = new Map();
    this.alarms = [];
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
  async setAlarm(at) {
    this.alarms.push(Number(at));
  }
  async deleteAlarm() {}
}

test("sleep: an empty center has nextAt null and nothing polls", async () => {
  assert.deepEqual(callDeadlines({}, NOW), []);
  assert.equal(nextDeadline({}, NOW), null);

  const center = await openCenter({
    store: new MemoryStore({ records: {} }),
    clock: () => NOW,
  });
  assert.equal(center.version, 0);
  const result = await tick(center, NOW);
  assert.equal(result.ran, false);
  assert.equal(result.nextAt, null);
  assert.equal(center.version, 0);

  const ticker = createTicker({ center, clock: () => NOW });
  assert.equal(ticker.dueAt(), null);
  assert.equal(ticker.arm(NOW), null);
  ticker.start();
  assert.equal(ticker.dueAt(), null);
  ticker.stop();

  let dueCalls = 0;
  const port = {
    read: () => center.read(),
    due: async (now) => {
      dueCalls += 1;
      return center.due(now);
    },
    beginSend: (id, now) => center.beginSend(id, now),
    markResult: (id, outcome, now) => center.markResult(id, outcome, now),
    subscribe: (listener) => center.subscribe(listener),
  };
  let hookHasWork = false;
  let hookCalls = 0;
  const hook = () => {
    hookCalls += 1;
  };
  hook.hasWork = () => hookHasWork;
  const sender = createSender({
    center: port,
    execute: async () => {
      throw new Error("nothing should be sent from an empty center");
    },
    dueHooks: [hook],
    clock: () => NOW,
    intervalMs: 5,
    timeoutMs: 100,
    logger: quietLogger(),
  });
  assert.equal(sender.hasWork(NOW), false);
  sender.start();
  await sender.idle();
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(dueCalls, 1, "only the startup wake ran; no timer kept polling");
  assert.equal(hookCalls, 1);
  hookHasWork = true;
  assert.equal(sender.hasWork(NOW), true);
  sender.stop();

  // A bare function hook still means "always has work" for older callers.
  const always = createSender({
    center: port,
    execute: async () => ({}),
    dueHooks: [() => {}],
    clock: () => NOW,
    logger: quietLogger(),
  });
  assert.equal(always.hasWork(NOW), true);
});

test("sleep: closed lines and signed-out staff import with no deadline and no polling", async () => {
  process.env.CC_LOCAL_DB_PATH = ":memory:";
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  const { sql } = await import("../lib/db.mjs");
  const { openApp, closeApp } = await import("../lib/center/app.mjs");
  const { SqliteStore } = await import("../lib/center/store.mjs");

  const engine = createCallEngine();
  const defaults = engine.snapshot();
  const config = {
    agents: AGENTS.map((agent) => ({ ...agent, status: "Offline" })),
    queues: QUEUES.map((queue) => ({
      ...queue,
      business_hours: { days: [], open: "09:00", close: "17:00", timezone: "UTC" },
    })),
    contacts: defaults.contacts,
    routes: defaults.routes,
    dispositions: defaults.dispositions,
    settings: { ...defaults.settings, autoRing: false, softphone: true, mode: "demo" },
  };
  await sql("insert into runtime_config (id, data, updated_at) values ('main', ?, ?)", [
    JSON.stringify(config),
    ISO,
  ]);
  try {
    const app = await openApp({
      store: new SqliteStore(),
      clock: () => NOW,
      start: false,
    });
    const records = app.center.read();
    assert.equal(records["presence:grace"], undefined);
    assert.equal(records["agent:agt_maya"].status, "Offline");
    assert.equal(records["queue:q_intake"].business_hours.days.length, 0);
    assert.equal(Object.keys(records).some((key) => key.startsWith("call:")), false);
    assert.equal(nextDeadline(records, NOW), null);
    assert.equal(app.sender.hasWork(NOW), false);
    assert.equal(app.ticker.dueAt(), null);

    const result = await tick(app.center, NOW);
    assert.equal(result.ran, false);
    assert.equal(result.nextAt, null);
    await closeApp();
  } finally {
    await closeApp();
  }
});

test("sleep: Edge core and local center keep no alarm for closed lines and signed-out staff", async (t) => {
  const records = closedRecords();
  assert.equal(nextDeadline(records, NOW), null);
  assert.deepEqual(callDeadlines(records, NOW), []);

  const storage = new AlarmStorage();
  const core = createCenterCore({ storage, clock: () => NOW });
  await core.submit({ type: "app.bootstrap", records });
  const work = await core.work(NOW);
  assert.equal(work.hasWork, false);
  assert.equal(work.nextAt, null);
  const alarm = await core.alarm(NOW);
  assert.equal(alarm.ran, false);
  assert.equal(alarm.nextAt, null);
  assert.deepEqual(storage.alarms, []);

  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-center-sleep-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const clock = createFakeClock(NOW);
  const local = createLocalCenter({
    file: path.join(dir, "root.json"),
    clock: clock.now,
    timers: clock,
    autoAlarm: true,
    secret: "test-secret",
  });
  t.after(() => local.close());
  await local.centerActor.call("submit", { type: "app.bootstrap", records });
  assert.equal(await local.centerStorage.getAlarm(), null);
  assert.equal(await local.senderStorage.getAlarm(), null);
  await local.senderActor.call("kick");
  await local.senderIdle();
  // kick saves its 1 s backstop before the run starts; the run clears it, but
  // the local turn flush can land after. Fire that one backstop (delivered up
  // to alarmLatenessMs late), then sleep.
  await clock.advance(2_000);
  await local.senderIdle();
  assert.equal(await local.centerStorage.getAlarm(), null);
  assert.equal(await local.senderStorage.getAlarm(), null);
  const before = (await local.core.changes(0)).version;
  await clock.advance(5 * 60 * 1000);
  assert.equal(await local.centerStorage.getAlarm(), null);
  assert.equal(await local.senderStorage.getAlarm(), null);
  assert.equal((await local.core.changes(0)).version, before);
  const localWork = await local.centerActor.call("work", clock.now(), { callId: null });
  assert.equal(localWork.hasWork, false);
  assert.equal(localWork.nextAt, null);
});

test("sleep: the history hook wakes the sender only while history rows are pending", async () => {
  const center = await openCenter({
    store: new MemoryStore({
      records: {
        "history:call_h1": {
          id: "call_h1",
          call: { id: "call_h1", state: "ended" },
          legs: [],
          finishedAt: NOW,
        },
      },
    }),
    plans: historyPlans(),
    clock: () => NOW,
  });
  const saved = new Map();
  const hookStore = {
    async write(entries) {
      for (const entry of entries) saved.set(entry.id, entry);
    },
    async read(ids) {
      return ids.map((id) => saved.get(id)).filter(Boolean);
    },
  };
  const writer = createHistoryWriter({
    center: {
      submit: (event) => center.submit(event),
      ask: async (name) => {
        if (name === "pendingHistory") return pendingHistoryRows(center.read());
        throw new Error(`unexpected question: ${name}`);
      },
    },
    store: hookStore,
    clock: () => NOW,
    logger: quietLogger(),
  });
  const historyDueHook = (now) => writer.due(now);
  historyDueHook.hasWork = () => writer.hasPending();

  let dueCalls = 0;
  const port = {
    read: () => center.read(),
    due: async (now) => {
      dueCalls += 1;
      return center.due(now);
    },
    beginSend: (id, now) => center.beginSend(id, now),
    markResult: (id, outcome, now) => center.markResult(id, outcome, now),
    subscribe: (listener) => center.subscribe(listener),
  };
  const sender = createSender({
    center: port,
    execute: async () => ({}),
    dueHooks: [historyDueHook],
    clock: () => NOW,
    intervalMs: 5,
    timeoutMs: 100,
    logger: quietLogger(),
  });
  assert.equal(sender.hasWork(NOW), true);
  sender.start();
  await sender.idle();
  assert.equal(await writer.pendingCount(), 0);
  assert.equal(center.read()["history:call_h1"], undefined);
  assert.equal(sender.hasWork(NOW), false);
  const afterDrain = dueCalls;
  assert.ok(afterDrain <= 2, `startup and the removal change woke the sender, got ${afterDrain}`);
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(dueCalls, afterDrain, "the sender slept once the pending history row was drained");
  sender.stop();
});
