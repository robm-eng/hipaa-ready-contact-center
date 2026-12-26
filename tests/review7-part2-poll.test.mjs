import test from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { createCenterCore } from "../lib/center/edge/core.mjs";
import { transferRecordPlans } from "../lib/center/edge/transfer-records.mjs";
import { createSqliteBinding } from "../scripts/changeover-db.mjs";

class MemoryStorage {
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
    return fn(this);
  }
}

test("review 7 part 2: changeover request polling reads SQL at most once per 15 seconds", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(`create table changeover_requests (
    id text primary key, kind text not null, created_at text not null,
    state text not null default 'open', count integer, hash text, error text, finished_at text
  )`);
  const binding = createSqliteBinding(db);
  let reads = 0;
  const counted = {
    prepare(text) {
      const statement = binding.prepare(text);
      const originalAll = statement.all.bind(statement);
      statement.all = async () => {
        reads += 1;
        return originalAll();
      };
      return statement;
    },
    batch(statements) {
      return binding.batch(statements);
    },
  };
  const t0 = Date.parse("2026-12-25T12:00:00.000Z");
  const core = createCenterCore({
    storage: new MemoryStorage(),
    clock: () => t0,
    plans: transferRecordPlans(),
    env: { DB: counted, CC_PERSON_LOGIN: "0", COPY_OF_LIVE: "0" },
  });
  const first = await core.runDue(t0);
  assert.equal(first.changeover.ran, false);
  const second = await core.runDue(t0 + 1000);
  assert.equal(second.changeover.ran, false);
  await binding.close();
  assert.equal(reads, 1);
});
