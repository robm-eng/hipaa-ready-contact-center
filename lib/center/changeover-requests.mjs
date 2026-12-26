// Secretless changeover requests handled inside the hosted Center's due work.
// The releaser writes one open row in SQL (same database as env.DB); the
// Center checks at most every 15 seconds early on, then every 5 minutes, and
// never touches the press or webhook paths. Check finishes in one turn, export
// writes once, and import sends all records through the existing
// records.import plans in one run unless a caller limits parts per turn (then
// each part follows after at least 1 second so the platform can alarm).
import crypto from "node:crypto";
import {
  RECORD_TRANSFER_FORMAT,
  TRANSFER_STAGE_PREFIX,
  canonicalJson,
  expectedKeptAfterImport,
  importBlockingRecords,
  importedRecordSet,
  keptRecordSet,
  storedCenterRecord,
  summarizeRecordSet,
} from "./edge/transfer-records.mjs";
import { formatCallBlockers, releaseCallBlockers } from "./release-calls.mjs";
import { unsentCommands } from "./outbox.mjs";
import { prepareQuery } from "../db.mjs";

export const CHANGEOVER_REQUEST_POLL_MS = 15000;
export const CHANGEOVER_REQUEST_SLOW_POLL_MS = 5 * 60 * 1000;
export const CHANGEOVER_REQUEST_SLOW_AFTER_MS = 60 * 60 * 1000;
export const CHANGEOVER_REQUEST_STEP_MS = 25;
export const CHANGEOVER_IMPORT_PART_WAIT_MS = 1000;
export const CHANGEOVER_REQUEST_MAX_AGE_MS = 30 * 60 * 1000;
export const CHANGEOVER_IMPORT_PART_SIZE = 100;

// The one delay rule for idle looks (including missing table / SQL errors):
// every 15 s only for the first hour after Center start or the last request
// row seen, then every 5 minutes. Core only asks this function.
export function changeoverPollDelay({
  now = Date.now(),
  startedAt = null,
  lastRowAt = null,
  importDoneAt = null,
} = {}) {
  const at = Number(now);
  const marks = [startedAt, lastRowAt, importDoneAt]
    .map((value) => Number(value))
    .filter((value) => Number.isFinite(value));
  if (marks.length === 0) return CHANGEOVER_REQUEST_POLL_MS;
  const quietSince = Math.max(...marks);
  if (at - quietSince >= CHANGEOVER_REQUEST_SLOW_AFTER_MS) {
    return CHANGEOVER_REQUEST_SLOW_POLL_MS;
  }
  return CHANGEOVER_REQUEST_POLL_MS;
}
const MAX_RECORDS = 100000;
const MAX_PARTS = 10000;

function requestError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

function formatError(error) {
  const code =
    error && typeof error.code === "string" && error.code.trim()
      ? error.code.trim()
      : "CHANGEOVER_FAILED";
  const message =
    error && typeof error.message === "string" && error.message.trim()
      ? error.message.trim()
      : "failed";
  return `${code}: ${message}`;
}

function isNoSuchTable(error) {
  const text = `${error?.message ?? ""} ${error?.code ?? ""}`;
  return /no such table/i.test(text);
}

function rowsOf(result) {
  if (Array.isArray(result)) return result;
  return Array.isArray(result?.results) ? result.results : [];
}

function changesOf(result) {
  return Number(result?.meta?.changes ?? result?.changes ?? 0);
}

// Small SQL adapter over the Edge SQLDB binding (prepare/bind/all/run/batch)
// or the local SQLite binding with the same shape.
export function sqlBindingAdapter(db) {
  if (
    !db ||
    typeof db.prepare !== "function" ||
    typeof db.batch !== "function"
  ) {
    return null;
  }
  const prepare = (text, params = []) => {
    const { query, params: values } = prepareQuery(text, Array.isArray(params) ? params : []);
    return db.prepare(query).bind(...values);
  };
  return {
    async all(text, params = []) {
      const result = await prepare(text, params).all();
      return rowsOf(result);
    },
    async run(text, params = []) {
      const result = await prepare(text, params).run();
      return changesOf(result);
    },
    async batch(statements = []) {
      if (!Array.isArray(statements) || statements.length === 0) return [];
      const prepared = statements.map((statement) =>
        prepare(statement.sql, statement.params ?? []),
      );
      const results = await db.batch(prepared);
      return (Array.isArray(results) ? results : []).map((entry) => ({
        results: rowsOf(entry),
        meta: { changes: changesOf(entry) },
      }));
    },
  };
}

export function liveCenterRecords(records) {
  const out = {};
  for (const [key, value] of Object.entries(records ?? {})) {
    if (key.startsWith(TRANSFER_STAGE_PREFIX)) continue;
    out[key] = storedCenterRecord(key, value);
  }
  return out;
}

export function importTransferIdForRequest(requestId) {
  const digest = crypto
    .createHash("sha256")
    .update(String(requestId ?? ""))
    .digest("hex")
    .slice(0, 32);
  return `chg_${digest}`;
}

function parseJson(text, where) {
  try {
    return JSON.parse(text);
  } catch {
    throw requestError("CENTER_DATA_CORRUPT", `${where} is not valid JSON`);
  }
}

async function readSqlCenterRecords(sql) {
  let rows;
  try {
    rows = await sql.all("select key, value from center_records order by key", []);
  } catch (error) {
    if (isNoSuchTable(error)) {
      throw requestError(
        "CENTER_TABLES_MISSING",
        "SQL center_records is missing; apply the import patch or migration 013_center_store.sql first.",
      );
    }
    throw error;
  }
  const records = {};
  for (const row of rows) {
    if (typeof row?.key !== "string" || !row.key || typeof row.value !== "string") {
      throw requestError("CENTER_DATA_CORRUPT", "center_records contains a malformed row");
    }
    if (row.key.startsWith(TRANSFER_STAGE_PREFIX)) {
      throw requestError(
        "CENTER_DATA_CORRUPT",
        `center_records contains staging key ${row.key}`,
      );
    }
    records[row.key] = storedCenterRecord(row.key, parseJson(row.value, `center_records row ${row.key}`));
  }
  let versionRows = [];
  try {
    versionRows = await sql.all("select version from center_version where id = 'main'", []);
  } catch (error) {
    if (isNoSuchTable(error)) {
      throw requestError("CENTER_TABLES_MISSING", "SQL center_version is missing");
    }
    throw error;
  }
  const version = Number(versionRows[0]?.version ?? 0);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw requestError("CENTER_DATA_CORRUPT", "center_version main row is malformed");
  }
  return { records, version, ...summarizeRecordSet(records) };
}

const CENTER_STORE_DDL = [
  `create table if not exists center_records (
    key text primary key,
    value text not null,
    updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
  `create table if not exists center_version (
    id text primary key,
    version integer not null default 0,
    updated_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now'))
  )`,
];

async function ensureCenterStoreTables(sql) {
  await sql.batch([
    ...CENTER_STORE_DDL.map((text) => ({ sql: text, params: [] })),
    { sql: "insert or ignore into center_version (id, version) values ('main', 0)", params: [] },
  ]);
}

async function writeSqlCenterRecords(sql, records, now) {
  const stamp = new Date(now).toISOString();
  let versionRows;
  try {
    versionRows = await sql.all("select version from center_version where id = 'main'", []);
  } catch (error) {
    if (!isNoSuchTable(error)) throw error;
    await ensureCenterStoreTables(sql);
    versionRows = await sql.all("select version from center_version where id = 'main'", []);
  }
  const version = Number(versionRows[0]?.version ?? 0);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw requestError("CENTER_DATA_CORRUPT", "center_version main row is malformed");
  }
  const keys = Object.keys(records).sort();
  const nextVersion = version + 1;
  const statements = [
    { sql: "insert or ignore into center_version (id, version) values ('main', 0)", params: [] },
    {
      sql: "delete from center_records where (select version from center_version where id = 'main') = ?",
      params: [version],
    },
  ];
  for (const key of keys) {
    const value = records[key];
    if (value === undefined) {
      throw requestError("CENTER_DATA_CORRUPT", `Record ${key} is undefined.`);
    }
    statements.push({
      sql: "insert into center_records (key, value, updated_at) select ?, ?, ? where (select version from center_version where id = 'main') = ?",
      params: [key, JSON.stringify(value), stamp, version],
    });
  }
  statements.push({
    sql: "update center_version set version = ?, updated_at = ? where id = 'main' and version = ?",
    params: [nextVersion, stamp, version],
  });
  statements.push({
    sql: "select case when (select version from center_version where id = 'main') = ? and (select count(*) from center_records) = ? then 1 else 0 end as guard",
    params: [nextVersion, keys.length],
  });
  const results = await sql.batch(statements);
  const versionResult = results[2 + keys.length];
  if (changesOf(versionResult) !== 1) {
    throw requestError(
      "CENTER_SYNC_GUARD_FAILED",
      "SQL center_records sync was refused because the target changed.",
    );
  }
  const guard = results[3 + keys.length]?.results?.[0]?.guard;
  if (Number(guard) !== 1) {
    throw requestError(
      "CENTER_SYNC_GUARD_FAILED",
      "SQL center_records sync guard failed after writing.",
    );
  }
}

async function finishRequest(sql, row, { state, count = null, hash = null, removed = null, error = null, now }) {
  const stamp = new Date(now).toISOString();
  const changes =
    removed !== null && removed !== undefined
      ? await sql.run(
          "update changeover_requests set state = ?, count = ?, removed = ?, hash = ?, error = ?, finished_at = ? where id = ? and state = 'open'",
          [state, count, removed, hash, error, stamp, row.id],
        )
      : await sql.run(
          "update changeover_requests set state = ?, count = ?, hash = ?, error = ?, finished_at = ? where id = ? and state = 'open'",
          [state, count, hash, error, stamp, row.id],
        );
  return changes === 1;
}

async function abortImportStaging(center, transferId) {
  try {
    await center.submit({ type: "records.import.abort", transferId });
  } catch {
    // Staging cleanup never hides the original refusal or result.
  }
}

async function processCheck({ center }) {
  const records = liveCenterRecords(await center.read());
  const summary = summarizeRecordSet(records);
  return { done: true, count: summary.count, hash: summary.hash };
}

async function exportLiveRecordsToSql({ sql, center, now, action = "export" }) {
  const records = liveCenterRecords(await center.read());
  const blockers = releaseCallBlockers(records);
  if (blockers.length > 0) {
    throw requestError(
      "LIVE_CALLS_PRESENT",
      `Cannot ${action} while calls are unfinished: ${formatCallBlockers(blockers)}. Finish every call first.`,
    );
  }
  const summary = summarizeRecordSet(records);
  await writeSqlCenterRecords(sql, records, now);
  const check = await readSqlCenterRecords(sql);
  if (
    check.count !== summary.count ||
    check.hash !== summary.hash ||
    canonicalJson(check.records) !== canonicalJson(records)
  ) {
    throw requestError(
      "VERIFY_FAILED",
      `SQL center_records do not match the exported records (${check.count}/${check.hash} vs ${summary.count}/${summary.hash}).`,
    );
  }
  return { records, summary };
}

async function processExport({ sql, center, now }) {
  const { summary } = await exportLiveRecordsToSql({ sql, center, now, action: "export" });
  return { done: true, count: summary.count, hash: summary.hash };
}

async function processClear({ sql, center, now }) {
  const live = await center.read();
  const records = liveCenterRecords(live);
  const blockers = releaseCallBlockers(records);
  if (blockers.length > 0) {
    throw requestError(
      "LIVE_CALLS_PRESENT",
      `Cannot clear while calls are unfinished: ${formatCallBlockers(blockers)}. Finish every call first.`,
    );
  }
  const unsent = unsentCommands(live);
  if (unsent.length > 0) {
    throw requestError(
      "UNSENT_COMMANDS_PRESENT",
      `Cannot clear while ${unsent.length} command row(s) are unsent. Wait for the sender to finish them first.`,
    );
  }
  const summary = summarizeRecordSet(records);
  await writeSqlCenterRecords(sql, records, now);
  const check = await readSqlCenterRecords(sql);
  if (
    check.count !== summary.count ||
    check.hash !== summary.hash ||
    canonicalJson(check.records) !== canonicalJson(records)
  ) {
    throw requestError(
      "VERIFY_FAILED",
      `SQL center_records do not match the exported records (${check.count}/${check.hash} vs ${summary.count}/${summary.hash}).`,
    );
  }
  const response = await center.submit({
    type: "records.clear",
    hash: summary.hash,
    internal: true,
  });
  const result = response?.result;
  if (!result || result.cleared !== true) {
    const reason = result?.denied
      ? `denied${result.reason ? ` (${result.reason})` : ""}`
      : "Center returned no clear confirmation";
    throw requestError("RECORDS_CLEAR_FAILED", `Center did not clear the records: ${reason}.`);
  }
  const kept = Number(result.kept ?? result.count ?? 0);
  const removed = Number(result.removed ?? 0);
  return {
    done: true,
    count: kept,
    kept,
    removed,
    hash: summary.hash,
  };
}

async function processImport({ sql, center, row, now, maxPartsPerRun = Infinity }) {
  const source = await readSqlCenterRecords(sql);
  const blockers = releaseCallBlockers(source.records);
  if (blockers.length > 0) {
    throw requestError(
      "LIVE_CALLS_PRESENT",
      `Cannot move records while calls are unfinished: ${formatCallBlockers(blockers)}. Finish every call first.`,
    );
  }
  if (row.count !== null && row.count !== undefined && Number(row.count) !== source.count) {
    throw requestError(
      "IMPORT_COUNT_MISMATCH",
      `Import source count is ${source.count}, but the request says ${row.count}.`,
    );
  }
  if (row.hash !== null && row.hash !== undefined && String(row.hash) !== source.hash) {
    throw requestError(
      "IMPORT_HASH_MISMATCH",
      `Import source hash is ${source.hash}, but the request says ${row.hash}.`,
    );
  }

  const sourceImported = importedRecordSet(source.records);
  const sourceImportedSummary = summarizeRecordSet(sourceImported);
  const before = liveCenterRecords(await center.read());
  const beforeBlocking = importBlockingRecords(before);
  const beforeImported = importedRecordSet(before);
  const beforeImportedSummary = summarizeRecordSet(beforeImported);
  const transferId = importTransferIdForRequest(row.id);
  if (Object.keys(beforeBlocking).length > 0) {
    if (
      beforeImportedSummary.count === sourceImportedSummary.count &&
      beforeImportedSummary.hash === sourceImportedSummary.hash &&
      canonicalJson(beforeImported) === canonicalJson(sourceImported)
    ) {
      await abortImportStaging(center, transferId);
      return { done: true, count: source.count, hash: source.hash };
    }
    const blocking = importBlockingRecords(before);
    const blockingCount = Object.keys(blocking).length;
    if (blockingCount > 0) {
      const marker = before.changeover;
      if (
        !marker ||
        typeof marker !== "object" ||
        Array.isArray(marker) ||
        !Number.isFinite(Number(marker.asOf))
      ) {
        throw requestError(
          "TARGET_NOT_EMPTY",
          `The Center already holds ${blockingCount} record(s) with no changeover marker. Import runs once into an empty Center.`,
        );
      }
      throw requestError(
        "TARGET_DIFFERS",
        "The Center already holds different records. Import runs once into an empty Center.",
      );
    }
  }

  const keys = Object.keys(source.records).sort();
  if (keys.length > MAX_RECORDS) {
    throw requestError(
      "IMPORT_TOO_LARGE",
      `Import has ${keys.length} records; the limit is ${MAX_RECORDS}.`,
    );
  }
  const parts = Math.max(1, Math.ceil(keys.length / CHANGEOVER_IMPORT_PART_SIZE));
  if (parts > MAX_PARTS) {
    throw requestError(
      "IMPORT_TOO_MANY_PARTS",
      `Import would need ${parts} parts; the limit is ${MAX_PARTS}.`,
    );
  }

  const state = await center.read();
  const metaKey = `${TRANSFER_STAGE_PREFIX}${transferId}:meta`;
  const meta = state[metaKey] ?? null;
  let part = 0;
  if (meta !== null) {
    const validMeta =
      typeof meta === "object" &&
      !Array.isArray(meta) &&
      meta.transferId === transferId &&
      meta.parts === parts &&
      meta.format === RECORD_TRANSFER_FORMAT &&
      Array.isArray(meta.received);
    if (!validMeta) {
      await abortImportStaging(center, transferId);
      throw requestError(
        "IMPORT_STATE_CONFLICT",
        "An unfinished import for this request has different part settings; staging was aborted, try a new request.",
      );
    }
    const received = new Set(
      meta.received
        .map((value) => Number(value))
        .filter((value) => Number.isInteger(value) && value >= 0 && value < parts),
    );
    let found = false;
    for (let index = 0; index < parts; index += 1) {
      if (!received.has(index)) {
        part = index;
        found = true;
        break;
      }
    }
    if (!found) {
      await abortImportStaging(center, transferId);
      throw requestError(
        "IMPORT_STATE_CONFLICT",
        "Import staging had every part without a finish; staging was aborted, try a new request.",
      );
    }
  }

  const limit =
    Number.isFinite(Number(maxPartsPerRun)) && Number(maxPartsPerRun) >= 1
      ? Math.floor(Number(maxPartsPerRun))
      : parts;
  let sent = 0;
  for (let index = part; index < parts; index += 1) {
    const chunk = {};
    for (const key of keys.slice(
      index * CHANGEOVER_IMPORT_PART_SIZE,
      (index + 1) * CHANGEOVER_IMPORT_PART_SIZE,
    )) {
      chunk[key] = source.records[key];
    }
    const event = {
      type: "records.import",
      transferId,
      part: index,
      parts,
      format: RECORD_TRANSFER_FORMAT,
      records: chunk,
    };
    if (index === parts - 1) event.final = { count: source.count, hash: source.hash };
    let response;
    try {
      response = await center.submit(event);
    } catch (error) {
      await abortImportStaging(center, transferId);
      throw error;
    }
    sent += 1;
    if (index < parts - 1) {
      if (response?.result?.imported === true) {
        throw requestError("IMPORT_FAILED", "Center imported before the last part.");
      }
      if (sent >= limit) return { active: true, part: index, parts };
      continue;
    }
    if (response?.result?.imported !== true) {
      throw requestError("IMPORT_FAILED", "Center did not confirm the final import part.");
    }
  }
  const after = liveCenterRecords(await center.read());
  const afterImported = importedRecordSet(after);
  const afterSummary = summarizeRecordSet(afterImported);
  if (
    afterSummary.count !== sourceImportedSummary.count ||
    afterSummary.hash !== sourceImportedSummary.hash ||
    canonicalJson(afterImported) !== canonicalJson(sourceImported)
  ) {
    throw requestError(
      "VERIFY_FAILED",
      `Hosted Center records do not match the imported records (${afterSummary.count}/${afterSummary.hash} vs ${sourceImportedSummary.count}/${sourceImportedSummary.hash}).`,
    );
  }
  const beforeKept = keptRecordSet(before);
  const afterKept = keptRecordSet(after);
  const sourceKept = keptRecordSet(source.records);
  for (const [key, value] of Object.entries(beforeKept)) {
    const expectedValue = expectedKeptAfterImport(key, value, source.records);
    if (!(key in afterKept) || canonicalJson(afterKept[key]) !== canonicalJson(expectedValue)) {
      throw requestError(
        "VERIFY_FAILED",
        `Hosted Center changed kept record ${key} during import.`,
      );
    }
  }
  for (const [key, value] of Object.entries(sourceKept)) {
    if (key in beforeKept) continue;
    if (!(key in afterKept) || canonicalJson(afterKept[key]) !== canonicalJson(value)) {
      throw requestError(
        "VERIFY_FAILED",
        `Hosted Center did not keep imported record ${key}.`,
      );
    }
  }
  return { done: true, count: source.count, hash: source.hash, parts };
}

async function readOpenRequest(sql) {
  let rows;
  try {
    rows = await sql.all(
      "select id, kind, created_at, state, count, hash, error, finished_at from changeover_requests where state = 'open' order by created_at asc, rowid asc limit 1",
      [],
    );
  } catch (error) {
    if (isNoSuchTable(error)) return { missing: true, row: null };
    throw error;
  }
  return { missing: false, row: rows[0] ?? null };
}

export async function processChangeoverRequests({
  db,
  center,
  now = Date.now(),
  importPartsPerRun = Infinity,
} = {}) {
  const sql = sqlBindingAdapter(db);
  if (!sql) return null;
  const at = Number(now);
  const safeNow = Number.isFinite(at) ? at : Date.now();
  try {
    const found = await readOpenRequest(sql);
    if (found.missing || !found.row) {
      return { ran: false, active: false, nextAt: safeNow + CHANGEOVER_REQUEST_POLL_MS };
    }
    const row = found.row;
    if (!row || typeof row.id !== "string" || !row.id) {
      return { ran: false, active: false, nextAt: safeNow + CHANGEOVER_REQUEST_POLL_MS };
    }
    const kind = String(row.kind ?? "");
    const createdMs = Date.parse(String(row.created_at ?? ""));
    const expired =
      !Number.isFinite(createdMs) ||
      safeNow - createdMs > CHANGEOVER_REQUEST_MAX_AGE_MS;
    if (expired) {
      if (kind === "import") {
        await abortImportStaging(center, importTransferIdForRequest(row.id));
      }
      const error = Number.isFinite(createdMs)
        ? "REQUEST_EXPIRED: request is older than 30 minutes and was refused."
        : "REQUEST_EXPIRED: request created_at is not a valid time.";
      const changed = await finishRequest(sql, row, {
        state: "failed",
        error,
        now: safeNow,
      });
      return {
        ran: true,
        active: false,
        nextAt: safeNow + CHANGEOVER_REQUEST_STEP_MS,
        requestId: row.id,
        kind,
        state: "failed",
        error,
        changed,
      };
    }
    if (!["import", "export", "check", "clear"].includes(kind)) {
      const error = `BAD_REQUEST_KIND: ${kind || "missing"} is not import, export, check or clear.`;
      await finishRequest(sql, row, { state: "failed", error, now: safeNow });
      return {
        ran: true,
        active: false,
        nextAt: safeNow + CHANGEOVER_REQUEST_STEP_MS,
        requestId: row.id,
        state: "failed",
        error,
      };
    }
    let outcome;
    try {
      if (kind === "check") outcome = await processCheck({ center });
      else if (kind === "export") outcome = await processExport({ sql, center, now: safeNow });
      else if (kind === "clear") outcome = await processClear({ sql, center, now: safeNow });
      else
        outcome = await processImport({
          sql,
          center,
          row,
          now: safeNow,
          maxPartsPerRun: importPartsPerRun,
        });
    } catch (error) {
      if (kind === "import") {
        await abortImportStaging(center, importTransferIdForRequest(row.id));
      }
      const formatted = formatError(error);
      const changed = await finishRequest(sql, row, {
        state: "failed",
        error: formatted,
        now: safeNow,
      });
      return {
        ran: true,
        active: false,
        nextAt: safeNow + CHANGEOVER_REQUEST_STEP_MS,
        requestId: row.id,
        kind,
        state: "failed",
        error: formatted,
        changed,
      };
    }
    if (outcome.active) {
      return {
        ran: true,
        active: true,
        nextAt: safeNow + CHANGEOVER_IMPORT_PART_WAIT_MS,
        requestId: row.id,
        kind,
        part: outcome.part,
        parts: outcome.parts,
      };
    }
    const changed = await finishRequest(sql, row, {
      state: "done",
      count: outcome.count,
      hash: outcome.hash,
      removed: outcome.removed ?? null,
      error: null,
      now: safeNow,
    });
    return {
      ran: true,
      active: false,
      nextAt: safeNow + CHANGEOVER_REQUEST_STEP_MS,
      requestId: row.id,
      kind,
      state: "done",
      count: outcome.count,
      hash: outcome.hash,
      ...(outcome.kept !== undefined ? { kept: outcome.kept } : {}),
      ...(outcome.removed !== undefined ? { removed: outcome.removed } : {}),
      ...(outcome.parts !== undefined ? { parts: outcome.parts } : {}),
      changed,
    };
  } catch (error) {
    if (isNoSuchTable(error)) {
      return { ran: false, active: false, nextAt: safeNow + CHANGEOVER_REQUEST_POLL_MS };
    }
    return {
      ran: false,
      active: false,
      nextAt: safeNow + CHANGEOVER_REQUEST_POLL_MS,
    };
  }
}

export function hasChangeoverRequestBinding(env) {
  const db = env?.DB;
  return Boolean(
    db &&
      typeof db.prepare === "function" &&
      typeof db.batch === "function",
  );
}
