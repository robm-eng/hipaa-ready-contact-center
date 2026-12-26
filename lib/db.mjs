import { AsyncLocalStorage } from "node:async_hooks";
import { mkdirSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { logger } from "./logger.mjs";
import { defaultEnv } from "./env-default.mjs";

const cache = globalThis;
const dbTraceContext = new AsyncLocalStorage();
const dbMetrics = { snapshotBytesLast: 0, snapshotBytesMax: 0 };

export function startDbTrace() {
  return { ops: {}, rpcCalls: 0, snapshotBytes: 0 };
}

export function runWithDbTrace(trace, fn) {
  return dbTraceContext.run(trace, fn);
}

export function recordSnapshotBytes(bytes) {
  const value = Number(bytes) || 0;
  dbMetrics.snapshotBytesLast = value;
  if (value > dbMetrics.snapshotBytesMax) dbMetrics.snapshotBytesMax = value;
  const trace = dbTraceContext.getStore();
  if (trace && value > (trace.snapshotBytes ?? 0)) trace.snapshotBytes = value;
}

export function dbTraceSummary(trace) {
  return {
    ops: trace?.ops ?? {},
    rpcCalls: trace?.rpcCalls ?? 0,
    snapshotBytesMax: trace?.snapshotBytes || dbMetrics.snapshotBytesLast,
    snapshotBytesGlobalMax: dbMetrics.snapshotBytesMax,
  };
}

function classifyDbStatement(text) {
  const s = String(text).toLowerCase();
  if (s.includes("audit_log")) return "audit";
  const touchesRuntime =
    s.includes("runtime_state") ||
    s.includes("runtime_calls") ||
    s.includes("runtime_legs") ||
    s.includes("runtime_callbacks") ||
    s.includes("runtime_config");
  if (touchesRuntime) {
    const writes = /(^|\s)(insert|update|delete)\s/.test(s);
    return writes ? "snapshot_save" : "state_read";
  }
  if (s.includes("webhook_events")) return "event_save";
  return "other_sql";
}

function recordDbOp(text, rpcCount, startedAt) {
  const ms = Math.round((performance.now() - startedAt) * 10) / 10;
  const name = classifyDbStatement(text);
  const trace = dbTraceContext.getStore();
  if (trace) {
    const entry = (trace.ops[name] ??= { count: 0, rpc: 0, ms: 0, maxMs: 0 });
    entry.count += 1;
    entry.rpc += rpcCount;
    entry.ms = Math.round((entry.ms + ms) * 10) / 10;
    entry.maxMs = Math.max(entry.maxMs, ms);
    trace.rpcCalls += rpcCount;
  }
  if (ms >= 1500) {
    logger.warn("db_op_slow", { op: name, ms, rpc: rpcCount });
  }
}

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

// Keep timestamps strictly increasing so ordering by created_at/updated_at is
// stable even when several writes land in the same millisecond.
let lastTimestamp = 0;

function nextTimestamp() {
  lastTimestamp = Math.max(Date.now(), lastTimestamp + 1);
  return new Date(lastTimestamp).toISOString();
}

function sqlDatabaseBinding(env = defaultEnv()) {
  const db = env?.DB;
  return db && typeof db.prepare === "function" && typeof db.batch === "function" ? db : null;
}

function sqldbBinding(env = defaultEnv()) {
  const raw = env.TELNYX_RUNTIME_BINDINGS;
  if (!raw) return null;
  try {
    const entries = JSON.parse(raw);
    if (!Array.isArray(entries)) return null;
    const entry = entries.find(
      (item) => item && item.type === "sqldb" && typeof item.namespace_id === "string" && item.namespace_id,
    );
    if (!entry) return null;
    return {
      binding: typeof entry.binding === "string" ? entry.binding : "DB",
      namespaceId: entry.namespace_id,
      actorType: typeof entry.actor_type === "string" && entry.actor_type ? entry.actor_type : "telnyx_sqldb",
    };
  } catch {
    return null;
  }
}

function normalizeParam(value) {
  if (value === undefined) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "bigint") return Number(value);
  return value;
}

// The one SQL translation shared by every statement: site SQL goes through
// batchSql/sql below, actor SQL adapters call prepareQuery directly so no
// actor skips it. Statements should still avoid dialect-only forms such as
// now() and pass timestamps as parameters.
export function prepareQuery(text, params) {
  const timestamp = nextTimestamp();
  let query = String(text).replace(/\bnow\(\)/gi, `'${timestamp}'`);
  const ordered = [];
  query = query.replace(/\$(\d+)/g, (_match, index) => {
    ordered.push(params[Number(index) - 1]);
    return "?";
  });
  const values = ordered.length > 0 ? ordered : Array.from(params ?? []);
  return { query, params: values.map(normalizeParam) };
}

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

async function sqlRpc(binding, rpc) {
  const root = (
    process.env.EC_SQLDB_ROUTER_URL?.trim() ||
    `http://${process.env.DAPR_HOST?.trim() || "127.0.0.1"}:${process.env.DAPR_HTTP_PORT?.trim() || "3500"}`
  ).replace(/\/+$/, "");
  const accountId = process.env.TELNYX_ACCOUNT_ID?.trim() || "v0-dev";
  const entityType = `${accountId}__${binding.actorType}`;
  const url = `${root}/v1.0/actors/${encodeURIComponent(entityType)}/${encodeURIComponent(binding.namespaceId)}/method/sql`;
  let response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ json: [rpc] }),
    });
  } catch (error) {
    throw Object.assign(new Error(`SQLDB request failed (${error?.message || "network"})`), {
      code: error?.cause?.code || error?.name || "SQLDB_NETWORK_ERROR",
    });
  }
  const raw = await response.text();
  let parsed = null;
  try {
    parsed = raw ? JSON.parse(raw) : null;
  } catch {
    parsed = null;
  }
  if (!response.ok) {
    throw Object.assign(new Error(`SQLDB request failed (${response.status})`), {
      status: response.status,
      code: "SQLDB_HTTP_ERROR",
    });
  }
  if (parsed && typeof parsed === "object" && "json" in parsed) parsed = parsed.json;
  const result = Array.isArray(parsed) ? parsed[0] : parsed;
  if (result?.error) {
    throw Object.assign(new Error(`SQLDB request failed: ${String(result.error).slice(0, 200)}`), {
      code: "SQLDB_QUERY_ERROR",
    });
  }
  return result;
}

async function queryEdgeSqlDb(binding, text, params) {
  const result = await sqlRpc(binding, { kind: "query", sql: text, params });
  return Array.isArray(result?.results) ? result.results : [];
}

export function migrationFiles() {
  return readdir("migrations")
    .catch(() => [])
    .then((files) => files.filter((file) => file.endsWith(".sql")).sort());
}

async function ensureEdgeReady(binding) {
  const key = `aieEdgeReady:${binding.namespaceId}`;
  if (cache[key]) return cache[key];
  cache[key] = (async () => {
    await sqlRpc(binding, {
      kind: "query",
      sql: "create table if not exists schema_migrations (name text primary key)",
      params: [],
    });
    const appliedRows = await queryEdgeSqlDb(binding, "select name from schema_migrations", []);
    const applied = new Set(appliedRows.map((row) => row.name));
    for (const file of await migrationFiles()) {
      if (applied.has(file)) continue;
      const migration = await readFile(`migrations/${file}`, "utf8");
      if (migration.trim() !== "") {
        await sqlRpc(binding, { kind: "exec", sql: migration });
      }
      await queryEdgeSqlDb(binding, "insert or ignore into schema_migrations (name) values (?)", [file]);
      applied.add(file);
    }
  })().catch((error) => {
    delete cache[key];
    throw error;
  });
  return cache[key];
}

function localDatabasePath(env = defaultEnv()) {
  const explicit = env.CC_LOCAL_DB_PATH?.trim();
  if (explicit) return explicit;
  if (env.CC_ALLOW_MEMORY_DB === "1") return ":memory:";
  return ".data/cc.sqlite";
}

export function isEdgeDatabase(env = defaultEnv()) {
  return Boolean(sqlDatabaseBinding(env) || sqldbBinding(env));
}

export function databaseInfo(env = defaultEnv()) {
  const db = sqlDatabaseBinding(env);
  if (db) {
    return {
      kind: "edge-sqldb",
      durable: true,
      writable: true,
      namespaceId: "env.DB",
      path: null,
    };
  }
  const binding = sqldbBinding(env);
  if (binding) {
    return {
      kind: "edge-sqldb",
      durable: true,
      writable: true,
      namespaceId: binding.namespaceId,
      path: null,
    };
  }
  const file = localDatabasePath(env);
  return {
    kind: file === ":memory:" ? "memory" : "sqlite-file",
    durable: file !== ":memory:",
    path: file === ":memory:" ? ":memory:" : resolve(file),
    writable: (() => {
      try {
        const handle = localHandle();
        handle.db.prepare("select 1 as ok").get();
        return true;
      } catch {
        return false;
      }
    })(),
  };
}

// Runs statements atomically in one round trip. On Edge SQLDB this uses the
// actor's `batch` RPC, which applies every statement inside one SQLite
// transaction and rolls the whole batch back if any statement fails. On local
// SQLite it uses `begin immediate` on the shared handle. Each returned entry
// carries `results` and `meta.changes` for that statement.
export async function batchSql(statements) {
  const prepared = statements.map(({ sql: text, params }) => {
    const { query, params: values } = prepareQuery(text, params ?? []);
    return { sql: query, params: values };
  });
  if (prepared.length === 0) return [];
  const startedAt = performance.now();
  const label = statements.map((statement) => String(statement.sql)).join("; ");
  try {
    const env = defaultEnv();
    const db = sqlDatabaseBinding(env);
    if (db) {
      const bound = db.prepare;
      const results = await db.batch(
        prepared.map(({ sql: query, params }) =>
          typeof bound === "function" ? db.prepare(query).bind(...params) : null,
        ),
      );
      return (Array.isArray(results) ? results : []).map((entry) => ({
        results: normalizeRows(Array.isArray(entry?.results) ? entry.results : []),
        meta: { changes: Number(entry?.meta?.changes ?? 0) },
      }));
    }
    const binding = sqldbBinding(env);
    if (binding) {
      await ensureEdgeReady(binding);
      const result = await sqlRpc(binding, { kind: "batch", statements: prepared });
      if (!Array.isArray(result?.batch)) {
        throw Object.assign(new Error("SQLDB batch failed: missing results"), {
          code: "SQLDB_BATCH_ERROR",
        });
      }
      return result.batch.map((entry) => ({
        results: normalizeRows(Array.isArray(entry?.results) ? entry.results : []),
        meta: { changes: Number(entry?.meta?.changes ?? 0) },
      }));
    }
    const handle = localHandle();
    await handle.ready;
    handle.db.exec("begin immediate");
    try {
      const out = [];
      for (const { sql: query, params } of prepared) {
        const statement = handle.db.prepare(query);
        if (statement.columns().length > 0) {
          out.push({ results: normalizeRows(statement.all(...params)), meta: { changes: 0 } });
        } else {
          const info = statement.run(...params);
          out.push({ results: [], meta: { changes: Number(info.changes ?? 0) } });
        }
      }
      handle.db.exec("commit");
      return out;
    } catch (error) {
      try {
        handle.db.exec("rollback");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  } finally {
    recordDbOp(label, 1, startedAt);
  }
}

function localHandle() {
  if (cache.aieLocalDb) return cache.aieLocalDb;
  const file = localDatabasePath(defaultEnv());
  if (file !== ":memory:") {
    mkdirSync(dirname(resolve(file)), { recursive: true });
  }
  const db = new DatabaseSync(file);
  // Wait briefly for another process's read lock instead of failing a write.
  try {
    db.exec("pragma busy_timeout = 5000");
  } catch {
    // pragma is best-effort; SQLite keeps its default timeout if unsupported.
  }
  const handle = { db, ready: null };
  handle.ready = migrateLocal(db).catch((error) => {
    cache.aieLocalDb = undefined;
    try {
      db.close();
    } catch {
      // ignore close failure
    }
    throw error;
  });
  cache.aieLocalDb = handle;
  return handle;
}

async function migrateLocal(db) {
  db.exec("create table if not exists schema_migrations (name text primary key)");
  const done = new Set(
    db
      .prepare("select name from schema_migrations")
      .all()
      .map((row) => row.name),
  );
  for (const file of await migrationFiles()) {
    if (done.has(file)) continue;
    const migration = await readFile(`migrations/${file}`, "utf8");
    db.exec("begin");
    try {
      db.exec(migration);
      db.prepare("insert into schema_migrations (name) values (?)").run(file);
      db.exec("commit");
    } catch (error) {
      try {
        db.exec("rollback");
      } catch {
        // ignore rollback failure
      }
      throw error;
    }
  }
}

export async function checkStorageReadiness(env = defaultEnv()) {
  const info = databaseInfo(env);
  return { ok: Boolean(info.durable && info.writable), ...info };
}

export async function sql(text, params = []) {
  const startedAt = performance.now();
  try {
    const { query, params: values } = prepareQuery(text, params);
    const env = defaultEnv();
    const db = sqlDatabaseBinding(env);
    if (db) {
      const result = await db.prepare(query).bind(...values).all();
      return normalizeRows(Array.isArray(result?.results) ? result.results : []);
    }
    const binding = sqldbBinding(env);
    if (binding) {
      await ensureEdgeReady(binding);
      return normalizeRows(await queryEdgeSqlDb(binding, query, values));
    }
    const handle = localHandle();
    await handle.ready;
    const rows = handle.db.prepare(query).all(...values);
    return normalizeRows(rows);
  } finally {
    recordDbOp(text, 1, startedAt);
  }
}

// Synchronous read for test helpers that inspect the local database after an
// awaited request has already opened it. Never used on Edge SQLDB.
export function sqlSync(text, params = []) {
  const env = defaultEnv();
  if (sqlDatabaseBinding(env) || sqldbBinding(env)) throw new Error("sqlSync is local only");
  const handle = cache.aieLocalDb;
  if (!handle) return [];
  const { query, params: values } = prepareQuery(text, params);
  return normalizeRows(handle.db.prepare(query).all(...values));
}
