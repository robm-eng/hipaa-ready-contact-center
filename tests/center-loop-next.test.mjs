import test from "node:test";
import assert from "node:assert/strict";
import { createCenterCore } from "../lib/center/edge/core.mjs";
import { tick } from "../lib/center/tick.mjs";
import { pendingCallback } from "./helpers/center-actor-harness.mjs";

const START = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const NOOP_TICK = () => ({ changes: {}, keys: [], commands: [], result: { ok: true } });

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
    return fn({
      get: async (key) => this.map.get(key),
      put: async (key, value) => {
        this.map.set(key, value);
      },
      delete: async (key) => this.map.delete(key),
      list: async (options) => this.list(options),
    });
  }
  async getAlarm() {
    return this.alarms.length ? this.alarms.at(-1) : null;
  }
  async setAlarm(at) {
    this.alarms.push(Number(at));
  }
  async deleteAlarm() {
    this.alarms.push(null);
  }
}

function seed({ c1At = START - 10_000, c2Scheduled = null } = {}) {
  const c1 = pendingCallback("c1", START - 20_000);
  c1.scheduled_at = iso(c1At);
  const records = {
    settings: { mode: "demo", softphone: false },
    "queue:q_intake": { id: "q_intake", name: "Intake", skill: "intake", max_wait_seconds: 600 },
    "callback:c1": c1,
  };
  if (c2Scheduled !== null) {
    const c2 = pendingCallback("c2", START - 20_000);
    c2.scheduled_at = iso(c2Scheduled);
    records["callback:c2"] = c2;
  }
  return records;
}

test("loop-1 step 3: one nextAt home grows stall waits 5 s to 5 min and matches alarm/work/storage", async (t) => {
  const prev = process.env.CC_BUSY_LINES;
  process.env.CC_BUSY_LINES = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.CC_BUSY_LINES;
    else process.env.CC_BUSY_LINES = prev;
  });
  const storage = new AlarmStorage();
  let now = START;
  const core = createCenterCore({
    storage,
    clock: () => now,
    plans: { "call.tick": NOOP_TICK },
  });
  await core.submit({ type: "app.bootstrap", internal: true, records: seed() });
  now = START;

  const waits = [5000, 10000, 20000, 40000, 80000, 160000, 300000, 300000];
  let expectedAt = null;
  for (const wait of waits) {
    const result = await core.alarm(now);
    assert.equal(result.ran, true);
    assert.ok(result.stalled.length > 0, "deadline stayed due");
    expectedAt = now + wait;
    assert.equal(result.nextAt, expectedAt, `alarm nextAt at wait ${wait}`);
    assert.equal(storage.alarms.at(-1), expectedAt, `stored alarm at wait ${wait}`);
    const work = await core.work(now);
    assert.equal(work.nextAt, expectedAt, `work nextAt at wait ${wait}`);
    assert.equal(work.hasWork, true);
    now = expectedAt;
  }
  assert.ok(expectedAt > START, "stalled waits moved forward");
});

test("loop-1 step 3: stalled wait never hides a sooner deadline, future keeps exact time, minimum is 1 s", async (t) => {
  const prev = process.env.CC_BUSY_LINES;
  process.env.CC_BUSY_LINES = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.CC_BUSY_LINES;
    else process.env.CC_BUSY_LINES = prev;
  });

  // Future real deadline is exact in submit, work and storage.
  const futureAt = START + 123_456;
  const futureStorage = new AlarmStorage();
  const futureCore = createCenterCore({
    storage: futureStorage,
    clock: () => START,
    plans: { "call.tick": NOOP_TICK },
  });
  await futureCore.submit({
    type: "app.bootstrap",
    internal: true,
    records: seed({ c1At: futureAt, c2Scheduled: null }),
  });
  // Replace c1's overdue waiting_since with a future schedule.
  const records = futureCore.read();
  records["callback:c1"].scheduled_at = iso(futureAt);
  records["callback:c1"].waiting_since = iso(START + 1000);
  records["callback:c1"].created_at = iso(START + 1000);
  await futureCore.submit({ type: "app.bootstrap", internal: true, records });
  assert.equal((await futureCore.work(START)).nextAt, futureAt);
  assert.equal(futureStorage.alarms.at(-1), futureAt, "future real deadline keeps exact time");

  // Overdue unacted deadline never re-arms closer than 1 s.
  const soonStorage = new AlarmStorage();
  const soonCore = createCenterCore({
    storage: soonStorage,
    clock: () => START,
    plans: { "call.tick": NOOP_TICK },
  });
  await soonCore.submit({ type: "app.bootstrap", internal: true, records: seed() });
  assert.equal((await soonCore.work(START)).nextAt, START + 1000);
  assert.equal(soonStorage.alarms.at(-1), START + 1000);

  // A stalled deadline waits 5 s, but a deadline due in 2 s is not hidden.
  const storage = new AlarmStorage();
  let now = START;
  const core = createCenterCore({
    storage,
    clock: () => now,
    plans: { "call.tick": NOOP_TICK },
  });
  await core.submit({
    type: "app.bootstrap",
    internal: true,
    records: seed({ c2Scheduled: START + 2000 }),
  });
  const first = await core.alarm(now);
  assert.equal(first.stalled.length, 1);
  assert.equal(first.nextAt, START + 2000, "sooner future deadline is not hidden");

  now = START + 2000;
  const second = await core.alarm(now);
  const stalledKinds = second.stalled.map((d) => `${d.callbackId}:${d.kind}`).sort();
  assert.deepEqual(stalledKinds, ["c1:callback_due", "c2:callback_due"]);
  assert.equal(second.nextAt, now + 5000, "new stall waits 5 s from now");
});

test("loop-1 step 3: stall wait resets when the deadline moves", async () => {
  const prev = process.env.CC_BUSY_LINES;
  process.env.CC_BUSY_LINES = "1";
  try {
    const records = seed();
    const center = {
      read: () => records,
      submit: async () => ({ result: { moved: [], expired: [] }, commandIds: [], version: 1 }),
    };
    const first = await tick(center, START);
    assert.equal(first.nextAt, START + 5000);
    const second = await tick(center, START + 5000);
    assert.equal(second.nextAt, START + 5000 + 10000);

    // The deadline moves to a new time: the stall wait restarts at 5 s.
    records["callback:c1"].scheduled_at = iso(START - 9000);
    const moved = await tick(center, START + 15000);
    assert.equal(moved.nextAt, START + 15000 + 5000);
  } finally {
    if (prev === undefined) delete process.env.CC_BUSY_LINES;
    else process.env.CC_BUSY_LINES = prev;
  }
});

test("loop-1 step 5 follow-up: stall keeps absolute until so steady work and submits cannot push it away", async (t) => {
  const prev = process.env.CC_BUSY_LINES;
  process.env.CC_BUSY_LINES = "1";
  t.after(() => {
    if (prev === undefined) delete process.env.CC_BUSY_LINES;
    else process.env.CC_BUSY_LINES = prev;
  });
  const storage = new AlarmStorage();
  let now = START;
  const core = createCenterCore({
    storage,
    clock: () => now,
    plans: { "call.tick": NOOP_TICK },
  });
  await core.submit({ type: "app.bootstrap", internal: true, records: seed() });
  const first = await core.alarm(START);
  assert.equal(first.nextAt, START + 5000);
  const until = START + 5000;
  assert.equal(storage.alarms.at(-1), until);

  // Steady reads, submits and arming before the deadline keep the same until.
  for (const at of [START + 500, START + 1500, START + 3000]) {
    now = at;
    assert.equal((await core.work(at)).nextAt, until, `work at +${at - START}`);
    // A submit carrying a far-future unrelated callback must not slide the stall.
    await core.submit({
      type: "app.bootstrap",
      internal: true,
      records: core.read(),
    });
    assert.equal((await core.work(at)).nextAt, until, `after submit at +${at - START}`);
    assert.equal(storage.alarms.at(-1), until, `stored alarm at +${at - START}`);
  }

  // Inside the last second before until, the 1 s minimum re-arm wins.
  assert.equal((await core.work(until - 500)).nextAt, until + 500);
  // Once until has passed, the next run is the 1 s minimum, not now + waitMs.
  assert.equal((await core.work(until + 4000)).nextAt, until + 4000 + 1000);

  // The next real stall doubles from the recorded until.
  const second = await core.alarm(until);
  assert.ok(second.stalled.length > 0);
  assert.equal(second.nextAt, until + 10000);
  assert.equal(storage.alarms.at(-1), until + 10000);
});
