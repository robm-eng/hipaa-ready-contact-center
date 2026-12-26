import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  ChangeoverError,
  runChangeover,
  createHostedAdapter,
  createLocalAdapter,
} from "../scripts/changeover.mjs";
import { PATCH_TABLES, runChangeoverBack } from "../scripts/changeover-back.mjs";
import { applyMigrations } from "../scripts/changeover-db.mjs";
import { cleanupDir, createOldDatabase, FIXTURE_NOW, tempDir } from "./changeover-fixture.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const AS_OF = new Date(FIXTURE_NOW).toISOString();
const CLEAN_ENV = (() => {
  const env = { ...process.env };
  for (const key of [
    "TELNYX_API_KEY",
    "TELNYX_PUBLIC_KEY",
    "TELNYX_FAX_APPLICATION_ID",
    "TELNYX_MESSAGING_PROFILE_ID",
  ]) {
    delete env[key];
  }
  return env;
})();

function withTempFixture(name, options, fn) {
  const dir = tempDir();
  const path = join(dir, `${name}.sqlite`);
  try {
    const fixture = createOldDatabase(path, options);
    return Promise.resolve(fn({ dir, path, fixture })).finally(() => cleanupDir(dir));
  } catch (error) {
    cleanupDir(dir);
    throw error;
  }
}

async function withAdapter(path, options, fn) {
  const adapter = createLocalAdapter(path, options);
  try {
    return await fn(adapter);
  } finally {
    await adapter.close();
  }
}

function rows(adapter, table) {
  return adapter.query(`select * from ${table} order by rowid`, []);
}

function readCenterRows(adapter) {
  return adapter.query("select key, value, updated_at from center_records order by key", []);
}

function ageLiveCall(path, callId, iso) {
  const db = new DatabaseSync(path);
  try {
    const row = db.prepare("select data from runtime_calls where id = ?").get(callId);
    assert.ok(row, "fixture live call exists");
    const call = JSON.parse(row.data);
    for (const field of [
      "created_at",
      "updated_at",
      "ended_at",
      "connected_at",
      "queue_entered_at",
      "first_offered_at",
      "last_offered_at",
      "acceptance_started_at",
      "ivr_stuck_at",
      "staff_lost_at",
      "staff_connected_at",
      "stream_started_at",
      "stream_attempt_started_at",
      "relay_check_at",
      "offered_at",
      "queued_at",
    ]) {
      if (call[field] !== undefined && call[field] !== null) call[field] = iso;
    }
    db.prepare("update runtime_calls set data = ?, updated_at = ? where id = ?").run(
      JSON.stringify(call),
      iso,
      callId,
    );
  } finally {
    db.close();
  }
}

function addCallingCallback(path, callbackIso) {
  const db = new DatabaseSync(path);
  try {
    const callback = {
      id: "cb_calling_stale_1",
      phone: "+14155550199",
      name: "Made-up stale callback",
      reason: "Made-up",
      status: "calling",
      source_call_id: "call_waiting_1",
      call_id: "call_waiting_1",
      next_try_at: callbackIso,
      created_at: callbackIso,
      updated_at: callbackIso,
    };
    db.prepare("insert into runtime_callbacks (id, data, updated_at) values (?, ?, ?)").run(
      callback.id,
      JSON.stringify(callback),
      callbackIso,
    );
  } finally {
    db.close();
  }
}

function hasCenterTable(adapter) {
  return adapter
    .query("select name from sqlite_master where name = 'center_records'", [])
    .then((result) => result.length > 0);
}

function rpcForDb(db) {
  return async (request) => {
    if (request.kind === "query") {
      return { results: db.prepare(request.sql).all(...(request.params ?? [])) };
    }
    if (request.kind === "exec") {
      db.exec(request.sql);
      return { ok: true };
    }
    if (request.kind === "batch") {
      db.exec("begin immediate");
      try {
        const batch = request.statements.map((statement) => {
          const stmt = db.prepare(statement.sql);
          if (stmt.columns().length > 0) {
            return {
              results: stmt.all(...(statement.params ?? [])),
              meta: { changes: 0 },
            };
          }
          const info = stmt.run(...(statement.params ?? []));
          return { results: [], meta: { changes: Number(info.changes ?? 0) } };
        });
        db.exec("commit");
        return { batch };
      } catch (error) {
        try {
          db.exec("rollback");
        } catch {
          // keep the original failure
        }
        throw error;
      }
    }
    throw new Error(`unexpected rpc kind ${request.kind}`);
  };
}

test("dry run only reads: counts old rows, lists planned records and pending migrations, writes nothing", async () => {
  await withTempFixture("dry", {}, async ({ path }) => {
    await withAdapter(path, { readOnly: true }, async (adapter) => {
      const beforeTables = await adapter.query(
        "select name from sqlite_master where type = 'table' order by name",
        [],
      );
      const beforeState = await rows(adapter, "runtime_state");
      const report = await runChangeover({ adapter, apply: false, asOf: AS_OF });
      assert.equal(report.dryRun, true);
      assert.equal(report.changed, false);
      assert.equal(report.blocked, false);
      assert.equal(report.blockers.length, 0);
      assert.equal(report.wouldWrite, true);
      assert.equal(report.old.counts.runtime_calls, 1);
      assert.equal(report.old.counts.runtime_legs, 1);
      assert.equal(report.old.counts.runtime_callbacks, 2);
      assert.equal(report.old.counts.call_drafts, 1);
      assert.equal(report.old.counts.users, 1);
      assert.equal(report.old.runtime.stateVersion, 18);
      assert.ok(report.planned.total > 10, `expected >10 records, got ${report.planned.total}`);
      assert.equal(report.planned.byPrefix.history, 1);
      assert.equal(report.planned.byPrefix.callback, 2);
      assert.equal(report.planned.byPrefix.draft, 1);
      assert.deepEqual(report.migrations.pending, [
        "013_center_store.sql",
        "014_call_history.sql",
        "015_audit_history.sql",
        "016_recording.sql",
        "020_drop_supervisor_action_log.sql",
        "026_audit_activity.sql",
        "030_reports.sql",
        "031_changeover_requests.sql",
        "032_changeover_clear.sql",
      ]);
      assert.equal(report.center.present, false);
      assert.equal(report.center.records, 0);
      const afterTables = await adapter.query(
        "select name from sqlite_master where type = 'table' order by name",
        [],
      );
      assert.deepEqual(afterTables, beforeTables);
      assert.deepEqual(await rows(adapter, "runtime_state"), beforeState);
      assert.equal(afterTables.some((row) => row.name === "center_records"), false);
    });
  });
});

test("read-only adapters refuse writes for both local and hosted access", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "ro.sqlite");
    createOldDatabase(path);
    await withAdapter(path, { readOnly: true }, async (adapter) => {
      await assert.rejects(
        () => adapter.query("delete from runtime_calls"),
        (error) => error instanceof ChangeoverError && error.code === "READ_ONLY_ADAPTER",
      );
      await assert.rejects(
        () => adapter.batch([{ sql: "delete from runtime_calls", params: [] }]),
        (error) => error instanceof ChangeoverError && error.code === "READ_ONLY_ADAPTER",
      );
      await assert.rejects(
        () => adapter.exec("delete from runtime_calls"),
        (error) => error instanceof ChangeoverError && error.code === "READ_ONLY_ADAPTER",
      );
    });
    const db = new DatabaseSync(path);
    try {
      const hosted = createHostedAdapter({ rpcCall: rpcForDb(db), readOnly: true });
      await assert.rejects(
        () => hosted.query("delete from runtime_calls"),
        (error) => error instanceof ChangeoverError && error.code === "READ_ONLY_ADAPTER",
      );
      await assert.rejects(
        () => hosted.batch([{ sql: "delete from runtime_calls", params: [] }]),
        (error) => error instanceof ChangeoverError && error.code === "READ_ONLY_ADAPTER",
      );
      await assert.rejects(() => hosted.exec("delete from runtime_calls"), {
        code: "READ_ONLY_ADAPTER",
      });
      await assert.rejects(
        () => runChangeover({ adapter: hosted, apply: true, asOf: AS_OF }),
        (error) => error instanceof ChangeoverError && error.code === "READ_ONLY_ADAPTER",
      );
    } finally {
      db.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("real run writes Center records once, verifies counts and ten random records field by field, leaves old tables untouched, and a second run changes nothing", async () => {
  await withTempFixture("apply", {}, async ({ path }) => {
    await withAdapter(path, {}, async (adapter) => {
      const oldTables = [
        "runtime_state",
        "runtime_config",
        "app_snapshot",
        "runtime_calls",
        "runtime_legs",
        "runtime_callbacks",
        "telnyx_settings",
        "agent_endpoints",
        "number_routes",
        "softphone_presence",
        "call_drafts",
        "webhook_events",
        "softphone_relay_events",
        "branding_settings",
        "users",
        "auth_sessions",
        "audit_log",
        "messages",
        "message_threads",
        "patient_records",
        "referral_faxes",
        "number_inventory",
      ];
      const before = {};
      for (const table of oldTables) before[table] = await rows(adapter, table);

      const applied = await runChangeover({ adapter, apply: true, asOf: AS_OF });
      assert.equal(applied.ok, true);
      assert.equal(applied.dryRun, false);
      assert.equal(applied.changed, true);
      assert.equal(applied.noOp, false);
      assert.equal(applied.counts.version, 1);
      assert.equal(applied.counts.total, applied.planned.total + 1);
      assert.equal(applied.counts.byPrefix.changeover, 1);
      assert.equal(applied.sample.length, 10);
      assert.equal(new Set(applied.sample.map((item) => item.key)).size, 10);
      for (const item of applied.sample) {
        assert.equal(item.matched, true);
        assert.ok(item.fields > 0);
        assert.ok(item.source.length > 0);
      }
      assert.deepEqual(applied.migrations.appliedNow, [
        "013_center_store.sql",
        "014_call_history.sql",
        "015_audit_history.sql",
        "016_recording.sql",
        "020_drop_supervisor_action_log.sql",
        "026_audit_activity.sql",
        "030_reports.sql",
        "031_changeover_requests.sql",
        "032_changeover_clear.sql",
      ]);
      assert.deepEqual(applied.migrations.pending, []);

      const centerRows = await readCenterRows(adapter);
      assert.equal(centerRows.length, applied.counts.total);
      const records = Object.fromEntries(centerRows.map((row) => [row.key, JSON.parse(row.value)]));
      assert.equal(records.changeover.kind, "changeover");
      assert.equal(records.changeover.from, "ac93156");
      assert.equal(applied.sourceCommit, "ac93156");
      assert.equal(
        applied.storedFieldChanges.summary.preservedExtra.includes("calls.hangup_watches"),
        true,
      );
      assert.deepEqual(records["history:call_finished_1"].call.hangup_watches, []);
      assert.deepEqual(records["recording:settings"], {
        recordCalls: false,
        noticeText: "",
        version: 1,
      });
      assert.equal(records.changeover.asOf, FIXTURE_NOW);
      assert.equal(records.changeover.records, applied.planned.total);
      assert.equal(records["history:call_finished_1"].call.disposition, "Resolved");
      assert.equal(records["callback:cb_fixture_1"].status, "pending");
      assert.equal(records["callback:cb_fixture_2"].status, "cancelled");
      assert.equal(
        records["draft:call_finished_1:agt_maya"].notes,
        "Made-up note: caller needs a refill.",
      );
      assert.equal(records["leg:leg_finished_1_customer"], undefined);
      const migrations = await adapter.query("select name from schema_migrations order by name", []);
      assert.deepEqual(
        migrations.slice(-5).map((row) => row.name),
        [
          "020_drop_supervisor_action_log.sql",
          "026_audit_activity.sql",
          "030_reports.sql",
          "031_changeover_requests.sql",
          "032_changeover_clear.sql",
        ],
      );

      for (const table of oldTables) {
        assert.deepEqual(await rows(adapter, table), before[table], `${table} must stay untouched`);
      }

      const beforeCenter = await readCenterRows(adapter);
      const second = await runChangeover({ adapter, apply: true });
      assert.equal(second.changed, false);
      assert.equal(second.noOp, true);
      assert.equal(second.asOf, FIXTURE_NOW);
      assert.equal(second.counts.version, 1);
      assert.equal(second.sample.length, 10);
      assert.deepEqual(await readCenterRows(adapter), beforeCenter);
      assert.equal(Number((await rows(adapter, "runtime_state"))[0].version), 18);

      const dryAfter = await runChangeover({ adapter, apply: false });
      assert.equal(dryAfter.alreadyApplied, true);
      assert.equal(dryAfter.blocked, false);
      assert.equal(dryAfter.wouldWrite, false);
    });
  });
});

test("open calls block the dry run and stop a real run before any migration or write", async () => {
  for (const live of ["queued", "wrapup"]) {
    await withTempFixture(`live-${live}`, { live }, async ({ path, fixture }) => {
      await withAdapter(path, {}, async (adapter) => {
        const dry = await runChangeover({ adapter, apply: false, asOf: AS_OF });
        assert.equal(dry.blocked, true);
        assert.equal(dry.wouldWrite, false);
        assert.equal(dry.blockers.length, 1);
        assert.equal(dry.blockers[0].id, fixture.liveId);
        assert.equal(dry.blockers[0].state, live === "queued" ? "queued" : "ended");
        assert.equal(dry.migrations.pending.length, 9);
        assert.equal(
          (await adapter.query("select name from sqlite_master where name = 'center_records'", []))
            .length,
          0,
        );

        await assert.rejects(
          () => runChangeover({ adapter, apply: true, asOf: AS_OF }),
          (error) =>
            error instanceof ChangeoverError &&
            error.code === "LIVE_CALLS_PRESENT" &&
            error.details.blockers.length === 1,
        );
        assert.equal(
          (await adapter.query("select name from sqlite_master where name = 'center_records'", []))
            .length,
          0,
        );
        const migrations = await adapter.query("select name from schema_migrations", []);
        assert.equal(migrations.some((row) => row.name.startsWith("013")), false);
      });
    });
  }
});

test("old unfinished call is listed by id and state only, ends only when named stale, and recent or unknown names refuse before writes", async () => {
  const oldIso = new Date(FIXTURE_NOW - 12 * 60 * 60 * 1000).toISOString();
  await withTempFixture("stale-blocked", { live: "queued" }, async ({ path, fixture }) => {
    ageLiveCall(path, fixture.liveId, oldIso);
    await withAdapter(path, { readOnly: true }, async (adapter) => {
      const dry = await runChangeover({ adapter, apply: false, asOf: AS_OF });
      assert.equal(dry.blocked, true);
      assert.equal(dry.wouldWrite, false);
      assert.deepEqual(dry.blockers, [{ id: fixture.liveId, state: "queued" }]);
      assert.deepEqual(dry.staleCandidates, [{ id: fixture.liveId, state: "queued" }]);
      assert.deepEqual(Object.keys(dry.blockers[0]), ["id", "state"]);
      assert.deepEqual(Object.keys(dry.staleCandidates[0]), ["id", "state"]);
      const plannedDry = await runChangeover({
        adapter,
        apply: false,
        asOf: AS_OF,
        staleCalls: [fixture.liveId],
      });
      assert.equal(plannedDry.blocked, false);
      assert.equal(plannedDry.wouldWrite, true);
      assert.deepEqual(plannedDry.blockers, []);
      assert.deepEqual(plannedDry.staleCandidates, []);
    });
    await withAdapter(path, {}, async (adapter) => {
      await assert.rejects(
        () => runChangeover({ adapter, apply: true, asOf: AS_OF }),
        (error) => {
          assert.equal(error.code, "LIVE_CALLS_PRESENT");
          assert.match(error.message, new RegExp(`${fixture.liveId} \\(queued\\)`));
          assert.match(error.message, /Older than 6 hours/);
          assert.match(error.message, /--stale-call/);
          assert.doesNotMatch(error.message, /12025550103|Sam Brooks/);
          assert.deepEqual(error.details.blockers, [{ id: fixture.liveId, state: "queued" }]);
          assert.deepEqual(error.details.staleCandidates, [
            { id: fixture.liveId, state: "queued" },
          ]);
          return true;
        },
      );
      assert.equal(await hasCenterTable(adapter), false);
    });
  });

  await withTempFixture("stale-recent", { live: "queued" }, async ({ path, fixture }) => {
    ageLiveCall(path, fixture.liveId, AS_OF);
    await withAdapter(path, {}, async (adapter) => {
      await assert.rejects(
        () =>
          runChangeover({
            adapter,
            apply: true,
            asOf: AS_OF,
            staleCalls: [fixture.liveId],
          }),
        (error) =>
          error.code === "STALE_CALL_TOO_RECENT" &&
          error.message.includes(`${fixture.liveId} (queued)`) &&
          /not older than 6 hours/i.test(error.message) &&
          !error.message.includes("+12025550103") &&
          error.details.id === fixture.liveId &&
          error.details.state === "queued",
      );
      assert.equal(await hasCenterTable(adapter), false);
      await assert.rejects(
        () =>
          runChangeover({
            adapter,
            apply: true,
            asOf: AS_OF,
            staleCalls: ["call_missing"],
          }),
        (error) =>
          error.code === "STALE_CALL_UNKNOWN" &&
          error.message.includes("call_missing") &&
          error.details.id === "call_missing",
      );
      assert.equal(await hasCenterTable(adapter), false);
    });
  });

  await withTempFixture("stale-apply", { live: "queued" }, async ({ path, fixture }) => {
    ageLiveCall(path, fixture.liveId, oldIso);
    addCallingCallback(path, oldIso);
    const beforeOldCalls = await (async () => {
      const db = new DatabaseSync(path);
      try {
        return db.prepare("select id, state, data, updated_at from runtime_calls order by rowid").all();
      } finally {
        db.close();
      }
    })();
    await withAdapter(path, {}, async (adapter) => {
      const applied = await runChangeover({
        adapter,
        apply: true,
        asOf: AS_OF,
        staleCalls: [fixture.liveId],
      });
      assert.equal(applied.ok, true);
      assert.equal(applied.changed, true);
      assert.equal(applied.blocked, false);
      const centerRows = await readCenterRows(adapter);
      const records = Object.fromEntries(
        centerRows.map((row) => [row.key, JSON.parse(row.value)]),
      );
      assert.equal(records[`call:${fixture.liveId}`], undefined);
      assert.equal(
        Object.entries(records).some(
          ([key, value]) => key.startsWith("leg:") && value?.work_item_id === fixture.liveId,
        ),
        false,
      );
      const history = records[`history:${fixture.liveId}`];
      assert.ok(history, "named stale call is imported as ended history");
      assert.equal(history.call.state, "ended");
      assert.equal(history.call.ended_at, AS_OF);
      assert.equal(history.call.updated_at, AS_OF);
      assert.equal(history.call.reconciled_at, AS_OF);
      assert.equal(history.call.hangup_possibly_open, false);
      assert.equal(history.call.held, false);
      assert.equal(history.call.muted, false);
      assert.equal(history.finishedAt, Date.parse(AS_OF));
      assert.equal(history.legs.length, 1);
      assert.equal(history.legs.every((leg) => leg.state === "ended" && leg.possibly_open === false), true);
      const callback = records["callback:cb_calling_stale_1"];
      assert.equal(callback.status, "failed");
      assert.equal(
        callback.last_error,
        "The old system was still calling this number when the new system started. Check with the caller before trying again.",
      );
      assert.equal(callback.next_try_at, null);
      assert.equal(callback.call_id, null);
      assert.equal(callback.ended_at, AS_OF);
      assert.equal(callback.updated_at, AS_OF);
      assert.equal(records["callback:cb_fixture_1"].status, "pending");

      const afterOldCalls = await (async () => {
        const db = new DatabaseSync(path);
        try {
          return db.prepare("select id, state, data, updated_at from runtime_calls order by rowid").all();
        } finally {
          db.close();
        }
      })();
      assert.deepEqual(afterOldCalls, beforeOldCalls, "old tables stay untouched");

      const beforeCenter = await readCenterRows(adapter);
      const second = await runChangeover({
        adapter,
        apply: true,
        asOf: AS_OF,
        staleCalls: [fixture.liveId],
      });
      assert.equal(second.noOp, true);
      assert.equal(second.changed, false);
      assert.deepEqual(await readCenterRows(adapter), beforeCenter);
    });
  });
});

test("CLI: stale call ends only when named with --stale-call and recent names refuse", async () => {
  const dir = tempDir();
  const run = (args) =>
    spawnSync(process.execPath, args, { cwd: REPO, encoding: "utf8", env: CLEAN_ENV });
  try {
    const oldIso = new Date(FIXTURE_NOW - 12 * 60 * 60 * 1000).toISOString();
    const path = join(dir, "stale-cli.sqlite");
    const fixture = createOldDatabase(path, { live: "queued" });
    ageLiveCall(path, fixture.liveId, oldIso);
    const dry = run(["scripts/changeover.mjs", "--db", path, "--dry-run", "--as-of", AS_OF, "--json"]);
    assert.equal(dry.status, 2, dry.stderr);
    const dryReport = JSON.parse(dry.stdout);
    assert.deepEqual(dryReport.blockers, [{ id: fixture.liveId, state: "queued" }]);
    assert.deepEqual(dryReport.staleCandidates, [{ id: fixture.liveId, state: "queued" }]);
    assert.equal(dryReport.blockers.some((item) => "queue_id" in item || "agent_id" in item), false);
    const dryText = run(["scripts/changeover.mjs", "--db", path, "--dry-run", "--as-of", AS_OF]);
    assert.equal(dryText.status, 2, dryText.stderr);
    assert.match(dryText.stdout, new RegExp(`BLOCKED: 1 unfinished call\\(s\\): ${fixture.liveId} \\(queued\\)`));
    assert.match(dryText.stdout, /--stale-call ID/);
    assert.doesNotMatch(dryText.stdout, /12025550103|Sam Brooks/);
    const applied = run([
      "scripts/changeover.mjs",
      "--db",
      path,
      "--apply",
      "--as-of",
      AS_OF,
      "--stale-call",
      fixture.liveId,
    ]);
    assert.equal(applied.status, 0, applied.stderr);
    assert.match(applied.stdout, /Changeover applied/);
    const raw = new DatabaseSync(path);
    try {
      const keys = raw.prepare("select key from center_records order by key").all().map((row) => row.key);
      assert.equal(keys.includes(`call:${fixture.liveId}`), false);
      assert.equal(keys.includes(`history:${fixture.liveId}`), true);
    } finally {
      raw.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("changeover stops with a clear error when old data does not add up", async () => {
  const cases = [
    {
      name: "bad JSON call row",
      code: "OLD_DATA_CORRUPT",
      mutate(db) {
        db.prepare("update runtime_calls set data = 'not json' where id = 'call_finished_1'").run();
      },
    },
    {
      name: "call row id mismatch",
      code: "OLD_DATA_CORRUPT",
      mutate(db) {
        const row = db.prepare("select data from runtime_calls where id = 'call_finished_1'").get();
        const data = JSON.parse(row.data);
        data.id = "call_someone_else";
        db.prepare("update runtime_calls set data = ? where id = 'call_finished_1'").run(
          JSON.stringify(data),
        );
      },
    },
    {
      name: "orphan leg",
      code: "OLD_DATA_CORRUPT",
      mutate(db) {
        db.prepare(
          "insert into runtime_legs (id, work_item_id, data, updated_at) values ('leg_orphan', 'call_missing', ?, ?)",
        ).run(JSON.stringify({ id: "leg_orphan", work_item_id: "call_missing", state: "ringing" }), AS_OF);
      },
    },
    {
      name: "missing old config",
      code: "OLD_CONFIG_MISSING",
      mutate(db) {
        db.exec("delete from runtime_config; delete from app_snapshot");
      },
    },
    {
      name: "missing old table",
      code: "OLD_SCHEMA_MISSING",
      mutate(db) {
        db.exec("drop table branding_settings");
      },
    },
    {
      name: "call with no state",
      code: "OLD_DATA_CORRUPT",
      mutate(db) {
        const row = db.prepare("select data from runtime_calls where id = 'call_finished_1'").get();
        const data = JSON.parse(row.data);
        delete data.state;
        db.prepare("update runtime_calls set data = ? where id = 'call_finished_1'").run(
          JSON.stringify(data),
        );
      },
    },
  ];
  for (const item of cases) {
    await withTempFixture("corrupt", {}, async ({ path }) => {
      const db = new DatabaseSync(path);
      try {
        item.mutate(db);
      } finally {
        db.close();
      }
      await withAdapter(path, {}, async (adapter) => {
        await assert.rejects(
          () => runChangeover({ adapter, apply: true, asOf: AS_OF }),
          (error) => error instanceof ChangeoverError && error.code === item.code,
          item.name,
        );
        const center = await adapter.query(
          "select name from sqlite_master where name = 'center_records'",
          [],
        );
        assert.equal(center.length, 0, `${item.name} must not write Center records`);
      });
    });
  }
});

test("changeover refuses a populated Center without matching changeover marker and refuses differing targets", async () => {
  await withTempFixture("not-empty", {}, async ({ path }) => {
    await withAdapter(path, {}, async (adapter) => {
      await applyMigrations(adapter, { apply: true });
      await adapter.batch([
        {
          sql: "insert into center_records (key, value, updated_at) values ('callback:someone', ?, now())",
          params: [JSON.stringify({ id: "someone", status: "pending" })],
        },
        { sql: "update center_version set version = 1 where id = 'main'", params: [] },
      ]);
      const dry = await runChangeover({ adapter, apply: false, asOf: AS_OF });
      assert.equal(dry.targetConflict.code, "TARGET_NOT_EMPTY");
      assert.equal(dry.blocked, true);
      await assert.rejects(
        () => runChangeover({ adapter, apply: true, asOf: AS_OF }),
        (error) => error instanceof ChangeoverError && error.code === "TARGET_NOT_EMPTY",
      );
      assert.equal((await readCenterRows(adapter)).length, 1);
    });
  });

  await withTempFixture("not-zero", {}, async ({ path }) => {
    await withAdapter(path, {}, async (adapter) => {
      await applyMigrations(adapter, { apply: true });
      await adapter.batch([
        { sql: "update center_version set version = 3 where id = 'main'", params: [] },
      ]);
      await assert.rejects(
        () => runChangeover({ adapter, apply: true, asOf: AS_OF }),
        (error) => error instanceof ChangeoverError && error.code === "CENTER_VERSION_NOT_ZERO",
      );
      assert.equal((await readCenterRows(adapter)).length, 0);
    });
  });

  await withTempFixture("differs", {}, async ({ path }) => {
    await withAdapter(path, {}, async (adapter) => {
      await runChangeover({ adapter, apply: true, asOf: AS_OF });
      const row = await adapter.query("select value from center_records where key = 'changeover'", []);
      const meta = JSON.parse(row[0].value);
      meta.records += 1;
      await adapter.batch([
        {
          sql: "update center_records set value = ? where key = 'changeover'",
          params: [JSON.stringify(meta)],
        },
      ]);
      const before = await readCenterRows(adapter);
      const dry = await runChangeover({ adapter, apply: false, asOf: AS_OF });
      assert.equal(dry.targetConflict.code, "TARGET_DIFFERS");
      assert.equal(dry.blocked, true);
      await assert.rejects(
        () => runChangeover({ adapter, apply: true, asOf: AS_OF }),
        (error) => error instanceof ChangeoverError && error.code === "TARGET_DIFFERS",
      );
      assert.deepEqual(await readCenterRows(adapter), before);
      assert.equal((await rows(adapter, "runtime_state"))[0].version, 18);
    });
  });
});

test("way back: rollback script syncs callbacks and drafts from Center into old tables, is idempotent, and verifies both ways", async () => {
  await withTempFixture("back", {}, async ({ path }) => {
    await withAdapter(path, {}, async (adapter) => {
      await adapter.batch([
        {
          sql: "insert into call_drafts (call_id, agent_id, notes, outcome, updated_at) values ('call_finished_1', 'agt_luis', 'Made-up Luis note', null, ?)",
          params: [new Date(FIXTURE_NOW - 80_000).toISOString()],
        },
      ]);
      const applied = await runChangeover({ adapter, apply: true, asOf: AS_OF });
      assert.equal(applied.changed, true);
      const centerBefore = await readCenterRows(adapter);

      // No-op before any new work.
      const backEmpty = await runChangeoverBack({ adapter, apply: true });
      assert.equal(backEmpty.noOp, true);
      assert.equal(backEmpty.changed, false);
      assert.equal(backEmpty.counts.callbacks, 2);
      assert.equal(backEmpty.counts.drafts, 2);
      assert.equal(backEmpty.counts.calls, 1);
      assert.equal(backEmpty.counts.legs, 1);
      assert.equal(backEmpty.counts.total, 6);
      assert.equal(backEmpty.sample.length, 6);

      const old1 = JSON.parse(
        (await adapter.query("select data from runtime_callbacks where id = 'cb_fixture_1'", []))[0]
          .data,
      );
      const updated1 = {
        ...old1,
        status: "completed",
        reason: "Updated after changeover",
        updated_at: "2026-12-24T12:30:00.000Z",
      };
      const newCallback = {
        id: "cb_new_1",
        phone: "+14155550199",
        name: "New Callback",
        reason: "Added in the new version",
        status: "pending",
        queue_id: "q_intake",
        skill: "intake",
        created_at: "2026-12-24T12:20:00.000Z",
        updated_at: "2026-12-24T12:20:00.000Z",
      };
      const oldDraft = JSON.parse(centerBefore.find((r) => r.key === "draft:call_finished_1:agt_maya").value);
      const updatedDraft = {
        ...oldDraft,
        notes: "Updated in the new version",
        outcome: "Resolved",
        updated_at: "2026-12-24T12:31:00.000Z",
      };
      const newDraft = {
        call_id: "call_new_1",
        agent_id: "agt_maya",
        notes: "New draft in the new version",
        outcome: null,
        updated_at: "2026-12-24T12:32:00.000Z",
      };
      await adapter.batch([
        {
          sql: "update center_records set value = ? where key = 'callback:cb_fixture_1'",
          params: [JSON.stringify(updated1)],
        },
        { sql: "delete from center_records where key = 'callback:cb_fixture_2'", params: [] },
        {
          sql: "insert into center_records (key, value, updated_at) values ('callback:cb_new_1', ?, now())",
          params: [JSON.stringify(newCallback)],
        },
        {
          sql: "update center_records set value = ? where key = 'draft:call_finished_1:agt_maya'",
          params: [JSON.stringify(updatedDraft)],
        },
        { sql: "delete from center_records where key = 'draft:call_finished_1:agt_luis'", params: [] },
        {
          sql: "insert into center_records (key, value, updated_at) values ('draft:call_new_1:agt_maya', ?, now())",
          params: [JSON.stringify(newDraft)],
        },
      ]);
      const oldFinishedCallRow = (await rows(adapter, "runtime_calls")).find(
        (row) => row.id === "call_finished_1",
      );
      const oldLegRowsBefore = await rows(adapter, "runtime_legs");
      const oldLegIdsBefore = oldLegRowsBefore.map((row) => row.id);

      const historyCallNew1 = {
        id: "call_new_1",
        state: "ended",
        direction: "inbound",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        caller_number: "+14155550177",
        caller_label: "New Finished Caller",
        connected_at: "2026-12-24T12:25:00.000Z",
        ended_at: "2026-12-24T12:28:00.000Z",
        disposition: "Resolved",
        wrap_notes: "Newer pending note from the new version.",
        hangup_watches: [],
        made_up_extra_field: { kept: true },
        updated_at: "2026-12-24T12:33:00.000Z",
      };
      const historyLegNew1 = {
        id: "leg_new_1_pending",
        work_item_id: "call_new_1",
        leg_role: "customer",
        state: "ended",
        updated_at: "2026-12-24T12:28:00.000Z",
      };
      const olderHistoryCallNew1 = {
        ...historyCallNew1,
        wrap_notes: "Older history table note that must lose to the pending entry.",
      };
      const olderHistoryLegNew1 = {
        id: "leg_new_1_old_history",
        work_item_id: "call_new_1",
        leg_role: "customer",
        state: "ended",
      };
      const historyCallNew2 = {
        id: "call_new_2",
        state: "ended",
        direction: "outbound",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        caller_number: "+14155550178",
        caller_label: "History Table Caller",
        ended_at: "2026-12-24T12:29:00.000Z",
        disposition: "Resolved",
        wrap_notes: "Note from the history table.",
        updated_at: "2026-12-24T12:29:30.000Z",
      };
      const historyLegNew2 = {
        id: "leg_new_2_customer",
        work_item_id: "call_new_2",
        leg_role: "customer",
        state: "ended",
        updated_at: "2026-12-24T12:29:00.000Z",
      };
      const staleCall = {
        id: "call_stale_1",
        state: "ended",
        queue_id: "q_intake",
        updated_at: "2026-12-23T00:00:00.000Z",
      };
      const staleLeg = {
        id: "leg_stale_1",
        work_item_id: "call_stale_1",
        state: "ended",
        updated_at: "2026-12-23T00:00:00.000Z",
      };
      await adapter.batch([
        {
          sql: "insert into center_records (key, value, updated_at) values ('history:call_new_1', ?, now())",
          params: [
            JSON.stringify({
              id: "call_new_1",
              call: historyCallNew1,
              legs: [historyLegNew1],
              finishedAt: Date.parse("2026-12-24T12:33:00.000Z"),
            }),
          ],
        },
        {
          sql: "insert into call_history (call_id, finished_at, call_data) values ('call_new_1', ?, ?)",
          params: [Date.parse("2026-12-24T12:30:00.000Z"), JSON.stringify(olderHistoryCallNew1)],
        },
        {
          sql: "insert into call_history_legs (leg_id, call_id, leg_data) values ('leg_new_1_old_history', 'call_new_1', ?)",
          params: [JSON.stringify(olderHistoryLegNew1)],
        },
        {
          sql: "insert into call_history (call_id, finished_at, call_data) values ('call_new_2', ?, ?)",
          params: [Date.parse("2026-12-24T12:29:30.000Z"), JSON.stringify(historyCallNew2)],
        },
        {
          sql: "insert into call_history_legs (leg_id, call_id, leg_data) values ('leg_new_2_customer', 'call_new_2', ?)",
          params: [JSON.stringify(historyLegNew2)],
        },
        {
          sql: "insert into runtime_calls (id, state, agent_id, queue_id, data, updated_at) values ('call_stale_1', 'ended', null, 'q_intake', ?, '2026-12-23T00:00:00.000Z')",
          params: [JSON.stringify(staleCall)],
        },
        {
          sql: "insert into runtime_legs (id, work_item_id, data, updated_at) values ('leg_stale_1', 'call_stale_1', ?, '2026-12-23T00:00:00.000Z')",
          params: [JSON.stringify(staleLeg)],
        },
      ]);
      const centerAfterWork = await readCenterRows(adapter);
      const oldRuntimeCallsBefore = await rows(adapter, "runtime_calls");

      const dryBack = await runChangeoverBack({ adapter, apply: false });
      assert.equal(dryBack.dryRun, true);
      assert.equal(dryBack.changed, true);
      assert.equal(dryBack.counts.callbacks.center, 2);
      assert.equal(dryBack.counts.callbacks.old, 2);
      assert.equal(dryBack.counts.callbacks.upsert, 2);
      assert.equal(dryBack.counts.callbacks.delete, 1);
      assert.equal(dryBack.counts.drafts.center, 2);
      assert.equal(dryBack.counts.drafts.old, 2);
      assert.equal(dryBack.counts.drafts.upsert, 2);
      assert.equal(dryBack.counts.drafts.delete, 1);
      assert.equal(dryBack.counts.calls.center, 3);
      assert.equal(dryBack.counts.calls.old, 2);
      assert.equal(dryBack.counts.calls.upsert, 2);
      assert.equal(dryBack.counts.calls.delete, 1);
      assert.equal(dryBack.counts.legs.center, 3);
      assert.equal(dryBack.counts.legs.old, 2);
      assert.equal(dryBack.counts.legs.upsert, 2);
      assert.equal(dryBack.counts.legs.delete, 1);
      assert.deepEqual(dryBack.deleteIds.callbacks, ["cb_fixture_2"]);
      assert.deepEqual(dryBack.deleteIds.drafts, ["call_finished_1:agt_luis"]);
      assert.deepEqual(dryBack.deleteIds.calls, ["call_stale_1"]);
      assert.deepEqual(dryBack.deleteIds.legs, ["leg_stale_1"]);
      // Dry run did not touch anything.
      assert.equal(
        JSON.parse((await adapter.query("select data from runtime_callbacks where id = 'cb_fixture_1'", []))[0].data)
          .status,
        "pending",
      );
      assert.equal(
        (await rows(adapter, "runtime_calls")).some((row) => row.id === "call_stale_1"),
        true,
      );
      assert.equal(
        (await rows(adapter, "runtime_calls")).some((row) => row.id === "call_new_1"),
        false,
      );
      assert.equal(
        (await rows(adapter, "runtime_legs")).some((row) => row.id === "leg_stale_1"),
        true,
      );

      const back = await runChangeoverBack({ adapter, apply: true });
      assert.equal(back.ok, true);
      assert.equal(back.changed, true);
      assert.equal(back.noOp, false);
      assert.equal(back.counts.callbacks, 2);
      assert.equal(back.counts.drafts, 2);
      assert.equal(back.counts.calls, 3);
      assert.equal(back.counts.legs, 3);
      assert.equal(back.counts.total, 10);
      assert.equal(back.sample.length, 10);
      for (const item of back.sample) {
        assert.equal(item.matched, true);
        assert.ok(item.fields > 0);
      }
      assert.equal(back.changes.callbacks.upsert, 2);
      assert.equal(back.changes.callbacks.delete, 1);
      assert.equal(back.changes.drafts.upsert, 2);
      assert.equal(back.changes.drafts.delete, 1);
      assert.equal(back.changes.calls.upsert, 2);
      assert.equal(back.changes.calls.delete, 1);
      assert.equal(back.changes.legs.upsert, 2);
      assert.equal(back.changes.legs.delete, 1);

      const oldCallbacks = await rows(adapter, "runtime_callbacks");
      assert.deepEqual(oldCallbacks.map((row) => row.id).sort(), ["cb_fixture_1", "cb_new_1"]);
      const stored1 = oldCallbacks.find((row) => row.id === "cb_fixture_1");
      assert.deepEqual(JSON.parse(stored1.data), updated1);
      assert.equal(stored1.updated_at, "2026-12-24T12:30:00.000Z");
      assert.deepEqual(JSON.parse(oldCallbacks.find((row) => row.id === "cb_new_1").data), newCallback);

      const oldDrafts = await rows(adapter, "call_drafts");
      assert.deepEqual(
        oldDrafts.map((row) => `${row.call_id}:${row.agent_id}`).sort(),
        ["call_finished_1:agt_maya", "call_new_1:agt_maya"],
      );
      const storedDraft = oldDrafts.find(
        (row) => row.call_id === "call_finished_1" && row.agent_id === "agt_maya",
      );
      assert.equal(storedDraft.notes, "Updated in the new version");
      assert.equal(storedDraft.outcome, "Resolved");
      assert.equal(storedDraft.updated_at, "2026-12-24T12:31:00.000Z");
      assert.equal(
        oldDrafts.find((row) => row.call_id === "call_new_1").notes,
        "New draft in the new version",
      );
      assert.equal(oldDrafts.find((row) => row.call_id === "call_new_1").outcome, null);

      const oldCalls = await rows(adapter, "runtime_calls");
      assert.deepEqual(
        oldCalls.map((row) => row.id).sort(),
        ["call_finished_1", "call_new_1", "call_new_2"],
      );
      const finishedStored = oldCalls.find((row) => row.id === "call_finished_1");
      assert.deepEqual(JSON.parse(finishedStored.data), JSON.parse(oldFinishedCallRow.data));
      assert.equal(finishedStored.updated_at, oldFinishedCallRow.updated_at);
      const new1Stored = oldCalls.find((row) => row.id === "call_new_1");
      const new1Data = JSON.parse(new1Stored.data);
      assert.equal(new1Data.wrap_notes, "Newer pending note from the new version.");
      assert.deepEqual(new1Data.hangup_watches, []);
      assert.deepEqual(new1Data.made_up_extra_field, { kept: true });
      assert.equal(new1Stored.state, "ended");
      assert.equal(new1Stored.agent_id, "agt_maya");
      assert.equal(new1Stored.queue_id, "q_intake");
      assert.equal(new1Stored.updated_at, "2026-12-24T12:33:00.000Z");
      const new2Stored = oldCalls.find((row) => row.id === "call_new_2");
      const new2Data = JSON.parse(new2Stored.data);
      assert.equal(new2Data.wrap_notes, "Note from the history table.");
      assert.equal(new2Data.disposition, "Resolved");
      assert.equal(new2Stored.agent_id, "agt_maya");
      assert.equal(new2Stored.updated_at, "2026-12-24T12:29:30.000Z");

      const oldLegs = await rows(adapter, "runtime_legs");
      assert.deepEqual(
        oldLegs.map((row) => row.id).sort(),
        [...oldLegIdsBefore, "leg_new_1_pending", "leg_new_2_customer"].sort(),
      );
      const legNew1Stored = oldLegs.find((row) => row.id === "leg_new_1_pending");
      assert.equal(legNew1Stored.work_item_id, "call_new_1");
      assert.deepEqual(JSON.parse(legNew1Stored.data), historyLegNew1);
      const legNew2Stored = oldLegs.find((row) => row.id === "leg_new_2_customer");
      assert.equal(legNew2Stored.work_item_id, "call_new_2");
      assert.deepEqual(JSON.parse(legNew2Stored.data), historyLegNew2);
      assert.equal(oldLegs.some((row) => row.id === "leg_new_1_old_history"), false);
      assert.equal(oldLegs.some((row) => row.id === "leg_stale_1"), false);
      assert.notDeepEqual(oldCalls, oldRuntimeCallsBefore);

      // Center is untouched by the way back.
      assert.deepEqual(await readCenterRows(adapter), centerAfterWork);

      const backAgain = await runChangeoverBack({ adapter, apply: true });
      assert.equal(backAgain.changed, false);
      assert.equal(backAgain.noOp, true);
      assert.equal(backAgain.sample.length, 10);
      const rowsAfter = await rows(adapter, "runtime_callbacks");
      assert.deepEqual(rowsAfter, oldCallbacks);
      assert.deepEqual(await rows(adapter, "runtime_calls"), oldCalls);
      assert.deepEqual(await rows(adapter, "runtime_legs"), oldLegs);
    });
  });
});

test("rollback refuses before changeover and when Center tables are missing", async () => {
  await withTempFixture("back-refuse", {}, async ({ path }) => {
    await withAdapter(path, {}, async (adapter) => {
      await assert.rejects(
        () => runChangeoverBack({ adapter, apply: true }),
        (error) => error instanceof ChangeoverError && error.code === "CENTER_NOT_FOUND",
      );
      await runChangeover({ adapter, apply: true, asOf: AS_OF });
      await adapter.batch([
        { sql: "delete from center_records where key = 'changeover'", params: [] },
      ]);
      await assert.rejects(
        () => runChangeoverBack({ adapter, apply: true }),
        (error) => error instanceof ChangeoverError && error.code === "NOT_CHANGED_OVER",
      );
    });
  });
});

test("rollback refuses malformed finished-call history and read-only adapters", async () => {
  await withTempFixture("back-corrupt", {}, async ({ path }) => {
    await withAdapter(path, {}, async (adapter) => {
      await runChangeover({ adapter, apply: true, asOf: AS_OF });
      await adapter.batch([
        {
          sql: "insert into center_records (key, value, updated_at) values ('history:call_bad', ?, now())",
          params: [JSON.stringify({ id: "call_other", call: { id: "call_other" }, legs: [], finishedAt: 1 })],
        },
      ]);
      await assert.rejects(
        () => runChangeoverBack({ adapter, apply: false }),
        (error) => error instanceof ChangeoverError && error.code === "CENTER_DATA_CORRUPT",
      );
      await adapter.batch([
        { sql: "delete from center_records where key = 'history:call_bad'", params: [] },
        {
          sql: "insert into call_history (call_id, finished_at, call_data) values ('call_bad', 123, ?)",
          params: [JSON.stringify({ id: "someone_else", state: "ended" })],
        },
      ]);
      await assert.rejects(
        () => runChangeoverBack({ adapter, apply: false }),
        (error) => error instanceof ChangeoverError && error.code === "CENTER_DATA_CORRUPT",
      );
    });
    await withAdapter(path, { readOnly: true }, async (adapter) => {
      await assert.rejects(
        () => runChangeoverBack({ adapter, apply: true }),
        (error) => error instanceof ChangeoverError && error.code === "READ_ONLY_ADAPTER",
      );
    });
  });
});

test("hosted adapter with an injected RPC stub produces the same report and writes as local SQLite", async () => {
  const dir = tempDir();
  try {
    const localPath = join(dir, "local.sqlite");
    const hostedPath = join(dir, "hosted.sqlite");
    const fixtureOptions = { extraCallbacks: 8 };
    createOldDatabase(localPath, fixtureOptions);
    createOldDatabase(hostedPath, fixtureOptions);

    let localDry;
    await withAdapter(localPath, { readOnly: true }, async (adapter) => {
      localDry = await runChangeover({ adapter, apply: false, asOf: AS_OF });
    });

    const hostedLocalCopy = join(dir, "hosted-bound.sqlite");
    copyFileSync(hostedPath, hostedLocalCopy);
    const db = new DatabaseSync(hostedLocalCopy);
    let calls = 0;
    const rpcCall = async (request) => {
      calls += 1;
      return rpcForDb(db)(request);
    };
    try {
      const hostedReadOnly = createHostedAdapter({ rpcCall, readOnly: true });
      const hostedDry = await runChangeover({
        adapter: hostedReadOnly,
        apply: false,
        asOf: AS_OF,
      });
      assert.equal(hostedDry.dryRun, true);
      assert.deepEqual(hostedDry.planned, localDry.planned);
      assert.deepEqual(hostedDry.migrations, localDry.migrations);
      assert.deepEqual(hostedDry.old.counts, localDry.old.counts);
      assert.equal(hostedDry.blocked, false);

      const hosted = createHostedAdapter({ rpcCall });
      const applied = await runChangeover({ adapter: hosted, apply: true, asOf: AS_OF });
      assert.equal(applied.changed, true);
      assert.equal(applied.counts.total, localDry.planned.total + 1);
      assert.equal(applied.sample.length, 10);
      assert.deepEqual(applied.migrations.appliedNow, [
        "013_center_store.sql",
        "014_call_history.sql",
        "015_audit_history.sql",
        "016_recording.sql",
        "020_drop_supervisor_action_log.sql",
        "026_audit_activity.sql",
        "030_reports.sql",
        "031_changeover_requests.sql",
        "032_changeover_clear.sql",
      ]);
      assert.ok(calls > 5);
      const again = await runChangeover({ adapter: hosted, apply: true, asOf: AS_OF });
      assert.equal(again.noOp, true);
      assert.equal(again.changed, false);
      const back = await runChangeoverBack({ adapter: hosted, apply: true });
      assert.equal(back.noOp, true);
    } finally {
      db.close();
    }

    let localApplied;
    await withAdapter(localPath, {}, async (adapter) => {
      localApplied = await runChangeover({ adapter, apply: true, asOf: AS_OF });
    });
    assert.equal(localApplied.counts.total, localDry.planned.total + 1);
    assert.deepEqual(localApplied.counts, {
      total: localDry.planned.total + 1,
      byPrefix: { ...localDry.planned.byPrefix, changeover: 1 },
      version: 1,
    });

    const badHosted = createHostedAdapter({ rpcCall: async () => ({}) });
    await assert.rejects(
      () => badHosted.batch([{ sql: "select 1", params: [] }]),
      (error) => error instanceof ChangeoverError && error.code === "HOSTED_BATCH_FAILED",
    );
  } finally {
    cleanupDir(dir);
  }
});

test("way-back patch splits at the limit into numbered repeatable files with no transaction control", async () => {
  const dir = tempDir();
  const localPath = join(dir, "local.sqlite");
  const remotePath = join(dir, "remote.sqlite");
  try {
    createOldDatabase(localPath, { extraCallbacks: 20 });
    await withAdapter(localPath, {}, async (adapter) => {
      await runChangeover({ adapter, apply: true, asOf: AS_OF });
      const extra = await adapter.query("select count(*) as n from runtime_callbacks", []);
      assert.ok(extra[0].n >= 22);
    });
    copyFileSync(localPath, remotePath);
    await withAdapter(localPath, {}, async (adapter) => {
      const centerRows = await readCenterRows(adapter);
      const deleted = centerRows.find((row) => row.key === "callback:cb_fixture_2");
      const changed = centerRows.find((row) => row.key === "callback:cb_fixture_1");
      assert.ok(deleted && changed);
      const changedValue = JSON.parse(changed.value);
      changedValue.status = "done";
      const added = {
        ...changedValue,
        id: "cb_new",
        status: "pending",
        updated_at: new Date(FIXTURE_NOW).toISOString(),
      };
      await adapter.batch([
        { sql: "delete from center_records where key = ?", params: ["callback:cb_fixture_2"] },
        {
          sql: "update center_records set value = ? where key = ?",
          params: [JSON.stringify(changedValue), "callback:cb_fixture_1"],
        },
        {
          sql: "insert into center_records (key, value, updated_at) values (?, ?, now())",
          params: ["callback:cb_new", JSON.stringify(added)],
        },
      ]);

      const patchPath = join(dir, "old-tables-patch.sql");
      const report = await runChangeoverBack({
        adapter,
        apply: true,
        patchPath,
        maxPatchBytes: 12000,
      });
      assert.equal(report.patch.verified, true);
      assert.ok(report.patch.paths.length > 1, "way-back patch splits into numbered parts");
      assert.deepEqual(
        report.patch.paths,
        Array.from(
          { length: report.patch.paths.length },
          (_, index) => join(dir, `old-tables-patch-${index + 1}.sql`),
        ),
      );
      for (const sqlFile of report.patch.paths) {
        const text = readFileSync(sqlFile, "utf8");
        assert.ok(Buffer.byteLength(text, "utf8") <= 12000, `${sqlFile} fits the split limit`);
        assert.doesNotMatch(text, /\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|PRAGMA)\b/i);
      }

      // Stop/repeat: apply every part twice in order (each part can run again),
      // and verify the remote old tables end up matching Center exactly.
      const remote = new DatabaseSync(remotePath);
      try {
        for (const sqlFile of report.patch.paths) {
          const text = readFileSync(sqlFile, "utf8");
          remote.exec(text);
          remote.exec(text);
        }
      } finally {
        remote.close();
      }
    });
    const local = new DatabaseSync(localPath);
    const remote = new DatabaseSync(remotePath);
    try {
      for (const table of PATCH_TABLES) {
        const cols = table.columns.join(", ");
        const localRows = local
          .prepare(`select ${cols} from ${table.name} order by ${table.orderBy}`)
          .all();
        const remoteRows = remote
          .prepare(`select ${cols} from ${table.name} order by ${table.orderBy}`)
          .all();
        assert.deepEqual(remoteRows, localRows, `${table.name} matches after split way-back`);
      }
      const callbacks = Object.fromEntries(
        remote
          .prepare("select id, data from runtime_callbacks order by id")
          .all()
          .map((row) => [row.id, JSON.parse(row.data)]),
      );
      assert.equal(callbacks.cb_fixture_2, undefined, "stale old callback is deleted");
      assert.equal(callbacks.cb_fixture_1.status, "done");
      assert.equal(callbacks.cb_new.status, "pending");
    } finally {
      remote.close();
      local.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("missing center_version main row gives a plain CENTER_VERSION_MISSING message, not malformed JSON", async () => {
  const dir = tempDir();
  try {
    const path = join(dir, "missing-version.sqlite");
    createOldDatabase(path);
    await withAdapter(path, {}, async (adapter) => {
      const first = await runChangeover({ adapter, apply: true, asOf: AS_OF });
      assert.equal(first.changed, true);
      const second = await runChangeover({ adapter, apply: true, asOf: AS_OF });
      assert.equal(second.changed, false);
      assert.equal(second.noOp, true);
      await adapter.batch([{ sql: "delete from center_version where id = 'main'", params: [] }]);
      await assert.rejects(
        () => runChangeover({ adapter, apply: true, asOf: AS_OF }),
        (error) =>
          error instanceof ChangeoverError &&
          error.code === "CENTER_VERSION_MISSING" &&
          /Center version row is missing/.test(error.message) &&
          !/malformed JSON/i.test(error.message),
      );
      await assert.rejects(
        () => runChangeoverBack({ adapter, apply: true }),
        (error) =>
          error instanceof ChangeoverError &&
          error.code === "CENTER_VERSION_MISSING" &&
          !/malformed JSON/i.test(error.message),
      );
    });
    const cli = spawnSync(
      process.execPath,
      ["scripts/changeover.mjs", "--db", path, "--apply", "--as-of", AS_OF],
      { cwd: REPO, env: CLEAN_ENV, encoding: "utf8" },
    );
    assert.equal(cli.status, 1);
    assert.match(cli.stderr, /CENTER_VERSION_MISSING/);
    assert.match(cli.stderr, /Center version row is missing/);
    assert.doesNotMatch(cli.stderr, /malformed JSON/i);
  } finally {
    cleanupDir(dir);
  }
});

test("recording tables call_recordings and recording_settings stay exactly as they are through changeover and way back", async () => {
  await withTempFixture("recording-tables", {}, async ({ path }) => {
    const recordingSql = readFileSync(
      new URL("../migrations/016_recording.sql", import.meta.url),
      "utf8",
    );
    const db = new DatabaseSync(path);
    try {
      db.exec(recordingSql);
      db.prepare("insert or ignore into schema_migrations (name) values (?)").run(
        "016_recording.sql",
      );
      db.prepare(
        "insert into call_recordings (id, call_id, status, command_id, client_state, bucket_path, duration_seconds, created_at, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        "rec_fixture_1",
        "call_finished_1",
        "completed",
        "cmd_fixture_1",
        "{}",
        "recordings/call_finished_1.wav",
        42,
        "2026-12-24T11:59:00.000Z",
        "2026-12-24T11:59:42.000Z",
      );
      db.prepare(
        "insert into recording_settings (id, record_calls, notice_enabled, notice_text, retention_days, updated_at, updated_by) values ('main', 1, 1, 'Made-up notice.', 30, ?, 'agt_maya')",
      ).run("2026-12-24T11:00:00.000Z");
    } finally {
      db.close();
    }
    await withAdapter(path, {}, async (adapter) => {
      const recordingsBefore = await rows(adapter, "call_recordings");
      const settingsBefore = await rows(adapter, "recording_settings");
      assert.equal(recordingsBefore.length, 1);
      assert.equal(settingsBefore.length, 1);

      const applied = await runChangeover({ adapter, apply: true, asOf: AS_OF });
      assert.equal(applied.changed, true);
      assert.equal(applied.recordingTablesKept, true);
      assert.deepEqual(applied.migrations.appliedNow, [
        "013_center_store.sql",
        "014_call_history.sql",
        "015_audit_history.sql",
        "020_drop_supervisor_action_log.sql",
        "026_audit_activity.sql",
        "030_reports.sql",
        "031_changeover_requests.sql",
        "032_changeover_clear.sql",
      ]);
      assert.deepEqual(await rows(adapter, "call_recordings"), recordingsBefore);
      assert.deepEqual(await rows(adapter, "recording_settings"), settingsBefore);

      const centerRecords = Object.fromEntries(
        (await readCenterRows(adapter)).map((row) => [row.key, JSON.parse(row.value)]),
      );
      assert.deepEqual(centerRecords["recording:settings"], {
        recordCalls: true,
        noticeText: "Made-up notice.",
        version: 1,
      });

      const again = await runChangeover({ adapter, apply: true });
      assert.equal(again.noOp, true);
      assert.equal(again.recordingTablesKept, true);
      assert.deepEqual(await rows(adapter, "call_recordings"), recordingsBefore);
      assert.deepEqual(await rows(adapter, "recording_settings"), settingsBefore);

      // Make one Center change so the way back actually writes old tables.
      await adapter.batch([
        {
          sql: "update center_records set value = json_set(value, '$.status', 'completed') where key = 'callback:cb_fixture_1'",
          params: [],
        },
      ]);
      const back = await runChangeoverBack({ adapter, apply: true });
      assert.equal(back.changed, true);
      assert.equal(back.recordingTablesKept, true);
      assert.deepEqual(await rows(adapter, "call_recordings"), recordingsBefore);
      assert.deepEqual(await rows(adapter, "recording_settings"), settingsBefore);
    });
  });
});

test("CLI: blocked dry run exits 2, quiet apply/apply/rollback are idempotent", async () => {
  const dir = tempDir();
  try {
    const busyPath = join(dir, "busy.sqlite");
    createOldDatabase(busyPath, { live: "queued" });
    const run = (args) =>
      spawnSync(process.execPath, args, {
        cwd: REPO,
        encoding: "utf8",
        env: CLEAN_ENV,
      });
    const busy = run(["scripts/changeover.mjs", "--db", busyPath, "--dry-run", "--json"]);
    assert.equal(busy.status, 2, busy.stderr);
    const busyReport = JSON.parse(busy.stdout);
    assert.equal(busyReport.dryRun, true);
    assert.equal(busyReport.blocked, true);
    assert.equal(busyReport.blockers.length, 1);

    const quietPath = join(dir, "quiet.sqlite");
    createOldDatabase(quietPath);
    const dry = run([
      "scripts/changeover.mjs",
      "--db",
      quietPath,
      "--dry-run",
      "--as-of",
      AS_OF,
      "--json",
    ]);
    assert.equal(dry.status, 0, dry.stderr);
    const dryReport = JSON.parse(dry.stdout);
    assert.equal(dryReport.wouldWrite, true);
    assert.equal(dryReport.planned.total > 10, true);

    const first = run(["scripts/changeover.mjs", "--db", quietPath, "--apply", "--as-of", AS_OF]);
    assert.equal(first.status, 0, first.stderr);
    assert.match(first.stdout, /Changeover applied/);
    assert.match(first.stdout, /Verified 10 random record/);
    const second = run(["scripts/changeover.mjs", "--db", quietPath, "--apply", "--as-of", AS_OF]);
    assert.equal(second.status, 0, second.stderr);
    assert.match(second.stdout, /already applied; nothing changed/);

    const backDry = run(["scripts/changeover-back.mjs", "--db", quietPath, "--dry-run", "--json"]);
    assert.equal(backDry.status, 0, backDry.stderr);
    const backReport = JSON.parse(backDry.stdout);
    assert.equal(backReport.dryRun, true);
    assert.equal(backReport.noOp, true);

    const backApply = run(["scripts/changeover-back.mjs", "--db", quietPath, "--apply"]);
    assert.equal(backApply.status, 0, backApply.stderr);
    assert.match(backApply.stdout, /already match the Center; nothing changed/);

    // A marker written by an earlier live label (f5eb4a0) still matches and
    // is not rewritten when the script is run with a newer default label.
    const olderPath = join(dir, "older.sqlite");
    createOldDatabase(olderPath);
    const older = run([
      "scripts/changeover.mjs",
      "--db",
      olderPath,
      "--apply",
      "--as-of",
      AS_OF,
      "--from",
      "f5eb4a0",
    ]);
    assert.equal(older.status, 0, older.stderr);
    assert.match(older.stdout, /Source version: f5eb4a0/);
    const olderAgain = run([
      "scripts/changeover.mjs",
      "--db",
      olderPath,
      "--apply",
      "--as-of",
      AS_OF,
      "--from",
      "ac93156",
    ]);
    assert.equal(olderAgain.status, 0, olderAgain.stderr);
    assert.match(olderAgain.stdout, /already applied; nothing changed/);
    const olderRow = spawnSync(
      process.execPath,
      [
        "-e",
        `const {DatabaseSync}=require("node:sqlite");const db=new DatabaseSync(${JSON.stringify(olderPath)});console.log(JSON.parse(db.prepare("select value from center_records where key='changeover'").get().value).from);`,
      ],
      { cwd: REPO, encoding: "utf8", env: CLEAN_ENV },
    );
    assert.equal(olderRow.status, 0, olderRow.stderr);
    assert.equal(olderRow.stdout.trim(), "f5eb4a0");

    const badFrom = run(["scripts/changeover.mjs", "--db", olderPath, "--from", "../bad"]);
    assert.equal(badFrom.status, 1);
    assert.match(badFrom.stderr, /BAD_FROM_COMMIT/);

    const badArgs = run(["scripts/changeover.mjs", "--unknown"]);
    assert.equal(badArgs.status, 1);
    assert.match(badArgs.stderr, /BAD_ARGUMENT/);
  } finally {
    cleanupDir(dir);
  }
});
