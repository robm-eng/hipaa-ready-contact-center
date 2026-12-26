import test from "node:test";
import assert from "node:assert/strict";
import { batchSql, sql } from "../lib/db.mjs";
import { SqliteHistoryStore } from "../lib/history/store.mjs";
import { callFacts } from "../lib/history/facts.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { answerQuestion } from "../lib/center/questions.mjs";
import { runRetention } from "../lib/retention.mjs";
import { retentionDraftsPlan, retentionPlan } from "../lib/center/retention.mjs";

const BASE = {
  direction: "inbound",
  created_at: "2026-12-24T14:00:00.000Z",
  queue_id: "line_intake",
  queue_entered_at: "2026-12-24T14:00:00.000Z",
  connected_at: "2026-12-24T14:00:18.000Z",
  agent_id: "maya",
  disposition: "Resolved",
  caller_label: "Private Caller",
  caller_number: "+15550199",
  wrap_notes: "private notes",
  parts: [
    {
      id: "part_1",
      seq: 1,
      agent_id: "maya",
      name: "Maya",
      role: "owner",
      started_at: "2026-12-24T14:00:18.000Z",
      ended_at: "2026-12-24T14:07:24.000Z",
      outcome: "Resolved",
      recorded_at: "2026-12-24T14:07:59.000Z",
    },
  ],
  waits: [
    {
      line_id: "line_intake",
      line_name: "Intake",
      entered_at: "2026-12-24T14:00:00.000Z",
      ended_at: "2026-12-24T14:00:18.000Z",
      how: "answered",
    },
  ],
};

function call(id, endedAt, extra = {}) {
  return { ...BASE, id, ended_at: endedAt, ...extra };
}

function entry(callObject, legs = []) {
  return {
    id: callObject.id,
    finishedAt: Date.parse(callObject.ended_at),
    call: callObject,
    legs,
  };
}

async function reset() {
  await sql("delete from call_history_legs").catch(() => {});
  await sql("delete from call_history").catch(() => {});
  await sql("delete from shift_log").catch(() => {});
}

test("report storage: write stores compact facts and the ended_at index; readFactsBetween uses only facts", async () => {
  await reset();
  try {
    const store = new SqliteHistoryStore();
    const early = call("call_early", "2026-12-23T23:59:59.000Z");
    const inside = call("call_inside", "2026-12-24T15:00:00.000Z");
    const late = call("call_late", "2026-12-25T00:00:00.000Z");
    await store.write([
      entry(early, [{ id: "leg_early", work_item_id: early.id }]),
      entry(inside, [{ id: "leg_inside", work_item_id: inside.id }]),
      entry(late, [{ id: "leg_late", work_item_id: late.id }]),
    ]);

    const stored = await sql("select call_id, facts from call_history where call_id = ?", [
      "call_inside",
    ]);
    assert.equal(stored.length, 1);
    assert.deepEqual(JSON.parse(stored[0].facts), callFacts(inside));
    const raw = JSON.stringify(stored[0].facts);
    assert.equal(raw.includes("Private Caller"), false);
    assert.equal(raw.includes("+15550199"), false);
    assert.equal(raw.includes("private notes"), false);

    const indexes = await sql(
      "select name from sqlite_master where type = 'index' and name = 'call_history_ended_call_idx'",
    );
    assert.equal(indexes.length, 1);

    const from = Date.parse("2026-12-24T00:00:00.000Z");
    const to = Date.parse("2026-12-25T00:00:00.000Z");
    const facts = await store.readFactsBetween(from, to);
    assert.deepEqual(facts.map((row) => row.id), ["call_inside"]);
    assert.deepEqual(facts[0], callFacts(inside));
  } finally {
    await reset();
  }
});

test("report storage: rows without facts are rebuilt by id, not rewritten, and only facts are read in range", async () => {
  await reset();
  try {
    const setup = new SqliteHistoryStore();
    const old = call("call_old", "2026-12-20T10:00:00.000Z");
    const plain = call("call_plain", "2026-12-24T11:00:00.000Z");
    const other = call("call_other", "2026-12-24T12:00:00.000Z");
    await setup.write([entry(old), entry(plain), entry(other)]);
    await sql("update call_history set facts = null where call_id = ?", ["call_plain"]);
    await sql("update call_history set facts = ? where call_id = ?", [
      "not-json",
      "call_other",
    ]);

    const queries = [];
    const store = new SqliteHistoryStore({
      execute: async (statements) => {
        queries.push(...statements.map((statement) => ({ ...statement })));
        return batchSql(statements);
      },
    });
    const from = Date.parse("2026-12-24T00:00:00.000Z");
    const to = Date.parse("2026-12-25T00:00:00.000Z");
    const facts = await store.readFactsBetween(from, to);
    assert.deepEqual(facts.sort((a, b) => a.id.localeCompare(b.id)), [callFacts(plain), callFacts(other)].sort((a, b) => a.id.localeCompare(b.id)));

    const wideReads = queries.filter(
      (statement) =>
        /from call_history\b/i.test(statement.sql) &&
        /call_data|leg_data/i.test(statement.sql) &&
        !/call_id in \(/i.test(statement.sql),
    );
    assert.deepEqual(wideReads, [], "never reads call_data or legs for the whole range");
    const rangeRead = queries.find((statement) => /where ended_at >= \?/i.test(statement.sql));
    assert.ok(rangeRead);
    assert.equal(/call_data/i.test(rangeRead.sql), false);
    const fallback = queries.find(
      (statement) => /select call_id, finished_at, call_data from call_history/i.test(statement.sql),
    );
    assert.ok(fallback);
    assert.ok(String(fallback.sql).includes("call_id in ("));

    const still = await sql("select facts from call_history where call_id = ?", ["call_plain"]);
    assert.equal(still[0].facts, null, "missing facts are not written back");
    const malformed = await sql("select facts from call_history where call_id = ?", ["call_other"]);
    assert.equal(malformed[0].facts, "not-json", "malformed facts are not rewritten");
  } finally {
    await reset();
  }
});

test("report storage: readFactsBetween pages 1500 rows at a time and cuts each trip under 4 MiB of facts", async () => {
  await reset();
  try {
    const store = new SqliteHistoryStore();
    const entries = [];
    const base = Date.parse("2026-12-24T00:00:00.000Z");
    for (let index = 0; index < 1600; index += 1) {
      const at = new Date(base + index * 1000).toISOString();
      entries.push(entry(call(`call_page_${String(index).padStart(4, "0")}`, at)));
    }
    for (let index = 0; index < entries.length; index += 200) {
      await store.write(entries.slice(index, index + 200));
    }
    let pageReads = 0;
    const spy = new SqliteHistoryStore({
      execute: async (statements) => {
        for (const statement of statements) {
          if (
            /select call_id, ended_at, facts/i.test(statement.sql) &&
            /where ended_at >= \?/i.test(statement.sql)
          ) {
            pageReads += 1;
            assert.deepEqual(statement.params.slice(-3), [1501, 1500, 4 * 1024 * 1024]);
          }
        }
        return batchSql(statements);
      },
    });
    const facts = await spy.readFactsBetween(base - 1, base + 1600 * 1000 + 1);
    assert.equal(facts.length, 1600);
    assert.equal(pageReads, 2, `expected two 1500-row trips, got ${pageReads}`);

    // Six ~1 MB facts: each trip returns fewer rows so the facts it carries stay under 4 MiB.
    await reset();
    const bigBase = Date.parse("2026-12-25T00:00:00.000Z");
    for (let index = 0; index < 6; index += 1) {
      const endedAt = new Date(bigBase + index * 1000).toISOString();
      const id = `call_big_${index}`;
      await store.write([entry(call(id, endedAt))]);
      await sql("update call_history set facts = ? where call_id = ?", [
        JSON.stringify({ id, pad: "x".repeat(900 * 1024) }),
        id,
      ]);
    }
    let bigTrips = 0;
    const bigSpy = new SqliteHistoryStore({
      execute: async (statements) => {
        const results = await batchSql(statements);
        for (const result of results) {
          const rows = result?.results ?? [];
          if (rows.length === 0 || !Object.hasOwn(rows[0], "facts")) continue;
          bigTrips += 1;
          const bytes = rows.reduce((sum, row) => sum + Buffer.byteLength(String(row.facts ?? "")), 0);
          assert.ok(bytes < 4 * 1024 * 1024, `trip carries ${bytes} fact bytes`);
          assert.ok(rows.length <= 1500);
        }
        return results;
      },
    });
    const bigFacts = await bigSpy.readFactsBetween(bigBase - 1, bigBase + 60000);
    assert.equal(bigFacts.length, 6);
    assert.ok(bigTrips >= 2, `expected the 4 MiB cap to split the read, got ${bigTrips} trips`);
  } finally {
    await reset();
  }
});

test("report storage: Center question returns only callFacts of ended calls, never live calls or state", async () => {
  const live = call("call_live", null, {
    state: "bridged",
    connected_at: "2026-12-24T14:00:18.000Z",
    caller_label: "Live Secret",
  });
  delete live.ended_at;
  const waitingOutcome = call("call_waiting", "2026-12-24T14:10:00.000Z", {
    state: "ended",
    disposition: null,
    parts: [{ ...BASE.parts[0], ended_at: "2026-12-24T14:10:00.000Z", outcome: null, recorded_at: null }],
  });
  const pending = call("call_pending", "2026-12-24T14:20:00.000Z", {
    state: "ended",
    caller_label: "Pending Secret",
  });
  const store = new MemoryStore({
    records: {
      "call:call_live": live,
      "call:call_waiting": waitingOutcome,
      "history:call_pending": { id: "call_pending", call: pending, legs: [{ id: "leg_pending" }], finishedAt: 123 },
      "history:shift:000001": { id: "shift:000001", kind: "shift", finishedAt: 456, shift: { agent_id: "maya", at: "2026-12-24T14:00:00.000Z", working: true } },
      "agent:maya": { id: "maya", status: "Available", display_name: "Maya Agent" },
      "agent:luis": { id: "luis", status: "Available", display_name: "Luis Agent" },
      "queue:line_intake": { id: "line_intake", name: "Intake Today" },
      "person:p_maya": { id: "p_maya", staff_id: "maya", display_name: "Maya Today", active: true },
      "draft:call_waiting:maya": { call_id: "call_waiting", notes: "private draft" },
      settings: { mode: "demo" },
    },
  });
  const center = await openCenter({ store, plans: {} });
  const result = await answerQuestion({ center }, "endedCallFacts");
  const facts = result.facts;
  assert.deepEqual(facts.map((row) => row.id).sort(), ["call_pending", "call_waiting"]);
  assert.equal(JSON.stringify(result).includes("Secret"), false);
  assert.equal(JSON.stringify(result).includes("private draft"), false);
  assert.equal("legs" in facts[0], false);
  assert.deepEqual(facts.find((row) => row.id === "call_waiting"), callFacts(waitingOutcome));
  assert.equal(facts.find((row) => row.id === "call_pending").final_result, "Resolved");
  assert.deepEqual(result.lines, { line_intake: "Intake Today" });
  assert.deepEqual(result.people, { maya: "Maya Today", luis: "Luis Agent" });
});

test("report storage: retention removes old call facts and old shifts, keeping recent ones", async () => {
  await reset();
  try {
    const now = Date.parse("2026-12-24T12:00:00.000Z");
    const oldCall = call("call_ret_old", "2026-11-01T12:00:00.000Z");
    const recentCall = call("call_ret_recent", "2026-12-20T12:00:00.000Z");
    const oldShiftAt = "2026-11-01T09:00:00.000Z";
    const recentShiftAt = "2026-12-23T09:00:00.000Z";
    const store = new SqliteHistoryStore();
    await store.write([
      entry(oldCall),
      entry(recentCall),
      {
        id: "shift:000001",
        kind: "shift",
        finishedAt: Date.parse(oldShiftAt),
        shift: { agent_id: "maya", at: oldShiftAt, working: true },
      },
      {
        id: "shift:000002",
        kind: "shift",
        finishedAt: Date.parse(recentShiftAt),
        shift: { agent_id: "maya", at: recentShiftAt, working: false },
      },
    ]);
    const state = {
      settings: { retentionDays: 30, redactAfterDays: 7 },
      "history:shift:000001": {
        id: "shift:000001",
        kind: "shift",
        finishedAt: Date.parse(oldShiftAt),
        shift: { agent_id: "maya", at: oldShiftAt, working: true },
      },
      "history:shift:000002": {
        id: "shift:000002",
        kind: "shift",
        finishedAt: Date.parse(recentShiftAt),
        shift: { agent_id: "maya", at: recentShiftAt, working: false },
      },
    };
    const app = {
      async ask() {
        return { snapshot: { settings: state.settings } };
      },
      async submit(event) {
        if (event.type === "app.retention") {
          return { result: retentionPlan(state, event).result };
        }
        return { result: retentionDraftsPlan(state, event).result };
      },
    };
    const result = await runRetention(now, { app });
    assert.equal(result.ok, true);
    const storedCalls = await sql("select call_id, facts from call_history");
    assert.deepEqual(storedCalls.map((row) => row.call_id), ["call_ret_recent"]);
    assert.deepEqual(JSON.parse(storedCalls[0].facts), callFacts(recentCall));
    const shifts = await sql("select shift_key from shift_log order by shift_key");
    assert.deepEqual(shifts.map((row) => row.shift_key), ["shift:000002"]);
    assert.equal(retentionPlan(state, { purgeCutoff: now - 30 * 86400000, redactCutoff: now - 7 * 86400000 }).changes["history:shift:000001"], null);
    assert.equal("history:shift:000002" in retentionPlan(state, { purgeCutoff: now - 30 * 86400000, redactCutoff: now - 7 * 86400000 }).changes, false);
  } finally {
    await reset();
  }
});
