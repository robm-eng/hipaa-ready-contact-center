import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Ticker, TICKER_URL, TICKER_BASE_MS } from "../lib/softphone-client/ticker.mjs";
import { Presence, PRESENCE_INTERVAL_MS } from "../lib/softphone-client/presence.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function fakeWorkerClass() {
  const created = [];
  class FakeWorker {
    constructor(url) {
      this.url = url;
      this.messages = [];
      this.terminated = false;
      this.onmessage = null;
      this.onerror = null;
      this.onmessageerror = null;
      created.push(this);
    }
    postMessage(message) {
      this.messages.push(message);
    }
    terminate() {
      this.terminated = true;
    }
    // Test helper: send a tick from the worker at a clock time.
    tick(at) {
      this.onmessage?.({ data: { t: "tick", at } });
    }
    fail() {
      this.onerror?.({ message: "worker failed" });
    }
  }
  return { FakeWorker, created };
}

function fakePageIntervals() {
  let nextId = 1;
  const timers = new Map();
  const calls = [];
  return {
    calls,
    timers,
    setInterval(fn, ms) {
      const id = nextId++;
      timers.set(id, { fn, ms });
      calls.push({ kind: "setInterval", id, ms });
      return id;
    },
    clearInterval(id) {
      timers.delete(id);
      calls.push({ kind: "clearInterval", id });
    },
    fireAll() {
      for (const timer of [...timers.values()]) timer.fn();
    },
  };
}

test("ticker uses one worker and fires timers from worker ticks, not page timers", () => {
  const { FakeWorker, created } = fakeWorkerClass();
  const page = fakePageIntervals();
  let clock = 1_000_000;
  const ticker = new Ticker({
    WorkerCtor: FakeWorker,
    url: TICKER_URL,
    now: () => clock,
    setInterval: page.setInterval,
    clearInterval: page.clearInterval,
  });

  assert.equal(ticker.mode, "stopped");
  assert.equal(created.length, 0);

  const fast = [];
  const slow = [];
  const once = [];
  const fastId = ticker.setInterval(() => fast.push(clock), 800);
  const slowId = ticker.setInterval(() => slow.push(clock), 20_000);
  ticker.setTimeout(() => once.push(clock), 250);

  assert.equal(created.length, 1, "one shared worker for all timers");
  assert.equal(created[0].url, "/softphone/ticker-worker.js");
  assert.equal(ticker.mode, "worker");
  assert.equal(page.calls.length, 0, "no page timers while the worker runs");

  const worker = created[0];
  worker.tick(clock + 49);
  assert.equal(fast.length, 0);
  clock += 50;
  worker.tick(clock);
  assert.equal(fast.length, 0);
  assert.equal(once.length, 0);

  // 250 ms one-shot fires at the 250 ms tick.
  for (let i = 0; i < 4; i += 1) {
    clock += 50;
    worker.tick(clock);
  }
  assert.deepEqual(once, [clock]);
  assert.equal(fast.length, 0);

  // 800 ms interval fires at ~800 ms and stays on its own 800 ms cadence.
  for (let i = 0; i < 11; i += 1) {
    clock += 50;
    worker.tick(clock);
  }
  assert.equal(fast.length, 1);
  const first = fast[0];
  for (let i = 0; i < 16; i += 1) {
    clock += 50;
    worker.tick(clock);
  }
  assert.equal(fast.length, 2);
  assert.equal(fast[1] - first, 800);

  // 20 s interval (presence heartbeat) fires exactly on the worker clock.
  const before20s = slow.length;
  while (clock < 1_000_000 + 20_000) {
    clock += 50;
    worker.tick(clock);
  }
  assert.equal(before20s, 0);
  assert.equal(slow.length, 1);
  assert.equal(slow[0], 1_020_000);

  // Clearing all timers stops the worker.
  ticker.clearInterval(fastId);
  ticker.clearInterval(slowId);
  assert.equal(worker.terminated, true);
  assert.equal(ticker.mode, "stopped");
  assert.equal(page.timers.size, 0);

  // A new timer starts a fresh worker lazily.
  const again = [];
  ticker.setTimeout(() => again.push(1), 50);
  assert.equal(created.length, 2);
  created[1].tick(clock + 50);
  assert.deepEqual(again, [1]);
  assert.equal(created[1].terminated, true, "one-shot clears the last timer and stops the worker");
});

test("ticker keeps cadence after a missed tick without firing a burst", () => {
  const { FakeWorker, created } = fakeWorkerClass();
  let clock = 5000;
  const ticker = new Ticker({
    WorkerCtor: FakeWorker,
    now: () => clock,
    setInterval: () => 1,
    clearInterval: () => {},
  });
  let count = 0;
  ticker.setInterval(() => {
    count += 1;
  }, 150);
  const worker = created[0];
  clock = 5150;
  worker.tick(clock);
  assert.equal(count, 1);
  // The worker stalls for 10 seconds. One tick catches up once, not 66 times.
  clock = 15150;
  worker.tick(clock);
  assert.equal(count, 2);
  clock += 150;
  worker.tick(clock);
  assert.equal(count, 3);
  clock += 150;
  worker.tick(clock);
  assert.equal(count, 4);
});

test("ticker falls back to page setInterval when a Worker cannot start", () => {
  const page = fakePageIntervals();
  let clock = 100;
  const ticker = new Ticker({
    WorkerCtor: class {
      constructor() {
        throw new Error("blocked by policy");
      }
    },
    now: () => clock,
    setInterval: page.setInterval,
    clearInterval: page.clearInterval,
  });
  let count = 0;
  const id = ticker.setInterval(() => {
    count += 1;
  }, 800);
  assert.equal(ticker.mode, "interval");
  assert.equal(page.calls.length, 1);
  assert.equal(page.calls[0].ms, TICKER_BASE_MS);
  assert.equal(count, 0);
  clock += TICKER_BASE_MS;
  page.fireAll();
  assert.equal(count, 0, "1 s subscriber not due after 50 ms");
  for (let i = 0; i < 15; i += 1) {
    clock += TICKER_BASE_MS;
    page.fireAll();
  }
  assert.equal(count, 1);
  ticker.clearInterval(id);
  assert.equal(page.timers.size, 0);
  assert.equal(ticker.mode, "stopped");
});

test("ticker falls back when an available Worker errors later", () => {
  const { FakeWorker, created } = fakeWorkerClass();
  const page = fakePageIntervals();
  let clock = 0;
  const ticker = new Ticker({
    WorkerCtor: FakeWorker,
    now: () => clock,
    setInterval: page.setInterval,
    clearInterval: page.clearInterval,
  });
  let count = 0;
  ticker.setInterval(() => {
    count += 1;
  }, 100);
  assert.equal(ticker.mode, "worker");
  const worker = created[0];
  worker.fail();
  assert.equal(ticker.mode, "interval");
  assert.equal(worker.terminated, true);
  assert.equal(page.timers.size, 1);
  for (let i = 0; i < 3; i += 1) {
    clock += 50;
    page.fireAll();
  }
  assert.equal(count, 1, "100 ms interval fires once at the 100 ms tick");
  clock += 50;
  page.fireAll();
  assert.equal(count, 2, "and again 100 ms later");
});

test("the real worker file ticks every 50 ms and obeys start/stop messages", () => {
  const source = readFileSync(path.join(root, "public/softphone/ticker-worker.js"), "utf8");
  const intervals = new Map();
  const posted = [];
  let nextId = 1;
  let now = 1234;
  const sandbox = {
    Date: { now: () => now },
    setInterval(fn, ms) {
      const id = nextId++;
      intervals.set(id, { fn, ms });
      return id;
    },
    clearInterval(id) {
      intervals.delete(id);
    },
    self: {
      postMessage(message) {
        posted.push(message);
      },
      onmessage: null,
    },
  };
  vm.runInNewContext(source, sandbox);
  assert.equal(intervals.size, 1);
  const [firstTimer] = [...intervals.values()];
  assert.equal(firstTimer.ms, 50);
  now = 1284;
  firstTimer.fn();
  assert.equal(posted.length, 1);
  assert.equal(posted[0].t, "tick");
  assert.equal(posted[0].at, 1284);
  now = 1334;
  firstTimer.fn();
  assert.equal(posted.length, 2);

  sandbox.self.onmessage({ data: { t: "stop" } });
  assert.equal(intervals.size, 0);
  sandbox.self.onmessage({ data: { t: "start" } });
  assert.equal(intervals.size, 1);
  const [restarted] = [...intervals.values()];
  now = 2000;
  restarted.fn();
  assert.equal(posted.length, 3);
});

test("presence heartbeat runs on the worker ticker while page timers are frozen", async () => {
  const { FakeWorker, created } = fakeWorkerClass();
  let clock = 2_000_000;
  const ticker = new Ticker({
    WorkerCtor: FakeWorker,
    now: () => clock,
    // Simulate frozen page timers by throwing if they are ever used.
    setInterval: () => {
      throw new Error("page setInterval must not be used");
    },
    clearInterval: () => {},
  });
  const posts = [];
  const presence = new Presence({
    fetchImpl: (url, init) => {
      posts.push({ url, body: JSON.parse(init.body), at: clock });
      return Promise.resolve({
        ok: true,
        status: 200,
        json: async () => ({ active: true }),
      });
    },
    tabId: "tab-1",
    agentId: "agt_maya",
    setTimer: ticker.setTimeout,
    clearTimer: ticker.clearTimeout,
  });
  presence.start({ ready: true, mic: "granted" });
  assert.equal(posts.length, 1, "start sends immediately");
  const worker = created[0];
  assert.ok(worker, "presence scheduled its heartbeat on the worker ticker");

  // Advance 40 seconds in 50 ms worker ticks: the heartbeat fires at 20 s and 40 s.
  for (let elapsed = 50; elapsed <= 40_000; elapsed += 50) {
    clock += 50;
    if (elapsed === 20_000) {
      assert.equal(posts.length, 1, "no heartbeat before 20 s");
    }
    worker.tick(clock);
    await Promise.resolve();
  }
  assert.equal(posts.length, 3);
  assert.equal(posts[1].at - posts[0].at, PRESENCE_INTERVAL_MS);
  assert.equal(posts[2].at - posts[1].at, PRESENCE_INTERVAL_MS);
  const { epoch: tickEpoch, seq: tickSeq, ...tickRest } = posts[2].body;
  assert.equal(tickEpoch, posts[0].body.epoch);
  assert.equal(tickSeq, 3);
  assert.deepEqual(tickRest, {
    tab: "tab-1",
    agentId: "agt_maya",
    ready: true,
    mic: "granted",
  });
  presence.stop();
  assert.equal(worker.terminated, true);
});
