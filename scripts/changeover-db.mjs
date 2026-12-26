// One small database adapter for the changeover scripts. Local SQLite and the
// hosted Edge SQLDB actor use the same query/batch/exec surface. The hosted
// adapter takes an injected RPC function so it can be tested with a stub; the
// real hosted connection is a later step and is not opened here.
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { prepareQuery } from "../lib/db.mjs";
import {
  assertExecNoExtraArgs,
  assertNoSqlTransactionControl,
  assertSqlBindings,
  enableSqlForeignKeys,
} from "../lib/center/edge/sql-rules.mjs";

export const DEFAULT_MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));

export class ChangeoverError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = "ChangeoverError";
    this.code = code;
    this.details = details;
  }
}

// Same column normalization as lib/db.mjs so local and hosted reads match.
const BOOLEAN_COLUMNS = new Set([
  "auto_ring",
  "consent_announced",
  "data_retention",
  "phi_enabled",
  "checklist_billing_match",
  "checklist_loa",
  "checklist_post_port_test",
  "checklist_requested_date",
  "email_transit",
  "has_media",
  "held",
  "muted",
  "opted_out",
  "sms_consent",
]);
const JSON_COLUMNS = new Set(["payload", "skills"]);

function normalizeRows(rows) {
  if (!Array.isArray(rows)) return [];
  return rows.map((raw) => {
    const row = Object.assign({}, raw);
    for (const [key, value] of Object.entries(row)) {
      if (BOOLEAN_COLUMNS.has(key) && (value === 0 || value === 1 || typeof value === "boolean")) {
        row[key] = Boolean(value);
      } else if (JSON_COLUMNS.has(key) && typeof value === "string") {
        try {
          row[key] = JSON.parse(value);
        } catch {
          // Leave non-JSON text untouched.
        }
      }
    }
    return row;
  });
}

function isReadOnlySql(text) {
  const sql = String(text ?? "").trim();
  if (!sql || sql.includes(";")) return false;
  return /^(select|with|pragma|explain)\b/i.test(sql);
}

function readOnlyError() {
  return new ChangeoverError(
    "READ_ONLY_ADAPTER",
    "This adapter is read-only; dry runs cannot write or apply migrations.",
  );
}

export function createLocalAdapter(path, { readOnly = false } = {}) {
  if (!path) throw new Error("createLocalAdapter requires a SQLite file path");
  const db = new DatabaseSync(path, { readOnly });
  let closed = false;
  return {
    kind: "local",
    location: String(path),
    readOnly,
    async query(text, params = []) {
      if (readOnly && !isReadOnlySql(text)) throw readOnlyError();
      const { query, params: values } = prepareQuery(text, params);
      return normalizeRows(db.prepare(query).all(...values));
    },
    async batch(statements = []) {
      if (!Array.isArray(statements)) throw new TypeError("batch requires an array of statements");
      const prepared = statements.map((statement) => {
        if (!statement || typeof statement.sql !== "string") {
          throw new TypeError("each batch statement needs a sql string");
        }
        return prepareQuery(statement.sql, statement.params ?? []);
      });
      if (prepared.length === 0) return [];
      if (readOnly) {
        for (const statement of statements) {
          if (!isReadOnlySql(statement.sql)) throw readOnlyError();
        }
        return prepared.map(({ query, params }) => {
          const stmt = db.prepare(query);
          if (stmt.columns().length === 0) throw readOnlyError();
          return { results: normalizeRows(stmt.all(...params)), meta: { changes: 0 } };
        });
      }
      db.exec("begin immediate");
      try {
        const out = [];
        for (const { query, params } of prepared) {
          const stmt = db.prepare(query);
          if (stmt.columns().length > 0) {
            out.push({ results: normalizeRows(stmt.all(...params)), meta: { changes: 0 } });
          } else {
            const info = stmt.run(...params);
            out.push({ results: [], meta: { changes: Number(info.changes ?? 0) } });
          }
        }
        db.exec("commit");
        return out;
      } catch (error) {
        try {
          db.exec("rollback");
        } catch {
          // Ignore rollback failure; the original error is what matters.
        }
        throw error;
      }
    },
    async exec(text) {
      assertExecNoExtraArgs(arguments.length);
      assertNoSqlTransactionControl(text);
      if (readOnly) throw readOnlyError();
      db.exec(String(text));
      return { ok: true };
    },
    async applyMigration(name, sql) {
      if (readOnly) throw readOnlyError();
      db.exec("begin");
      try {
        db.exec(String(sql));
        db.prepare("insert or ignore into schema_migrations (name) values (?)").run(name);
        db.exec("commit");
      } catch (error) {
        try {
          db.exec("rollback");
        } catch {
          // Ignore rollback failure.
        }
        throw error;
      }
      return { ok: true };
    },
    async close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}

// Hosted Edge SQLDB adapter. rpcCall gets the same RPC shapes lib/db.mjs sends
// to the actor: {kind:"query", sql, params}, {kind:"batch", statements}, and
// {kind:"exec", sql}. Expected results mirror lib/db.mjs: {results} for query,
// {batch:[{results, meta:{changes}}]} for batch, anything for exec.
export function createHostedAdapter({ rpcCall, readOnly = false } = {}) {
  if (typeof rpcCall !== "function") {
    throw new TypeError("createHostedAdapter requires an rpcCall function");
  }
  return {
    kind: "hosted",
    location: "hosted-sqldb-rpc",
    readOnly,
    async query(text, params = []) {
      if (readOnly && !isReadOnlySql(text)) throw readOnlyError();
      const { query, params: values } = prepareQuery(text, params);
      const result = await rpcCall({ kind: "query", sql: query, params: values });
      return normalizeRows(Array.isArray(result?.results) ? result.results : []);
    },
    async batch(statements = []) {
      if (!Array.isArray(statements)) throw new TypeError("batch requires an array of statements");
      const prepared = statements.map((statement) => {
        if (!statement || typeof statement.sql !== "string") {
          throw new TypeError("each batch statement needs a sql string");
        }
        return prepareQuery(statement.sql, statement.params ?? []);
      });
      if (prepared.length === 0) return [];
      if (readOnly) {
        for (const statement of statements) {
          if (!isReadOnlySql(statement.sql)) throw readOnlyError();
        }
      }
      const result = await rpcCall({
        kind: "batch",
        statements: prepared.map(({ query, params }) => ({ sql: query, params })),
      });
      if (!Array.isArray(result?.batch)) {
        throw new ChangeoverError("HOSTED_BATCH_FAILED", "Hosted SQLDB batch response is missing results.");
      }
      return result.batch.map((entry) => ({
        results: normalizeRows(Array.isArray(entry?.results) ? entry.results : []),
        meta: { changes: Number(entry?.meta?.changes ?? 0) },
      }));
    },
    async exec(text) {
      assertExecNoExtraArgs(arguments.length);
      assertNoSqlTransactionControl(text);
      if (readOnly) throw readOnlyError();
      await rpcCall({ kind: "exec", sql: String(text) });
      return { ok: true };
    },
    async applyMigration(name, sql) {
      if (readOnly) throw readOnlyError();
      await rpcCall({ kind: "exec", sql: String(sql) });
      await rpcCall({
        kind: "batch",
        statements: [
          {
            sql: "insert or ignore into schema_migrations (name) values (?)",
            params: [name],
          },
        ],
      });
      return { ok: true };
    },
    async close() {},
  };
}

function normalizeParam(value) {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return Number(value);
  return value;
}

// Minimal SQLDB-shaped binding over a local SQLite file (or DatabaseSync
// instance). It speaks the same prepare/bind/all/run/batch surface as the
// Edge SqlDatabase binding so the hosted Center's changeover request code can
// be exercised locally without a secret door.
export function createSqliteBinding(source) {
  const owns = typeof source === "string";
  const db = owns ? new DatabaseSync(source) : source;
  if (!db || typeof db.prepare !== "function") {
    throw new TypeError("createSqliteBinding needs a SQLite path or DatabaseSync");
  }
  enableSqlForeignKeys(db);
  // Rebuild prepare cleanly with per-statement params.
  const binding = {
    kind: "sqlite-binding",
    prepare(text) {
      let params = [];
      const statement = {
        bind(...values) {
          params = values.map(normalizeParam);
          return statement;
        },
        async all() {
          assertNoSqlTransactionControl(text);
          assertSqlBindings(params);
          const rows = db.prepare(String(text)).all(...params);
          return { results: rows, success: true, meta: { changes: 0 } };
        },
        async run() {
          assertNoSqlTransactionControl(text);
          assertSqlBindings(params);
          const info = db.prepare(String(text)).run(...params);
          return {
            success: true,
            meta: { changes: Number(info.changes ?? 0), last_row_id: info.lastInsertRowid },
          };
        },
        async first() {
          assertNoSqlTransactionControl(text);
          assertSqlBindings(params);
          return db.prepare(String(text)).get(...params) ?? null;
        },
        get __text() {
          return String(text);
        },
        get __params() {
          return params;
        },
        get __owner() {
          return binding;
        },
      };
      return statement;
    },
    async batch(statements = []) {
      if (!Array.isArray(statements)) {
        throw new TypeError("batch requires an array of prepared statements");
      }
      if (statements.length === 0) return [];
      const prepared = statements.map((statement) => {
        const text = statement?.__text;
        const params = statement?.__params ?? [];
        if (typeof text !== "string" || statement?.__owner !== binding) {
          throw new Error(
            "env.<DB>.batch() accepts only statements created by this database's prepare().",
          );
        }
        assertNoSqlTransactionControl(text);
        assertSqlBindings(params);
        return { text, params };
      });
      db.exec("begin immediate");
      try {
        const results = [];
        for (const { text, params } of prepared) {
          const stmt = db.prepare(text);
          if (stmt.columns().length > 0) {
            results.push({ results: stmt.all(...params), success: true, meta: { changes: 0 } });
          } else {
            const info = stmt.run(...params);
            results.push({
              results: [],
              success: true,
              meta: { changes: Number(info.changes ?? 0), last_row_id: info.lastInsertRowid },
            });
          }
        }
        db.exec("commit");
        return results;
      } catch (error) {
        try {
          db.exec("rollback");
        } catch {
          // Keep the original failure.
        }
        throw error;
      }
    },
    async exec(text) {
      assertExecNoExtraArgs(arguments.length);
      assertNoSqlTransactionControl(text);
      db.exec(String(text));
      return { ok: true };
    },
    async close() {
      if (owns) db.close();
    },
  };
  return binding;
}

export async function migrationPlan(adapter, { dir = DEFAULT_MIGRATIONS_DIR } = {}) {
  const files = (await readdir(dir)).filter((file) => file.endsWith(".sql")).sort();
  const rows = await adapter.query("select name from schema_migrations order by name", []);
  const applied = new Set(rows.map((row) => row.name));
  return {
    dir,
    files,
    applied: files.filter((file) => applied.has(file)),
    pending: files.filter((file) => !applied.has(file)),
    unknown: [...applied].filter((name) => !files.includes(name)).sort(),
  };
}

export async function applyMigrations(adapter, { dir = DEFAULT_MIGRATIONS_DIR, apply = false } = {}) {
  if (apply && adapter.readOnly) throw readOnlyError();
  const plan = await migrationPlan(adapter, { dir });
  if (!apply) return { ...plan, appliedNow: [] };
  const appliedNow = [];
  for (const file of plan.pending) {
    const sql = await readFile(resolve(dir, file), "utf8");
    if (typeof adapter.applyMigration === "function") {
      await adapter.applyMigration(file, sql);
    } else {
      if (sql.trim() !== "") await adapter.exec(sql);
      await adapter.batch([
        { sql: "insert or ignore into schema_migrations (name) values (?)", params: [file] },
      ]);
    }
    appliedNow.push(file);
  }
  const after = await migrationPlan(adapter, { dir });
  return { ...after, appliedNow };
}

// The two recording tables belong to call recording. Changeover and rollback
// never change their rows in either direction. A table that did not exist
// before a forward migration may appear empty; existing rows must match.
export const RECORDING_TABLES = ["call_recordings", "recording_settings"];

export async function readRecordingTables(adapter) {
  const existingRows = await adapter.query(
    "select name from sqlite_master where type = 'table' and name in ('call_recordings', 'recording_settings') order by name",
    [],
  );
  const existing = new Set(existingRows.map((row) => row.name));
  const tables = {};
  for (const table of RECORDING_TABLES) {
    tables[table] = existing.has(table)
      ? await adapter.query(`select * from ${table} order by rowid`, [])
      : null;
  }
  return tables;
}

export function recordingTablesUnchanged(before, after) {
  for (const table of RECORDING_TABLES) {
    const oldRows = before?.[table] ?? null;
    const newRows = after?.[table] ?? null;
    if (oldRows === null) {
      if (newRows !== null && newRows.length > 0) return false;
    } else if (newRows === null || JSON.stringify(newRows) !== JSON.stringify(oldRows)) {
      return false;
    }
  }
  return true;
}

export async function assertRecordingTablesKept(adapter, before, stage) {
  const after = await readRecordingTables(adapter);
  if (!recordingTablesUnchanged(before, after)) {
    throw new ChangeoverError(
      "RECORDING_TABLES_CHANGED",
      `The recording tables changed during ${stage}; both must stay as they are.`,
      { stage, tables: RECORDING_TABLES },
    );
  }
  return true;
}
