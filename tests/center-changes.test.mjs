import test from "node:test";
import assert from "node:assert/strict";
import { openCenter } from "../lib/center/center.mjs";

function createStore(initial = { version: 0, records: {} }) {
  let state = { version: initial.version, records: structuredClone(initial.records) };
  return {
    async load() {
      return structuredClone(state);
    },
    async commit(changed, { expectedVersion }) {
      if (expectedVersion !== state.version) {
        throw Object.assign(new Error("version conflict"), { code: "VERSION_CONFLICT" });
      }
      for (const [key, value] of Object.entries(changed)) {
        if (value === null) delete state.records[key];
        else state.records[key] = structuredClone(value);
      }
      state.version += 1;
      return { version: state.version };
    },
  };
}

const plans = {
  "test.set": (state, event) => ({
    changes: { [event.key]: event.value },
    result: { ok: true },
  }),
  "test.del": (state, event) => ({
    changes: { [event.key]: null },
    result: { ok: true },
  }),
  "test.noop": () => ({ changes: {}, result: { ok: true } }),
};

test("center changes: full first, then only changed and removed records with version and epoch", async () => {
  const store = createStore({ version: 0, records: { seed: { a: 1 } } });
  const center = await openCenter({ store, plans });
  const base = center.changes(0, null);
  assert.equal(base.full, true);
  assert.equal(base.changed, true);
  assert.equal(base.version, 0);
  assert.equal(typeof base.epoch, "string");
  assert.deepEqual(base.records, { seed: { a: 1 } });
  assert.deepEqual(base.removed, []);

  await center.submit({ type: "test.set", key: "k1", value: { n: 1 } });
  const first = center.changes(0, base.epoch);
  assert.equal(first.full, false);
  assert.equal(first.version, 1);
  assert.equal(first.type, "test.set");
  assert.deepEqual(first.records, { k1: { n: 1 } });
  assert.deepEqual(first.removed, []);

  await center.submit({ type: "test.set", key: "k2", value: { n: 2 } });
  await center.submit({ type: "test.del", key: "k1" });
  const later = center.changes(1, base.epoch);
  assert.equal(later.version, 3);
  assert.deepEqual(later.records, { k2: { n: 2 } });
  assert.deepEqual(later.removed, ["k1"]);
  // A key changed and removed within the window is reported as removed.
  const fromStart = center.changes(0, base.epoch);
  assert.deepEqual(fromStart.records, { k2: { n: 2 } });
  assert.deepEqual(fromStart.removed, ["k1"]);

  const quiet = center.changes(3, base.epoch);
  assert.equal(quiet.full, false);
  assert.equal(quiet.changed, false);
  assert.deepEqual(quiet.records, {});
  assert.deepEqual(quiet.removed, []);

  // No-op event does not bump the version or add a ring entry.
  const noop = await center.submit({ type: "test.noop" });
  assert.equal(noop.version, 3);
  assert.equal(center.changes(3, base.epoch).changed, false);
});

test("center changes: unknown, future, negative and too-old versions are full; epoch change is full", async () => {
  const store = createStore({ version: 0, records: { seed: true } });
  const center = await openCenter({ store, plans });
  const opened = center.changes(0, null);
  const epoch = opened.epoch;

  assert.equal(center.changes(0, "other-epoch").full, true);
  assert.equal(center.changes(Number.NaN, epoch).full, true);
  assert.equal(center.changes(-1, epoch).full, true);
  assert.equal(center.changes(99, epoch).full, true);
  const full = center.changes(99, epoch);
  assert.deepEqual(full.records, { seed: true });
  assert.equal(full.changed, true);

  for (let i = 1; i <= 505; i += 1) {
    await center.submit({ type: "test.set", key: "k", value: i });
  }
  assert.equal(center.version, 505);
  const tooOld = center.changes(1, epoch);
  assert.equal(tooOld.full, true);
  assert.equal(tooOld.records.k, 505);
  // Oldest ring entry is version 6, so a client at 5 still catches up.
  const edge = center.changes(5, epoch);
  assert.equal(edge.full, false);
  assert.equal(edge.version, 505);
  assert.equal(edge.records.k, 505);
  assert.equal(center.changes(4, epoch).full, true);

  // Restart: new openCenter gets a new epoch, so old clients get everything.
  const restarted = await openCenter({ store, plans });
  assert.notEqual(restarted.changes(0, null).epoch, epoch);
  const afterRestart = restarted.changes(505, epoch);
  assert.equal(afterRestart.full, true);
  assert.equal(afterRestart.version, 505);
  assert.equal(afterRestart.records.k, 505);
  const fresh = restarted.changes(0, restarted.changes(0, null).epoch);
  assert.equal(fresh.full, true);
  assert.deepEqual(fresh.records, { seed: true, k: 505 });
  assert.deepEqual(fresh.removed, []);
  const current = restarted.changes(505, restarted.changes(0, null).epoch);
  assert.equal(current.full, false);
  assert.equal(current.changed, false);
});
