import test from "node:test";
import assert from "node:assert/strict";
import { sql } from "../lib/db.mjs";
import { MemoryStore, SqliteStore } from "../lib/center/store.mjs";
import { ActorStore } from "../lib/center/edge/storage.mjs";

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
        if (this.failKey && key.includes(this.failKey)) throw new Error("actor storage boom");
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

async function resetSqlite() {
  await sql("delete from center_records");
  await sql("insert or ignore into center_version (id, version) values ('main', 0)");
  await sql("update center_version set version = 0 where id = 'main'");
}

function conflict(error) {
  return error?.code === "CENTER_VERSION_CONFLICT" && error?.status === 409;
}

test("memory store: load all, commit changed records, version strictly rises", async () => {
  const store = new MemoryStore();
  assert.deepEqual(await store.load(), { version: 0, records: {} });

  const first = await store.commit(
    { "call:c1": { id: "c1", state: "queued" }, "meta": { outboxSeq: 1 } },
    { expectedVersion: 0 },
  );
  assert.equal(first.version, 1);

  const loaded = await store.load();
  assert.equal(loaded.version, 1);
  assert.deepEqual(loaded.records, {
    "call:c1": { id: "c1", state: "queued" },
    "meta": { outboxSeq: 1 },
  });

  // A delete is a null value and is saved in the same transaction.
  const second = await store.commit(
    { "call:c1": { id: "c1", state: "bridged" }, "old:key": null },
    { expectedVersion: 1 },
  );
  assert.equal(second.version, 2);
  assert.deepEqual((await store.load()).records, {
    "call:c1": { id: "c1", state: "bridged" },
    "meta": { outboxSeq: 1 },
  });
});

test("memory store: stale version changes nothing; failed serialize changes nothing", async () => {
  const store = new MemoryStore();
  await store.commit({ "call:c1": { id: "c1" } }, { expectedVersion: 0 });

  await assert.rejects(
    store.commit({ "call:c1": { id: "c1", state: "bad" } }, { expectedVersion: 0 }),
    conflict,
  );
  assert.deepEqual((await store.load()).records, { "call:c1": { id: "c1" } });

  // One bad value rejects the whole commit before any record changes.
  await assert.rejects(
    store.commit(
      { "call:c1": { id: "c1", state: "good" }, "call:bad": { nope: 1n } },
      { expectedVersion: 1 },
    ),
    TypeError,
  );
  const loaded = await store.load();
  assert.equal(loaded.version, 1);
  assert.deepEqual(loaded.records, { "call:c1": { id: "c1" } });
});

test("sqlite store: load all, commit changed records in one transaction, version rises", async () => {
  await resetSqlite();
  try {
    const store = new SqliteStore();
    assert.deepEqual(await store.load(), { version: 0, records: {} });

    const saved = await store.commit(
      { "call:c1": { id: "c1", state: "queued" }, "meta": { outboxSeq: 1 } },
      { expectedVersion: 0 },
    );
    assert.equal(saved.version, 1);

    const loaded = await store.load();
    assert.equal(loaded.version, 1);
    assert.deepEqual(loaded.records, {
      "call:c1": { id: "c1", state: "queued" },
      "meta": { outboxSeq: 1 },
    });

    await store.commit(
      { "call:c1": { id: "c1", state: "bridged" }, "meta": null },
      { expectedVersion: 1 },
    );
    assert.deepEqual((await store.load()).records, {
      "call:c1": { id: "c1", state: "bridged" },
    });
  } finally {
    await resetSqlite();
  }
});

test("sqlite store: only changed records are written", async () => {
  await resetSqlite();
  try {
    const store = new SqliteStore();
    await store.commit(
      { "call:keep": { id: "keep", state: "queued" }, "call:change": { id: "change", state: "queued" } },
      { expectedVersion: 0 },
    );
    const before = await sql(
      "select key, value, updated_at from center_records where key = 'call:keep'",
    );
    await store.commit(
      { "call:change": { id: "change", state: "bridged" } },
      { expectedVersion: 1 },
    );
    const afterKeep = await sql(
      "select key, value, updated_at from center_records where key = 'call:keep'",
    );
    assert.deepEqual(afterKeep, before);
    const changed = await sql("select value from center_records where key = 'call:change'");
    assert.deepEqual(JSON.parse(changed[0].value), { id: "change", state: "bridged" });
    assert.equal((await store.load()).version, 2);
  } finally {
    await resetSqlite();
  }
});

test("sqlite store: a failed statement rolls back every record and the version", async () => {
  await resetSqlite();
  await sql(
    `create trigger if not exists center_store_test_boom
     before insert on center_records
     when new.key = 'call:boom'
     begin select raise(abort, 'boom'); end`,
  );
  try {
    const store = new SqliteStore();
    await assert.rejects(
      store.commit(
        { "call:ok": { id: "ok" }, "call:boom": { id: "boom" } },
        { expectedVersion: 0 },
      ),
      /boom/,
    );
    const loaded = await store.load();
    assert.equal(loaded.version, 0);
    assert.deepEqual(loaded.records, {});
    const versionRow = await sql("select version from center_version where id = 'main'");
    assert.equal(Number(versionRow[0].version), 0);
  } finally {
    await sql("drop trigger if exists center_store_test_boom");
    await resetSqlite();
  }
});

test("sqlite store: stale expected version changes nothing", async () => {
  await resetSqlite();
  try {
    const store = new SqliteStore();
    await store.commit({ "call:c1": { id: "c1" } }, { expectedVersion: 0 });
    await assert.rejects(
      store.commit({ "call:c1": { id: "c1", state: "stale" } }, { expectedVersion: 0 }),
      conflict,
    );
    // A stale delete is rejected too and keeps the other writer's row.
    await assert.rejects(
      store.commit({ "call:c1": null }, { expectedVersion: 0 }),
      conflict,
    );
    const loaded = await store.load();
    assert.equal(loaded.version, 1);
    assert.deepEqual(loaded.records, { "call:c1": { id: "c1" } });
  } finally {
    await resetSqlite();
  }
});

test("actor store: load all, commit changed records, delete, version rises", async () => {
  const storage = new FakeActorStorage();
  const store = new ActorStore({ storage });
  assert.deepEqual(await store.load(), { version: 0, records: {} });

  const first = await store.commit(
    { "call:c1": { id: "c1", state: "queued" }, "meta": { outboxSeq: 1 } },
    { expectedVersion: 0 },
  );
  assert.equal(first.version, 1);
  assert.deepEqual((await store.load()).records, {
    "call:c1": { id: "c1", state: "queued" },
    "meta": { outboxSeq: 1 },
  });
  // One storage key per record plus the version key.
  assert.equal(storage.map.size, 3);

  const second = await store.commit(
    { "call:c1": { id: "c1", state: "bridged" }, "meta": null },
    { expectedVersion: 1 },
  );
  assert.equal(second.version, 2);
  assert.deepEqual((await store.load()).records, {
    "call:c1": { id: "c1", state: "bridged" },
  });
  assert.equal(storage.map.size, 2);
});

test("actor store: stale version changes nothing and a failed transaction rolls back", async () => {
  const storage = new FakeActorStorage();
  const store = new ActorStore({ storage });
  await store.commit({ "call:c1": { id: "c1" } }, { expectedVersion: 0 });

  await assert.rejects(
    store.commit({ "call:c1": { id: "c1", state: "stale" } }, { expectedVersion: 0 }),
    conflict,
  );
  assert.deepEqual((await store.load()).records, { "call:c1": { id: "c1" } });

  storage.failKey = "call:boom";
  await assert.rejects(
    store.commit(
      { "call:c1": { id: "c1", state: "good" }, "call:boom": { id: "boom" } },
      { expectedVersion: 1 },
    ),
    /actor storage boom/,
  );
  storage.failKey = null;
  const loaded = await store.load();
  assert.equal(loaded.version, 1);
  assert.deepEqual(loaded.records, { "call:c1": { id: "c1" } });

  await assert.rejects(
    store.commit(
      { "call:c1": { id: "c1", state: "good" }, "call:bad": { nope: 1n } },
      { expectedVersion: 1 },
    ),
    TypeError,
  );
  assert.equal((await store.load()).version, 1);
});

test("actor store: commit starts all writes together, version check first, one failure fails all", async () => {
  const events = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const map = new Map();
  const storage = {
    async get(key) {
      return map.get(key);
    },
    async list() {
      return new Map();
    },
    async transaction(fn) {
      const snapshot = new Map(map);
      const releases = [];
      const txn = {
        get: async (key) => {
          events.push(`get:${key}`);
          return map.get(key);
        },
        put: (key, value) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          events.push(`put:${key}`);
          return new Promise((resolve, reject) => {
            releases.push(() => {
              inFlight -= 1;
              if (key.includes("boom")) reject(new Error("one put failed"));
              else {
                map.set(key, value);
                resolve();
              }
            });
          });
        },
        delete: async (key) => {
          map.delete(key);
        },
      };
      const pending = fn(txn).then(
        (value) => ({ value }),
        (error) => ({ error }),
      );
      // Release waits until all writes were started in the same turn.
      await new Promise((resolve) => setTimeout(resolve, 5));
      for (const release of releases.splice(0)) release();
      await new Promise((resolve) => setTimeout(resolve, 5));
      for (const release of releases.splice(0)) release();
      const outcome = await pending;
      if (outcome.error) {
        const error = outcome.error;
        map.clear();
        for (const [k, v] of snapshot) map.set(k, v);
        throw error;
      }
      return outcome.value;
    },
  };
  const store = new ActorStore({ storage });
  const saved = await store.commit(
    { "a": { n: 1 }, "b": { n: 2 }, "c": { n: 3 } },
    { expectedVersion: 0 },
  );
  assert.equal(saved.version, 1);
  assert.equal(maxInFlight, 3, "all puts were started before any finished");
  assert.equal(events[0], "get:__center_version", "version check happens first");

  events.length = 0;
  await assert.rejects(
    store.commit(
      { "x": { n: 1 }, "boom": { n: 2 }, "y": { n: 3 } },
      { expectedVersion: 1 },
    ),
    /one put failed/,
  );
  assert.equal(events[0], "get:__center_version");
  assert.equal(maxInFlight, 3);
});

test("actor store: a fresh store reads back records across list pages", async () => {
  const storage = new FakeActorStorage();
  const first = new ActorStore({ storage });
  const changed = {};
  for (let i = 0; i < 1005; i += 1) changed[`call:c${i}`] = { id: `c${i}` };
  await first.commit(changed, { expectedVersion: 0 });
  const second = new ActorStore({ storage });
  const loaded = await second.load();
  assert.equal(loaded.version, 1);
  assert.equal(Object.keys(loaded.records).length, 1005);
  assert.deepEqual(loaded.records["call:c1004"], { id: "c1004" });
});

test("sqlite store: a fresh store reads back the same state and version", async () => {
  await resetSqlite();
  try {
    const first = new SqliteStore();
    await first.commit(
      { "call:c1": { id: "c1", state: "queued" }, "cmd:cmd_1": { id: "cmd_1", phase: "due" } },
      { expectedVersion: 0 },
    );
    const second = new SqliteStore();
    const loaded = await second.load();
    assert.equal(loaded.version, 1);
    assert.deepEqual(loaded.records, {
      "call:c1": { id: "c1", state: "queued" },
      "cmd:cmd_1": { id: "cmd_1", phase: "due" },
    });
  } finally {
    await resetSqlite();
  }
});
