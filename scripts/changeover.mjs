#!/usr/bin/env node
// Changeover from whatever old live version database to this version's Center store.
// The live commit label is recorded in the changeover marker and can be passed
// with --from; old rows are read as they are, and unknown stored fields are
// preserved and listed in the report.
// Dry run (default) only reads, counts and lists. --apply writes the Center
// records, changeover marker and version bump in one guarded transaction,
// then verifies counts and 10 random records field by field. Running it a
// second time changes nothing.
import path from "node:path";
import { pathToFileURL } from "node:url";
import { importLegacy } from "../lib/center/import-legacy.mjs";
import {
  endStaleCalls,
  formatCallBlockers,
  releaseCallBlockers,
  staleCallCandidates,
} from "../lib/center/release-calls.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import {
  ChangeoverError,
  DEFAULT_MIGRATIONS_DIR,
  applyMigrations,
  assertRecordingTablesKept,
  createHostedAdapter,
  createLocalAdapter,
  migrationPlan,
  readRecordingTables,
} from "./changeover-db.mjs";

export { ChangeoverError, createHostedAdapter, createLocalAdapter };

// Current live version at the time this plan was written. --from overrides it
// so the same script works when live moves on again.
export const FROM_COMMIT = "ac93156";
export const DEFAULT_FROM_COMMIT = FROM_COMMIT;
export const SAMPLE_SEED = 0x20261224;
const CENTER_STORE_VERSION_KEY = "main";

const REQUIRED_OLD_TABLES = [
  "schema_migrations",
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
];

const OLD_COUNT_TABLES = [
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

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function parseJsonValue(value, where) {
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (parsed === null || typeof parsed !== "object") {
        throw new Error("not an object");
      }
      return parsed;
    } catch {
      throw new ChangeoverError("OLD_DATA_CORRUPT", `${where} is not valid JSON object data`, {
        where,
      });
    }
  }
  if (isObject(value)) return value;
  throw new ChangeoverError("OLD_DATA_CORRUPT", `${where} is missing or not valid JSON object data`, {
    where,
  });
}

function normalizeAsOf(value, nowMs) {
  if (value === null || value === undefined || value === "") return null;
  const ms = typeof value === "number" ? value : Date.parse(String(value));
  if (!Number.isFinite(ms)) {
    throw new ChangeoverError("BAD_AS_OF", `Invalid as-of time: ${String(value)}`);
  }
  return Math.trunc(ms);
}

function isoAt(ms) {
  return new Date(ms).toISOString();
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
    if (!(key in stored)) {
      out.push({ field: next, stored: "(missing)", expected: expected[key] });
    } else if (!(key in expected)) {
      out.push({ field: next, stored: stored[key], expected: "(missing)" });
    } else {
      collectFieldDiffs(stored[key], expected[key], next, out, limit);
    }
    if (out.length >= limit) return;
  }
}

function countLeaves(value) {
  if (value === null || typeof value !== "object") return 1;
  if (Array.isArray(value)) {
    return value.reduce((total, item) => total + countLeaves(item), 0);
  }
  return Object.values(value).reduce((total, item) => total + countLeaves(item), 0);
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

function summarizeRecords(records) {
  const byPrefix = {};
  for (const key of Object.keys(records)) {
    const prefix = key.includes(":") ? key.slice(0, key.indexOf(":")) : key;
    byPrefix[prefix] = (byPrefix[prefix] ?? 0) + 1;
  }
  return { total: Object.keys(records).length, byPrefix };
}

function buildChangeoverMeta({ asOfMs, fromCommit, recordCount }) {
  return {
    kind: "changeover",
    from: fromCommit,
    asOf: asOfMs,
    createdAt: isoAt(asOfMs),
    records: recordCount,
  };
}

function normalizeFromCommit(value) {
  if (value === undefined || value === null || value === "") return FROM_COMMIT;
  const text = String(value).trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._/:-]{0,119}$/.test(text)) {
    throw new ChangeoverError("BAD_FROM_COMMIT", `Invalid source version label: ${String(value)}`);
  }
  return text;
}

let baselineFieldsCache = null;
function baselineRecordFields() {
  if (baselineFieldsCache) return baselineFieldsCache;
  const engine = createCallEngine();
  const made = engine.enqueueInbound({
    caller_number: "+12025550100",
    destination_number: "+12025550100",
    queue_id: "q_intake",
    caller_label: "Field baseline",
  }).call;
  const snap = engine.snapshot();
  const call = snap.calls.find((item) => item.id === made.id) ?? snap.calls[0] ?? {};
  const leg = snap.legs.find((item) => item.work_item_id === made.id) ?? snap.legs[0] ?? {};
  const callback = snap.callbacks[0] ?? {};
  baselineFieldsCache = {
    calls: new Set(Object.keys(call)),
    legs: new Set(Object.keys(leg)),
    callbacks: new Set(Object.keys(callback)),
    drafts: new Set(["call_id", "agent_id", "notes", "outcome", "updated_at"]),
  };
  return baselineFieldsCache;
}

function pushFieldChange(report, kind, id, field, change) {
  const bucket = report[kind];
  const label = `${kind}.${field}`;
  if (!bucket[change].includes(label)) bucket[change].push(label);
  if (report.details.length < 100) report.details.push({ kind, id, field, change });
}

function compareStoredFields(report, kind, id, source, expected) {
  if (!isObject(source) || !isObject(expected)) return;
  for (const field of Object.keys(source)) {
    if (!(field in expected)) pushFieldChange(report, kind, id, field, "removed");
    else if (!deepEqual(source[field], expected[field])) {
      pushFieldChange(report, kind, id, field, "changed");
    }
  }
  for (const field of Object.keys(expected)) {
    if (!(field in source)) pushFieldChange(report, kind, id, field, "added");
  }
  const known = baselineRecordFields()[kind];
  for (const field of Object.keys(source)) {
    if (!known.has(field) && field in expected) {
      pushFieldChange(report, kind, id, field, "preservedExtra");
    }
  }
}

function describeStoredFieldChanges(old, derived) {
  const report = {
    calls: { added: [], removed: [], changed: [], preservedExtra: [] },
    legs: { added: [], removed: [], changed: [], preservedExtra: [] },
    callbacks: { added: [], removed: [], changed: [], preservedExtra: [] },
    drafts: { added: [], removed: [], changed: [], preservedExtra: [] },
    details: [],
  };
  const expectedCalls = new Map();
  const expectedLegs = new Map();
  for (const [key, value] of Object.entries(derived)) {
    if (key.startsWith("call:") && isObject(value)) expectedCalls.set(value.id, value);
    if (key.startsWith("history:") && isObject(value?.call)) {
      expectedCalls.set(value.id ?? value.call.id, value.call);
      for (const leg of Array.isArray(value.legs) ? value.legs : []) {
        if (isObject(leg) && leg.id) expectedLegs.set(leg.id, leg);
      }
    }
    if (key.startsWith("leg:") && isObject(value) && value.id) expectedLegs.set(value.id, value);
  }
  for (const [id, call] of Object.entries(old.source.calls)) {
    compareStoredFields(report, "calls", id, call, expectedCalls.get(id));
  }
  for (const [id, leg] of Object.entries(old.source.legs)) {
    compareStoredFields(report, "legs", id, leg, expectedLegs.get(id));
  }
  for (const [id, callback] of Object.entries(old.source.callbacks)) {
    compareStoredFields(report, "callbacks", id, callback, derived[`callback:${id}`]);
  }
  for (const [key, draft] of Object.entries(old.source.drafts)) {
    compareStoredFields(report, "drafts", key, draft, derived[`draft:${key}`]);
  }
  for (const bucket of Object.values(report)) {
    if (!isObject(bucket)) continue;
    for (const change of Object.keys(bucket)) bucket[change].sort();
  }
  const summary = { added: [], removed: [], changed: [], preservedExtra: [] };
  for (const kind of ["calls", "legs", "callbacks", "drafts"]) {
    for (const change of Object.keys(summary)) {
      for (const field of report[kind][change]) {
        if (!summary[change].includes(field)) summary[change].push(field);
      }
    }
  }
  for (const change of Object.keys(summary)) summary[change].sort();
  return { summary, ...report };
}

async function readOldSnapshot(adapter) {
  const tableRows = await adapter.query(
    "select name from sqlite_master where type = 'table' and name not like 'sqlite_%' order by name",
    [],
  );
  const tables = new Set(tableRows.map((row) => row.name));
  const missingTables = REQUIRED_OLD_TABLES.filter((name) => !tables.has(name));
  if (missingTables.length > 0) {
    throw new ChangeoverError(
      "OLD_SCHEMA_MISSING",
      `Old database is missing tables: ${missingTables.join(", ")}`,
      { missingTables },
    );
  }

  const counts = {};
  for (const table of OLD_COUNT_TABLES) {
    const rows = await adapter.query(`select count(*) as count from ${table}`, []);
    counts[table] = Number(rows[0]?.count ?? 0);
  }

  const stateRows = await adapter.query("select id, version from runtime_state order by rowid", []);
  if (stateRows.length !== 1 || stateRows[0].id !== "main") {
    throw new ChangeoverError(
      "OLD_DATA_CORRUPT",
      "runtime_state must have exactly the main row kept by the old version",
      { rows: stateRows.length },
    );
  }
  const runtimeStateVersion = Number(stateRows[0].version);
  if (!Number.isSafeInteger(runtimeStateVersion) || runtimeStateVersion < 0) {
    throw new ChangeoverError("OLD_DATA_CORRUPT", "runtime_state.version is not a valid number", {
      version: stateRows[0].version,
    });
  }

  const configRows = await adapter.query("select id, data from runtime_config order by rowid", []);
  if (configRows.length > 1 || configRows.some((row) => row.id !== "main")) {
    throw new ChangeoverError(
      "OLD_DATA_CORRUPT",
      "runtime_config must contain at most the main row kept by the old version",
    );
  }
  let config = null;
  if (configRows[0]) {
    config = parseJsonValue(configRows[0].data, "runtime_config.main");
  }

  const snapshotRows = await adapter.query(
    "select id, payload from app_snapshot order by rowid",
    [],
  );
  if (snapshotRows.length > 1 || snapshotRows.some((row) => row.id !== "main")) {
    throw new ChangeoverError(
      "OLD_DATA_CORRUPT",
      "app_snapshot must contain at most the main row kept by the old version",
    );
  }
  let snapshot = null;
  if (snapshotRows[0]) {
    snapshot = parseJsonValue(snapshotRows[0].payload, "app_snapshot.main");
  }
  if (!config && !snapshot) {
    throw new ChangeoverError(
      "OLD_CONFIG_MISSING",
      "Neither runtime_config.main nor app_snapshot.main is present; refusing to invent staff and queues from defaults.",
    );
  }
  const effectiveConfig = config ?? snapshot;
  if (!isObject(effectiveConfig)) {
    throw new ChangeoverError("OLD_DATA_CORRUPT", "Old runtime config is not an object");
  }
  for (const key of ["agents", "queues", "contacts", "routes"]) {
    if (effectiveConfig[key] !== undefined && !Array.isArray(effectiveConfig[key])) {
      throw new ChangeoverError("OLD_DATA_CORRUPT", `Old runtime config ${key} is not a list`);
    }
  }

  const callRows = await adapter.query("select id, data from runtime_calls order by rowid", []);
  const calls = {};
  for (const row of callRows) {
    const parsed = parseJsonValue(row.data, `runtime_calls.${row.id}`);
    if (parsed.id !== row.id) {
      throw new ChangeoverError(
        "OLD_DATA_CORRUPT",
        `runtime_calls row ${row.id} holds data for a different call (${String(parsed.id)})`,
        { id: row.id, dataId: parsed.id ?? null },
      );
    }
    if (typeof parsed.state !== "string" || !parsed.state) {
      throw new ChangeoverError("OLD_DATA_CORRUPT", `runtime_calls.${row.id} has no state`);
    }
    calls[row.id] = parsed;
  }

  const legRows = await adapter.query(
    "select id, work_item_id, data from runtime_legs order by rowid",
    [],
  );
  const legs = {};
  for (const row of legRows) {
    const parsed = parseJsonValue(row.data, `runtime_legs.${row.id}`);
    if (parsed.id !== row.id) {
      throw new ChangeoverError(
        "OLD_DATA_CORRUPT",
        `runtime_legs row ${row.id} holds data for a different leg (${String(parsed.id)})`,
        { id: row.id, dataId: parsed.id ?? null },
      );
    }
    if (parsed.work_item_id !== row.work_item_id) {
      throw new ChangeoverError(
        "OLD_DATA_CORRUPT",
        `runtime_legs row ${row.id} data references a different call than its column`,
        { id: row.id },
      );
    }
    if (!calls[row.work_item_id]) {
      throw new ChangeoverError(
        "OLD_DATA_CORRUPT",
        `runtime_legs row ${row.id} references missing call ${row.work_item_id}`,
        { id: row.id, work_item_id: row.work_item_id },
      );
    }
    legs[row.id] = parsed;
  }

  const callbackRows = await adapter.query(
    "select id, data from runtime_callbacks order by rowid",
    [],
  );
  const callbacks = {};
  for (const row of callbackRows) {
    const parsed = parseJsonValue(row.data, `runtime_callbacks.${row.id}`);
    if (parsed.id !== row.id) {
      throw new ChangeoverError(
        "OLD_DATA_CORRUPT",
        `runtime_callbacks row ${row.id} holds data for a different callback (${String(parsed.id)})`,
        { id: row.id, dataId: parsed.id ?? null },
      );
    }
    if (typeof parsed.status !== "string" || !parsed.status) {
      throw new ChangeoverError("OLD_DATA_CORRUPT", `runtime_callbacks.${row.id} has no status`);
    }
    callbacks[row.id] = parsed;
  }

  const draftRows = await adapter.query(
    "select call_id, agent_id, notes, outcome, updated_at from call_drafts order by rowid",
    [],
  );
  const drafts = {};
  for (const row of draftRows) {
    if (
      typeof row.call_id !== "string" ||
      !row.call_id ||
      typeof row.agent_id !== "string" ||
      !row.agent_id ||
      typeof row.notes !== "string" ||
      !(row.outcome === null || typeof row.outcome === "string") ||
      typeof row.updated_at !== "string"
    ) {
      throw new ChangeoverError(
        "OLD_DATA_CORRUPT",
        `call_drafts row for call ${String(row.call_id)} / agent ${String(row.agent_id)} is malformed`,
      );
    }
    drafts[`${row.call_id}:${row.agent_id}`] = {
      call_id: row.call_id,
      agent_id: row.agent_id,
      notes: row.notes,
      outcome: row.outcome,
      updated_at: row.updated_at,
    };
  }

  return {
    counts,
    runtime: {
      stateVersion: runtimeStateVersion,
      config: Boolean(config),
      snapshot: Boolean(snapshot),
      calls: callRows.length,
      legs: legRows.length,
      callbacks: callbackRows.length,
      drafts: draftRows.length,
    },
    source: { calls, legs, callbacks, drafts },
  };
}

function validateDerived(derived, old) {
  if (!isObject(derived)) {
    throw new ChangeoverError("IMPORT_FAILED", "importLegacy did not return a records object");
  }
  const keys = Object.keys(derived);
  const byPrefix = (prefix) => keys.filter((key) => key.startsWith(prefix));
  const callKeys = byPrefix("call:");
  const historyKeys = byPrefix("history:").filter((key) => isObject(derived[key]?.call));
  const legKeys = byPrefix("leg:");
  const callbackKeys = byPrefix("callback:");
  const draftKeys = byPrefix("draft:");

  if (callKeys.length + historyKeys.length !== old.runtime.calls) {
    throw new ChangeoverError(
      "COUNTS_DO_NOT_ADD_UP",
      `Old runtime_calls has ${old.runtime.calls} row(s) but the import produced ${callKeys.length + historyKeys.length} live or finished call record(s)`,
      { source: old.runtime.calls, live: callKeys.length, history: historyKeys.length },
    );
  }
  const historyLegs = historyKeys.reduce((total, key) => {
    const list = derived[key]?.legs;
    return total + (Array.isArray(list) ? list.length : 0);
  }, 0);
  if (legKeys.length + historyLegs !== old.runtime.legs) {
    throw new ChangeoverError(
      "COUNTS_DO_NOT_ADD_UP",
      `Old runtime_legs has ${old.runtime.legs} row(s) but the import produced ${legKeys.length + historyLegs} leg record(s)`,
      { source: old.runtime.legs, live: legKeys.length, history: historyLegs },
    );
  }
  if (callbackKeys.length !== old.runtime.callbacks) {
    throw new ChangeoverError(
      "COUNTS_DO_NOT_ADD_UP",
      `Old runtime_callbacks has ${old.runtime.callbacks} row(s) but the import produced ${callbackKeys.length} callback record(s)`,
      { source: old.runtime.callbacks, derived: callbackKeys.length },
    );
  }
  if (draftKeys.length !== old.runtime.drafts) {
    throw new ChangeoverError(
      "COUNTS_DO_NOT_ADD_UP",
      `Old call_drafts has ${old.runtime.drafts} row(s) but the import produced ${draftKeys.length} draft record(s)`,
      { source: old.runtime.drafts, derived: draftKeys.length },
    );
  }
  if (callKeys.length > 0 && historyKeys.length === 0 && old.runtime.calls > 0) {
    // Not an error by itself; listed as live call blockers later.
  }

  const keyIdChecks = [
    ["call:", (value) => value?.id],
    ["leg:", (value) => value?.id],
    ["callback:", (value) => value?.id],
    ["agent:", (value) => value?.id],
    ["queue:", (value) => value?.id],
    ["contact:", (value) => value?.id],
    ["history:", (value) => value?.id],
  ];
  for (const key of keys) {
    const value = derived[key];
    if (value === undefined) {
      throw new ChangeoverError("IMPORT_FAILED", `Record ${key} is undefined`);
    }
    try {
      const json = JSON.stringify(value);
      if (typeof json !== "string") throw new Error("not JSON");
    } catch {
      throw new ChangeoverError("IMPORT_FAILED", `Record ${key} cannot be written as JSON`);
    }
    for (const [prefix, getter] of keyIdChecks) {
      if (!key.startsWith(prefix)) continue;
      const id = getter(value);
      if (prefix === "history:") {
        if (value?.call?.id !== value?.id || key !== `history:${value.id}`) {
          throw new ChangeoverError("IMPORT_FAILED", `History record ${key} has a mismatched call id`);
        }
      } else if (id !== key.slice(prefix.length)) {
        throw new ChangeoverError("IMPORT_FAILED", `Record ${key} has a mismatched id`);
      }
    }
    if (key.startsWith("draft:")) {
      const expectedKey = `draft:${value.call_id}:${value.agent_id}`;
      if (key !== expectedKey) {
        throw new ChangeoverError("IMPORT_FAILED", `Record ${key} has mismatched draft identifiers`);
      }
    }
  }
}

const DEFAULT_RECORDING_NOTICE_TEXT = "This call may be recorded for quality and service.";

// The Center keeps recording settings in the derived record recording:settings
// (the SQL recording_settings row is the source of truth). The sender due hook
// would add it on first start, so the changeover includes it up front and the
// hosted import can replace any copy the new sender already wrote.
async function recordingSettingsCenterRecord(adapter) {
  let row = null;
  try {
    const tables = await adapter.query(
      "select name from sqlite_master where type = 'table' and name = 'recording_settings'",
      [],
    );
    if (tables.some((item) => item.name === "recording_settings")) {
      const rows = await adapter.query(
        "select record_calls, notice_enabled, notice_text from recording_settings where id = 'main'",
        [],
      );
      row = rows[0] ?? null;
    }
  } catch (error) {
    if (!/no such table/i.test(String(error?.message ?? ""))) throw error;
  }
  const recordCalls = Boolean(Number(row?.record_calls ?? 0));
  const noticeEnabled = Boolean(Number(row?.notice_enabled ?? 0));
  const noticeText =
    recordCalls && noticeEnabled
      ? String(row?.notice_text || DEFAULT_RECORDING_NOTICE_TEXT)
      : "";
  return { recordCalls, noticeText, version: 1 };
}

async function deriveRecords(adapter, asOfMs, env, old, staleCalls = []) {
  const derived = await importLegacy(asOfMs, {
    batch: (statements) => adapter.batch(statements),
    env,
  });
  let records = derived;
  try {
    records = endStaleCalls(derived, staleCalls, asOfMs).records;
  } catch (error) {
    if (error?.code === "STALE_CALL_UNKNOWN" || error?.code === "STALE_CALL_TOO_RECENT") {
      throw new ChangeoverError(error.code, error.message, error.details);
    }
    throw error;
  }
  const recordingSettings = await recordingSettingsCenterRecord(adapter);
  if (recordingSettings) records["recording:settings"] = recordingSettings;
  validateDerived(records, old);
  return records;
}

async function readCenterState(adapter) {
  const tableRows = await adapter.query(
    "select name from sqlite_master where type = 'table' and name in ('center_records', 'center_version')",
    [],
  );
  const names = new Set(tableRows.map((row) => row.name));
  if (!names.has("center_records") || !names.has("center_version")) {
    return { present: false, records: {}, version: 0, meta: null };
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
      throw new ChangeoverError(
        "CENTER_DATA_CORRUPT",
        `center_records row ${row.key} is not valid JSON`,
        { key: row.key },
      );
    }
  }
  const versionRows = await adapter.query(
    "select version from center_version where id = ?",
    [CENTER_STORE_VERSION_KEY],
  );
  if (versionRows.length === 0) {
    throw new ChangeoverError(
      "CENTER_VERSION_MISSING",
      "Center version row is missing (center_version has no main row). Use a fresh copy of the old database; this file cannot be changed over.",
    );
  }
  const version = Number(versionRows[0].version);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new ChangeoverError("CENTER_DATA_CORRUPT", "center_version main row is malformed");
  }
  return { present: true, records, version, meta: records.changeover ?? null };
}

function withMeta(derived, asOfMs, fromCommit) {
  const meta = buildChangeoverMeta({
    asOfMs,
    fromCommit,
    recordCount: Object.keys(derived).length,
  });
  return { ...derived, changeover: meta };
}

function diffCenter(existing, expected) {
  const missing = [];
  const unexpected = [];
  const changed = [];
  for (const key of Object.keys(expected)) {
    if (!(key in existing)) missing.push(key);
    else if (!deepEqual(existing[key], expected[key])) changed.push(key);
  }
  for (const key of Object.keys(existing)) {
    if (!(key in expected)) unexpected.push(key);
  }
  return {
    missing: missing.sort().slice(0, 30),
    unexpected: unexpected.sort().slice(0, 30),
    changed: changed.sort().slice(0, 30),
    counts: { missing: missing.length, unexpected: unexpected.length, changed: changed.length },
  };
}

function serialiseRecords(records) {
  const out = [];
  for (const key of Object.keys(records).sort()) {
    const value = records[key];
    if (value === undefined) {
      throw new ChangeoverError("IMPORT_FAILED", `Record ${key} is undefined`);
    }
    let json;
    try {
      json = JSON.stringify(value);
    } catch {
      throw new ChangeoverError("IMPORT_FAILED", `Record ${key} cannot be serialized`);
    }
    if (typeof json !== "string") {
      throw new ChangeoverError("IMPORT_FAILED", `Record ${key} is not JSON data`);
    }
    out.push([key, json]);
  }
  return out;
}

function sourceComparisonFor(key, expected, old) {
  if (key.startsWith("callback:")) {
    const id = key.slice("callback:".length);
    const source = old.source.callbacks[id];
    const fields = ["id", "phone", "name", "reason", "status", "queue_id", "skill"];
    const diffs = [];
    for (const field of fields) {
      if (!(field in source)) continue;
      if (!deepEqual(expected?.[field], source[field])) {
        diffs.push({ field, record: expected?.[field], source: source[field] });
      }
    }
    return { kind: "runtime_callbacks", fields: fields.filter((field) => field in source), diffs };
  }
  if (key.startsWith("draft:")) {
    const source = old.source.drafts[key.slice("draft:".length)];
    const fields = ["call_id", "agent_id", "notes", "outcome", "updated_at"];
    const diffs = [];
    for (const field of fields) {
      if (!deepEqual(expected?.[field], source?.[field])) {
        diffs.push({ field, record: expected?.[field], source: source?.[field] });
      }
    }
    return { kind: "call_drafts", fields, diffs };
  }
  if (key.startsWith("history:")) {
    const id = key.slice("history:".length);
    const source = old.source.calls[id];
    const fields = [
      "id",
      "direction",
      "state",
      "queue_id",
      "agent_id",
      "caller_number",
      "caller_label",
      "disposition",
    ];
    const diffs = [];
    const compared = [];
    const call = expected?.call ?? {};
    for (const field of fields) {
      if (!source || !(field in source)) continue;
      compared.push(field);
      if (!deepEqual(call[field], source[field])) {
        diffs.push({ field, record: call[field], source: source[field] });
      }
    }
    return { kind: "runtime_calls", fields: compared, diffs };
  }
  return { kind: "derived", fields: [], diffs: [] };
}

async function verifyWritten(adapter, expectedAll, { old, sampleSize, seed }) {
  const center = await readCenterState(adapter);
  if (!center.present) {
    throw new ChangeoverError("VERIFY_FAILED", "Center tables are missing after the write");
  }
  if (center.version !== 1) {
    throw new ChangeoverError(
      "VERIFY_FAILED",
      `Center version is ${center.version} after the write, expected 1`,
      { version: center.version },
    );
  }
  const expectedCounts = summarizeRecords(expectedAll);
  const storedCounts = summarizeRecords(center.records);
  if (!deepEqual(storedCounts, expectedCounts)) {
    throw new ChangeoverError("VERIFY_FAILED", "Center record counts do not match the expected records", {
      stored: storedCounts,
      expected: expectedCounts,
    });
  }
  const diff = diffCenter(center.records, expectedAll);
  if (diff.counts.missing || diff.counts.unexpected || diff.counts.changed) {
    throw new ChangeoverError(
      "VERIFY_FAILED",
      `Center records differ from the expected records after the write: ${JSON.stringify(diff.counts)}`,
      diff,
    );
  }

  const sampleKeys = pickSample(Object.keys(expectedAll), sampleSize, seed);
  const sample = [];
  for (const key of sampleKeys) {
    const stored = center.records[key];
    const expected = expectedAll[key];
    const fieldDiffs = [];
    collectFieldDiffs(stored, expected, "", fieldDiffs, 20);
    if (fieldDiffs.length > 0) {
      throw new ChangeoverError("VERIFY_FAILED", `Sample record ${key} differs field by field`, {
        key,
        diffs: fieldDiffs,
      });
    }
    const source = sourceComparisonFor(key, expected, old);
    if (source.diffs.length > 0) {
      throw new ChangeoverError("VERIFY_FAILED", `Sample record ${key} differs from the old source row`, {
        key,
        source: source.kind,
        diffs: source.diffs,
      });
    }
    sample.push({
      key,
      fields: countLeaves(stored),
      matched: true,
      source: source.kind,
      sourceFields: source.fields.length,
    });
  }
  return { counts: { ...storedCounts, version: center.version }, sample };
}

export async function runChangeover(options = {}) {
  const {
    adapter,
    apply = false,
    asOf = null,
    env = process.env,
    now = Date.now,
    migrationsDir = DEFAULT_MIGRATIONS_DIR,
    sampleSize = 10,
    seed = SAMPLE_SEED,
    fromCommit: fromCommitInput = FROM_COMMIT,
    staleCalls = [],
    staleCallIds = null,
  } = options;
  const staleInput = staleCallIds ?? staleCalls;
  const fromCommit = normalizeFromCommit(fromCommitInput);
  if (!adapter || typeof adapter.query !== "function" || typeof adapter.batch !== "function") {
    throw new ChangeoverError("ADAPTER_REQUIRED", "A database adapter with query and batch is required");
  }
  if (apply && adapter.readOnly) {
    throw new ChangeoverError(
      "READ_ONLY_ADAPTER",
      "The adapter is read-only; real changeover needs a writable adapter",
    );
  }
  const nowMs = typeof now === "function" ? Number(now()) : Number(now);
  if (!Number.isFinite(nowMs)) throw new ChangeoverError("BAD_CLOCK", "now() did not return a time");
  const asOfInput = normalizeAsOf(asOf, nowMs);

  const old = await readOldSnapshot(adapter);
  const candidateAsOf = asOfInput ?? Math.trunc(nowMs);
  const candidateDerived = await deriveRecords(adapter, candidateAsOf, env, old, staleInput);
  const storedFieldChanges = describeStoredFieldChanges(old, candidateDerived);
  if (storedFieldChanges.summary.removed.length > 0) {
    throw new ChangeoverError(
      "OLD_FIELDS_WOULD_BE_LOST",
      `Refusing to change over because stored field(s) would be lost: ${storedFieldChanges.summary.removed.join(", ")}`,
      { removed: storedFieldChanges.summary.removed, details: storedFieldChanges.details },
    );
  }
  const blockers = releaseCallBlockers(candidateDerived);
  const staleCandidates = staleCallCandidates(candidateDerived, candidateAsOf);
  const planned = summarizeRecords(candidateDerived);
  const migrations = await migrationPlan(adapter, { dir: migrationsDir });
  const centerBefore = await readCenterState(adapter);
  const existingCount = Object.keys(centerBefore.records).length;

  let alreadyApplied = false;
  let targetConflict = null;
  if (centerBefore.present && existingCount > 0) {
    const meta = centerBefore.meta;
    if (!isObject(meta) || !Number.isFinite(Number(meta.asOf))) {
      targetConflict = {
        code: "TARGET_NOT_EMPTY",
        message:
          "Center records already exist without a changeover marker. Refusing to overwrite.",
        count: existingCount,
      };
    } else {
      const effectiveAsOf = asOfInput ?? Number(meta.asOf);
      const derived =
        effectiveAsOf === candidateAsOf
          ? candidateDerived
          : await deriveRecords(adapter, effectiveAsOf, env, old, staleInput);
      const recordedFrom =
        typeof meta.from === "string" && meta.from.trim() ? meta.from : fromCommit;
      const expectedAll = withMeta(derived, effectiveAsOf, recordedFrom);
      if (deepEqual(centerBefore.records, expectedAll)) {
        alreadyApplied = true;
      } else {
        const diff = diffCenter(centerBefore.records, expectedAll);
        targetConflict = {
          code: "TARGET_DIFFERS",
          message:
            "Center already has records that differ from the old database. Refusing to overwrite.",
          ...diff,
        };
      }
    }
  }

  if (!apply) {
    return {
      ok: true,
      dryRun: true,
      changed: false,
      noOp: alreadyApplied,
      wouldWrite: blockers.length === 0 && !alreadyApplied && !targetConflict,
      blocked: blockers.length > 0 || Boolean(targetConflict),
      blockers,
      staleCandidates,
      targetConflict,
      alreadyApplied,
      asOf: candidateAsOf,
      sourceCommit: fromCommit,
      old: { counts: old.counts, runtime: old.runtime },
      storedFieldChanges,
      planned,
      migrations: {
        applied: migrations.applied,
        pending: migrations.pending,
        unknown: migrations.unknown,
        appliedNow: [],
      },
      center: {
        present: centerBefore.present,
        records: existingCount,
        version: centerBefore.version,
        hasChangeoverMeta: isObject(centerBefore.meta),
      },
    };
  }

  if (blockers.length > 0) {
    const staleHint =
      staleCandidates.length > 0
        ? ` Older than 6 hours (confirm in Telnyx that no such call exists, then name each one with --stale-call ID): ${formatCallBlockers(staleCandidates)}.`
        : "";
    throw new ChangeoverError(
      "LIVE_CALLS_PRESENT",
      `Cannot change over while ${blockers.length} call(s) are unfinished: ${formatCallBlockers(blockers)}. Finish or clear every call first.${staleHint}`,
      { blockers, staleCandidates },
    );
  }

  const recordingBefore = await readRecordingTables(adapter);
  const migrationsResult = await applyMigrations(adapter, { dir: migrationsDir, apply: true });
  const center = await readCenterState(adapter);
  const centerCount = Object.keys(center.records).length;

  if (centerCount > 0) {
    if (center.meta === null || !isObject(center.meta) || !Number.isFinite(Number(center.meta.asOf))) {
      throw new ChangeoverError(
        "TARGET_NOT_EMPTY",
        "Center records already exist without a changeover marker. Refusing to overwrite.",
        { count: centerCount },
      );
    }
    const effectiveAsOf = asOfInput ?? Number(center.meta.asOf);
    const derived =
      effectiveAsOf === candidateAsOf
        ? candidateDerived
        : await deriveRecords(adapter, effectiveAsOf, env, old, staleInput);
    const recordedFrom =
      typeof center.meta.from === "string" && center.meta.from.trim()
        ? center.meta.from
        : fromCommit;
    const expectedAll = withMeta(derived, effectiveAsOf, recordedFrom);
    if (!deepEqual(center.records, expectedAll)) {
      const diff = diffCenter(center.records, expectedAll);
      throw new ChangeoverError(
        "TARGET_DIFFERS",
        "Center already has records that differ from the old database. Refusing to overwrite.",
        diff,
      );
    }
    const verified = await verifyWritten(adapter, expectedAll, { old, sampleSize, seed });
    await assertRecordingTablesKept(adapter, recordingBefore, "changeover");
    return {
      ok: true,
      dryRun: false,
      changed: false,
      noOp: true,
      blocked: false,
      blockers: [],
      asOf: effectiveAsOf,
      sourceCommit: fromCommit,
      recordedSourceCommit: recordedFrom,
      old: { counts: old.counts, runtime: old.runtime },
      storedFieldChanges:
        derived === candidateDerived ? storedFieldChanges : describeStoredFieldChanges(old, derived),
      planned: summarizeRecords(derived),
      migrations: migrationsResult,
      recordingTablesKept: true,
      ...verified,
    };
  }

  if (center.version !== 0) {
    throw new ChangeoverError(
      "CENTER_VERSION_NOT_ZERO",
      `Center has no records but its version is ${center.version}; refusing to write.`,
      { version: center.version },
    );
  }

  const effectiveAsOf = candidateAsOf;
  const allRecords = withMeta(candidateDerived, effectiveAsOf, fromCommit);
  const serialized = serialiseRecords(allRecords);
  const recordCount = serialized.length;
  const updatedAt = isoAt(nowMs);
  const statements = serialized.map(([key, json]) => ({
    sql: "insert into center_records (key, value, updated_at) select ?, ?, ? where (select version from center_version where id = 'main') = 0",
    params: [key, json, updatedAt],
  }));
  statements.push({
    sql: "update center_version set version = 1, updated_at = ? where id = 'main' and version = 0",
    params: [updatedAt],
  });
  statements.push({
    sql: "select case when (select version from center_version where id = 'main') = 1 and (select count(*) from center_records) = ? then 1 else 0 end as guard",
    params: [recordCount],
  });
  const results = await adapter.batch(statements);
  for (let i = 0; i < serialized.length; i += 1) {
    if (Number(results[i]?.meta?.changes ?? 0) !== 1) {
      throw new ChangeoverError(
        "CHANGEOVER_GUARD_FAILED",
        `Center record insert for ${serialized[i][0]} was refused; the changeover did not commit.`,
        { key: serialized[i][0] },
      );
    }
  }
  if (Number(results[serialized.length]?.meta?.changes ?? 0) !== 1) {
    throw new ChangeoverError(
      "CHANGEOVER_GUARD_FAILED",
      "Center version bump was refused because the target was not empty.",
    );
  }
  const guard = Number(results[serialized.length + 1]?.results?.[0]?.guard ?? 0);
  if (guard !== 1) {
    throw new ChangeoverError(
      "CHANGEOVER_GUARD_FAILED",
      "Changeover guard failed: Center version or record count did not match after writing; the changeover did not commit.",
    );
  }
  const verified = await verifyWritten(adapter, allRecords, { old, sampleSize, seed });
  await assertRecordingTablesKept(adapter, recordingBefore, "changeover");
  return {
    ok: true,
    dryRun: false,
    changed: true,
    noOp: false,
    blocked: false,
    blockers: [],
    asOf: effectiveAsOf,
    sourceCommit: fromCommit,
    old: { counts: old.counts, runtime: old.runtime },
    storedFieldChanges,
    planned: summarizeRecords(candidateDerived),
    migrations: migrationsResult,
    recordingTablesKept: true,
    ...verified,
  };
}

function parseCli(argv) {
  const args = {
    db: null,
    apply: false,
    dryRun: false,
    asOf: null,
    json: false,
    migrationsDir: null,
    from: null,
    staleCalls: [],
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--apply") args.apply = true;
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--json") args.json = true;
    else if (arg === "--help" || arg === "-h") args.help = true;
    else if (arg === "--db") args.db = argv[++i];
    else if (arg === "--as-of") args.asOf = argv[++i];
    else if (arg === "--migrations-dir") args.migrationsDir = argv[++i];
    else if (arg === "--from") {
      args.from = argv[++i];
      if (args.from === undefined) {
        throw new ChangeoverError("BAD_ARGUMENT", "--from needs a source version label");
      }
    } else if (arg === "--stale-call") {
      const value = argv[++i];
      if (value === undefined || value.startsWith("--")) {
        throw new ChangeoverError("BAD_ARGUMENT", "--stale-call needs a call id");
      }
      args.staleCalls.push(value);
    } else throw new ChangeoverError("BAD_ARGUMENT", `Unknown argument: ${arg}`);
  }
  if (args.apply && args.dryRun) {
    throw new ChangeoverError("BAD_ARGUMENT", "Choose either --apply or --dry-run, not both");
  }
  return args;
}

function usage() {
  return [
    "Usage: node scripts/changeover.mjs --db <old.sqlite> [--from <commit>] [--dry-run | --apply] [--as-of <time>] [--json]",
    "",
    "  --db <path>           Old-version SQLite database (default: CC_LOCAL_DB_PATH or .data/cc.sqlite)",
    "  --from <commit>       Label of the live version that wrote the old database (default: ac93156).",
    "  --dry-run             Default. Read-only counts and lists; writes nothing.",
    "  --apply               Apply missing migrations and write Center records once.",
    "  --as-of <time>        Optional ISO time or milliseconds for deterministic imports.",
    "  --stale-call <id>     End one old unfinished call (older than 6 h, absent in Telnyx). Repeat per id.",
    "  --migrations-dir <d>  Override the migrations folder (tests only).",
    "  --json                Print the report as JSON.",
  ].join("\n");
}

function printStoredFields(report) {
  const fields = report.storedFieldChanges?.summary;
  if (!fields) return;
  const parts = [];
  for (const change of ["added", "removed", "changed", "preservedExtra"]) {
    if (fields[change].length > 0) parts.push(`${change}: ${fields[change].join(", ")}`);
  }
  console.log(
    `Source version: ${report.sourceCommit}; stored-field changes: ${parts.length > 0 ? parts.join("; ") : "none"}`,
  );
}

function printReport(report) {
  if (report.json) return;
  if (report.dryRun) {
    console.log("Changeover dry run (no writes)");
    printStoredFields(report);
    console.log(
      `Old database: ${report.old.counts.runtime_calls} calls, ${report.old.counts.runtime_legs} legs, ${report.old.counts.runtime_callbacks} callbacks, ${report.old.counts.call_drafts} drafts, ${report.old.counts.users} users`,
    );
    console.log(`Planned Center records: ${report.planned.total} (${JSON.stringify(report.planned.byPrefix)})`);
    console.log(
      `Migrations already applied: ${report.migrations.applied.length}; pending: ${report.migrations.pending.join(", ") || "none"}`,
    );
    console.log(
      `Center: ${report.center.present ? `${report.center.records} record(s), version ${report.center.version}` : "tables not created yet"}`,
    );
    if (report.alreadyApplied) console.log("Already applied: a second real run would change nothing.");
    if (report.blockers.length > 0) {
      console.log(
        `BLOCKED: ${report.blockers.length} unfinished call(s): ${formatCallBlockers(report.blockers)}`,
      );
    }
    if (report.staleCandidates?.length > 0) {
      console.log(
        `Older than 6 hours (confirm in Telnyx, then name each with --stale-call ID): ${formatCallBlockers(report.staleCandidates)}`,
      );
    }
    if (report.targetConflict) {
      console.log(`BLOCKED: ${report.targetConflict.code}: ${report.targetConflict.message}`);
    }
    if (!report.blocked && !report.alreadyApplied) {
      console.log("Ready to apply: re-run with --apply when no call is open.");
    }
    return;
  }
  if (report.noOp) {
    console.log("Changeover already applied; nothing changed.");
  } else {
    console.log(`Changeover applied at ${isoAt(report.asOf)}.`);
    console.log(`Wrote ${report.counts.total} Center records (version ${report.counts.version}).`);
    console.log(
      `Migrations applied now: ${report.migrations.appliedNow.join(", ") || "none"}; pending: ${report.migrations.pending.join(", ") || "none"}`,
    );
  }
  printStoredFields(report);
  console.log(`Counts by prefix: ${JSON.stringify(report.counts.byPrefix)}`);
  console.log(
    `Verified ${report.sample.length} random record(s) field by field: ${report.sample.map((item) => `${item.key}(${item.fields} fields)`).join(", ")}`,
  );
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
    const report = await runChangeover({
      adapter,
      apply,
      asOf: args.asOf,
      fromCommit: args.from ?? FROM_COMMIT,
      migrationsDir: args.migrationsDir || DEFAULT_MIGRATIONS_DIR,
      staleCalls: args.staleCalls,
    });
    if (args.json) console.log(JSON.stringify(report, null, 2));
    else printReport(report);
    if (report.dryRun && report.blocked) return 2;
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
        console.error(`Changeover stopped [${error.code}]: ${error.message}`);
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
