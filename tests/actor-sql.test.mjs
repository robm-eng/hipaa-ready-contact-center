// Every SQL statement an actor can send runs against a plain node:sqlite
// database: only the release migrations, no extra SQL functions registered,
// and a binding with exactly the Telnyx SqlDatabase surface
// (prepare/bind/batch/all/first/run, with prepare().all/run/first).
import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { withActorEnv } from "../lib/center/edge/actor-env.mjs";
import { hostedHistoryStore } from "../lib/center/edge/history.mjs";
import { SqliteStore } from "../lib/center/store.mjs";
import { createHistoryWriter } from "../lib/history/writer.mjs";
import { insertRecordingRow, newRecordingRow, getRecordingRowByCall } from "../lib/recording/calls.mjs";
import { getRecordingSettings, saveRecordingSettings } from "../lib/recording/settings.mjs";
import { sqlBindingAdapter, processChangeoverRequests } from "../lib/center/changeover-requests.mjs";

function plainBinding() {
  const db = new DatabaseSync(":memory:");
  for (const file of readdirSync("migrations").filter((name) => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(`migrations/${file}`, "utf8"));
  }
  const boundInfo = new WeakMap();
  const resultOf = (stmt, params) => {
    const columns = typeof stmt.columns === "function" ? stmt.columns() : [];
    if (Array.isArray(columns) && columns.length > 0) {
      return { results: stmt.all(...params), success: true, meta: { changes: 0 } };
    }
    const info = stmt.run(...params);
    return { results: [], success: true, meta: { changes: Number(info.changes ?? 0) } };
  };
  const prepare = (text) => {
    const sqlText = String(text);
    const makeStmt = (params) => {
      const stmt = db.prepare(sqlText);
      return {
        all: async (...direct) => resultOf(stmt, direct.length ? direct : params),
        run: async (...direct) => resultOf(stmt, direct.length ? direct : params),
        first: async (...direct) => stmt.get(...(direct.length ? direct : params)) ?? null,
      };
    };
    const direct = makeStmt([]);
    const handle = {
      bind(...params) {
        const bound = makeStmt(params);
        boundInfo.set(bound, { sqlText, params });
        return bound;
      },
      all: (...params) => direct.all(...params),
      run: (...params) => direct.run(...params),
      first: (...params) => direct.first(...params),
    };
    return handle;
  };
  const binding = {
    prepare,
    async batch(statements) {
      return statements.map((statement) => {
        const info = boundInfo.get(statement);
        if (!info) throw new Error("batch needs bound prepared statements");
        return resultOf(db.prepare(info.sqlText), info.params);
      });
    },
  };
  return { binding, db };
}

function fixture() {
  const finishedAt = 1_700_000_000_000;
  const at = new Date(finishedAt).toISOString();
  const call = {
    id: "call_sql_1",
    direction: "inbound",
    state: "ended",
    queue_id: "q_intake",
    agent_id: "agt_maya",
    caller_number: "+14155550181",
    caller_label: "Jordan Alvarez",
    contact_id: "con_jordan",
    created_at: new Date(finishedAt - 60_000).toISOString(),
    ended_at: at,
    disposition: "Resolved",
  };
  return {
    call: {
      id: call.id,
      finishedAt,
      call,
      legs: [
        {
          id: "leg_sql_1",
          work_item_id: call.id,
          call_control_id: "cc_sql_1",
          leg_role: "customer",
          state: "ended",
        },
      ],
    },
    audit: {
      id: "audit:sql:1",
      kind: "audit",
      finishedAt,
      audit: {
        userId: "person_admin",
        role: "admin",
        action: "user.created",
        resource: "new.user",
        detail: "Created first admin user",
        at,
      },
    },
  };
}

test("actor SQL runs on plain node:sqlite with no extra functions", async () => {
  const { binding } = plainBinding();
  const env = { DB: binding };
  const sample = fixture();

  await withActorEnv(env, async () => {
    // history: call_history, call_history_legs, audit_log
    const store = hostedHistoryStore({ env, logger: { warn() {} } });
    assert.ok(store);
    await store.write([sample.call, sample.audit]);
    const back = await store.read([sample.call.id, sample.audit.id]);
    assert.deepEqual(back.map((entry) => entry.id).sort(), [sample.audit.id, sample.call.id]);
    assert.equal((await store.readAll()).length, 1);
    assert.equal((await store.readFiltered({ queueId: "q_intake" })).length, 1);
    assert.equal((await store.readWindow({}, { since: "2026-01-01T00:00:00.000Z" })).length, 1);

    // center_records and center_version
    const centerStore = new SqliteStore();
    const loaded = await centerStore.load();
    assert.equal(loaded.version, 0);
    assert.deepEqual(await centerStore.commit({ "settings": { mode: "demo" } }, { expectedVersion: 0 }), {
      version: 1,
    });
    const after = await centerStore.load();
    assert.equal(after.version, 1);
    assert.deepEqual(after.records.settings, { mode: "demo" });
    await centerStore.commit({ "settings": null }, { expectedVersion: 1 });

    // call_recordings and recording_settings
    const row = newRecordingRow({
      id: "rec_sql_1",
      callId: "call_sql_1",
      settings: { transcriptsEnabled: false, retentionDays: 30, transcribeEngine: "deepgram/nova-3-medical" },
      now: 1_700_000_000_000,
    });
    await insertRecordingRow(row);
    assert.equal((await getRecordingRowByCall("call_sql_1")).id, "rec_sql_1");
    const settings = await getRecordingSettings(env);
    assert.equal(settings.recordCalls, false);
    await saveRecordingSettings({ noticeText: "This call may be recorded." }, { env });

    // changeover_requests through the actor SQL adapter
    const adapter = sqlBindingAdapter(binding);
    await adapter.run(
      "insert into changeover_requests (id, kind, created_at, state) values (?, ?, ?, ?)",
      ["chg_sql_1", "check", new Date(1_700_000_000_000).toISOString(), "open"],
    );
    const result = await processChangeoverRequests({
      db: binding,
      center: { read: () => ({ settings: { mode: "demo" } }) },
      now: 1_700_000_001_000,
    });
    assert.equal(result.ran, true);
    assert.equal(result.kind, "check");
    assert.equal(result.state, "done");
  });
});

test("history_write_failed keeps the last 160 characters of the database message", async () => {
  const warnings = [];
  const writer = createHistoryWriter({
    center: {
      async ask() {
        return [fixture().call];
      },
      async submit() {
        return { result: { removed: 0 } };
      },
    },
    store: {
      async write() {
        throw Object.assign(
          new Error(`returned 500: error from upstream ${"x".repeat(200)} SQLITE_ERROR: no such function: now`),
          { status: 500 },
        );
      },
      async read() {
        return [];
      },
    },
    logger: { warn(code, extra) {
      warnings.push({ event: code, ...extra });
    } },
    clock: () => 1_700_000_000_000,
  });
  await writer.runOnce(1_700_000_000_000);
  const failed = warnings.find((entry) => entry.event === "history_write_failed");
  assert.ok(failed, "the write failure is logged");
  assert.equal(failed.message.length, 160);
  assert.match(failed.message, /SQLITE_ERROR: no such function: now$/);
  assert.doesNotMatch(failed.message, /^returned 500/);
});
