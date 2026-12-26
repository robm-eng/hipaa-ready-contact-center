#!/usr/bin/env node
// Way back: copy the Center's callbacks, drafts and finished calls (with their
// notes and legs) into the old runtime tables in old shape. Dry run (default)
// only counts and lists. --apply makes runtime_callbacks, call_drafts,
// runtime_calls and runtime_legs match the Center exactly in one guarded
// transaction, then verifies counts and 10 random rows field by field. Running
// it a second time changes nothing.
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import {
  ChangeoverError,
  assertRecordingTablesKept,
  createHostedAdapter,
  createLocalAdapter,
  readRecordingTables,
} from "./changeover-db.mjs";
import { formatCallBlockers, releaseCallBlockers } from "../lib/center/release-calls.mjs";

export { ChangeoverError, createHostedAdapter, createLocalAdapter };

export const SAMPLE_SEED = 0x20261225;

// Old-version tables that belong to the way back. New-version tables
// (center_records, call_recordings, recording_settings, ...) are never in the
// patch, so recording rows written after the switch stay untouched.
export const PATCH_TABLES = [
  { name: "runtime_callbacks", columns: ["id", "data", "updated_at"], orderBy: "id" },
  { name: "call_drafts", columns: ["call_id", "agent_id", "notes", "outcome", "updated_at"], orderBy: "call_id, agent_id" },
  { name: "runtime_calls", columns: ["id", "state", "agent_id", "queue_id", "data", "updated_at"], orderBy: "id" },
  { name: "runtime_legs", columns: ["id", "work_item_id", "data", "updated_at"], orderBy: "id" },
  { name: "runtime_config", columns: ["id", "data", "updated_at"], orderBy: "id" },
  { name: "telnyx_settings", columns: ["id", "connection_id", "from_number", "agent_endpoint", "auto_ring", "updated_at"], orderBy: "id" },
  { name: "agent_endpoints", columns: ["agent_id", "endpoint_type", "endpoint_value", "updated_at"], orderBy: "agent_id" },
  { name: "number_routes", columns: ["phone_number", "label", "greeting", "menu_prompt", "queue_map", "default_queue", "priority", "enabled", "updated_at"], orderBy: "phone_number" },
];

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Uint8Array) return `X'${Buffer.from(value).toString("hex")}'`;
  return `'${String(value).replaceAll("'", "''")}'`;
}

async function readPatchRows(adapter) {
  const out = {};
  for (const table of PATCH_TABLES) {
    out[table.name] = await adapter.query(
      `select ${table.columns.join(", ")} from ${table.name} order by ${table.orderBy}`,
      [],
    );
  }
  return out;
}

async function readPatchSchemas(adapter) {
  const names = PATCH_TABLES.map((table) => table.name);
  const placeholders = names.map(() => "?").join(", ");
  const rows = await adapter.query(
    `select name, sql from sqlite_master where type = 'table' and name in (${placeholders})`,
    names,
  );
  const schemas = {};
  for (const row of rows) schemas[row.name] = row.sql;
  const missing = names.filter((name) => !schemas[name]);
  if (missing.length > 0) {
    throw new ChangeoverError(
      "OLD_SCHEMA_MISSING",
      `Old table(s) missing for the way-back patch: ${missing.join(", ")}.`,
      { missing },
    );
  }
  return schemas;
}

export const MAX_SQL_FILE_BYTES = 2_000_000;

function keyColumnsFor(table) {
  return table.orderBy.split(",").map((part) => part.trim()).filter(Boolean);
}

function rowKeyPredicate(table, row, joiner = " AND ") {
  return keyColumnsFor(table)
    .map((col) => `${col} = ${sqlLiteral(row[col])}`)
    .join(joiner);
}

export function buildOldTablesPatch(rowsByTable) {
  const lines = [
    "-- Way-back patch for the old SQLDB tables, written by scripts/changeover-back.mjs.",
    "-- Replaces only these old tables. Center and recording tables are never touched.",
  ];
  const counts = {};
  for (const table of PATCH_TABLES) {
    const rows = rowsByTable[table.name] ?? [];
    counts[table.name] = rows.length;
    lines.push(`DELETE FROM ${table.name};`);
    const cols = table.columns.join(", ");
    for (const row of rows) {
      const values = table.columns.map((col) => sqlLiteral(row[col])).join(", ");
      lines.push(`INSERT INTO ${table.name} (${cols}) VALUES (${values});`);
    }
  }
  lines.push(...PATCH_TABLES.map((table) => `-- rows ${table.name}: ${counts[table.name]}`));
  return { sql: `${lines.join("\n")}\n`, counts };
}

function splitSqlFilePath(basePath, count) {
  if (count <= 1) return [basePath];
  const ext = path.extname(basePath);
  const stem = ext ? basePath.slice(0, -ext.length) : basePath;
  return Array.from({ length: count }, (_, index) => `${stem}-${index + 1}${ext}`);
}

function rowKeyId(table, row) {
  return JSON.stringify(keyColumnsFor(table).map((col) => canonicalValue(row[col]) ?? null));
}

function rowKeyExpression(table, row) {
  const values = keyColumnsFor(table).map((col) => sqlLiteral(row[col]));
  return values.length === 1 ? values[0] : `(${values.join(", ")})`;
}

export function buildOldTablesPatchParts(
  rowsByTable,
  maxBytes = MAX_SQL_FILE_BYTES,
  { beforeRows = null } = {},
) {
  const full = buildOldTablesPatch(rowsByTable);
  if (Buffer.byteLength(full.sql, "utf8") <= maxBytes) return [full.sql];
  const { counts } = full;
  const units = [];
  for (const table of PATCH_TABLES) {
    const rows = rowsByTable[table.name] ?? [];
    const cols = table.columns.join(", ");
    if (beforeRows) {
      const wanted = new Set(rows.map((row) => rowKeyId(table, row)));
      for (const stale of beforeRows[table.name] ?? []) {
        if (!wanted.has(rowKeyId(table, stale))) {
          units.push(`DELETE FROM ${table.name} WHERE ${rowKeyPredicate(table, stale)};`);
        }
      }
    }
    if (rows.length === 0) {
      if (!beforeRows) units.push(`DELETE FROM ${table.name};`);
      continue;
    }
    if (!beforeRows) {
      const keyExpr =
        keyColumnsFor(table).length === 1
          ? keyColumnsFor(table)[0]
          : `(${keyColumnsFor(table).join(", ")})`;
      const keep = rows.map((row) => rowKeyExpression(table, row)).join(", ");
      units.push(`DELETE FROM ${table.name} WHERE ${keyExpr} NOT IN (${keep});`);
    }
    for (const row of rows) {
      const values = table.columns.map((col) => sqlLiteral(row[col])).join(", ");
      units.push(
        `DELETE FROM ${table.name} WHERE ${rowKeyPredicate(table, row)};\nINSERT INTO ${table.name} (${cols}) VALUES (${values});`,
      );
    }
  }
  const header = (part) => [
    `-- Way-back patch for the old SQLDB tables, part ${part}, written by scripts/changeover-back.mjs.`,
    "-- Replaces only these old tables. Center and recording tables are never touched.",
    "-- Apply parts in order; each part can be applied again safely.",
  ].join("\n") + "\n";
  const footer = PATCH_TABLES.map((table) => `-- rows ${table.name}: ${counts[table.name]}`).join("\n") + "\n";
  const budget = Math.max(1024, maxBytes - 512);
  const parts = [];
  let current = "";
  const flush = () => {
    if (current !== "") parts.push(current);
    current = "";
  };
  for (const unit of units) {
    const piece = unit.endsWith("\n") ? unit : `${unit}\n`;
    if (current === "") {
      const next = header(parts.length + 1) + piece;
      if (Buffer.byteLength(next, "utf8") > budget) {
        parts.push(next);
        continue;
      }
      current = next;
      continue;
    }
    if (Buffer.byteLength(current + piece, "utf8") > budget) {
      flush();
      current = header(parts.length + 1) + piece;
    } else {
      current += piece;
    }
  }
  flush();
  if (parts.length === 0) parts.push(header(1));
  const last = parts.length - 1;
  if (Buffer.byteLength(parts[last] + footer, "utf8") <= maxBytes) {
    parts[last] += footer;
  } else {
    parts.push(header(parts.length + 1) + footer);
  }
  return parts;
}

function canonicalValue(value) {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Uint8Array) return Buffer.from(value).toString("hex");
  if (typeof value === "bigint") return Number(value);
  return value;
}

function canonicalRows(rows, columns) {
  return rows
    .map((row) => JSON.stringify(columns.map((col) => canonicalValue(row[col]) ?? null)))
    .sort();
}

function verifyPatchSql(sqlFiles, schemas, beforeRows, afterRows) {
  const parts = Array.isArray(sqlFiles) ? sqlFiles : [sqlFiles];
  const db = new DatabaseSync(":memory:");
  try {
    for (const table of PATCH_TABLES) db.exec(schemas[table.name]);
    for (const table of PATCH_TABLES) {
      const cols = table.columns.join(", ");
      const placeholders = table.columns.map(() => "?").join(", ");
      const insert = db.prepare(`insert into ${table.name} (${cols}) values (${placeholders})`);
      for (const row of beforeRows[table.name] ?? []) {
        insert.run(...table.columns.map((col) => canonicalValue(row[col]) ?? null));
      }
    }
    db.exec("BEGIN");
    try {
      for (const sql of parts) db.exec(sql);
      db.exec("COMMIT");
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Keep the original failure.
      }
      throw error;
    }
    for (const table of PATCH_TABLES) {
      const cols = table.columns.join(", ");
      const got = db.prepare(`select ${cols} from ${table.name}`).all();
      const want = canonicalRows(afterRows[table.name] ?? [], table.columns);
      const have = canonicalRows(got, table.columns);
      if (JSON.stringify(have) !== JSON.stringify(want)) {
        throw new ChangeoverError(
          "PATCH_VERIFY_FAILED",
          `Generated way-back patch did not read back ${table.name} as expected.`,
          { table: table.name, expected: want.length, got: have.length },
        );
      }
    }
  } finally {
    db.close();
  }
}

async function writeAndVerifyPatch(adapter, patchPath, { beforeRows, schemas, maxPatchBytes }) {
  const afterRows = await readPatchRows(adapter);
  const parts = buildOldTablesPatchParts(afterRows, maxPatchBytes, { beforeRows });
  const { counts } = buildOldTablesPatch(afterRows);
  const paths = splitSqlFilePath(patchPath, parts.length);
  for (let index = 0; index < paths.length; index += 1) {
    await writeFile(paths[index], parts[index], "utf8");
  }
  const written = await Promise.all(paths.map((file) => readFile(file, "utf8")));
  verifyPatchSql(written, schemas, beforeRows, afterRows);
  const bytes = written.reduce((sum, text) => sum + Buffer.byteLength(text), 0);
  return { path: paths[0], paths, parts: paths.length, verified: true, counts, bytes };
}

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function deepEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (!deepEqual(a[key], b[key])) return false;
  }
  return true;
}

function parseJson(value, where, code = "OLD_CALLBACK_CORRUPT") {
  if (typeof value !== "string") {
    throw new ChangeoverError(code, `${where} is not JSON text`);
  }
  try {
    const parsed = JSON.parse(value);
    if (!isObject(parsed)) throw new Error("not an object");
    return parsed;
  } catch {
    throw new ChangeoverError(code, `${where} is not valid JSON`);
  }
}

function mulberry32(seed) {
  let state = Number(seed) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pickSample(keys, count, seed) {
  const pool = [...keys].sort();
  const random = mulberry32(seed);
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool.slice(0, Math.min(Math.max(0, count), pool.length));
}

function countLeaves(value) {
  if (value === null || typeof value !== "object") return 1;
  if (Array.isArray(value)) return value.reduce((total, item) => total + countLeaves(item), 0);
  return Object.values(value).reduce((total, item) => total + countLeaves(item), 0);
}

function collectFieldDiffs(stored, expected, prefix, out, limit = 20) {
  if (out.length >= limit) return;
  if (deepEqual(stored, expected)) return;
  const isPlain =
    stored !== null &&
    expected !== null &&
    typeof stored === "object" &&
    typeof expected === "object" &&
    !Array.isArray(stored) &&
    !Array.isArray(expected);
  if (!isPlain) {
    out.push({ field: prefix || "(value)", stored, expected });
    return;
  }
  const keys = new Set([...Object.keys(stored), ...Object.keys(expected)]);
  for (const key of [...keys].sort()) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (!(key in stored)) out.push({ field: next, stored: "(missing)", expected: expected[key] });
    else if (!(key in expected)) out.push({ field: next, stored: stored[key], expected: "(missing)" });
    else collectFieldDiffs(stored[key], expected[key], next, out, limit);
    if (out.length >= limit) return;
  }
}

function isoAt(ms) {
  return new Date(ms).toISOString();
}

function fallbackTime(meta) {
  if (typeof meta?.createdAt === "string" && meta.createdAt) return meta.createdAt;
  const asOf = Number(meta?.asOf);
  return Number.isFinite(asOf) ? isoAt(asOf) : "1970-01-01T00:00:00.000Z";
}

async function readCenter(adapter) {
  const tableRows = await adapter.query(
    "select name from sqlite_master where type = 'table' and name in ('center_records', 'center_version')",
    [],
  );
  const names = new Set(tableRows.map((row) => row.name));
  if (!names.has("center_records") || !names.has("center_version")) {
    throw new ChangeoverError(
      "CENTER_NOT_FOUND",
      "Center tables are missing; run the changeover first.",
    );
  }
  const rows = await adapter.query("select key, value from center_records order by key", []);
  const records = {};
  for (const row of rows) {
    if (typeof row.key !== "string" || typeof row.value !== "string") {
      throw new ChangeoverError("CENTER_DATA_CORRUPT", "center_records contains a malformed row");
    }
    try {
      records[row.key] = JSON.parse(row.value);
    } catch {
      throw new ChangeoverError("CENTER_DATA_CORRUPT", `center_records row ${row.key} is not valid JSON`);
    }
  }
  const meta = records.changeover;
  if (!isObject(meta) || !Number.isFinite(Number(meta.asOf))) {
    throw new ChangeoverError(
      "NOT_CHANGED_OVER",
      "Center has no changeover marker; refusing to copy records back.",
    );
  }
  const versionRows = await adapter.query("select version from center_version where id = 'main'", []);
  if (versionRows.length === 0) {
    throw new ChangeoverError(
      "CENTER_VERSION_MISSING",
      "Center version row is missing (center_version has no main row). Use a fresh copy of the old database; this file cannot be changed over.",
    );
  }
  const version = Number(versionRows[0].version);
  return { records, meta, version };
}

async function readOldTables(adapter) {
  const required = ["runtime_callbacks", "call_drafts", "runtime_calls", "runtime_legs"];
  const tableRows = await adapter.query(
    "select name from sqlite_master where type = 'table' and name in ('runtime_callbacks', 'call_drafts', 'runtime_calls', 'runtime_legs', 'call_history', 'call_history_legs')",
    [],
  );
  const names = new Set(tableRows.map((row) => row.name));
  const missing = required.filter((name) => !names.has(name));
  if (missing.length > 0) {
    throw new ChangeoverError(
      "OLD_SCHEMA_MISSING",
      `Old runtime table(s) missing: ${missing.join(", ")}.`,
      { missing },
    );
  }
  const hasHistory = names.has("call_history") || names.has("call_history_legs");
  if (hasHistory && !(names.has("call_history") && names.has("call_history_legs"))) {
    throw new ChangeoverError(
      "OLD_SCHEMA_MISSING",
      "call_history and call_history_legs must both be present when reading finished calls.",
    );
  }
  return { hasHistory };
}

async function readOldRows(adapter) {
  const callbackRows = await adapter.query(
    "select id, data, updated_at from runtime_callbacks order by id",
    [],
  );
  const callbacks = new Map();
  for (const row of callbackRows) {
    if (typeof row.id !== "string" || typeof row.updated_at !== "string") {
      throw new ChangeoverError("OLD_DATA_CORRUPT", "runtime_callbacks contains a malformed row");
    }
    callbacks.set(row.id, {
      id: row.id,
      data: parseJson(row.data, `runtime_callbacks.${row.id}`),
      updated_at: row.updated_at,
    });
  }
  const draftRows = await adapter.query(
    "select call_id, agent_id, notes, outcome, updated_at from call_drafts order by call_id, agent_id",
    [],
  );
  const drafts = new Map();
  for (const row of draftRows) {
    if (typeof row.call_id !== "string" || typeof row.agent_id !== "string") {
      throw new ChangeoverError("OLD_DATA_CORRUPT", "call_drafts contains a malformed row");
    }
    drafts.set(`${row.call_id}:${row.agent_id}`, {
      call_id: row.call_id,
      agent_id: row.agent_id,
      notes: row.notes ?? "",
      outcome: row.outcome ?? null,
      updated_at: row.updated_at,
    });
  }
  const callRows = await adapter.query(
    "select id, state, agent_id, queue_id, data, updated_at from runtime_calls order by id",
    [],
  );
  const calls = new Map();
  for (const row of callRows) {
    if (typeof row.id !== "string" || !row.id || typeof row.updated_at !== "string") {
      throw new ChangeoverError("OLD_DATA_CORRUPT", "runtime_calls contains a malformed row");
    }
    const data = parseJson(row.data, `runtime_calls.${row.id}`, "OLD_DATA_CORRUPT");
    if (data.id !== row.id) {
      throw new ChangeoverError(
        "OLD_DATA_CORRUPT",
        `runtime_calls row ${row.id} holds data for a different call`,
      );
    }
    calls.set(row.id, {
      id: row.id,
      state: row.state ?? null,
      agent_id: row.agent_id ?? null,
      queue_id: row.queue_id ?? null,
      data,
      updated_at: row.updated_at,
    });
  }
  const legRows = await adapter.query(
    "select id, work_item_id, data, updated_at from runtime_legs order by id",
    [],
  );
  const legs = new Map();
  for (const row of legRows) {
    if (
      typeof row.id !== "string" ||
      !row.id ||
      typeof row.work_item_id !== "string" ||
      typeof row.updated_at !== "string"
    ) {
      throw new ChangeoverError("OLD_DATA_CORRUPT", "runtime_legs contains a malformed row");
    }
    const data = parseJson(row.data, `runtime_legs.${row.id}`, "OLD_DATA_CORRUPT");
    if (data.id !== row.id || (data.work_item_id ?? null) !== row.work_item_id) {
      throw new ChangeoverError(
        "OLD_DATA_CORRUPT",
        `runtime_legs row ${row.id} holds mismatched data`,
      );
    }
    legs.set(row.id, {
      id: row.id,
      work_item_id: row.work_item_id,
      data,
      updated_at: row.updated_at,
    });
  }
  const configRows = await adapter.query(
    "select id, data, updated_at from runtime_config where id = 'main'",
    [],
  );
  let config = null;
  if (configRows[0]) {
    config = {
      data: parseJson(configRows[0].data, "runtime_config.main", "OLD_DATA_CORRUPT"),
      updated_at: configRows[0].updated_at ?? null,
    };
  }
  const settingsRows = await adapter.query(
    "select id, connection_id, from_number, agent_endpoint, auto_ring, updated_at from telnyx_settings where id = 'main'",
    [],
  );
  const settings = settingsRows[0]
    ? {
        id: settingsRows[0].id,
        connection_id: settingsRows[0].connection_id ?? "",
        from_number: settingsRows[0].from_number ?? "",
        agent_endpoint: settingsRows[0].agent_endpoint ?? "",
        auto_ring: Number(settingsRows[0].auto_ring ?? 0) ? 1 : 0,
        updated_at: settingsRows[0].updated_at ?? null,
      }
    : null;
  const endpointRows = (
    await adapter.query(
      "select agent_id, endpoint_type, endpoint_value, updated_at from agent_endpoints order by agent_id",
      [],
    )
  ).map((row) => ({
    agent_id: row.agent_id,
    endpoint_type: row.endpoint_type,
    endpoint_value: row.endpoint_value,
    updated_at: row.updated_at ?? null,
  }));
  const numberRoutes = (
    await adapter.query(
      "select phone_number, label, greeting, menu_prompt, queue_map, default_queue, priority, enabled, updated_at from number_routes order by phone_number",
      [],
    )
  ).map((row) => ({
    phone_number: row.phone_number,
    label: row.label ?? "",
    greeting: row.greeting ?? null,
    menu_prompt: row.menu_prompt ?? null,
    queue_map: row.queue_map,
    default_queue: row.default_queue ?? "q_intake",
    priority: Number(row.priority ?? 0),
    enabled: Number(row.enabled ?? 0) ? 1 : 0,
    updated_at: row.updated_at ?? null,
  }));
  return { callbacks, drafts, calls, legs, config, settings, endpointRows, numberRoutes };
}

async function readHistoryRows(adapter) {
  const callRows = await adapter.query(
    "select call_id, finished_at, call_data from call_history order by call_id",
    [],
  );
  const legRows = await adapter.query(
    "select leg_id, call_id, leg_data from call_history_legs order by call_id, leg_id",
    [],
  );
  const legsByCall = new Map();
  const callIds = new Set();
  for (const row of callRows) {
    if (typeof row.call_id !== "string" || !row.call_id) {
      throw new ChangeoverError("CENTER_DATA_CORRUPT", "call_history contains a malformed row");
    }
    callIds.add(row.call_id);
  }
  for (const row of legRows) {
    if (
      typeof row.leg_id !== "string" ||
      !row.leg_id ||
      typeof row.call_id !== "string" ||
      !callIds.has(row.call_id)
    ) {
      throw new ChangeoverError("CENTER_DATA_CORRUPT", "call_history_legs contains a malformed row");
    }
    const leg = parseJson(row.leg_data, `call_history_legs.${row.leg_id}`, "CENTER_DATA_CORRUPT");
    if (leg.id !== row.leg_id) {
      throw new ChangeoverError(
        "CENTER_DATA_CORRUPT",
        `call_history_legs row ${row.leg_id} holds data for a different leg`,
      );
    }
    const list = legsByCall.get(row.call_id) ?? [];
    list.push(leg);
    legsByCall.set(row.call_id, list);
  }
  const entries = [];
  for (const row of callRows) {
    const finishedAt = Number(row.finished_at);
    if (!Number.isFinite(finishedAt)) {
      throw new ChangeoverError(
        "CENTER_DATA_CORRUPT",
        `call_history row ${row.call_id} has an invalid finished_at`,
      );
    }
    const call = parseJson(row.call_data, `call_history.${row.call_id}`, "CENTER_DATA_CORRUPT");
    if (call.id !== row.call_id) {
      throw new ChangeoverError(
        "CENTER_DATA_CORRUPT",
        `call_history row ${row.call_id} holds data for a different call`,
      );
    }
    entries.push({
      id: row.call_id,
      call,
      legs: legsByCall.get(row.call_id) ?? [],
      finishedAt,
      source: "call_history",
    });
  }
  return entries;
}

function pendingHistoryEntry(key, value) {
  if (!isObject(value)) {
    throw new ChangeoverError("CENTER_DATA_CORRUPT", `History record ${key} is not an object`);
  }
  if (
    typeof value.id !== "string" ||
    !value.id ||
    key !== `history:${value.id}` ||
    !isObject(value.call) ||
    value.call.id !== value.id
  ) {
    throw new ChangeoverError("CENTER_DATA_CORRUPT", `History record ${key} has mismatched identifiers`);
  }
  if (value.legs !== undefined && !Array.isArray(value.legs)) {
    throw new ChangeoverError("CENTER_DATA_CORRUPT", `History record ${key} legs must be a list`);
  }
  const finishedAt = Number(value.finishedAt);
  if (!Number.isFinite(finishedAt)) {
    throw new ChangeoverError("CENTER_DATA_CORRUPT", `History record ${key} has no finishedAt time`);
  }
  return {
    id: value.id,
    call: value.call,
    legs: value.legs ?? [],
    finishedAt,
    source: "center",
  };
}

const AGENT_CONFIG_FIELDS = [
  "id", "display_name", "role_label", "skills", "status", "endpoint_type",
  "pstn_endpoint", "sip_endpoint", "endpoint_value", "assigned_number",
  "softphone_notice", "pending_status", "updated_at", "last_assigned_at", "kind",
];

function projectAgentConfig(agent) {
  const out = {};
  for (const key of AGENT_CONFIG_FIELDS) {
    if (agent[key] !== undefined) out[key] = agent[key];
  }
  return out;
}

// The old runtime config may carry fewer fields than Center does. An old row
// still matches when every field it has matches the Center value.
function matchesOldShape(oldValue, newValue) {
  if (oldValue === null || typeof oldValue !== "object" || Array.isArray(oldValue)) {
    return deepEqual(oldValue, newValue);
  }
  if (!isObject(newValue)) return false;
  for (const key of Object.keys(oldValue)) {
    if (!(key in newValue) || !matchesOldShape(oldValue[key], newValue[key])) return false;
  }
  return true;
}

function listMatchesByKey(oldList, newList, keyOf) {
  const rows = Array.isArray(oldList) ? oldList : [];
  if (rows.length !== newList.length) return false;
  const byKey = new Map(newList.map((item) => [keyOf(item), item]));
  for (const row of rows) {
    const next = byKey.get(keyOf(row));
    if (!next || !matchesOldShape(row, next)) return false;
  }
  return true;
}

function centerConfigForOld(center) {
  const agents = [];
  const queues = [];
  const contacts = [];
  const routes = [];
  let dispositions = null;
  let settings = null;
  for (const [key, value] of Object.entries(center.records)) {
    if (key.startsWith("agent:")) {
      if (isObject(value)) agents.push(projectAgentConfig(value));
    } else if (key.startsWith("queue:")) {
      if (isObject(value)) queues.push(value);
    } else if (key.startsWith("contact:")) {
      if (isObject(value)) contacts.push(value);
    } else if (key.startsWith("route:")) {
      if (isObject(value)) routes.push(value);
    } else if (key === "dispositions" && Array.isArray(value)) {
      dispositions = value;
    } else if (key === "settings" && isObject(value)) {
      settings = value;
    }
  }
  return { agents, queues, contacts, routes, dispositions, settings };
}

function parseQueueMap(value) {
  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch {
      return null;
    }
  }
  return value ?? null;
}

function routesAfterOldLoad(config, numberRoutes) {
  const byPhone = new Map();
  for (const route of config?.routes ?? []) {
    if (isObject(route) && route.phone_number) {
      byPhone.set(route.phone_number, { ...route });
    }
  }
  for (const row of numberRoutes ?? []) {
    byPhone.set(row.phone_number, {
      phone_number: row.phone_number,
      label: row.label ?? "",
      greeting: row.greeting ?? null,
      menu_prompt: row.menu_prompt ?? null,
      queue_map: parseQueueMap(row.queue_map) ?? { "1": "q_intake", "2": "q_referral", "3": "q_triage" },
      default_queue: row.default_queue ?? "q_intake",
      priority: Number(row.priority ?? 0),
      enabled: Boolean(Number(row.enabled ?? 0)),
    });
  }
  return [...byPhone.values()];
}

function agentsAfterOldEndpoints(config, endpointRows) {
  const byId = new Map((endpointRows ?? []).map((row) => [row.agent_id, row]));
  return (config?.agents ?? []).map((agent) => {
    const row = agent?.id ? byId.get(agent.id) : null;
    if (!row) return agent;
    const next = { ...agent, endpoint_type: row.endpoint_type, endpoint_value: row.endpoint_value };
    if (row.endpoint_type === "pstn") next.pstn_endpoint = row.endpoint_value;
    else if (row.endpoint_type === "sip") next.sip_endpoint = row.endpoint_value;
    return next;
  });
}

function routeRowFromCenter(route) {
  const map =
    route.queue_map && typeof route.queue_map === "object"
      ? route.queue_map
      : { "1": "q_intake", "2": "q_referral", "3": "q_triage" };
  return {
    phone_number: route.phone_number,
    label: route.label ?? "",
    greeting: route.greeting ?? null,
    menu_prompt: route.menu_prompt ?? null,
    queue_map: JSON.stringify(map),
    default_queue: route.default_queue ?? "q_intake",
    priority: Number(route.priority ?? 0),
    enabled: route.enabled === false ? 0 : 1,
  };
}

function routeRowMatches(oldRow, route) {
  const desired = routeRowFromCenter(route);
  if (!oldRow) return false;
  return (
    (oldRow.label ?? "") === desired.label &&
    (oldRow.greeting ?? null) === desired.greeting &&
    (oldRow.menu_prompt ?? null) === desired.menu_prompt &&
    deepEqual(parseQueueMap(oldRow.queue_map), JSON.parse(desired.queue_map)) &&
    (oldRow.default_queue ?? "q_intake") === desired.default_queue &&
    Number(oldRow.priority ?? 0) === desired.priority &&
    (Number(oldRow.enabled ?? 0) ? 1 : 0) === desired.enabled
  );
}

function desiredFromCenter(center, historyEntries, oldRows, nowIso) {
  const fallback = fallbackTime(center.meta);
  const callbacks = new Map();
  const drafts = new Map();
  const finished = new Map();
  for (const entry of historyEntries) finished.set(entry.id, entry);
  for (const [key, value] of Object.entries(center.records)) {
    if (key.startsWith("callback:")) {
      if (!isObject(value)) {
        throw new ChangeoverError("CENTER_DATA_CORRUPT", `Callback record ${key} is not an object`);
      }
      if (typeof value.id !== "string" || !value.id || key !== `callback:${value.id}`) {
        throw new ChangeoverError("CENTER_DATA_CORRUPT", `Callback record ${key} has a mismatched id`);
      }
      if (typeof value.status !== "string" || !value.status) {
        throw new ChangeoverError("CENTER_DATA_CORRUPT", `Callback record ${key} has no status`);
      }
      const updatedAt =
        typeof value.updated_at === "string" && value.updated_at ? value.updated_at : fallback;
      const data = JSON.stringify(value);
      callbacks.set(value.id, { id: value.id, data, value, updated_at: updatedAt });
    } else if (key.startsWith("draft:")) {
      if (!isObject(value)) {
        throw new ChangeoverError("CENTER_DATA_CORRUPT", `Draft record ${key} is not an object`);
      }
      if (
        typeof value.call_id !== "string" ||
        !value.call_id ||
        typeof value.agent_id !== "string" ||
        !value.agent_id ||
        key !== `draft:${value.call_id}:${value.agent_id}`
      ) {
        throw new ChangeoverError("CENTER_DATA_CORRUPT", `Draft record ${key} has mismatched identifiers`);
      }
      if (
        !(typeof value.notes === "string" || value.notes === undefined || value.notes === null) ||
        !(value.outcome === null || value.outcome === undefined || typeof value.outcome === "string")
      ) {
        throw new ChangeoverError("CENTER_DATA_CORRUPT", `Draft record ${key} has malformed notes or outcome`);
      }
      const updatedAt =
        typeof value.updated_at === "string" && value.updated_at ? value.updated_at : fallback;
      drafts.set(`${value.call_id}:${value.agent_id}`, {
        call_id: value.call_id,
        agent_id: value.agent_id,
        notes: value.notes ?? "",
        outcome: value.outcome ?? null,
        updated_at: updatedAt,
      });
    } else if (key.startsWith("history:")) {
      const entry = pendingHistoryEntry(key, value);
      const existing = finished.get(entry.id);
      if (!existing || entry.finishedAt >= existing.finishedAt) finished.set(entry.id, entry);
    }
  }

  const calls = new Map();
  const legs = new Map();
  for (const entry of [...finished.values()].sort((a, b) => a.id.localeCompare(b.id))) {
    const call = entry.call;
    if (typeof call.state !== "string" || !call.state) {
      throw new ChangeoverError(
        "CENTER_DATA_CORRUPT",
        `Finished call ${entry.id} has no state`,
      );
    }
    const callUpdated =
      typeof call.updated_at === "string" && call.updated_at
        ? call.updated_at
        : Number.isFinite(entry.finishedAt)
          ? isoAt(entry.finishedAt)
          : fallback;
    calls.set(entry.id, {
      id: entry.id,
      state: call.state,
      agent_id: typeof call.agent_id === "string" && call.agent_id ? call.agent_id : null,
      queue_id: typeof call.queue_id === "string" && call.queue_id ? call.queue_id : null,
      data: call,
      dataJson: JSON.stringify(call),
      updated_at: callUpdated,
      source: entry.source,
    });
    for (const leg of entry.legs) {
      if (!isObject(leg) || typeof leg.id !== "string" || !leg.id) {
        throw new ChangeoverError(
          "CENTER_DATA_CORRUPT",
          `Finished call ${entry.id} has a leg without an id`,
        );
      }
      if (legs.has(leg.id)) {
        throw new ChangeoverError(
          "CENTER_DATA_CORRUPT",
          `Finished call ${entry.id} repeats leg ${leg.id}`,
        );
      }
      const workItemId =
        typeof leg.work_item_id === "string" && leg.work_item_id ? leg.work_item_id : entry.id;
      if (workItemId !== entry.id) {
        throw new ChangeoverError(
          "CENTER_DATA_CORRUPT",
          `Leg ${leg.id} belongs to call ${workItemId}, not ${entry.id}`,
        );
      }
      const legUpdated =
        typeof leg.updated_at === "string" && leg.updated_at ? leg.updated_at : callUpdated;
      legs.set(leg.id, {
        id: leg.id,
        work_item_id: workItemId,
        data: leg,
        dataJson: JSON.stringify(leg),
        updated_at: legUpdated,
        call_id: entry.id,
      });
    }
  }
  const centerConfig = centerConfigForOld(center);
  const oldConfig = oldRows.config?.data ?? null;
  const centerAgents = centerConfig.agents.length ? centerConfig.agents : (oldConfig?.agents ?? []);
  const centerQueues = centerConfig.queues.length ? centerConfig.queues : (oldConfig?.queues ?? []);
  const centerContacts = centerConfig.contacts.length ? centerConfig.contacts : (oldConfig?.contacts ?? []);
  const centerRoutes = centerConfig.routes.length ? centerConfig.routes : (oldConfig?.routes ?? []);
  const centerDispositions =
    centerConfig.dispositions ?? oldConfig?.dispositions ?? [];
  const oldSettings = isObject(oldConfig?.settings) ? oldConfig.settings : null;
  const desiredSettings = oldSettings ? { ...oldSettings } : { ...(centerConfig.settings ?? {}) };
  if (oldSettings && centerConfig.settings) {
    for (const key of ["retentionDays", "redactAfterDays"]) {
      if (centerConfig.settings[key] !== undefined) desiredSettings[key] = centerConfig.settings[key];
    }
  }
  const agentsChanged = !oldConfig ||
    !listMatchesByKey(
      agentsAfterOldEndpoints(oldConfig, oldRows.endpointRows),
      centerAgents,
      (agent) => agent.id,
    );
  const queuesChanged = !oldConfig ||
    !listMatchesByKey(oldConfig.queues, centerQueues, (queue) => queue.id);
  const contactsChanged = !oldConfig ||
    !listMatchesByKey(oldConfig.contacts, centerContacts, (contact) => contact.id);
  const routesChanged = !oldConfig ||
    !listMatchesByKey(
      routesAfterOldLoad(oldConfig, oldRows.numberRoutes),
      centerRoutes,
      (route) => route.phone_number,
    );
  const dispositionsChanged = !oldConfig ||
    !deepEqual(oldConfig.dispositions, centerDispositions);
  const settingsChanged = oldSettings !== null && !deepEqual(oldSettings, desiredSettings);
  let desiredConfig = oldConfig;
  if (oldConfig) {
    const next = { ...oldConfig };
    if (agentsChanged) next.agents = centerAgents;
    if (queuesChanged) next.queues = centerQueues;
    if (contactsChanged) next.contacts = centerContacts;
    if (routesChanged) next.routes = centerRoutes;
    if (dispositionsChanged) next.dispositions = centerDispositions;
    if (settingsChanged) next.settings = desiredSettings;
    desiredConfig = next;
  } else {
    desiredConfig = {
      agents: centerAgents,
      queues: centerQueues,
      contacts: centerContacts,
      routes: centerRoutes,
      dispositions: centerDispositions,
      settings: desiredSettings,
    };
  }
  const configChanged = !deepEqual(oldConfig, desiredConfig);

  const centerSettings = centerConfig.settings ?? {};
  const oldSettingsRow = oldRows.settings ?? null;
  const desiredTelnyx = {
    connection_id:
      centerSettings.connectionId !== undefined
        ? String(centerSettings.connectionId ?? "")
        : (oldSettingsRow?.connection_id ?? ""),
    from_number:
      centerSettings.fromNumber !== undefined
        ? String(centerSettings.fromNumber ?? "")
        : (oldSettingsRow?.from_number ?? ""),
    agent_endpoint:
      centerSettings.agentEndpoint !== undefined
        ? String(centerSettings.agentEndpoint ?? "")
        : (oldSettingsRow?.agent_endpoint ?? ""),
    auto_ring:
      centerSettings.autoRing !== undefined
        ? (centerSettings.autoRing ? 1 : 0)
        : (oldSettingsRow?.auto_ring ?? 0),
    updated_at: oldSettingsRow?.updated_at ?? nowIso,
  };
  const telnyxChanged = !oldSettingsRow ||
    oldSettingsRow.connection_id !== desiredTelnyx.connection_id ||
    oldSettingsRow.from_number !== desiredTelnyx.from_number ||
    oldSettingsRow.agent_endpoint !== desiredTelnyx.agent_endpoint ||
    oldSettingsRow.auto_ring !== desiredTelnyx.auto_ring;
  if (telnyxChanged) desiredTelnyx.updated_at = nowIso;

  const centerAgentsById = new Map(centerAgents.map((agent) => [agent.id, agent]));
  const endpointUpdates = [];
  for (const row of oldRows.endpointRows) {
    const agent = centerAgentsById.get(row.agent_id);
    if (!agent) continue;
    if (
      row.endpoint_type !== agent.endpoint_type ||
      row.endpoint_value !== agent.endpoint_value
    ) {
      endpointUpdates.push({
        agent_id: row.agent_id,
        endpoint_type: agent.endpoint_type,
        endpoint_value: agent.endpoint_value,
        updated_at: nowIso,
      });
    }
  }

  const oldRoutesByPhone = new Map(oldRows.numberRoutes.map((row) => [row.phone_number, row]));
  const routeWrites = [];
  for (const route of centerRoutes) {
    const oldRow = oldRoutesByPhone.get(route.phone_number);
    if (!routeRowMatches(oldRow, route)) {
      routeWrites.push({
        ...routeRowFromCenter(route),
        updated_at: nowIso,
      });
    }
  }
  const centerRoutePhones = new Set(centerRoutes.map((route) => route.phone_number));
  const routeDeletes = oldRows.numberRoutes
    .map((row) => row.phone_number)
    .filter((phone) => !centerRoutePhones.has(phone));

  return {
    callbacks,
    drafts,
    calls,
    legs,
    fallback,
    nowIso,
    config: desiredConfig,
    configChanged,
    telnyx: desiredTelnyx,
    telnyxChanged,
    endpointUpdates,
    routeWrites,
    routeDeletes,
  };
}

function callbackMatches(oldRow, desired) {
  return Boolean(oldRow) && oldRow.updated_at === desired.updated_at && deepEqual(oldRow.data, desired.value);
}

function draftMatches(oldRow, desired) {
  return (
    Boolean(oldRow) &&
    oldRow.notes === desired.notes &&
    oldRow.outcome === desired.outcome &&
    oldRow.updated_at === desired.updated_at
  );
}

function callMatches(oldRow, desired) {
  return (
    Boolean(oldRow) &&
    (oldRow.state ?? null) === desired.state &&
    (oldRow.agent_id ?? null) === desired.agent_id &&
    (oldRow.queue_id ?? null) === desired.queue_id &&
    oldRow.updated_at === desired.updated_at &&
    deepEqual(oldRow.data, desired.data)
  );
}

function legMatches(oldRow, desired) {
  return (
    Boolean(oldRow) &&
    oldRow.work_item_id === desired.work_item_id &&
    oldRow.updated_at === desired.updated_at &&
    deepEqual(oldRow.data, desired.data)
  );
}

function planChanges(old, desired) {
  const callbackWrites = [];
  const callbackDeletes = [];
  const draftWrites = [];
  const draftDeletes = [];
  const callWrites = [];
  const callDeletes = [];
  const legWrites = [];
  const legDeletes = [];
  const configWrites = [];
  const telnyxWrites = [];
  const endpointWrites = [];
  const routeWrites = [];
  const routeDeletes = [];
  for (const [id, row] of desired.callbacks) {
    const existing = old.callbacks.get(id);
    if (!callbackMatches(existing, row)) {
      callbackWrites.push({
        sql: "insert into runtime_callbacks (id, data, updated_at) values (?, ?, ?) on conflict(id) do update set data = excluded.data, updated_at = excluded.updated_at",
        params: [row.id, row.data, row.updated_at],
      });
    }
  }
  for (const id of old.callbacks.keys()) {
    if (!desired.callbacks.has(id)) {
      callbackDeletes.push({
        sql: "delete from runtime_callbacks where id = ?",
        params: [id],
      });
    }
  }
  for (const [key, row] of desired.drafts) {
    const existing = old.drafts.get(key);
    if (!draftMatches(existing, row)) {
      draftWrites.push({
        sql: "insert into call_drafts (call_id, agent_id, notes, outcome, updated_at) values (?, ?, ?, ?, ?) on conflict(call_id, agent_id) do update set notes = excluded.notes, outcome = excluded.outcome, updated_at = excluded.updated_at",
        params: [row.call_id, row.agent_id, row.notes, row.outcome, row.updated_at],
      });
    }
  }
  for (const key of old.drafts.keys()) {
    if (!desired.drafts.has(key)) {
      const row = old.drafts.get(key);
      draftDeletes.push({
        sql: "delete from call_drafts where call_id = ? and agent_id = ?",
        params: [row.call_id, row.agent_id],
      });
    }
  }
  for (const [id, row] of desired.calls) {
    const existing = old.calls.get(id);
    if (!callMatches(existing, row)) {
      callWrites.push({
        sql: "insert into runtime_calls (id, state, agent_id, queue_id, data, updated_at) values (?, ?, ?, ?, ?, ?) on conflict(id) do update set state = excluded.state, agent_id = excluded.agent_id, queue_id = excluded.queue_id, data = excluded.data, updated_at = excluded.updated_at",
        params: [row.id, row.state, row.agent_id, row.queue_id, row.dataJson, row.updated_at],
      });
    }
  }
  for (const id of old.calls.keys()) {
    if (!desired.calls.has(id)) {
      callDeletes.push({
        sql: "delete from runtime_calls where id = ?",
        params: [id],
      });
    }
  }
  for (const [id, row] of desired.legs) {
    const existing = old.legs.get(id);
    if (!legMatches(existing, row)) {
      legWrites.push({
        sql: "insert into runtime_legs (id, work_item_id, data, updated_at) values (?, ?, ?, ?) on conflict(id) do update set work_item_id = excluded.work_item_id, data = excluded.data, updated_at = excluded.updated_at",
        params: [row.id, row.work_item_id, row.dataJson, row.updated_at],
      });
    }
  }
  for (const id of old.legs.keys()) {
    if (!desired.legs.has(id)) {
      legDeletes.push({
        sql: "delete from runtime_legs where id = ?",
        params: [id],
      });
    }
  }
  if (desired.configChanged) {
    configWrites.push({
      sql: "insert into runtime_config (id, data, updated_at) values ('main', ?, ?) on conflict(id) do update set data = excluded.data, updated_at = excluded.updated_at",
      params: [JSON.stringify(desired.config), desired.nowIso],
    });
  }
  if (desired.telnyxChanged) {
    telnyxWrites.push({
      sql: "insert into telnyx_settings (id, connection_id, from_number, agent_endpoint, auto_ring, updated_at) values ('main', ?, ?, ?, ?, ?) on conflict(id) do update set connection_id = excluded.connection_id, from_number = excluded.from_number, agent_endpoint = excluded.agent_endpoint, auto_ring = excluded.auto_ring, updated_at = excluded.updated_at",
      params: [
        desired.telnyx.connection_id,
        desired.telnyx.from_number,
        desired.telnyx.agent_endpoint,
        desired.telnyx.auto_ring,
        desired.telnyx.updated_at,
      ],
    });
  }
  for (const row of desired.endpointUpdates ?? []) {
    endpointWrites.push({
      sql: "update agent_endpoints set endpoint_type = ?, endpoint_value = ?, updated_at = ? where agent_id = ?",
      params: [row.endpoint_type, row.endpoint_value, row.updated_at, row.agent_id],
    });
  }
  for (const row of desired.routeWrites ?? []) {
    routeWrites.push({
      sql: "insert into number_routes (phone_number, label, greeting, menu_prompt, queue_map, default_queue, priority, enabled, updated_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?) on conflict(phone_number) do update set label = excluded.label, greeting = excluded.greeting, menu_prompt = excluded.menu_prompt, queue_map = excluded.queue_map, default_queue = excluded.default_queue, priority = excluded.priority, enabled = excluded.enabled, updated_at = excluded.updated_at",
      params: [
        row.phone_number,
        row.label,
        row.greeting,
        row.menu_prompt,
        row.queue_map,
        row.default_queue,
        row.priority,
        row.enabled,
        row.updated_at,
      ],
    });
  }
  for (const phone of desired.routeDeletes ?? []) {
    routeDeletes.push({
      sql: "delete from number_routes where phone_number = ?",
      params: [phone],
    });
  }
  const statements = [
    ...callbackWrites,
    ...callbackDeletes,
    ...draftWrites,
    ...draftDeletes,
    ...callWrites,
    ...callDeletes,
    ...legWrites,
    ...legDeletes,
    ...configWrites,
    ...telnyxWrites,
    ...endpointWrites,
    ...routeWrites,
    ...routeDeletes,
  ];
  return {
    statements,
    counts: {
      callbacks: {
        center: desired.callbacks.size,
        old: old.callbacks.size,
        upsert: callbackWrites.length,
        delete: callbackDeletes.length,
      },
      drafts: {
        center: desired.drafts.size,
        old: old.drafts.size,
        upsert: draftWrites.length,
        delete: draftDeletes.length,
      },
      calls: {
        center: desired.calls.size,
        old: old.calls.size,
        upsert: callWrites.length,
        delete: callDeletes.length,
      },
      legs: {
        center: desired.legs.size,
        old: old.legs.size,
        upsert: legWrites.length,
        delete: legDeletes.length,
      },
      config: {
        runtimeConfig: configWrites.length,
        telnyxSettings: telnyxWrites.length,
        agentEndpoints: endpointWrites.length,
        numberRoutes: routeWrites.length,
        numberRouteDeletes: routeDeletes.length,
      },
      totalWrites: statements.length,
    },
    deleteIds: {
      callbacks: callbackDeletes.map((item) => item.params[0]),
      drafts: draftDeletes.map((item) => `${item.params[0]}:${item.params[1]}`),
      calls: callDeletes.map((item) => item.params[0]),
      legs: legDeletes.map((item) => item.params[0]),
    },
  };
}

async function verifyOld(adapter, desired, { sampleSize, seed }) {
  const old = await readOldRows(adapter);
  if (old.callbacks.size !== desired.callbacks.size) {
    throw new ChangeoverError(
      "VERIFY_FAILED",
      `runtime_callbacks has ${old.callbacks.size} row(s) after rollback, expected ${desired.callbacks.size}`,
    );
  }
  if (old.drafts.size !== desired.drafts.size) {
    throw new ChangeoverError(
      "VERIFY_FAILED",
      `call_drafts has ${old.drafts.size} row(s) after rollback, expected ${desired.drafts.size}`,
    );
  }
  if (old.calls.size !== desired.calls.size) {
    throw new ChangeoverError(
      "VERIFY_FAILED",
      `runtime_calls has ${old.calls.size} row(s) after rollback, expected ${desired.calls.size}`,
    );
  }
  if (old.legs.size !== desired.legs.size) {
    throw new ChangeoverError(
      "VERIFY_FAILED",
      `runtime_legs has ${old.legs.size} row(s) after rollback, expected ${desired.legs.size}`,
    );
  }
  for (const [id, row] of desired.callbacks) {
    const stored = old.callbacks.get(id);
    if (!stored) {
      throw new ChangeoverError("VERIFY_FAILED", `runtime_callbacks row ${id} is missing after rollback`);
    }
    const diffs = [];
    collectFieldDiffs(stored.data, row.value, "", diffs, 20);
    if (!deepEqual(stored.data, row.value)) {
      throw new ChangeoverError("VERIFY_FAILED", `runtime_callbacks row ${id} differs from Center`, {
        id,
        diffs,
      });
    }
    if (stored.updated_at !== row.updated_at) {
      throw new ChangeoverError("VERIFY_FAILED", `runtime_callbacks row ${id} updated_at differs from Center`, {
        id,
        stored: stored.updated_at,
        expected: row.updated_at,
      });
    }
  }
  for (const [key, row] of desired.drafts) {
    const stored = old.drafts.get(key);
    if (!stored) {
      throw new ChangeoverError("VERIFY_FAILED", `call_drafts row ${key} is missing after rollback`);
    }
    if (!draftMatches(stored, row)) {
      throw new ChangeoverError("VERIFY_FAILED", `call_drafts row ${key} differs from Center`, {
        key,
        stored,
        expected: row,
      });
    }
  }
  for (const [id, row] of desired.calls) {
    const stored = old.calls.get(id);
    if (!stored) {
      throw new ChangeoverError("VERIFY_FAILED", `runtime_calls row ${id} is missing after rollback`);
    }
    if (!callMatches(stored, row)) {
      const diffs = [];
      collectFieldDiffs(stored.data, row.data, "", diffs, 20);
      throw new ChangeoverError("VERIFY_FAILED", `runtime_calls row ${id} differs from Center`, {
        id,
        diffs,
        stored: { state: stored.state, agent_id: stored.agent_id, queue_id: stored.queue_id, updated_at: stored.updated_at },
        expected: { state: row.state, agent_id: row.agent_id, queue_id: row.queue_id, updated_at: row.updated_at },
      });
    }
  }
  for (const [id, row] of desired.legs) {
    const stored = old.legs.get(id);
    if (!stored) {
      throw new ChangeoverError("VERIFY_FAILED", `runtime_legs row ${id} is missing after rollback`);
    }
    if (!legMatches(stored, row)) {
      const diffs = [];
      collectFieldDiffs(stored.data, row.data, "", diffs, 20);
      throw new ChangeoverError("VERIFY_FAILED", `runtime_legs row ${id} differs from Center`, {
        id,
        diffs,
        stored: { work_item_id: stored.work_item_id, updated_at: stored.updated_at },
        expected: { work_item_id: row.work_item_id, updated_at: row.updated_at },
      });
    }
  }
  if (!deepEqual(old.config?.data ?? null, desired.config ?? null)) {
    throw new ChangeoverError(
      "VERIFY_FAILED",
      "runtime_config does not match Center after rollback",
    );
  }
  if (
    !old.settings ||
    old.settings.connection_id !== desired.telnyx.connection_id ||
    old.settings.from_number !== desired.telnyx.from_number ||
    old.settings.agent_endpoint !== desired.telnyx.agent_endpoint ||
    old.settings.auto_ring !== desired.telnyx.auto_ring ||
    old.settings.updated_at !== desired.telnyx.updated_at
  ) {
    throw new ChangeoverError(
      "VERIFY_FAILED",
      "telnyx_settings does not match Center after rollback",
    );
  }
  for (const row of desired.endpointUpdates ?? []) {
    const stored = old.endpointRows.find((item) => item.agent_id === row.agent_id);
    if (
      !stored ||
      stored.endpoint_type !== row.endpoint_type ||
      stored.endpoint_value !== row.endpoint_value ||
      stored.updated_at !== row.updated_at
    ) {
      throw new ChangeoverError(
        "VERIFY_FAILED",
        `agent_endpoints row ${row.agent_id} does not match Center after rollback`,
      );
    }
  }
  for (const row of desired.routeWrites ?? []) {
    const stored = old.numberRoutes.find((item) => item.phone_number === row.phone_number);
    if (
      !stored ||
      stored.label !== row.label ||
      stored.greeting !== row.greeting ||
      stored.menu_prompt !== row.menu_prompt ||
      !deepEqual(parseQueueMap(stored.queue_map), JSON.parse(row.queue_map)) ||
      stored.default_queue !== row.default_queue ||
      stored.priority !== row.priority ||
      stored.enabled !== row.enabled ||
      stored.updated_at !== row.updated_at
    ) {
      throw new ChangeoverError(
        "VERIFY_FAILED",
        `number_routes row ${row.phone_number} does not match Center after rollback`,
      );
    }
  }
  for (const phone of desired.routeDeletes ?? []) {
    if (old.numberRoutes.some((item) => item.phone_number === phone)) {
      throw new ChangeoverError(
        "VERIFY_FAILED",
        `number_routes row ${phone} was not removed after rollback`,
      );
    }
  }
  const sampleKeys = [
    ...[...desired.callbacks.keys()].map((id) => `callback:${id}`),
    ...[...desired.drafts.keys()].map((key) => `draft:${key}`),
    ...[...desired.calls.keys()].map((id) => `call:${id}`),
    ...[...desired.legs.keys()].map((id) => `leg:${id}`),
  ];
  const sample = pickSample(sampleKeys, sampleSize, seed).map((key) => {
    if (key.startsWith("callback:")) {
      const id = key.slice("callback:".length);
      const stored = old.callbacks.get(id);
      return {
        key,
        fields: countLeaves(stored.data),
        matched: true,
        source: "runtime_callbacks",
      };
    }
    if (key.startsWith("draft:")) {
      const draftKey = key.slice("draft:".length);
      const stored = old.drafts.get(draftKey);
      return { key, fields: countLeaves(stored), matched: true, source: "call_drafts" };
    }
    if (key.startsWith("call:")) {
      const id = key.slice("call:".length);
      const stored = old.calls.get(id);
      return { key, fields: countLeaves(stored.data), matched: true, source: "runtime_calls" };
    }
    const id = key.slice("leg:".length);
    const stored = old.legs.get(id);
    return { key, fields: countLeaves(stored.data), matched: true, source: "runtime_legs" };
  });
  return {
    counts: {
      callbacks: old.callbacks.size,
      drafts: old.drafts.size,
      calls: old.calls.size,
      legs: old.legs.size,
      total: old.callbacks.size + old.drafts.size + old.calls.size + old.legs.size,
    },
    sample,
  };
}

export async function runChangeoverBack(options = {}) {
  const {
    adapter,
    apply = false,
    now = Date.now,
    sampleSize = 10,
    seed = SAMPLE_SEED,
    patchPath = null,
    maxPatchBytes = MAX_SQL_FILE_BYTES,
  } = options;
  if (!adapter || typeof adapter.query !== "function" || typeof adapter.batch !== "function") {
    throw new ChangeoverError("ADAPTER_REQUIRED", "A database adapter with query and batch is required");
  }
  if (patchPath && !apply) {
    throw new ChangeoverError("BAD_ARGUMENT", "--patch needs --apply; the dry run writes nothing");
  }
  if (apply && adapter.readOnly) {
    throw new ChangeoverError(
      "READ_ONLY_ADAPTER",
      "The adapter is read-only; real rollback needs a writable adapter",
    );
  }
  const nowMs = typeof now === "function" ? Number(now()) : Number(now);
  if (!Number.isFinite(nowMs)) throw new ChangeoverError("BAD_CLOCK", "now() did not return a time");

  const center = await readCenter(adapter);
  const blockers = releaseCallBlockers(center.records);
  if (blockers.length > 0) {
    throw new ChangeoverError(
      "LIVE_CALLS_PRESENT",
      `Cannot roll back while ${blockers.length} call(s) or wrap-up(s) are still open: ${formatCallBlockers(blockers)}. Finish or clear every call first.`,
      { blockers },
    );
  }
  const { hasHistory } = await readOldTables(adapter);
  const old = await readOldRows(adapter);
  const patchBeforeRows = patchPath ? await readPatchRows(adapter) : null;
  const patchSchemas = patchPath ? await readPatchSchemas(adapter) : null;
  const historyEntries = hasHistory ? await readHistoryRows(adapter) : [];
  const desired = desiredFromCenter(center, historyEntries, old, isoAt(nowMs));
  const plan = planChanges(old, desired);
  const changed = plan.statements.length > 0;

  if (!apply) {
    return {
      ok: true,
      dryRun: true,
      changed,
      noOp: !changed,
      wouldWrite: changed,
      counts: plan.counts,
      deleteIds: plan.deleteIds,
      centerVersion: center.version,
    };
  }

  if (!changed) {
    const verified = await verifyOld(adapter, desired, { sampleSize, seed });
    const patch = patchPath
      ? await writeAndVerifyPatch(adapter, patchPath, {
          beforeRows: patchBeforeRows,
          schemas: patchSchemas,
          maxPatchBytes,
        })
      : null;
    return {
      ok: true,
      dryRun: false,
      changed: false,
      noOp: true,
      centerVersion: center.version,
      ...(patch ? { patch } : {}),
      ...verified,
    };
  }

  const statements = [
    ...plan.statements,
    {
      sql: "select case when (select count(*) from runtime_callbacks) = ? and (select count(*) from call_drafts) = ? and (select count(*) from runtime_calls) = ? and (select count(*) from runtime_legs) = ? then 1 else 0 end as guard",
      params: [
        desired.callbacks.size,
        desired.drafts.size,
        desired.calls.size,
        desired.legs.size,
      ],
    },
  ];
  const recordingBefore = await readRecordingTables(adapter);
  const results = await adapter.batch(statements);
  await assertRecordingTablesKept(adapter, recordingBefore, "rollback");
  for (let i = 0; i < plan.statements.length; i += 1) {
    if (Number(results[i]?.meta?.changes ?? 0) !== 1) {
      throw new ChangeoverError(
        "ROLLBACK_GUARD_FAILED",
        `Rollback statement ${i + 1} changed ${results[i]?.meta?.changes ?? 0} rows instead of 1.`,
      );
    }
  }
  const guard = Number(results[statements.length - 1]?.results?.[0]?.guard ?? 0);
  if (guard !== 1) {
    throw new ChangeoverError(
      "ROLLBACK_GUARD_FAILED",
      "Way-back guard failed: old table counts do not match what was written; the rollback did not commit.",
    );
  }
  const verified = await verifyOld(adapter, desired, { sampleSize, seed });
  const patch = patchPath
    ? await writeAndVerifyPatch(adapter, patchPath, {
        beforeRows: patchBeforeRows,
        schemas: patchSchemas,
        maxPatchBytes,
      })
    : null;
  return {
    ok: true,
    dryRun: false,
    changed: true,
    noOp: false,
    centerVersion: center.version,
    changes: plan.counts,
    deleteIds: plan.deleteIds,
    recordingTablesKept: true,
    ...(patch ? { patch } : {}),
    ...verified,
  };
}

function parseCli(argv) {
  const args = { db: null, apply: false, dryRun: false, json: false, help: false, patch: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") args.apply = true;
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--db") args.db = argv[++i];
    else if (arg === "--patch") args.patch = argv[++i];
    else throw new ChangeoverError("BAD_ARGUMENT", `Unknown argument: ${arg}`);
  }
  if (args.apply && args.dryRun) {
    throw new ChangeoverError("BAD_ARGUMENT", "Choose either --apply or --dry-run, not both");
  }
  return args;
}

function usage() {
  return [
    "Usage: node scripts/changeover-back.mjs --db <old.sqlite> [--dry-run | --apply] [--patch <file.sql>] [--json]",
    "",
    "  --db <path>      Old-version SQLite database updated by the changeover",
    "  --dry-run        Default. Counts and lists what would change; writes nothing.",
    "  --apply          Make old runtime, settings, endpoints and routes match the Center, then verify.",
    "  --patch <file>   With --apply: write the .sql file(s) replacing every old table from this copy and read them back.",
    "  --json           Print the report as JSON.",
  ].join("\n");
}

function printReport(report) {
  if (report.json) return;
  const counts = report.dryRun ? report.counts : report.changes ?? report.counts ?? null;
  if (report.dryRun) {
    console.log("Rollback dry run (no writes)");
    console.log(
      `Callbacks: center ${report.counts.callbacks.center}, old ${report.counts.callbacks.old}, would upsert ${report.counts.callbacks.upsert}, delete ${report.counts.callbacks.delete}`,
    );
    console.log(
      `Drafts: center ${report.counts.drafts.center}, old ${report.counts.drafts.old}, would upsert ${report.counts.drafts.upsert}, delete ${report.counts.drafts.delete}`,
    );
    console.log(
      `Finished calls: center ${report.counts.calls.center}, old ${report.counts.calls.old}, would upsert ${report.counts.calls.upsert}, delete ${report.counts.calls.delete}`,
    );
    console.log(
      `Legs: center ${report.counts.legs.center}, old ${report.counts.legs.old}, would upsert ${report.counts.legs.upsert}, delete ${report.counts.legs.delete}`,
    );
    if (report.noOp) console.log("Already matches the Center; a second real run would change nothing.");
    return;
  }
  if (report.noOp) {
    console.log("Old callbacks, drafts and finished calls already match the Center; nothing changed.");
  } else {
    console.log(
      `Rolled back callbacks, drafts and finished calls: upserted ${report.changes.callbacks.upsert} callback(s), deleted ${report.changes.callbacks.delete}; upserted ${report.changes.drafts.upsert} draft(s), deleted ${report.changes.drafts.delete}; upserted ${report.changes.calls.upsert} finished call(s), deleted ${report.changes.calls.delete}; upserted ${report.changes.legs.upsert} leg(s), deleted ${report.changes.legs.delete}.`,
    );
  }
  if (report.patch) {
    if (Array.isArray(report.patch.paths) && report.patch.paths.length > 1) {
      console.log(
        `Wrote ${report.patch.paths.length} way-back SQL patch parts in order (${report.patch.bytes} bytes total, read-back verified). Each part can be applied again safely; if a part fails, fix it and run that part again, then continue with the next part:`,
      );
      for (const file of report.patch.paths) console.log(`  ${file}`);
    } else {
      console.log(
        `Wrote way-back SQL patch ${report.patch.path} (${report.patch.bytes} bytes, read-back verified).`,
      );
    }
  }
  if (counts) console.log(`Counts: ${JSON.stringify(report.counts)}`);
  if (report.sample) {
    console.log(
      `Verified ${report.sample.length} random row(s) field by field: ${report.sample.map((item) => `${item.key}(${item.fields} fields)`).join(", ")}`,
    );
  }
}

async function main() {
  const args = parseCli(process.argv.slice(2));
  if (args.help) {
    console.log(usage());
    return 0;
  }
  const dbPath = args.db || process.env.CC_LOCAL_DB_PATH?.trim() || ".data/cc.sqlite";
  const apply = args.apply && !args.dryRun;
  const adapter = createLocalAdapter(dbPath, { readOnly: !apply });
  try {
    if (args.patch && !apply) {
      throw new ChangeoverError("BAD_ARGUMENT", "--patch needs --apply; the dry run writes nothing");
    }
    const report = await runChangeoverBack({
      adapter,
      apply,
      patchPath: args.patch ? path.resolve(args.patch) : null,
    });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else printReport(report);
    return 0;
  } finally {
    await adapter.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main()
    .then((code) => {
      process.exitCode = code;
    })
    .catch((error) => {
      if (error instanceof ChangeoverError) {
        console.error(`Rollback stopped [${error.code}]: ${error.message}`);
        if (Object.keys(error.details ?? {}).length > 0) {
          console.error(JSON.stringify(error.details, null, 2));
        }
        process.exitCode = 1;
      } else {
        console.error(error?.stack || error);
        process.exitCode = 1;
      }
    });
}
