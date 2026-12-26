import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import os from "node:os";
import path from "node:path";
import { createFakeClock, createLocalCenter } from "../lib/center/edge/local.mjs";
import {
  hostedHistoryStore,
  resetHostedHistoryWarning,
} from "../lib/center/edge/history.mjs";
import { readFinishedCalls } from "../lib/history/read.mjs";
import {
  assertExecNoExtraArgs,
  assertNoSqlTransactionControl,
  assertSqlBindings,
  enableSqlForeignKeys,
} from "../lib/center/edge/sql-rules.mjs";

async function tempFile(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-center-history-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, "root.json");
}

// Fake of the platform's SqlDatabase binding: prepare().bind() plus batch().
// Backed by an in-memory SQLite database so the adapters are exercised for real.
function fakeSqlDatabase() {
  const db = new DatabaseSync(":memory:");
  enableSqlForeignKeys(db);
  db.exec(readFileSync("migrations/014_call_history.sql", "utf8"));
  db.exec(readFileSync("migrations/030_reports.sql", "utf8"));
  db.exec(`create table if not exists audit_log (
    id integer primary key autoincrement,
    audit_key text unique,
    user_id text,
    role text,
    action text not null,
    resource text,
    detail text,
    ip text,
    created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`);
  const runStatement = (sql, stmt, params) => {
    assertNoSqlTransactionControl(sql);
    assertSqlBindings(params);
    if (/^\s*select\b/i.test(sql)) {
      return { results: stmt.all(...params), success: true, meta: { changes: 0 } };
    }
    const info = stmt.run(...params);
    return { results: [], success: true, meta: { changes: Number(info.changes ?? 0) } };
  };
  const binding = {
    prepare(rawSql) {
      const sql = String(rawSql).replace(/\bnow\(\)/gi, "'2026-01-01T00:00:00.000Z'");
      const stmt = db.prepare(sql);
      const bound = (params) => ({
        async all() {
          return runStatement(sql, stmt, params);
        },
        async run() {
          return runStatement(sql, stmt, params);
        },
        async first() {
          assertNoSqlTransactionControl(sql);
          assertSqlBindings(params);
          return stmt.get(...params) ?? null;
        },
        _run() {
          return runStatement(sql, stmt, params);
        },
        get __text() {
          return sql;
        },
        get __params() {
          return params;
        },
        get __owner() {
          return binding;
        },
      });
      const base = {
        bind(...params) {
          return bound(params);
        },
        async all(...params) {
          assertNoSqlTransactionControl(sql);
          assertSqlBindings(params);
          return runStatement(sql, stmt, params);
        },
        async run(...params) {
          assertNoSqlTransactionControl(sql);
          assertSqlBindings(params);
          return runStatement(sql, stmt, params);
        },
        get __text() {
          return sql;
        },
        get __params() {
          return [];
        },
        get __owner() {
          return binding;
        },
      };
      return base;
    },
    async batch(statements) {
      if (!Array.isArray(statements)) {
        throw new TypeError("batch requires an array of prepared statements");
      }
      if (statements.length === 0) return [];
      for (const statement of statements) {
        assertNoSqlTransactionControl(statement?.__text);
        assertSqlBindings(statement?.__params ?? []);
        if (statement?.__owner !== binding) {
          throw new Error(
            "env.<DB>.batch() accepts only statements created by this database's prepare().",
          );
        }
      }
      db.exec("begin immediate");
      try {
        const out = statements.map((statement) => statement._run());
        db.exec("commit");
        return out;
      } catch (error) {
        try {
          db.exec("rollback");
        } catch {
          // Keep the original failure.
        }
        throw error;
      }
    },
    async exec(sql) {
      assertExecNoExtraArgs(arguments.length);
      assertNoSqlTransactionControl(sql);
      db.exec(sql);
    },
  };
  return binding;
}

function pendingHistoryFixture() {
  const finishedAt = 1_700_000_000_000;
  const at = new Date(finishedAt).toISOString();
  return {
    settings: { autoRing: false, softphone: false, mode: "demo" },
    "history:call_hist_done": {
      id: "call_hist_done",
      finishedAt,
      call: {
        id: "call_hist_done",
        direction: "inbound",
        state: "ended",
        queue_id: "q_intake",
        agent_id: "agt_maya",
        caller_number: "+14155550181",
        caller_label: "Jordan Alvarez",
        contact_id: "con_jordan",
        created_at: new Date(finishedAt - 60_000).toISOString(),
        connected_at: new Date(finishedAt - 50_000).toISOString(),
        ended_at: at,
        disposition: "Resolved",
      },
      legs: [
        {
          id: "leg_hist_done",
          work_item_id: "call_hist_done",
          call_control_id: "cc_hist_done",
          leg_role: "customer",
          state: "ended",
        },
      ],
    },
    "history:audit:000001": {
      id: "audit:000001",
      kind: "audit",
      finishedAt,
      audit: {
        userId: "person_admin",
        role: "admin",
        action: "user.created",
        resource: "new.user",
        detail: "Created first admin user new.user",
        at,
      },
    },
  };
}

function pendingKeys(records) {
  return Object.keys(records)
    .filter((key) => key.startsWith("history:"))
    .sort();
}

test("hosted history: no SQLDB binding means no store, and both actors warn only once", async () => {
  resetHostedHistoryWarning();
  const warnings = [];
  const logger = {
    warn(code, extra) {
      warnings.push({ code, ...(extra ?? {}) });
    },
  };
  try {
    const centerSide = hostedHistoryStore({ env: {}, logger });
    const senderSide = hostedHistoryStore({ env: {}, logger });
    assert.equal(centerSide, null);
    assert.equal(senderSide, null);
    assert.equal(warnings.length, 1, "one warning across both actor constructors");
    assert.equal(warnings[0].code, "center_history_store_missing");

    resetHostedHistoryWarning();
    const legacyEnv = {
      TELNYX_RUNTIME_BINDINGS: JSON.stringify([
        { type: "sqldb", binding: "DB", namespace_id: "00000000-0000-4000-8000-000000000003" },
      ]),
    };
    assert.equal(
      hostedHistoryStore({ env: legacyEnv, logger }),
      null,
      "an actor gets history through env.DB, not the runtime SQL RPC variables",
    );
    assert.equal(warnings.length, 2, "one warning after the reset, once for both constructors");

    resetHostedHistoryWarning();
    const db = fakeSqlDatabase();
    const store = hostedHistoryStore({ env: { DB: db }, logger });
    assert.ok(store, "an env.DB SqlDatabase binding gets a history store");
    assert.equal(typeof store.write, "function");
    assert.equal(typeof store.read, "function");
    assert.equal(typeof store.readAll, "function");
    assert.equal(store.constructor.name, "SqliteHistoryStore");
    assert.equal(warnings.length, 2, "no warning when the binding is present");
    const fixture = pendingHistoryFixture();
    await store.write([
      fixture["history:call_hist_done"],
      fixture["history:audit:000001"],
    ]);
    const back = await store.read(["call_hist_done", "audit:000001"]);
    assert.deepEqual(back.map((entry) => entry.id).sort(), ["audit:000001", "call_hist_done"]);
    const call = back.find((entry) => entry.id === "call_hist_done");
    assert.equal(call.call.disposition, "Resolved");
    assert.deepEqual(call.legs.map((leg) => leg.id), ["leg_hist_done"]);
    assert.equal(back.find((entry) => entry.id === "audit:000001").audit.action, "user.created");
  } finally {
    resetHostedHistoryWarning();
  }
});

test("history without a database: rows stay in the Center and calls still go on", async (t) => {
  const file = await tempFile(t);
  const clock = createFakeClock(1_700_000_000_000);
  const executed = [];
  const local = createLocalCenter({
    file,
    secret: "test-secret",
    clock: clock.now,
    timers: clock,
    plans: {
      "test.ping": () => ({
        commands: [
          {
            command: "answer",
            callId: "call_x",
            params: { type: "answer", sessionId: "call_x", callControlId: "cc_x" },
          },
        ],
        result: { ok: true },
      }),
    },
    execute: async (row) => {
      executed.push(row.id);
      return { ok: true };
    },
  });
  t.after(() => local.close());

  await local.centerActor.call("submit", {
    type: "app.bootstrap",
    internal: true,
    records: pendingHistoryFixture(),
  });
  assert.equal(local.historyWriter, null, "no store, no writer");
  const before = await local.centerActor.call("work", clock.now());
  assert.equal(before.hasHistory, false, "pending rows do not loop the sender without a store");
  assert.equal(before.hasCommands, false);

  await local.centerActor.call("submit", { type: "test.ping" });
  const sent = await local.senderOnce(clock.now());
  assert.deepEqual(executed, ["cmd_1"], "a saved command still goes out");
  assert.equal(sent.results[0].phase, "sent");
  assert.deepEqual(pendingKeys(local.core.read()), [
    "history:audit:000001",
    "history:call_hist_done",
  ]);
  const finished = await readFinishedCalls({ store: null, records: local.core.read() });
  assert.deepEqual(finished.calls.map((call) => call.id), ["call_hist_done"]);

  // Nothing another sender turn does marks the rows moved.
  await local.senderOnce(clock.now());
  assert.deepEqual(pendingKeys(local.core.read()), [
    "history:audit:000001",
    "history:call_hist_done",
  ]);
});

test("history outage: a store down for an hour keeps rows in the Center and drains them once when back", async (t) => {
  const file = await tempFile(t);
  const start = 1_700_000_000_000;
  const hour = 60 * 60 * 1000;
  const clock = createFakeClock(start);
  const rows = new Map();
  const writes = [];
  const warnings = [];
  let down = true;
  const store = {
    async write(entries) {
      writes.push(entries.map((entry) => entry.id));
      if (down) {
        throw Object.assign(new Error("database unavailable"), { code: "SQLDB_UNAVAILABLE" });
      }
      for (const entry of entries) rows.set(entry.id, JSON.parse(JSON.stringify(entry)));
    },
    async read(ids) {
      if (down) {
        throw Object.assign(new Error("database unavailable"), { code: "SQLDB_UNAVAILABLE" });
      }
      return ids
        .map((id) => rows.get(id))
        .filter(Boolean)
        .map((entry) => JSON.parse(JSON.stringify(entry)));
    },
    async readAll() {
      return [...rows.values()].map((entry) => JSON.parse(JSON.stringify(entry)));
    },
  };
  const local = createLocalCenter({
    file,
    secret: "test-secret",
    clock: clock.now,
    timers: clock,
    historyStore: store,
    logs: {
      warn(code, extra) {
        warnings.push({ event: code, ...(extra ?? {}) });
      },
    },
  });
  t.after(() => local.close());
  await local.centerActor.call("submit", {
    type: "app.bootstrap",
    internal: true,
    records: pendingHistoryFixture(),
  });

  let elapsed = 0;
  // A failing history store backs off from 1 s doubling per failure, so the
  // sender alarm follows the retry moment instead of waking every second.
  const failures = [
    [0, 1000],
    [10 * 60 * 1000, 2000],
    [30 * 60 * 1000, 4000],
    [59 * 60 * 1000, 8000],
  ];
  for (const [offset, retryWait] of failures) {
    await clock.advance(offset - elapsed);
    elapsed = offset;
    const now = clock.now();
    const result = await local.senderActor.call("alarm");
    const historyHook = result.hooks.find(
      (entry) => entry && typeof entry === "object" && "written" in entry,
    );
    assert.deepEqual(historyHook, { written: 0, removed: 0, failed: 2 });
    assert.equal(result.rows, 0, "history failure never blocks another command");
    assert.deepEqual(pendingKeys(local.core.read()), [
      "history:audit:000001",
      "history:call_hist_done",
    ], "rows stay in the Center and are never marked moved");
    assert.equal(rows.size, 0);
    const work = await local.centerActor.call("work", now);
    assert.equal(work.hasHistory, true, "the sender keeps retrying the pending rows");
    assert.equal(
      await local.senderStorage.getAlarm(),
      now + retryWait,
      `history retry waits ${retryWait} ms after this failure`,
    );
  }
  const writeWarnings = warnings.filter((entry) => entry.event === "history_write_failed");
  assert.equal(writeWarnings.length, 4);
  assert.equal(writeWarnings[0].message, "database unavailable");
  assert.equal(typeof writeWarnings[0].status, "number");

  down = false;
  await clock.advance(hour - elapsed);
  const recoveredAt = clock.now();
  const recovered = await local.senderActor.call("alarm");
  const recoveredHook = recovered.hooks.find(
    (entry) => entry && typeof entry === "object" && "written" in entry,
  );
  assert.deepEqual(recoveredHook, { written: 2, removed: 2, failed: 0 });
  assert.deepEqual(pendingKeys(local.core.read()), [], "Center marked the rows moved only after readback");
  assert.equal(rows.size, 2);
  const finished = await readFinishedCalls({ store, records: local.core.read() });
  assert.deepEqual(finished.calls.map((call) => call.id), ["call_hist_done"]);
  assert.equal(rows.get("audit:000001").audit.action, "user.created");

  const after = await local.centerActor.call("work", recoveredAt);
  assert.equal(after.hasHistory, false);
  assert.equal(await local.senderStorage.getAlarm(), null);
  const writesBefore = writes.length;
  const rerun = await local.senderActor.call("alarm");
  const rerunHook = rerun.hooks.find(
    (entry) => entry && typeof entry === "object" && "written" in entry,
  );
  assert.deepEqual(rerunHook, { written: 0, removed: 0, failed: 0 });
  assert.equal(writes.length, writesBefore, "a recovered store is never written twice");
  assert.equal(rows.size, 2);
});
