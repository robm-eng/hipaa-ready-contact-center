import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createCenterCore } from "../lib/center/edge/core.mjs";
import { transferRecordPlans } from "../lib/center/edge/transfer-records.mjs";
import {
  canonicalJson,
  summarizeRecordSet,
} from "../lib/center/edge/transfer-records.mjs";
import {
  liveCenterRecords as liveRecords,
  importTransferIdForRequest,
  processChangeoverRequests,
} from "../lib/center/changeover-requests.mjs";
import { createSqliteBinding } from "../scripts/changeover-db.mjs";
import {
  buildImportPatchParts,
  buildImportPatchSql,
  buildRequestInsertSql,
  COPY_DATABASE_ID,
  DEFAULT_DATABASE_ID,
  MAX_SQL_FILE_BYTES,
  prepareChangeoverRequest,
} from "../scripts/changeover-request.mjs";
import { readSqlCenterRecords } from "../scripts/changeover-hosted.mjs";
import { createLocalAdapter } from "../scripts/changeover-db.mjs";
import { CALLING_CALLBACK_FAILED_REASON } from "../lib/center/release-calls.mjs";
import { cleanupDir, FIXTURE_NOW, tempDir } from "./changeover-fixture.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));
const CLI = join(REPO, "scripts", "changeover-request.mjs");
const MIGRATION_013 = readFileSync(join(REPO, "migrations", "013_center_store.sql"), "utf8");
const T0 = "2026-12-25T12:00:00.000Z";

class FakeActorStorage {
  constructor(initial = {}) {
    this.map = new Map(Object.entries(initial));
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
      put: async (key, value) => this.map.set(key, value),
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

function makeSourceDb(
  dir,
  { count = 5, liveCall = false, liveRecord = null, name = "source", extraRecords = {} } = {},
) {
  const path = join(dir, `${name}.sqlite`);
  const db = new DatabaseSync(path);
  db.exec(MIGRATION_013);
  const insert = db.prepare("insert into center_records (key, value) values (?, ?)");
  insert.run(
    "changeover",
    JSON.stringify({ kind: "changeover", asOf: FIXTURE_NOW, from: "fixture" }),
  );
  for (let i = 0; i < count; i += 1) {
    insert.run(
      `history:call_${i}`,
      JSON.stringify({ id: `call_${i}`, disposition: i % 2 ? "Resolved" : "Callback" }),
    );
  }
  for (const [key, value] of Object.entries(extraRecords)) {
    insert.run(key, JSON.stringify(value));
  }
  if (liveCall) {
    insert.run("call:c1", JSON.stringify(liveRecord ?? { id: "c1", state: "queued" }));
  }
  db.prepare("update center_version set version = 1 where id = 'main'").run();
  db.close();
  return path;
}

async function writeRawImport(dir, sourcePath, { id, at = T0 }) {
  const adapter = createLocalAdapter(sourcePath, { readOnly: true });
  let source;
  try {
    source = await readSqlCenterRecords(adapter);
  } finally {
    await adapter.close();
  }
  const part = buildImportPatchParts({
    id,
    records: source.records,
    version: source.version,
    updatedAt: at,
    count: source.count,
    hash: source.hash,
  })[0];
  const patch = join(dir, `${id}-patch.sql`);
  const request = join(dir, `${id}-request.sql`);
  writeFileSync(patch, part, "utf8");
  writeFileSync(
    request,
    buildRequestInsertSql({ id, kind: "import", createdAt: at, count: source.count, hash: source.hash }),
    "utf8",
  );
  return { patch, request, source };
}

function emptyDb(dir, name = "remote") {
  return join(dir, `${name}.sqlite`);
}

function execFileSql(path, ...files) {
  const db = new DatabaseSync(path);
  try {
    for (const file of files.flat()) {
      if (file) db.exec(readFileSync(file, "utf8"));
    }
  } finally {
    db.close();
  }
}

function assertNoTransactionWords(text, label) {
  assert.doesNotMatch(
    text,
    /\b(BEGIN|COMMIT|ROLLBACK|SAVEPOINT|PRAGMA)\b/i,
    `${label} must not contain transaction control or pragma statements`,
  );
}

function readRow(path, id) {
  const db = new DatabaseSync(path);
  try {
    return db
      .prepare("select id, kind, created_at, state, count, hash, error, finished_at from changeover_requests where id = ?")
      .get(id);
  } finally {
    db.close();
  }
}

function readAllRows(path) {
  const db = new DatabaseSync(path);
  try {
    return db
      .prepare("select id, kind, created_at, state, count, hash, error, finished_at from changeover_requests order by created_at, rowid")
      .all();
  } finally {
    db.close();
  }
}

function readCenterRows(path) {
  const db = new DatabaseSync(path);
  try {
    return db.prepare("select key, value, updated_at from center_records order by key").all();
  } finally {
    db.close();
  }
}

async function sourceSummary(path) {
  const adapter = createLocalAdapter(path, { readOnly: true });
  try {
    return await readSqlCenterRecords(adapter);
  } finally {
    await adapter.close();
  }
}

function makeCore(dbPath, { now, storage = new FakeActorStorage(), envExtra = {} } = {}) {
  const binding = createSqliteBinding(dbPath);
  const core = createCenterCore({
    storage,
    clock: () => now,
    plans: transferRecordPlans(),
    env: {
      DB: binding,
      CC_PERSON_LOGIN: "0",
      COPY_OF_LIVE: "0",
      CC_TRANSFERS: "0",
      CC_BUSY_LINES: "0",
      ...envExtra,
    },
  });
  return { core, binding, storage };
}

async function seed(core, records) {
  await core.submit({ type: "app.bootstrap", internal: true, records });
}

test("import request imports the whole source in one run, resumes staged parts after restart, and cleanup removes staged rows", async () => {
  const dir = tempDir();
  try {
    const sourcePath = makeSourceDb(dir, { count: 205 });
    const expected = await sourceSummary(sourcePath);
    assert.equal(expected.count, 206);
    const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
      command: "import",
      dbPath: sourcePath,
      requestId: "chg_import_parts",
      at: T0,
      patchPath: join(dir, "patch.sql"),
      requestPath: join(dir, "request.sql"),
      statusPath: join(dir, "status.sql"),
      cleanupPath: join(dir, "cleanup.sql"),
    });
    assert.equal(prepared.count, expected.count);
    assert.equal(prepared.hash, expected.hash);
    const remote = emptyDb(dir);
    execFileSql(remote, prepared.files.patch, prepared.files.request);
    assert.equal(readRow(remote, "chg_import_parts").state, "open");

    // Platform-limited part per turn: next part follows after at least 1 s.
    const storage = new FakeActorStorage();
    const first = makeCore(remote, { now: Date.parse(T0) + 1000, storage });
    await first.core.ready();
    const one = await processChangeoverRequests({
      db: first.binding,
      center: first.core,
      now: Date.parse(T0) + 1000,
      importPartsPerRun: 1,
    });
    assert.equal(one.active, true);
    assert.equal(one.part, 0);
    assert.equal(one.parts, 3);
    assert.ok(one.nextAt >= Date.parse(T0) + 2000, "next import part waits at least 1 s");
    assert.equal(readRow(remote, "chg_import_parts").state, "open");
    assert.equal(Object.keys(liveRecords(first.core.read())).length, 0, "no live records until the last part");
    assert.ok(
      Object.keys(first.core.read()).some((key) =>
        key.startsWith(`__ct:${importTransferIdForRequest("chg_import_parts")}:`),
      ),
    );
    await first.binding.close();

    // Restart the Center over the same actor storage; the whole import runs in one turn.
    const second = makeCore(remote, { now: Date.parse(T0) + 2050, storage });
    const two = await second.core.runDue(Date.parse(T0) + 2050);
    assert.equal(two.changeover.active, false);
    assert.equal(two.changeover.state, "done");
    assert.equal(two.changeover.count, expected.count);
    assert.equal(two.changeover.hash, expected.hash);
    assert.equal(two.changeover.parts, 3);
    const row = readRow(remote, "chg_import_parts");
    assert.equal(row.state, "done");
    assert.equal(row.count, expected.count);
    assert.equal(row.hash, expected.hash);
    assert.equal(row.error, null);
    assert.equal(row.finished_at, new Date(Date.parse(T0) + 2050).toISOString());

    const live = liveRecords(second.core.read());
    assert.equal(summarizeRecordSet(live).count, expected.count);
    assert.equal(summarizeRecordSet(live).hash, expected.hash);
    assert.equal(canonicalJson(live), canonicalJson(expected.records));
    assert.equal(
      Object.keys(second.core.read()).filter((key) => key.startsWith("__ct:")).length,
      0,
      "staging keys are cleared after the final part",
    );

    // A done row is never run again.
    const again = await second.core.runDue(Date.parse(T0) + 5000);
    assert.equal(again.changeover.ran, false);
    assert.equal(readRow(remote, "chg_import_parts").finished_at, row.finished_at);
    assert.equal(Object.keys(liveRecords(second.core.read())).length, expected.count);
    await second.binding.close();

    execFileSql(remote, prepared.files.cleanup);
    assert.equal(readCenterRows(remote).length, 0);
    assert.equal(readRow(remote, "chg_import_parts").state, "done");
  } finally {
    cleanupDir(dir);
  }
});

test("import tolerates a recording:settings record written by the new sender before import", async () => {
  const dir = tempDir();
  try {
    const sourcePath = makeSourceDb(dir, {
      count: 205,
      name: "ambient-source",
      extraRecords: {
        "recording:settings": { recordCalls: true, noticeText: "Made-up notice.", version: 1 },
      },
    });
    const expected = await sourceSummary(sourcePath);
    const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
      command: "import",
      dbPath: sourcePath,
      requestId: "chg_import_ambient",
      at: T0,
      patchPath: join(dir, "p-ambient.sql"),
      requestPath: join(dir, "r-ambient.sql"),
      statusPath: join(dir, "s-ambient.sql"),
      cleanupPath: join(dir, "c-ambient.sql"),
    });
    const remote = emptyDb(dir, "remote-ambient");
    execFileSql(remote, prepared.files.patch, prepared.files.request);
    const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000 });
    await seed(core, {
      "recording:settings": { recordCalls: false, noticeText: "", version: 9 },
    });
    const first = await core.runDue(Date.parse(T0) + 1000);
    assert.equal(first.changeover.active, false);
    assert.equal(first.changeover.state, "done");
    assert.equal(first.changeover.parts, 3);
    assert.equal(first.changeover.count, expected.count);
    assert.equal(first.changeover.hash, expected.hash);
    const live = liveRecords(core.read());
    assert.equal(canonicalJson(live), canonicalJson(expected.records));
    await binding.close();
  } finally {
    cleanupDir(dir);
  }
});

test("import request imports 5,000 records in one run in under 15 seconds", async () => {
  const dir = tempDir();
  try {
    const sourcePath = makeSourceDb(dir, { count: 4999 });
    const expected = await sourceSummary(sourcePath);
    assert.equal(expected.count, 5000);
    const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
      command: "import",
      dbPath: sourcePath,
      requestId: "chg_import_big",
      at: T0,
      patchPath: join(dir, "big-patch.sql"),
      requestPath: join(dir, "big-request.sql"),
      statusPath: join(dir, "big-status.sql"),
      cleanupPath: join(dir, "big-cleanup.sql"),
    });
    const remote = emptyDb(dir, "remote-big");
    execFileSql(remote, prepared.files.patch, prepared.files.request);
    const storage = new FakeActorStorage();
    const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000, storage });
    const started = performance.now();
    const result = await core.runDue(Date.parse(T0) + 1000);
    const elapsedMs = performance.now() - started;
    assert.equal(result.changeover.state, "done");
    assert.equal(result.changeover.count, 5000);
    assert.equal(result.changeover.parts, 50);
    assert.equal(Object.keys(liveRecords(core.read())).length, 5000);
    assert.ok(elapsedMs < 15000, `5,000-record import took ${Math.round(elapsedMs)} ms`);
    await binding.close();
  } finally {
    cleanupDir(dir);
  }
});

test("import refusals: LIVE_CALLS_PRESENT, TARGET_NOT_EMPTY, IMPORT_HASH_MISMATCH and IMPORT_COUNT_MISMATCH", async () => {
  const dir = tempDir();
  try {
    {
      const source = makeSourceDb(dir, {
        count: 2,
        liveCall: true,
        liveRecord: {
          id: "c1",
          state: "queued",
          caller_number: "+12025550199",
          agent_id: "agt_maya",
        },
        name: "live",
      });
      const refusedDir = join(dir, "refused-live");
      await assert.rejects(
        () =>
          prepareChangeoverRequest({
            databaseId: DEFAULT_DATABASE_ID,
            command: "import",
            dbPath: source,
            requestId: "chg_import_live",
            at: T0,
            patchPath: join(refusedDir, "p-live.sql"),
            requestPath: join(refusedDir, "r-live.sql"),
            statusPath: join(refusedDir, "s-live.sql"),
            cleanupPath: join(refusedDir, "c-live.sql"),
          }),
        (error) => {
          assert.equal(error.code, "LIVE_CALLS_PRESENT");
          assert.match(error.message, /c1 \(queued\)/);
          assert.doesNotMatch(error.message, /call:c1|12025550199|agt_maya/);
          assert.deepEqual(error.details.blockers, [{ id: "c1", state: "queued" }]);
          return true;
        },
      );
      assert.equal(existsSync(refusedDir), false, "refused import request writes nothing");

      const manual = await writeRawImport(dir, source, { id: "chg_import_live_hosted" });
      const remote = emptyDb(dir, "remote-live");
      execFileSql(remote, manual.patch, manual.request);
      const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000 });
      const due = await core.runDue(Date.parse(T0) + 1000);
      assert.equal(due.changeover.state, "failed");
      assert.match(due.changeover.error, /^LIVE_CALLS_PRESENT:/);
      assert.match(due.changeover.error, /c1 \(queued\)/);
      assert.doesNotMatch(due.changeover.error, /12025550199|agt_maya/);
      assert.equal(readRow(remote, "chg_import_live_hosted").state, "failed");
      assert.equal(Object.keys(core.read()).length, 0);
      await binding.close();
    }
    {
      const source = makeSourceDb(dir, { count: 2, name: "nonempty" });
      const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
        command: "import",
        dbPath: source,
        requestId: "chg_import_nonempty",
        at: T0,
        patchPath: join(dir, "p-ne.sql"),
        requestPath: join(dir, "r-ne.sql"),
        statusPath: join(dir, "s-ne.sql"),
        cleanupPath: join(dir, "c-ne.sql"),
      });
      const remote = emptyDb(dir, "remote-nonempty");
      execFileSql(remote, prepared.files.patch, prepared.files.request);
      const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000 });
      await seed(core, { settings: { mode: "demo" } });
      const due = await core.runDue(Date.parse(T0) + 1000);
      assert.equal(due.changeover.state, "failed");
      assert.match(due.changeover.error, /^TARGET_NOT_EMPTY:/);
      assert.equal(readRow(remote, "chg_import_nonempty").state, "failed");
      assert.deepEqual(core.read(), { settings: { mode: "demo", softphone: false } });
      await binding.close();
    }
    {
      const source = makeSourceDb(dir, { count: 3, name: "hash" });
      const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
        command: "import",
        dbPath: source,
        requestId: "chg_import_hash",
        at: T0,
        patchPath: join(dir, "p-hash.sql"),
        requestPath: join(dir, "r-hash.sql"),
        statusPath: join(dir, "s-hash.sql"),
        cleanupPath: join(dir, "c-hash.sql"),
      });
      const remote = emptyDb(dir, "remote-hash");
      execFileSql(remote, prepared.files.patch);
      const raw = new DatabaseSync(remote);
      raw.prepare("update center_records set value = ? where key = ?").run(
        JSON.stringify({ id: "call_0", disposition: "Changed" }),
        "history:call_0",
      );
      raw.close();
      execFileSql(remote, prepared.files.request);
      const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000 });
      const due = await core.runDue(Date.parse(T0) + 1000);
      assert.equal(due.changeover.state, "failed");
      assert.match(due.changeover.error, /^IMPORT_HASH_MISMATCH:/);
      assert.equal(Object.keys(core.read()).length, 0);
      await binding.close();
    }
    {
      const source = makeSourceDb(dir, { count: 3, name: "count" });
      const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
        command: "import",
        dbPath: source,
        requestId: "chg_import_count",
        at: T0,
        patchPath: join(dir, "p-count.sql"),
        requestPath: join(dir, "r-count.sql"),
        statusPath: join(dir, "s-count.sql"),
        cleanupPath: join(dir, "c-count.sql"),
      });
      const remote = emptyDb(dir, "remote-count");
      execFileSql(remote, prepared.files.patch);
      const raw = new DatabaseSync(remote);
      raw.prepare("delete from center_records where key = ?").run("history:call_2");
      raw.close();
      execFileSql(remote, prepared.files.request);
      const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000 });
      const due = await core.runDue(Date.parse(T0) + 1000);
      assert.equal(due.changeover.state, "failed");
      assert.match(due.changeover.error, /^IMPORT_COUNT_MISMATCH:/);
      await binding.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("import request refuses old-looking unfinished calls unless each is named stale, then imports them ended and fails their calling callbacks", async () => {
  const dir = tempDir();
  const oldTime = "2026-12-25T00:00:00.000Z";
  try {
    const source = makeSourceDb(dir, {
      count: 2,
      name: "stale",
      liveCall: true,
      liveRecord: {
        id: "c1",
        state: "queued",
        caller_number: "+12025550199",
        agent_id: "agt_maya",
        created_at: oldTime,
        updated_at: oldTime,
        queued_at: oldTime,
      },
      extraRecords: {
        "leg:leg_c1": {
          id: "leg_c1",
          work_item_id: "c1",
          state: "ringing",
          created_at: oldTime,
          updated_at: oldTime,
        },
        "callback:cb_calling": {
          id: "cb_calling",
          status: "calling",
          phone: "+12025550188",
          source_call_id: "c1",
          call_id: "c1",
          agent_id: "agt_maya",
          offered_agent_id: "agt_maya",
          claim_id: "claim_c1",
          next_try_at: oldTime,
          created_at: oldTime,
          updated_at: oldTime,
        },
      },
    });
    const base = {
      databaseId: DEFAULT_DATABASE_ID,
      command: "import",
      dbPath: source,
      at: T0,
    };
    const refusedDir = join(dir, "stale-refused");
    await assert.rejects(
      () =>
        prepareChangeoverRequest({
          ...base,
          requestId: "chg_stale_refused",
          patchPath: join(refusedDir, "p.sql"),
          requestPath: join(refusedDir, "r.sql"),
          statusPath: join(refusedDir, "s.sql"),
          cleanupPath: join(refusedDir, "c.sql"),
        }),
      (error) => {
        assert.equal(error.code, "LIVE_CALLS_PRESENT");
        assert.match(error.message, /c1 \(queued\)/);
        assert.match(error.message, /Older than 6 hours/);
        assert.match(error.message, /--stale-call/);
        assert.doesNotMatch(error.message, /12025550199|12025550188|agt_maya|call:c1/);
        assert.deepEqual(error.details.blockers, [{ id: "c1", state: "queued" }]);
        assert.deepEqual(error.details.staleCandidates, [{ id: "c1", state: "queued" }]);
        return true;
      },
    );
    assert.equal(existsSync(refusedDir), false, "unnamed old call does not auto-end or write files");

    const unknownDir = join(dir, "stale-unknown");
    await assert.rejects(
      () =>
        prepareChangeoverRequest({
          ...base,
          requestId: "chg_stale_unknown",
          staleCalls: ["missing_1"],
          patchPath: join(unknownDir, "p.sql"),
          requestPath: join(unknownDir, "r.sql"),
          statusPath: join(unknownDir, "s.sql"),
          cleanupPath: join(unknownDir, "c.sql"),
        }),
      (error) => {
        assert.equal(error.code, "STALE_CALL_UNKNOWN");
        assert.match(error.message, /missing_1/);
        assert.doesNotMatch(error.message, /12025550199|12025550188|agt_maya/);
        return true;
      },
    );
    assert.equal(existsSync(unknownDir), false, "unknown stale id writes nothing");

    const recentSource = makeSourceDb(dir, {
      count: 2,
      name: "stale-recent",
      liveCall: true,
      liveRecord: {
        id: "c2",
        state: "ringing",
        caller_number: "+12025550177",
        created_at: "2026-12-25T11:50:00.000Z",
        updated_at: "2026-12-25T11:55:00.000Z",
      },
    });
    const recentDir = join(dir, "stale-recent-refused");
    await assert.rejects(
      () =>
        prepareChangeoverRequest({
          databaseId: DEFAULT_DATABASE_ID,
          command: "import",
          dbPath: recentSource,
          requestId: "chg_stale_recent",
          at: T0,
          staleCalls: ["c2"],
          patchPath: join(recentDir, "p.sql"),
          requestPath: join(recentDir, "r.sql"),
          statusPath: join(recentDir, "s.sql"),
          cleanupPath: join(recentDir, "c.sql"),
        }),
      (error) => {
        assert.equal(error.code, "STALE_CALL_TOO_RECENT");
        assert.match(error.message, /c2 \(ringing\)/);
        assert.match(error.message, /not older than 6 hours/);
        assert.doesNotMatch(error.message, /12025550177/);
        assert.deepEqual(error.details, { id: "c2", state: "ringing" });
        return true;
      },
    );
    assert.equal(existsSync(recentDir), false, "too-recent stale id writes nothing");
    await assert.rejects(
      () =>
        prepareChangeoverRequest({
          databaseId: DEFAULT_DATABASE_ID,
          command: "import",
          dbPath: recentSource,
          requestId: "chg_recent_refused",
          at: T0,
          patchPath: join(dir, "recent-refused-p.sql"),
          requestPath: join(dir, "recent-refused-r.sql"),
          statusPath: join(dir, "recent-refused-s.sql"),
          cleanupPath: join(dir, "recent-refused-c.sql"),
        }),
      (error) => {
        assert.equal(error.code, "LIVE_CALLS_PRESENT");
        assert.match(error.message, /c2 \(ringing\)/);
        assert.match(error.message, /Finish every call first\./);
        assert.doesNotMatch(error.message, /--stale-call|Older than 6 hours/);
        assert.deepEqual(error.details.blockers, [{ id: "c2", state: "ringing" }]);
        assert.deepEqual(error.details.staleCandidates, []);
        return true;
      },
    );

    const goodDir = join(dir, "stale-good");
    const prepared = await prepareChangeoverRequest({
      ...base,
      requestId: "chg_stale_good",
      staleCalls: ["c1"],
      patchPath: join(goodDir, "patch.sql"),
      requestPath: join(goodDir, "request.sql"),
      statusPath: join(goodDir, "status.sql"),
      cleanupPath: join(goodDir, "cleanup.sql"),
    });
    assert.deepEqual(prepared.staleCallsEnded, [{ id: "c1", state: "queued" }]);
    assert.equal(existsSync(join(goodDir, "patch.sql")), true);
    const remote = emptyDb(dir, "remote-stale");
    execFileSql(remote, prepared.files.patch, prepared.files.request);
    const requestRow = readRow(remote, "chg_stale_good");
    assert.equal(requestRow.state, "open");
    assert.equal(requestRow.count, prepared.count);
    assert.equal(requestRow.hash, prepared.hash);
    const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000 });
    const due = await core.runDue(Date.parse(T0) + 1000);
    assert.equal(due.changeover.state, "done");
    assert.equal(due.changeover.count, prepared.count);
    assert.equal(due.changeover.hash, prepared.hash);
    const live = liveRecords(core.read());
    assert.equal(live["call:c1"], undefined);
    assert.equal(live["leg:leg_c1"], undefined);
    const history = live["history:c1"];
    assert.ok(history, "named old call moves to ended history");
    assert.equal(history.call.state, "ended");
    assert.equal(history.call.ended_at, T0);
    assert.equal(history.call.updated_at, T0);
    assert.equal(history.call.reconciled_at, T0);
    assert.equal(history.call.hangup_possibly_open, false);
    assert.equal(history.call.held, false);
    assert.equal(history.call.muted, false);
    assert.equal(history.finishedAt, Date.parse(T0));
    assert.equal(history.legs.length, 1);
    assert.equal(history.legs[0].state, "ended");
    assert.equal(history.legs[0].possibly_open, false);
    const callback = live["callback:cb_calling"];
    assert.equal(callback.status, "failed");
    assert.equal(callback.last_error, CALLING_CALLBACK_FAILED_REASON);
    assert.equal(callback.next_try_at, null);
    assert.equal(callback.call_id, null);
    assert.equal(callback.offered_agent_id, null);
    assert.equal(callback.offer_expires_at, null);
    assert.equal(callback.agent_id, null);
    assert.equal(callback.claimed_at, null);
    assert.equal(callback.ended_at, T0);
    assert.equal(callback.updated_at, T0);
    assert.equal(summarizeRecordSet(live).count, prepared.count);
    assert.equal(summarizeRecordSet(live).hash, prepared.hash);
    await binding.close();
  } finally {
    cleanupDir(dir);
  }
});

test("CLI import takes repeated --stale-call ids and refuses if any old unfinished call is unnamed", async () => {
  const dir = tempDir();
  const oldTime = "2026-12-24T06:00:00.000Z";
  const env = { ...process.env };
  delete env.CENTER_SECRET;
  delete env.TELNYX_API_KEY;
  delete env.TELNYX_PUBLIC_KEY;
  try {
    const source = makeSourceDb(dir, {
      count: 1,
      name: "cli-stale",
      liveCall: true,
      liveRecord: {
        id: "c1",
        state: "queued",
        caller_number: "+12025550199",
        created_at: oldTime,
        updated_at: oldTime,
      },
      extraRecords: {
        "call:c2": {
          id: "c2",
          state: "ringing",
          caller_number: "+12025550198",
          created_at: oldTime,
          updated_at: oldTime,
        },
      },
    });
    const patch = join(dir, "stale-patch.sql");
    const request = join(dir, "stale-request.sql");
    const ok = spawnSync(
      process.execPath,
      [
        CLI,
        "import",
        "--db",
        source,
        "--id",
        "chg_cli_stale_ok",
        "--at",
        T0,
        "--stale-call",
        "c1",
        "--stale-call",
        "c2",
        "--patch",
        patch,
        "--request",
        request,
        "--status",
        join(dir, "stale-status.sql"),
        "--cleanup",
        join(dir, "stale-cleanup.sql"),
        "--database-id",
        DEFAULT_DATABASE_ID,
      ],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /Named stale calls imported as ended: c1 \(queued\), c2 \(ringing\)/);
    assert.match(readFileSync(patch, "utf8"), /'history:c1'/);
    assert.match(readFileSync(patch, "utf8"), /'history:c2'/);
    assert.doesNotMatch(ok.stdout, /1202555019/);

    const remote = emptyDb(dir, "remote-cli-stale");
    execFileSql(remote, patch, request);
    const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000 });
    const due = await core.runDue(Date.parse(T0) + 1000);
    assert.equal(due.changeover.state, "done");
    const live = liveRecords(core.read());
    assert.equal(live["call:c1"], undefined);
    assert.equal(live["call:c2"], undefined);
    assert.equal(live["history:c1"].call.state, "ended");
    assert.equal(live["history:c2"].call.state, "ended");
    await binding.close();

    const refusedDir = join(dir, "cli-stale-refused");
    const partial = spawnSync(
      process.execPath,
      [
        CLI,
        "import",
        "--db",
        source,
        "--id",
        "chg_cli_stale_partial",
        "--at",
        T0,
        "--stale-call",
        "c1",
        "--patch",
        join(refusedDir, "p.sql"),
        "--request",
        join(refusedDir, "r.sql"),
        "--status",
        join(refusedDir, "s.sql"),
        "--cleanup",
        join(refusedDir, "c.sql"),
        "--database-id",
        DEFAULT_DATABASE_ID,
      ],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(partial.status, 1);
    assert.match(partial.stderr, /LIVE_CALLS_PRESENT/);
    assert.match(partial.stderr, /c2 \(ringing\)/);
    assert.doesNotMatch(partial.stderr, /1202555019/);
    assert.equal(existsSync(refusedDir), false, "partial stale names write nothing");
  } finally {
    cleanupDir(dir);
  }
});

test("export refuses with live calls, otherwise writes records with count and hash; check counts only", async () => {
  const dir = tempDir();
  try {
    {
      const remote = emptyDb(dir, "remote-live-export");
      const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
        command: "export",
        requestId: "chg_export_live",
        at: T0,
        requestPath: join(dir, "r-el.sql"),
        statusPath: join(dir, "s-el.sql"),
      });
      execFileSql(remote, prepared.files.request);
      const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000 });
      await seed(core, { settings: { mode: "demo" }, "call:c1": { id: "c1", state: "queued" } });
      const due = await core.runDue(Date.parse(T0) + 1000);
      assert.equal(due.changeover.state, "failed");
      assert.match(due.changeover.error, /^LIVE_CALLS_PRESENT:/);
      const db = new DatabaseSync(remote);
      assert.equal(
        db.prepare("select name from sqlite_master where name = 'center_records'").all().length,
        0,
      );
      db.close();
      await binding.close();
    }
    {
      const remote = emptyDb(dir, "remote-export");
      const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
        command: "export",
        requestId: "chg_export_ok",
        at: T0,
        requestPath: join(dir, "r-eok.sql"),
        statusPath: join(dir, "s-eok.sql"),
      });
      execFileSql(remote, prepared.files.request);
      const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000 });
      const records = {
        settings: { mode: "demo" },
        "callback:cb1": { id: "cb1", status: "pending" },
        "draft:call_1:agt_maya": { notes: "Made-up note" },
      };
      await seed(core, records);
      const due = await core.runDue(Date.parse(T0) + 1000);
      // A due tick can stamp a pending callback; export and check both hash
      // the records the Center actually holds before the request runs.
      const exported = liveRecords(core.read());
      const summary = summarizeRecordSet(exported);
      assert.equal(due.changeover.state, "done");
      assert.equal(due.changeover.count, summary.count);
      assert.equal(due.changeover.hash, summary.hash);
      const row = readRow(remote, "chg_export_ok");
      assert.equal(row.state, "done");
      assert.equal(row.count, summary.count);
      assert.equal(row.hash, summary.hash);
      assert.equal(row.error, null);
      const stored = readCenterRows(remote);
      assert.equal(stored.length, summary.count);
      const storedRecords = Object.fromEntries(stored.map((entry) => [entry.key, JSON.parse(entry.value)]));
      assert.equal(canonicalJson(storedRecords), canonicalJson(exported));
      const adapter = createLocalAdapter(remote, { readOnly: true });
      try {
        const readBack = await readSqlCenterRecords(adapter);
        assert.equal(readBack.count, summary.count);
        assert.equal(readBack.hash, summary.hash);
      } finally {
        await adapter.close();
      }
      const raw = new DatabaseSync(remote);
      assert.equal(raw.prepare("select version from center_version where id = 'main'").get().version, 1);
      raw.close();

      // Check returns count and hash only and leaves the Center alone.
      const check = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
        command: "check",
        requestId: "chg_check_ok",
        at: T0,
        requestPath: join(dir, "r-check.sql"),
        statusPath: join(dir, "s-check.sql"),
      });
      execFileSql(remote, check.files.request);
      const before = core.read();
      const checked = await core.runDue(Date.parse(T0) + 2000);
      assert.equal(checked.changeover.state, "done");
      assert.equal(checked.changeover.count, summary.count);
      assert.equal(checked.changeover.hash, summary.hash);
      assert.equal(canonicalJson(core.read()), canonicalJson(before));
      const checkRow = readRow(remote, "chg_check_ok");
      assert.equal(checkRow.state, "done");
      assert.equal(checkRow.count, summary.count);
      assert.equal(checkRow.hash, summary.hash);
      const version = new DatabaseSync(remote);
      assert.equal(version.prepare("select count(*) as n from center_records").get().n, summary.count);
      version.close();
      await binding.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("requests older than 30 minutes are refused, two open rows run in order, and missing tables poll quietly", async () => {
  const dir = tempDir();
  try {
    // Missing table: one cheap poll schedules 15 seconds later.
    {
      const remote = emptyDb(dir, "remote-empty");
      const { core, binding } = makeCore(remote, { now: Date.parse(T0) });
      const due = await core.runDue(Date.parse(T0));
      assert.equal(due.changeover.ran, false);
      assert.equal(due.changeover.nextAt, Date.parse(T0) + 15000);
      await binding.close();
    }
    {
      const remote = emptyDb(dir, "remote-rows");
      const now = Date.parse(T0);
      const expiredAt = new Date(now - 30 * 60 * 1000 - 1).toISOString();
      const firstAt = new Date(now - 2000).toISOString();
      const secondAt = new Date(now - 1000).toISOString();
      const sql = [
        buildRequestInsertSql({ id: "chg_expired", kind: "check", createdAt: expiredAt }),
        buildRequestInsertSql({ id: "chg_first", kind: "check", createdAt: firstAt }),
        buildRequestInsertSql({ id: "chg_second", kind: "check", createdAt: secondAt }),
      ].join("\n");
      const raw = new DatabaseSync(remote);
      raw.exec(sql);
      raw.close();
      const { core, binding } = makeCore(remote, { now });
      await seed(core, { settings: { mode: "demo" } });

      // Expired row fails first; then the two fresh rows run one per turn in order.
      const one = await core.runDue(now);
      assert.equal(one.changeover.requestId, "chg_expired");
      assert.equal(one.changeover.state, "failed");
      assert.match(readRow(remote, "chg_expired").error, /^REQUEST_EXPIRED:/);
      assert.equal(readRow(remote, "chg_first").state, "open");
      assert.equal(readRow(remote, "chg_second").state, "open");

      const two = await core.runDue(now + 25);
      assert.equal(two.changeover.requestId, "chg_first");
      assert.equal(two.changeover.state, "done");
      assert.equal(readRow(remote, "chg_first").finished_at, new Date(now + 25).toISOString());
      assert.equal(readRow(remote, "chg_second").state, "open");

      const three = await core.runDue(now + 50);
      assert.equal(three.changeover.requestId, "chg_second");
      assert.equal(three.changeover.state, "done");
      assert.equal(readRow(remote, "chg_second").finished_at, new Date(now + 50).toISOString());
      const rows = readAllRows(remote);
      assert.deepEqual(rows.map((row) => row.id), ["chg_expired", "chg_first", "chg_second"]);

      const after = await core.runDue(now + 100);
      assert.equal(after.changeover.ran, false);
      assert.deepEqual(readAllRows(remote), rows);
      await binding.close();
    }
  } finally {
    cleanupDir(dir);
  }
});

test("CLI prints secretless SQL and commands for import, export, check, status and cleanup, including the copy database", async () => {
  const dir = tempDir();
  const env = { ...process.env };
  delete env.CENTER_SECRET;
  delete env.TELNYX_API_KEY;
  delete env.TELNYX_PUBLIC_KEY;
  try {
    const source = makeSourceDb(dir, { count: 7, name: "cli-source" });
    const patch = join(dir, "cli-patch.sql");
    const request = join(dir, "cli-request.sql");
    const status = join(dir, "cli-status.sql");
    const cleanup = join(dir, "cli-cleanup.sql");
    const imported = spawnSync(
      process.execPath,
      [
        CLI,
        "import",
        "--db",
        source,
        "--id",
        "chg_cli_import",
        "--at",
        T0,
        "--database-id",
        COPY_DATABASE_ID,
        "--patch",
        patch,
        "--request",
        request,
        "--status",
        status,
        "--cleanup",
        cleanup,
      ],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(imported.status, 0, imported.stderr);
    assert.match(imported.stdout, new RegExp(`storage sqldb execute ${COPY_DATABASE_ID} --remote --file`));
    assert.match(imported.stdout, new RegExp(`storage sqldb execute ${COPY_DATABASE_ID} --remote --file ${patch}`));
    assert.match(imported.stdout, new RegExp(`storage sqldb execute ${COPY_DATABASE_ID} --remote --file ${request}`));
    assert.match(imported.stdout, new RegExp(`storage sqldb execute ${COPY_DATABASE_ID} --remote --file ${cleanup}`));
    assert.match(imported.stdout, /Expect state=done/);
    assert.match(readFileSync(patch, "utf8"), /INSERT INTO center_records/);
    assert.match(readFileSync(patch, "utf8"), /create table if not exists changeover_requests/);
    assert.match(readFileSync(request, "utf8"), /'chg_cli_import', 'import'/);
    assert.match(readFileSync(status, "utf8"), /FROM changeover_requests WHERE id = 'chg_cli_import'/);
    assert.match(readFileSync(cleanup, "utf8"), /DELETE FROM center_records;/);

    const checked = spawnSync(
      process.execPath,
      [CLI, "check", "--id", "chg_cli_check", "--at", T0, "--request", join(dir, "c-req.sql"), "--status", join(dir, "c-status.sql"), "--database-id", DEFAULT_DATABASE_ID],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(checked.status, 0, checked.stderr);
    assert.match(checked.stdout, new RegExp(`storage sqldb execute ${DEFAULT_DATABASE_ID} --remote --file`));
    assert.match(readFileSync(join(dir, "c-req.sql"), "utf8"), /'chg_cli_check', 'check'/);

    const exported = spawnSync(
      process.execPath,
      [CLI, "export", "--id", "chg_cli_export", "--at", T0, "--request", join(dir, "e-req.sql"), "--database-id", DEFAULT_DATABASE_ID],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(exported.status, 0, exported.stderr);
    assert.match(readFileSync(join(dir, "e-req.sql"), "utf8"), /'chg_cli_export', 'export'/);

    const statusRun = spawnSync(
      process.execPath,
      [CLI, "status", "--id", "chg_cli_import", "--status", join(dir, "read.sql"), "--database-id", DEFAULT_DATABASE_ID],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(statusRun.status, 0, statusRun.stderr);
    assert.match(statusRun.stdout, /Read the request result row/);
    assert.match(readFileSync(join(dir, "read.sql"), "utf8"), /WHERE id = 'chg_cli_import'/);

    const cleanRun = spawnSync(
      process.execPath,
      [CLI, "cleanup", "--cleanup", join(dir, "clean2.sql"), "--database-id", DEFAULT_DATABASE_ID],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(cleanRun.status, 0, cleanRun.stderr);
    assert.match(readFileSync(join(dir, "clean2.sql"), "utf8"), /DELETE FROM center_records;/);

    const bad = spawnSync(
      process.execPath,
      [CLI, "check", "--at", "not-a-time", "--database-id", DEFAULT_DATABASE_ID],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /BAD_ARGUMENT/);
    const missing = spawnSync(
      process.execPath,
      [CLI, "import", "--database-id", DEFAULT_DATABASE_ID],
      { cwd: dir, env, encoding: "utf8" },
    );
    assert.equal(missing.status, 1);
    assert.match(missing.stderr, /needs --db/);

    // The generated import patch works without applying any other tool.
    const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
      command: "import",
      dbPath: source,
      requestId: "chg_cli_verify",
      at: T0,
      patchPath: join(dir, "v-patch.sql"),
      requestPath: join(dir, "v-req.sql"),
      statusPath: join(dir, "v-status.sql"),
      cleanupPath: join(dir, "v-cleanup.sql"),
    });
    assert.match(readFileSync(prepared.files.patch, "utf8"), new RegExp(`-- Changeover import patch for request chg_cli_verify`));
  } finally {
    cleanupDir(dir);
  }
});

test("no generated request, status, cleanup or patch SQL file contains transaction control or PRAGMA", async () => {
  const dir = tempDir();
  try {
    const source = makeSourceDb(dir, { count: 4 });
    const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
      command: "import",
      dbPath: source,
      requestId: "chg_no_txn",
      at: T0,
      patchPath: join(dir, "no-txn-patch.sql"),
      requestPath: join(dir, "no-txn-request.sql"),
      statusPath: join(dir, "no-txn-status.sql"),
      cleanupPath: join(dir, "no-txn-cleanup.sql"),
    });
    for (const [name, file] of Object.entries(prepared.files)) {
      const paths = Array.isArray(file) ? file : [file];
      for (const sqlFile of paths) {
        assertNoTransactionWords(readFileSync(sqlFile, "utf8"), `${name} ${sqlFile}`);
      }
    }
    for (const command of ["export", "check"]) {
      const result = await prepareChangeoverRequest({
        databaseId: DEFAULT_DATABASE_ID,
        command,
        requestId: `chg_no_txn_${command}`,
        at: T0,
        requestPath: join(dir, `no-txn-${command}-request.sql`),
        statusPath: join(dir, `no-txn-${command}-status.sql`),
      });
      for (const sqlFile of Object.values(result.files)) {
        assertNoTransactionWords(readFileSync(sqlFile, "utf8"), `${command} ${sqlFile}`);
      }
    }
    const cleanup = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
      command: "cleanup",
      cleanupPath: join(dir, "no-txn-cleanup-only.sql"),
      at: T0,
    });
    assertNoTransactionWords(readFileSync(cleanup.files.cleanup, "utf8"), "cleanup");
    const status = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
      command: "status",
      requestId: "chg_no_txn",
      at: T0,
      statusPath: join(dir, "no-txn-status-only.sql"),
    });
    assertNoTransactionWords(readFileSync(status.files.status, "utf8"), "status");
  } finally {
    cleanupDir(dir);
  }
});

test("import splits past 2 MB into numbered files in order, prints every part command in order, and half a table is harmless", async () => {
  const dir = tempDir();
  try {
    const source = join(dir, "big.sqlite");
    const db = new DatabaseSync(source);
    db.exec(MIGRATION_013);
    const insert = db.prepare("insert into center_records (key, value) values (?, ?)");
    insert.run(
      "changeover",
      JSON.stringify({ kind: "changeover", asOf: FIXTURE_NOW, from: "fixture" }),
    );
    const payload = "x".repeat(6000);
    for (let i = 0; i < 400; i += 1) {
      insert.run(
        `history:big_${String(i).padStart(4, "0")}`,
        JSON.stringify({ id: `big_${i}`, note: payload }),
      );
    }
    db.prepare("update center_version set version = 1 where id = 'main'").run();
    db.close();
    const expected = await sourceSummary(source);

    const patchBase = join(dir, "split-patch.sql");
    const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
      command: "import",
      dbPath: source,
      requestId: "chg_split_big",
      at: T0,
      patchPath: patchBase,
      requestPath: join(dir, "split-request.sql"),
      statusPath: join(dir, "split-status.sql"),
      cleanupPath: join(dir, "split-cleanup.sql"),
    });
    assert.ok(prepared.parts >= 2, `expected split parts, got ${prepared.parts}`);
    assert.ok(Array.isArray(prepared.files.patch));
    assert.deepEqual(prepared.files.patch, prepared.files.patchParts);
    assert.deepEqual(prepared.commands.patch, prepared.commands.patchParts);
    assert.deepEqual(
      prepared.files.patch,
      Array.from(
        { length: prepared.parts },
        (_, index) => join(dir, `split-patch-${index + 1}.sql`),
      ),
    );
    for (let index = 0; index < prepared.parts; index += 1) {
      const sqlFile = prepared.files.patch[index];
      const text = readFileSync(sqlFile, "utf8");
      assert.ok(Buffer.byteLength(text, "utf8") <= MAX_SQL_FILE_BYTES, `${sqlFile} fits 2 MB`);
      assertNoTransactionWords(text, sqlFile);
      assert.match(prepared.commands.patch[index], new RegExp(`${sqlFile.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`));
      assert.match(prepared.commands.patch[index], /storage sqldb execute/);
    }
    assert.ok(prepared.commands.patch[0].includes("split-patch-1.sql"));
    assert.ok(prepared.commands.patch[prepared.parts - 1].includes(`split-patch-${prepared.parts}.sql`));

    // The human CLI output lists every patch command in order before the request row.
    const cli = spawnSync(
      process.execPath,
      [
        CLI,
        "import",
        "--db",
        source,
        "--id",
        "chg_split_cli",
        "--at",
        T0,
        "--database-id",
        DEFAULT_DATABASE_ID,
        "--patch",
        join(dir, "cli-split-patch.sql"),
        "--request",
        join(dir, "cli-split-request.sql"),
        "--status",
        join(dir, "cli-split-status.sql"),
        "--cleanup",
        join(dir, "cli-split-cleanup.sql"),
      ],
      { cwd: dir, env: { ...process.env }, encoding: "utf8" },
    );
    assert.equal(cli.status, 0, cli.stderr);
    const printed = [];
    for (let index = 1; index <= prepared.parts; index += 1) {
      printed.push(`cli-split-patch-${index}.sql`);
    }
    let lastIndex = -1;
    for (const needle of [...printed, "cli-split-request.sql", "cli-split-status.sql", "cli-split-cleanup.sql"]) {
      const at = cli.stdout.indexOf(needle);
      assert.ok(at > lastIndex, `${needle} is printed in order`);
      lastIndex = at;
    }

    // Only the first part applied: count/hash differ, so the Center refuses it
    // instead of reporting a short import as done.
    const half = emptyDb(dir, "remote-half");
    execFileSql(half, prepared.files.patch[0], prepared.files.request);
    const halfCore = makeCore(half, { now: Date.parse(T0) + 1000 });
    const halfDue = await halfCore.core.runDue(Date.parse(T0) + 1000);
    assert.equal(halfDue.changeover.state, "failed");
    assert.match(halfDue.changeover.error, /^IMPORT_(COUNT|HASH)_MISMATCH:/);
    assert.equal(readRow(half, "chg_split_big").state, "failed");
    await halfCore.binding.close();

    // All parts in order produce the exact set, and the Center completes it.
    const full = emptyDb(dir, "remote-full");
    execFileSql(full, prepared.files.patch, prepared.files.request);
    const fullCore = makeCore(full, { now: Date.parse(T0) + 1000 });
    let now = Date.parse(T0) + 1000;
    let due = await fullCore.core.runDue(now);
    for (let turn = 0; due.changeover.active && turn < 20; turn += 1) {
      now += 25;
      due = await fullCore.core.runDue(now);
    }
    assert.equal(due.changeover.state, "done");
    assert.equal(due.changeover.count, expected.count);
    assert.equal(due.changeover.hash, expected.hash);
    assert.equal(Object.keys(liveRecords(fullCore.core.read())).length, expected.count);
    await fullCore.binding.close();
  } finally {
    cleanupDir(dir);
  }
});

test("changeover request has no default database id and every command requires --database-id", async () => {
  const dir = tempDir();
  const env = { ...process.env };
  try {
    const source = makeSourceDb(dir, { count: 2, name: "no-default" });
    const cases = [
      { command: "import", dbPath: source },
      { command: "export" },
      { command: "check" },
      { command: "cleanup" },
      { command: "status", requestId: "chg_needs_id" },
    ];
    for (const item of cases) {
      await assert.rejects(
        () => prepareChangeoverRequest({ ...item, at: T0 }),
        (error) =>
          error instanceof Error &&
          error.code === "BAD_ARGUMENT" &&
          /--database-id is required/.test(error.message),
        `${item.command} refuses without --database-id`,
      );
    }
    await assert.rejects(
      () =>
        prepareChangeoverRequest({
          command: "cleanup",
          databaseId: "   ",
          at: T0,
          cleanupPath: join(dir, "blank-id.sql"),
        }),
      (error) => error.code === "BAD_ARGUMENT" && /--database-id is required/.test(error.message),
    );
    const cliCases = [
      ["import", "--db", source, "--patch", join(dir, "x-patch.sql")],
      ["export", "--request", join(dir, "x-req.sql")],
      ["check", "--request", join(dir, "x-check.sql")],
      ["cleanup", "--cleanup", join(dir, "x-cleanup.sql")],
      ["status", "--id", "chg_needs_id", "--status", join(dir, "x-status.sql")],
    ];
    for (const args of cliCases) {
      const result = spawnSync(process.execPath, [CLI, ...args], {
        cwd: dir,
        env,
        encoding: "utf8",
      });
      assert.equal(result.status, 1, `${args[0]} exits 1 without --database-id`);
      assert.match(result.stderr, /BAD_ARGUMENT/);
      assert.match(result.stderr, /--database-id is required/);
    }
    for (const file of ["x-patch.sql", "x-req.sql", "x-check.sql", "x-cleanup.sql", "x-status.sql"]) {
      assert.throws(() => readFileSync(join(dir, file)), /ENOENT/, `${file} is not written`);
    }
  } finally {
    cleanupDir(dir);
  }
});

test("import patch builder keeps a single oversized statement whole when packing parts", () => {
  const records = {
    changeover: { kind: "changeover", asOf: FIXTURE_NOW, from: "fixture" },
    "history:tiny": { id: "tiny" },
    "history:huge": { id: "huge", note: "z".repeat(5000) },
  };
  const parts = buildImportPatchParts(
    { id: "chg_builder", records, version: 1, updatedAt: T0, count: 3, hash: "h" },
    3000,
  );
  assert.ok(parts.length >= 2);
  for (const part of parts) assertNoTransactionWords(part, "builder part");
  assert.ok(parts.some((part) => part.includes('history:huge')));
  assert.ok(parts.every((part) => !part.includes('history:huge') || part.includes("INSERT INTO center_records")));
  assert.equal(buildImportPatchSql({ id: "chg_builder", records, version: 1, updatedAt: T0, count: 3, hash: "h" }).includes("BEGIN"), false);
});

test("import verification compares stored settings and ignores the derived softphone flag", async () => {
  const dir = tempDir();
  try {
    const sourcePath = makeSourceDb(dir, {
      count: 3,
      name: "softphone-source",
      extraRecords: {
        settings: { mode: "live", connectionId: "conn_fake", fromNumber: "+12028675300" },
      },
    });
    const expected = await sourceSummary(sourcePath);
    const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
      command: "import",
      dbPath: sourcePath,
      requestId: "chg_import_softphone",
      at: T0,
      patchPath: join(dir, "p-soft.sql"),
      requestPath: join(dir, "r-soft.sql"),
      statusPath: join(dir, "s-soft.sql"),
      cleanupPath: join(dir, "c-soft.sql"),
    });
    const remote = emptyDb(dir, "remote-softphone");
    execFileSql(remote, prepared.files.patch, prepared.files.request);
    const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000 });
    const due = await core.runDue(Date.parse(T0) + 1000);
    assert.equal(due.changeover.state, "done", due.changeover.error);
    assert.equal(due.changeover.count, expected.count);
    assert.equal(due.changeover.hash, expected.hash);
    assert.equal(core.read().settings.softphone, false);
    assert.deepEqual(liveRecords(core.read()), expected.records);
    assert.equal(Object.hasOwn(expected.records.settings, "softphone"), false);
    assert.deepEqual(
      liveRecords({ settings: { mode: "demo", softphone: true }, "__ct:x:1": { a: 1 } }),
      { settings: { mode: "demo" } },
    );
    await binding.close();
  } finally {
    cleanupDir(dir);
  }
});

test("import from an older SQL row with a stored softphone flag still verifies", async () => {
  const dir = tempDir();
  try {
    const sourcePath = makeSourceDb(dir, {
      count: 2,
      name: "stored-softphone-source",
      extraRecords: { settings: { mode: "demo", softphone: false, autoRing: false } },
    });
    const expected = await sourceSummary(sourcePath);
    assert.equal(Object.hasOwn(expected.records.settings, "softphone"), false);
    const prepared = await prepareChangeoverRequest({
      databaseId: DEFAULT_DATABASE_ID,
      command: "import",
      dbPath: sourcePath,
      requestId: "chg_import_stored_softphone",
      at: T0,
      patchPath: join(dir, "p-stored.sql"),
      requestPath: join(dir, "r-stored.sql"),
      statusPath: join(dir, "s-stored.sql"),
      cleanupPath: join(dir, "c-stored.sql"),
    });
    assert.equal(prepared.hash, expected.hash);
    const remote = emptyDb(dir, "remote-stored-softphone");
    execFileSql(remote, prepared.files.patch, prepared.files.request);
    const { core, binding } = makeCore(remote, { now: Date.parse(T0) + 1000 });
    const due = await core.runDue(Date.parse(T0) + 1000);
    assert.equal(due.changeover.state, "done", due.changeover.error);
    assert.deepEqual(liveRecords(core.read()), expected.records);
    assert.equal(core.read().settings.softphone, false);
    await binding.close();
  } finally {
    cleanupDir(dir);
  }
});
