import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { listenLocalCenter } from "../lib/center/edge/local.mjs";
import {
  RECORD_TRANSFER_FORMAT,
  abortRecordsImport,
  canonicalJson,
  createRecordDoor,
  exportRecordsFromDoor,
  importRecordsThroughDoor,
  recordsHash,
  summarizeRecordSet,
  transferRecordPlans,
} from "../lib/center/edge/transfer-records.mjs";
import {
  readBundleFile,
  readSqlCenterRecords,
  runHostedChangeover,
  writeBundleFile,
  writeSqlCenterRecords,
} from "../scripts/changeover-hosted.mjs";
import { createLocalAdapter } from "../scripts/changeover-db.mjs";

// These tests drive the Center door, actor sender and record transfer with
// internal events and direct seeds, not person sessions; pin sign-in off so
// their promise holds in both suites.
process.env.CC_PERSON_LOGIN = "0";

const SECRET = "transfer-test-secret";

function sampleRecords() {
  return {
    changeover: {
      kind: "changeover",
      from: "ac93156",
      asOf: 1798000000000,
      createdAt: "2026-12-24T12:00:00.000Z",
      records: 6,
    },
    "agent:agt_maya": { id: "agt_maya", display_name: "Maya Chen", status: "Available" },
    "queue:q_intake": { id: "q_intake", name: "General Support" },
    "callback:cb1": { id: "cb1", phone: "+12025550101", status: "pending" },
    "draft:c1:agt_maya": {
      call_id: "c1",
      agent_id: "agt_maya",
      notes: "Fictional note",
      outcome: "resolved",
      updated_at: "2026-12-24T11:00:00.000Z",
    },
    "history:c1": {
      id: "c1",
      call: { id: "c1", state: "ended", disposition: "resolved" },
      legs: [],
      finishedAt: 1798000000000,
    },
    "dedupe:voice:evt-old": { at: 1797999900000, expiresAt: 1798001700000, result: null, commandIds: [] },
  };
}

async function startCenter(t, { records = null, plans = transferRecordPlans() } = {}) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-transfer-"));
  const file = path.join(dir, "center.json");
  const local = await listenLocalCenter({ file, secret: SECRET, plans });
  t.after(async () => {
    await local.stop();
    await rm(dir, { recursive: true, force: true });
  });
  const door = createRecordDoor({ url: local.url, secret: SECRET });
  if (records) await door.submitRaw({ type: "app.bootstrap", records });
  return { local, door, dir, file, url: local.url };
}

test("export reads every live record through the signed door and rejects a bad signature", async (t) => {
  const records = {
    ...sampleRecords(),
    "call:live-1": { id: "live-1", state: "agent_answered" },
  };
  const { door, local } = await startCenter(t, { records });
  // Explicit allowLiveCalls: export refuses a live call by default since
  // golive 4.3; this test covers reading every live record and bad signature.
  const exported = await exportRecordsFromDoor(door, { allowLiveCalls: true });
  assert.equal(exported.format, RECORD_TRANSFER_FORMAT);
  assert.equal(exported.count, Object.keys(records).length);
  assert.equal(exported.hash, recordsHash(records));
  assert.equal(canonicalJson(exported.records), canonicalJson(records));

  const bad = createRecordDoor({ url: local.url, secret: "wrong" });
  await assert.rejects(exportRecordsFromDoor(bad), (error) => {
    assert.equal(error.status, 401);
    assert.equal(error.code, "CENTER_HTTP_401");
    return true;
  });
  const unsigned = await fetch(`${local.url}/submit`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event: { type: "records.export" } }),
  });
  assert.equal(unsigned.status, 401);
});

test("import into an empty hosted Center runs in parts with a final count and hash, then is idempotent", async (t) => {
  const { door } = await startCenter(t);
  const records = sampleRecords();
  const summary = summarizeRecordSet(records);
  const first = await importRecordsThroughDoor(door, records, { partSize: 2, transferId: "imp-one" });
  assert.equal(first.ok, true);
  assert.equal(first.changed, true);
  assert.equal(first.alreadyImported, false);
  assert.equal(first.parts, Math.ceil(Object.keys(records).length / 2));
  assert.equal(first.count, summary.count);
  assert.equal(first.hash, summary.hash);
  assert.ok(first.version >= 1);

  const exported = await exportRecordsFromDoor(door);
  assert.equal(exported.count, summary.count);
  assert.equal(exported.hash, summary.hash);
  assert.equal(canonicalJson(exported.records), canonicalJson(records));

  const again = await importRecordsThroughDoor(door, records, { partSize: 2, transferId: "imp-two" });
  assert.equal(again.ok, true);
  assert.equal(again.changed, false);
  assert.equal(again.alreadyImported, true);
  assert.equal(again.version, exported.version);
  assert.equal((await exportRecordsFromDoor(door)).version, exported.version);
});

test("import refuses a non-empty Center, a live call, and bad counts or hashes", async (t) => {
  const records = sampleRecords();

  const marked = await startCenter(t, { records });
  await assert.rejects(
    importRecordsThroughDoor(marked.door, { ...records, "agent:extra": { id: "extra" } }, { partSize: 2 }),
    (error) => {
      assert.equal(error.code, "TARGET_DIFFERS");
      assert.equal(error.status, 409);
      return true;
    },
  );

  const unmarkedRecords = { "agent:only": { id: "only" } };
  const unmarked = await startCenter(t, { records: unmarkedRecords });
  await assert.rejects(importRecordsThroughDoor(unmarked.door, records, { partSize: 2 }), (error) => {
    assert.equal(error.code, "TARGET_NOT_EMPTY");
    return true;
  });

  const empty = await startCenter(t);
  await assert.rejects(
    importRecordsThroughDoor(
      empty.door,
      { ...records, "call:live": { id: "live", state: "agent_answered" } },
      { partSize: 2 },
    ),
    (error) => {
      assert.equal(error.code, "LIVE_CALLS_PRESENT");
      return true;
    },
  );
  const afterLive = await exportRecordsFromDoor(empty.door);
  assert.equal(afterLive.count, 0);
  assert.equal(afterLive.version, 0, "refused import wrote nothing");

  const keys = Object.keys(records).sort();
  const part0 = { [keys[0]]: records[keys[0]], [keys[1]]: records[keys[1]] };
  const rest = {};
  for (const key of keys.slice(2)) rest[key] = records[key];
  await empty.door.submitRaw({
    type: "records.import",
    transferId: "manual",
    part: 0,
    parts: 2,
    format: RECORD_TRANSFER_FORMAT,
    records: part0,
  });
  await assert.rejects(
    empty.door.submitRaw({
      type: "records.import",
      transferId: "manual",
      part: 1,
      parts: 2,
      format: RECORD_TRANSFER_FORMAT,
      records: rest,
      final: { count: summaryRecordCount(records), hash: "0".repeat(64) },
    }),
    (error) => {
      assert.equal(error.code, "IMPORT_HASH_MISMATCH");
      return true;
    },
  );
  await assert.rejects(
    empty.door.submitRaw({
      type: "records.import",
      transferId: "with-id",
      part: 0,
      parts: 1,
      format: RECORD_TRANSFER_FORMAT,
      records: { "agent:x": { id: "x" } },
      final: { count: 1, hash: recordsHash({ "agent:x": { id: "x" } }) },
      id: "evt-not-allowed",
    }),
    (error) => {
      assert.equal(error.code, "IMPORT_EVENT_ID_FORBIDDEN");
      return true;
    },
  );
  // Staging stays hidden from export and can be aborted, leaving an empty Center ready again.
  assert.equal((await exportRecordsFromDoor(empty.door)).count, 0);
  const aborted = await abortRecordsImport(empty.door, "manual");
  assert.equal(aborted.aborted, true);
  assert.equal(aborted.removed, 2);
  const retry = await importRecordsThroughDoor(empty.door, records, { partSize: 3, transferId: "after-abort" });
  assert.equal(retry.changed, true);
  assert.equal(retry.hash, recordsHash(records));
});

function summaryRecordCount(records) {
  return Object.keys(records).length;
}

test("import allows the recording:settings record the due hook writes before import, then replaces or removes it", async (t) => {
  const ambient = { "recording:settings": { recordCalls: false, noticeText: "", version: 7 } };
  const records = sampleRecords();

  const removed = await startCenter(t, { records: ambient });
  const first = await importRecordsThroughDoor(removed.door, records, {
    partSize: 2,
    transferId: "ambient-remove",
  });
  assert.equal(first.ok, true);
  assert.equal(first.count, summarizeRecordSet(records).count);
  const exportedWithout = await exportRecordsFromDoor(removed.door);
  assert.equal(canonicalJson(exportedWithout.records), canonicalJson(records));
  assert.equal(exportedWithout.records["recording:settings"], undefined);

  const withSource = {
    ...records,
    "recording:settings": { recordCalls: true, noticeText: "Source notice.", version: 1 },
  };
  const replaced = await startCenter(t, { records: ambient });
  const second = await importRecordsThroughDoor(replaced.door, withSource, {
    partSize: 2,
    transferId: "ambient-replace",
  });
  assert.equal(second.ok, true);
  assert.equal(second.hash, recordsHash(withSource));
  const exportedWith = await exportRecordsFromDoor(replaced.door);
  assert.equal(canonicalJson(exportedWith.records), canonicalJson(withSource));

  const blocked = await startCenter(t, {
    records: { ...ambient, "agent:other": { id: "other" } },
  });
  await assert.rejects(
    importRecordsThroughDoor(blocked.door, records, { partSize: 2, transferId: "ambient-blocked" }),
    (error) => {
      assert.equal(error.code, "TARGET_NOT_EMPTY");
      assert.equal(error.status, 409);
      return true;
    },
  );
});

test("import part retries are safe and a changed part is refused", async (t) => {
  const { door } = await startCenter(t);
  const records = sampleRecords();
  const keys = Object.keys(records).sort();
  const first = { [keys[0]]: records[keys[0]] };
  const remaining = {};
  for (const key of keys.slice(1)) remaining[key] = records[key];
  const sent = await door.submitRaw({
    type: "records.import",
    transferId: "retry-id",
    part: 0,
    parts: 2,
    format: RECORD_TRANSFER_FORMAT,
    records: first,
  });
  assert.equal(sent.result.duplicate, false);
  assert.equal(sent.result.received, 1);
  const same = await door.submitRaw({
    type: "records.import",
    transferId: "retry-id",
    part: 0,
    parts: 2,
    format: RECORD_TRANSFER_FORMAT,
    records: first,
  });
  assert.equal(same.result.duplicate, true);
  assert.equal(same.version, sent.version, "an identical retry writes nothing");
  await assert.rejects(
    door.submitRaw({
      type: "records.import",
      transferId: "retry-id",
      part: 0,
      parts: 2,
      format: RECORD_TRANSFER_FORMAT,
      records: { [keys[0]]: { changed: true } },
    }),
    (error) => {
      assert.equal(error.code, "IMPORT_PART_CONFLICT");
      return true;
    },
  );
  const summary = summarizeRecordSet(records);
  const final = await door.submitRaw({
    type: "records.import",
    transferId: "retry-id",
    part: 1,
    parts: 2,
    format: RECORD_TRANSFER_FORMAT,
    records: remaining,
    final: { count: summary.count, hash: summary.hash },
  });
  assert.equal(final.result.imported, true);
  assert.equal(canonicalJson((await exportRecordsFromDoor(door)).records), canonicalJson(records));
});

test("a Center export imports whole into a second empty Center", async (t) => {
  const source = sampleRecords();
  const one = await startCenter(t, { records: source });
  const two = await startCenter(t);
  const exported = await exportRecordsFromDoor(one.door);
  const imported = await importRecordsThroughDoor(two.door, exported.records, { partSize: 4 });
  assert.equal(imported.changed, true);
  assert.equal(imported.hash, exported.hash);
  const roundTrip = await exportRecordsFromDoor(two.door);
  assert.equal(canonicalJson(roundTrip.records), canonicalJson(source));
});

test("SQL center records move through the hosted door both ways and keep guard rules", async (t) => {
  const dir = await mkdtemp(path.join(os.tmpdir(), "cc-transfer-sql-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const sqlPath = path.join(dir, "old.sqlite");
  const outDb = path.join(dir, "copy.sqlite");
  const bundlePath = path.join(dir, "records.json");
  const migration = await readFile(new URL("../migrations/013_center_store.sql", import.meta.url), "utf8");

  const adapter = createLocalAdapter(sqlPath);
  await adapter.exec(migration);
  const { door, url } = await startCenter(t);
  const records = sampleRecords();
  const summary = summarizeRecordSet(records);
  const written = await writeSqlCenterRecords(adapter, { records, ...summary });
  assert.equal(written.changed, true);
  assert.equal(written.version, 1);
  const readBack = await readSqlCenterRecords(adapter);
  assert.equal(readBack.hash, summary.hash);
  assert.equal(readBack.count, summary.count);
  const noOp = await writeSqlCenterRecords(adapter, { records, ...summary });
  assert.equal(noOp.noOp, true);
  await adapter.close();

  const importedReport = await runHostedChangeover({
    command: "import",
    url,
    secret: SECRET,
    dbPath: sqlPath,
    partSize: 2,
  });
  assert.equal(importedReport.count, summary.count);
  assert.equal(importedReport.hash, summary.hash);
  assert.equal(importedReport.changed, true);

  const exported = await runHostedChangeover({
    command: "export",
    url,
    secret: SECRET,
    outPath: bundlePath,
  });
  const bundle = await readBundleFile(bundlePath);
  assert.equal(bundle.count, summary.count);
  assert.equal(bundle.hash, summary.hash);
  assert.equal(canonicalJson(bundle.records), canonicalJson(records));

  const copyAdapter = createLocalAdapter(outDb);
  await copyAdapter.exec(migration);
  const synced = await writeSqlCenterRecords(copyAdapter, exported);
  assert.equal(synced.changed, true);
  await copyAdapter.close();

  // A store that holds unrelated records without a changeover marker is never overwritten.
  const unmarkedPath = path.join(dir, "unmarked.sqlite");
  const unmarked = createLocalAdapter(unmarkedPath);
  await unmarked.exec(migration);
  await unmarked.exec(
    `insert into center_records (key, value) values ('agent:other', '{"id":"other"}'); update center_version set version = 1 where id = 'main';`,
  );
  await assert.rejects(writeSqlCenterRecords(unmarked, exported), (error) => {
    assert.equal(error.code, "TARGET_NOT_EMPTY");
    return true;
  });
  await unmarked.close();

  // Re-exporting into a previous changeover snapshot refreshes it for way-back.
  const refreshAdapter = createLocalAdapter(sqlPath);
  const sameRefresh = await writeSqlCenterRecords(refreshAdapter, exported);
  assert.equal(sameRefresh.noOp, true);
  const newerRecords = { ...exported.records, "agent:new": { id: "new" } };
  const refreshed = await writeSqlCenterRecords(refreshAdapter, {
    records: newerRecords,
    ...summarizeRecordSet(newerRecords),
  });
  assert.equal(refreshed.changed, true);
  assert.equal(refreshed.version, 2);
  await refreshAdapter.close();
  await writeBundleFile(path.join(dir, "again.json"), exported);
});
