import test from "node:test";
import assert from "node:assert/strict";
import { createCenterCore } from "../lib/center/edge/core.mjs";
import { featureSwitches } from "../lib/access.mjs";

// These tests drive the Center door, actor sender and record transfer with
// internal events and direct seeds, not person sessions; pin sign-in off so
// their promise holds in both suites.
process.env.CC_PERSON_LOGIN = "0";

class FakeActorStorage {
  constructor(initial = {}) {
    this.map = new Map(Object.entries(initial));
    this.failKey = null;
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
        if (this.failKey && key.includes(this.failKey)) throw new Error("storage failed");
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

test("center core: bootstrap, submit, ask, changes and a failed commit never leaves memory ahead", async () => {
  const storage = new FakeActorStorage();
  let now = 50_000;
  const plans = {
    "test.set": (state, event) => ({
      changes: { "test:value": { v: event.v } },
      commands: [],
      result: { v: event.v },
    }),
  };
  const core = createCenterCore({ storage, clock: () => now, plans });
  await core.submit({
    type: "app.bootstrap",
    records: { settings: { mode: "demo" }, "call:c1": { id: "c1", state: "queued" } },
  });
  assert.equal((await core.changes(0)).records["call:c1"].state, "queued");
  const switches = featureSwitches();
  const first = await core.changes(0);
  assert.equal(first.version, 1);
  assert.equal(first.changed, true);
  assert.equal(first.full, true);
  assert.equal(first.type, "app.bootstrap");
  assert.equal(typeof first.epoch, "string");
  assert.deepEqual(first.records, {
    settings: { mode: "demo", softphone: false },
    "call:c1": { id: "c1", state: "queued" },
  });
  assert.deepEqual(first.removed, []);
  assert.deepEqual(first.switches, switches);
  assert.deepEqual(await core.changes(1, first.epoch), {
    version: 1,
    epoch: first.epoch,
    full: false,
    changed: false,
    type: null,
    records: {},
    removed: [],
    switches,
    config: { live: false, mode: "demo" },
  });
  const saved = await core.submit({ type: "test.set", v: 1 });
  assert.equal(saved.version, 2);
  const next = await core.changes(1, first.epoch);
  assert.equal(next.version, 2);
  assert.equal(next.full, false);
  assert.equal(next.changed, true);
  assert.equal(next.type, "test.set");
  assert.deepEqual(next.records, { "test:value": { v: 1 } });
  assert.deepEqual(next.removed, []);
  assert.deepEqual(next.switches, switches);

  storage.failKey = "test:value";
  await assert.rejects(core.submit({ type: "test.set", v: 2 }), /storage failed/);
  storage.failKey = null;
  // Neither memory nor storage moved on the failed commit.
  const reader = createCenterCore({ storage, plans });
  const readerSnapshot = await reader.changes(0);
  const coreSnapshot = await core.changes(0);
  assert.deepEqual(readerSnapshot.records, coreSnapshot.records);
  assert.equal(coreSnapshot.version, 2);
  const reloaded = createCenterCore({ storage, plans });
  await reloaded.submit({ type: "test.set", v: 3 });
  assert.equal((await reloaded.changes(0)).version, 3);

  // Alarm ticks and returns the earliest stored deadline.
  now = 100_000;
  const alarm = await core.alarm(now);
  assert.equal(alarm.ran, false);
  assert.equal(alarm.nextAt, null);
});
