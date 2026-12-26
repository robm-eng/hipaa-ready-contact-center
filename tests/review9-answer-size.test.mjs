import test from "node:test";
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { createCenterCore } from "../lib/center/edge/core.mjs";
import { answerBytes, SMALL_ANSWER_BYTES } from "../lib/center/small-questions.mjs";
import { createHistoryWriter } from "../lib/history/writer.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { peoplePlans } from "../lib/center/people.mjs";
import { historyPlans } from "../lib/history/plans.mjs";

process.env.CC_PERSON_LOGIN = "0";

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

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
    return fn({
      get: async (key) => this.map.get(key),
      put: async (key, value) => this.map.set(key, value),
      delete: async (key) => this.map.delete(key),
      list: async (options) => this.list(options),
    });
  }
}

function memoryHistoryStore() {
  const rows = new Map();
  const audits = new Map();
  return {
    rows,
    audits,
    async write(entries) {
      for (const raw of entries) {
        const entry = JSON.parse(JSON.stringify(raw));
        if (entry.kind === "audit") audits.set(entry.id, entry);
        else rows.set(entry.id, entry);
      }
    },
    async read(ids) {
      return ids
        .map((id) => rows.get(id) ?? audits.get(id))
        .filter(Boolean)
        .map((entry) => JSON.parse(JSON.stringify(entry)));
    },
  };
}

function finishedHistoryRecords(count) {
  const engine = createCallEngine({
    settings: { autoRing: false, softphone: false, mode: "demo" },
  });
  const started = engine.enqueueInbound({
    caller_number: "+12125550100",
    queue_id: "q_intake",
  });
  const baseId = started.call.id;
  const snap = engine.snapshot({ view: false });
  const baseCall = {
    ...snap.calls.find((call) => call.id === baseId),
    state: "ended",
    connected_at: iso(NOW - 50_000),
    ended_at: iso(NOW),
    disposition: "Resolved",
  };
  const baseLegs = snap.legs
    .filter((leg) => leg.work_item_id === baseId)
    .map((leg) => ({ ...leg, state: "ended" }));
  const records = {};
  for (let i = 0; i < count; i += 1) {
    const id = `call_review9_finished_${String(i).padStart(4, "0")}`;
    records[`history:${id}`] = {
      id,
      finishedAt: NOW - 100_000 + i,
      call: { ...baseCall, id },
      legs: baseLegs.map((leg) => ({ ...leg, work_item_id: id })),
    };
  }
  for (let i = 0; i < 40; i += 1) {
    const id = `audit:${String(i + 1).padStart(6, "0")}`;
    records[`history:audit:${String(i + 1).padStart(6, "0")}`] = {
      id,
      kind: "audit",
      finishedAt: NOW - 5000 + i,
      audit: {
        userId: "person_admin",
        role: "admin",
        action: "user.created",
        resource: `person_${i}`,
        detail: "",
        at: iso(NOW - 5000 + i),
      },
    };
  }
  return records;
}

async function livePeopleRecords() {
  const store = new MemoryStore({
    records: seedCallRecords({ mode: "demo", softphone: false, autoRing: false }),
  });
  const center = await openCenter({
    store,
    plans: { ...peoplePlans(), ...historyPlans() },
    clock: () => NOW,
  });
  const first = await center.submit({
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    password_hash: "hash-avery",
    password_salt: "salt-avery",
  });
  assert.equal(first.result?.ok, true, JSON.stringify(first.result));
  for (let i = 0; i < 39; i += 1) {
    const added = await center.submit({
      type: "access.addPerson",
      session_id: first.result.session_id,
      username: `staff.${String(i).padStart(2, "0")}`,
      display_name: `Staff ${String(i).padStart(2, "0")}`,
      role: i < 4 ? "supervisor" : "agent",
      ...(i < 4 ? { profile: "none" } : { profile: "new", line_ids: ["q_intake"] }),
      password_hash: `hash-staff-${i}`,
      password_salt: `salt-staff-${i}`,
    });
    assert.equal(added.result?.ok, true, JSON.stringify(added.result));
  }
  const records = center.read();
  const audits = Object.entries(records)
    .filter(([key, value]) => key.startsWith("history:audit:") && value?.kind === "audit")
    .map(([, value]) => ({ id: value.id, finishedAt: value.finishedAt }));
  await center.submit({ type: "history.written", internal: true, written: audits });
  const live = center.read();
  const persons = Object.keys(live).filter((key) => key.startsWith("person:")).length;
  assert.equal(persons, 40);
  return live;
}

async function liveActiveCallRecords(count = 20) {
  const store = new MemoryStore({
    records: seedCallRecords({ mode: "demo", softphone: false, autoRing: false }),
  });
  const center = await openCenter({ store, plans: callPlans(), clock: () => NOW });
  for (let i = 0; i < count; i += 1) {
    await center.submit({
      id: `evt-review9-init-${i}`,
      type: "call.inboundInitiated",
      callControlId: `cc-review9-${i}`,
      from: `+1415555${String(1000 + i).padStart(4, "0")}`,
      to: "+12028675300",
    });
  }
  const live = center.read();
  assert.equal(Object.keys(live).filter((key) => key.startsWith("call:")).length, 20);
  return live;
}

function instrumentAsk(core) {
  const rawAsk = core.ask.bind(core);
  const seen = [];
  core.ask = async (name, args) => {
    const answer = await rawAsk(name, args);
    seen.push({ name, args: args ?? {}, bytes: answerBytes(answer) });
    return answer;
  };
  return seen;
}

test("review9 e: history writer drains 2,000 finished calls and 40 audit rows in small actor answers", async () => {
  const records = {
    settings: { autoRing: false, softphone: false, mode: "demo" },
    ...finishedHistoryRecords(2000),
  };
  const core = await createCenterCore({
    storage: new FakeActorStorage(),
    clock: () => NOW,
  });
  await core.submit({ id: "evt-review9-e-seed", type: "app.bootstrap", internal: true, records });
  const seen = instrumentAsk(core);
  const store = memoryHistoryStore();
  const writer = createHistoryWriter({
    center: {
      submit: (event) => core.submit(event),
      ask: (name, args) => core.ask(name, args),
    },
    store,
    clock: () => NOW,
    logger: { warn() {} },
  });
  const result = await writer.runOnce(NOW);
  const pending = await core.ask("pendingHistory", { count: true });
  const pendingCount = Array.isArray(pending) ? pending.length : Number(pending?.count ?? 0);
  assert.equal(pendingCount, 0, "all pending rows are gone after the drain");
  assert.equal(store.rows.size, 2000);
  assert.equal(store.audits.size, 40);
  assert.deepEqual(
    { written: result.written, removed: result.removed, failed: result.failed },
    { written: 2040, removed: 2040, failed: 0 },
  );
  assert.ok(seen.length > 0, "the writer asked the Center for work");
  const largest = Math.max(...seen.map((entry) => entry.bytes));
  assert.ok(
    largest <= SMALL_ANSWER_BYTES,
    `largest actor answer ${largest} bytes stays in the ${SMALL_ANSWER_BYTES}-byte budget`,
  );
});

test("review9 e: full answer with 2,000 finished calls, 40 people and 20 active calls stays small and short", async (t) => {
  const people = await livePeopleRecords();
  const calls = await liveActiveCallRecords(20);
  const records = { ...calls, ...people, ...finishedHistoryRecords(2000) };
  const core = await createCenterCore({
    storage: new FakeActorStorage(),
    clock: () => NOW,
  });
  await core.submit({ id: "evt-review9-e-seed", type: "app.bootstrap", internal: true, records });
  const seen = instrumentAsk(core);
  const store = memoryHistoryStore();
  const writer = createHistoryWriter({
    center: {
      submit: (event) => core.submit(event),
      ask: (name, args) => core.ask(name, args),
    },
    store,
    clock: () => NOW,
    logger: { warn() {} },
  });
  await writer.runOnce(NOW);
  const pending = await core.ask("pendingHistory", { count: true });
  assert.equal(Array.isArray(pending) ? pending.length : pending.count, 0);
  assert.ok(seen.every((entry) => entry.bytes <= SMALL_ANSWER_BYTES));
  assert.equal(store.rows.size, 2000);
  assert.equal(store.audits.size, 40);

  const started = performance.now();
  const answer = await core.changes(0, null);
  const holdMs = performance.now() - started;
  const bytes = answerBytes(answer);
  const historyKeys = Object.keys(answer.records).filter((key) => key.startsWith("history:"));
  assert.equal(answer.full, true);
  assert.equal(historyKeys.length, 0, "finished calls are not in the full answer after the history write");
  assert.ok(
    Object.keys(answer.records).some((key) => key.startsWith("person:")),
    "people are in the full answer",
  );
  assert.equal(
    Object.keys(answer.records).filter((key) => key.startsWith("call:")).length,
    20,
    "active calls are in the full answer",
  );
  assert.ok(bytes < 512 * 1024, `full answer ${bytes} bytes stays under 512 KB`);
  assert.ok(holdMs < 1000, `full answer holds Center ${holdMs.toFixed(2)} ms (under 1 s)`);
  t.diagnostic(
    `full answer: ${bytes} bytes, ${Object.keys(answer.records).length} records, hold ${holdMs.toFixed(2)} ms, largest ask ${Math.max(...seen.map((entry) => entry.bytes))} bytes`,
  );
});
