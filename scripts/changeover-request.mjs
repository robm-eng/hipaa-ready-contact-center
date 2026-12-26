#!/usr/bin/env node
// Prints the commands for a secretless changeover request. It never calls
// Telnyx and never needs CENTER_SECRET: the releaser applies the generated
// SQL files with `telnyx-edge storage sqldb execute <db> --remote --file`.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { ChangeoverError, createLocalAdapter } from "./changeover-db.mjs";
import { readSqlCenterRecords } from "./changeover-hosted.mjs";
import { summarizeRecordSet } from "../lib/center/edge/transfer-records.mjs";
import {
  endStaleCalls,
  formatCallBlockers,
  releaseCallBlockers,
  staleCallCandidates,
} from "../lib/center/release-calls.mjs";

export { ChangeoverError };

export const DEFAULT_DATABASE_ID = "00000000-0000-4000-8000-000000000003";
export const COPY_DATABASE_ID = "00000000-0000-4000-8000-000000000013";
export const EDGE_BIN =
  "telnyx-edge";
export const MAX_SQL_FILE_BYTES = 2_000_000;

function sqlBytes(text) {
  return Buffer.byteLength(text, "utf8");
}

function splitSqlFilePath(basePath, part) {
  const ext = path.extname(basePath);
  const stem = ext ? basePath.slice(0, -ext.length) : basePath;
  return `${stem}-${part}${ext}`;
}

export function splitSqlFilePaths(basePath, count) {
  if (count <= 1) return [basePath];
  return Array.from({ length: count }, (_, index) => splitSqlFilePath(basePath, index + 1));
}

function packSqlParts({ firstPrefix, nextPrefix, units, maxBytes }) {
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
      const header = parts.length === 0 ? firstPrefix : nextPrefix(parts.length + 1);
      if (sqlBytes(header + piece) > budget) {
        // A single statement can be larger than the split size; never cut it.
        parts.push(header + piece);
        continue;
      }
      current = header + piece;
      continue;
    }
    if (sqlBytes(current + piece) > budget) {
      flush();
      current = nextPrefix(parts.length + 1) + piece;
    } else {
      current += piece;
    }
  }
  flush();
  if (parts.length === 0) parts.push(firstPrefix);
  return parts;
}

const MIGRATIONS_DIR = fileURLToPath(new URL("../migrations", import.meta.url));
const CENTER_STORE_DDL = readFileSync(
  path.join(MIGRATIONS_DIR, "013_center_store.sql"),
  "utf8",
).trim();
const CHANGEOVER_REQUESTS_DDL = `create table if not exists changeover_requests (
  id text primary key,
  kind text not null check (kind in ('import', 'export', 'check', 'clear')),
  created_at text not null default (strftime('%Y-%m-%dT%H:%M:%fZ','now')),
  state text not null default 'open',
  count integer,
  removed integer,
  hash text,
  error text,
  finished_at text
);

create index if not exists changeover_requests_open_idx
  on changeover_requests (state, created_at);`;

function sqlLiteral(value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "bigint") return value.toString();
  return `'${String(value).replaceAll("'", "''")}'`;
}

function safeRequestId(value) {
  const id = String(value ?? "").trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/.test(id)) {
    throw new ChangeoverError(
      "BAD_REQUEST_ID",
      "Request id must be 1-120 letters, digits, dots, dashes or underscores.",
    );
  }
  return id;
}

export function newRequestId(kind, at = Date.now()) {
  const tag = Number.isFinite(Number(at)) ? Number(at).toString(36) : Date.now().toString(36);
  const random = Math.random().toString(16).slice(2, 8).padEnd(6, "0");
  return safeRequestId(`chg_${kind}_${tag}_${random}`);
}

export function edgeExecuteCommand(databaseId, file) {
  const edge = process.env.EDGE || EDGE_BIN;
  return `${edge} storage sqldb execute ${databaseId} --remote --file ${file}`;
}

export function buildRequestInsertSql({ id, kind, createdAt, count = null, hash = null }) {
  const requestId = safeRequestId(id);
  if (!["import", "export", "check", "clear"].includes(kind)) {
    throw new ChangeoverError("BAD_ARGUMENT", "kind must be import, export, check or clear");
  }
  const stamp = String(createdAt || new Date().toISOString());
  const lines = [
    `-- Changeover ${kind} request ${requestId}, written by scripts/changeover-request.mjs.`,
    CHANGEOVER_REQUESTS_DDL,
    `INSERT INTO changeover_requests (id, kind, created_at, state, count, hash) VALUES (${sqlLiteral(requestId)}, ${sqlLiteral(kind)}, ${sqlLiteral(stamp)}, 'open', ${sqlLiteral(count)}, ${sqlLiteral(hash)});`,
  ];
  return `${lines.join("\n")}\n`;
}

function importPatchPieces({ id, kind = "import", records, version, updatedAt, count, hash }) {
  if (!records || typeof records !== "object" || Array.isArray(records)) {
    throw new ChangeoverError("BAD_ARGUMENT", "records must be an object");
  }
  const keys = Object.keys(records).sort();
  const stamp = String(updatedAt || new Date().toISOString());
  const localVersion = Number.isSafeInteger(Number(version)) && Number(version) >= 0
    ? Number(version)
    : 1;
  const head = [
    `-- Changeover ${kind} patch${id ? ` for request ${id}` : ""}, written by scripts/changeover-request.mjs.`,
    `-- Creates the additive tables and replaces center_records. Each file is atomic; apply parts in order.`,
    `-- Records: ${Number.isFinite(Number(count)) ? Number(count) : keys.length}, hash: ${hash ?? "(computed by Center)"}.`,
    CENTER_STORE_DDL + ";",
    CHANGEOVER_REQUESTS_DDL,
    "DELETE FROM center_records;",
  ].join("\n") + "\n";
  const rows = [];
  for (const key of keys) {
    const value = records[key];
    if (value === undefined) {
      throw new ChangeoverError("CENTER_DATA_CORRUPT", `Record ${key} is undefined.`);
    }
    rows.push(
      `INSERT INTO center_records (key, value, updated_at) VALUES (${sqlLiteral(key)}, ${sqlLiteral(JSON.stringify(value))}, ${sqlLiteral(stamp)});`,
    );
  }
  const tail = [
    `UPDATE center_version SET version = ${localVersion}, updated_at = ${sqlLiteral(stamp)} WHERE id = 'main';`,
    `INSERT INTO center_version (id, version, updated_at) VALUES ('main', ${localVersion}, ${sqlLiteral(stamp)}) ON CONFLICT(id) DO UPDATE SET version = excluded.version, updated_at = excluded.updated_at;`,
    `-- rows center_records: ${keys.length}`,
  ].join("\n") + "\n";
  return { head, rows, tail, keys: keys.length, stamp, localVersion };
}

export function buildImportPatchSql(options) {
  const { head, rows, tail } = importPatchPieces(options);
  return `${head}${rows.length ? `${rows.join("\n")}\n` : ""}${tail}`;
}

export function buildImportPatchParts(options, maxBytes = MAX_SQL_FILE_BYTES) {
  const { head, rows, tail } = importPatchPieces(options);
  const parts = packSqlParts({
    firstPrefix: head,
    nextPrefix: (part) =>
      `-- Changeover ${options.kind ?? "import"} patch${options.id ? ` for request ${options.id}` : ""}, part ${part}, written by scripts/changeover-request.mjs.\n-- Apply parts in order; never edit or cut a statement.\n`,
    units: [...rows, tail],
    maxBytes,
  });
  return parts;
}

export function buildStatusSql(id) {
  const requestId = safeRequestId(id);
  return [
    `-- Changeover request result ${requestId}.`,
    `SELECT id, kind, created_at, state, count, removed, hash, error, finished_at FROM changeover_requests WHERE id = ${sqlLiteral(requestId)};`,
  ].join("\n") + "\n";
}

export function buildCleanupSql() {
  return [
    "-- Remove staged customer records from center_records after a verified import.",
    "-- This is an explicit runbook step: customer data in center_records bloats the database.",
    "DELETE FROM center_records;",
  ].join("\n") + "\n";
}

function parseArgs(argv) {
  const out = { command: null, args: {}, json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--json") out.json = true;
    else if (arg === "--help" || arg === "-h") out.help = true;
    else if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new ChangeoverError("BAD_ARGUMENT", `--${key} needs a value`);
      }
      if (key === "stale-call") {
        out.args[key] = [...(out.args[key] ?? []), value];
      } else {
        out.args[key] = value;
      }
      i += 1;
    } else if (!out.command) out.command = arg;
    else throw new ChangeoverError("BAD_ARGUMENT", `Unexpected argument: ${arg}`);
  }
  return out;
}

function usage() {
  return [
    "Usage:",
    "  node scripts/changeover-request.mjs import --db <local.sqlite> [--stale-call <id>]... [--patch <file>] [--request <file>] [--status <file>] [--cleanup <file>] [--id <id>] [--at <iso>] --database-id <id> [--json]",
    "  node scripts/changeover-request.mjs export [--request <file>] [--status <file>] [--id <id>] [--at <iso>] --database-id <id> [--json]",
    "  node scripts/changeover-request.mjs clear [--request <file>] [--status <file>] [--id <id>] [--at <iso>] --database-id <id> [--json]",
    "  node scripts/changeover-request.mjs check [--request <file>] [--status <file>] [--id <id>] [--at <iso>] --database-id <id> [--json]",
    "  node scripts/changeover-request.mjs cleanup [--cleanup <file>] --database-id <id> [--json]",
    "  node scripts/changeover-request.mjs status --id <id> [--status <file>] --database-id <id> [--json]",
    "No command runs Telnyx and no secret is read. --database-id is required on every command:",
    "live 00000000-0000-4000-8000-000000000003, copy 00000000-0000-4000-8000-000000000013.",
  ].join("\n");
}

export async function prepareChangeoverRequest(options = {}) {
  const {
    command,
    dbPath = null,
    patchPath = null,
    requestPath = null,
    statusPath = null,
    cleanupPath = null,
    requestId = null,
    at = new Date().toISOString(),
    databaseId = null,
    staleCalls = null,
    staleCallIds = null,
    staleCall = null,
  } = options;
  const staleInput = staleCalls ?? staleCallIds ?? staleCall ?? [];
  if (!["import", "export", "check", "clear", "cleanup", "status"].includes(command)) {
    throw new ChangeoverError(
      "BAD_ARGUMENT",
      "Command must be import, export, check, clear, cleanup or status",
    );
  }
  if (typeof databaseId !== "string" || databaseId.trim() === "") {
    throw new ChangeoverError(
      "BAD_ARGUMENT",
      "--database-id is required: pass 00000000-0000-4000-8000-000000000003 (live) or 00000000-0000-4000-8000-000000000013 (copy).",
    );
  }
  const atMs = Date.parse(String(at));
  if (!Number.isFinite(atMs)) {
    throw new ChangeoverError("BAD_ARGUMENT", "--at must be a valid date/time");
  }
  const createdAt = new Date(atMs).toISOString();
  const id =
    command === "cleanup" ? null : safeRequestId(requestId ?? newRequestId(command, atMs));
  if (command === "status" && !id) {
    throw new ChangeoverError("BAD_ARGUMENT", "--id is required for status");
  }
  const cwd = process.cwd();
  const abs = (file) => {
    const resolved = path.resolve(cwd, file);
    mkdirSync(path.dirname(resolved), { recursive: true });
    return resolved;
  };
  const files = {};
  const commands = {};
  const result = {
    command,
    requestId: id,
    kind: command === "cleanup" || command === "status" ? null : command,
    databaseId,
    at: createdAt,
    files,
    commands,
  };

  if (command === "import") {
    if (!dbPath) {
      throw new ChangeoverError("BAD_ARGUMENT", "import needs --db <local.sqlite>");
    }
    const adapter = createLocalAdapter(path.resolve(cwd, dbPath), { readOnly: true });
    let source;
    try {
      source = await readSqlCenterRecords(adapter);
    } finally {
      await adapter.close();
    }
    let records = source.records;
    let ended = [];
    try {
      const staleResult = endStaleCalls(records, staleInput, atMs);
      records = staleResult.records;
      ended = staleResult.ended;
    } catch (error) {
      if (error?.code === "STALE_CALL_UNKNOWN" || error?.code === "STALE_CALL_TOO_RECENT") {
        throw new ChangeoverError(error.code, error.message, error.details);
      }
      throw error;
    }
    const blockers = releaseCallBlockers(records);
    if (blockers.length > 0) {
      const candidates = staleCallCandidates(records, atMs);
      const staleHint =
        candidates.length > 0
          ? ` Older than 6 hours (confirm in Telnyx that no such call exists, then name each one with --stale-call ID): ${formatCallBlockers(candidates)}.`
          : " Finish every call first.";
      throw new ChangeoverError(
        "LIVE_CALLS_PRESENT",
        `Cannot prepare an import while ${blockers.length} call(s) are unfinished: ${formatCallBlockers(blockers)}.${staleHint}`,
        { blockers, staleCandidates: candidates },
      );
    }
    const summary = summarizeRecordSet(records);
    const patchSqlParts = buildImportPatchParts({
      id,
      records,
      version: source.version,
      updatedAt: createdAt,
      count: summary.count,
      hash: summary.hash,
    });
    const patch = abs(patchPath ?? `changeover-import-patch-${id}.sql`);
    const request = abs(requestPath ?? `changeover-request-${id}.sql`);
    const status = abs(statusPath ?? `changeover-status-${id}.sql`);
    const cleanup = abs(cleanupPath ?? "center-records-cleanup.sql");
    const patchPaths = splitSqlFilePaths(patch, patchSqlParts.length);
    patchPaths.forEach((file, index) => writeFileSync(file, patchSqlParts[index], "utf8"));
    const patchCommands = patchPaths.map((file) => edgeExecuteCommand(databaseId, file));
    writeFileSync(
      request,
      buildRequestInsertSql({
        id,
        kind: "import",
        createdAt,
        count: summary.count,
        hash: summary.hash,
      }),
      "utf8",
    );
    writeFileSync(status, buildStatusSql(id), "utf8");
    writeFileSync(cleanup, buildCleanupSql(), "utf8");
    Object.assign(files, {
      patch: patchPaths.length === 1 ? patchPaths[0] : patchPaths,
      patchParts: patchPaths,
      request,
      status,
      cleanup,
    });
    Object.assign(commands, {
      patch: patchCommands.length === 1 ? patchCommands[0] : patchCommands,
      patchParts: patchCommands,
      request: edgeExecuteCommand(databaseId, request),
      status: edgeExecuteCommand(databaseId, status),
      cleanup: edgeExecuteCommand(databaseId, cleanup),
    });
    Object.assign(result, {
      count: summary.count,
      hash: summary.hash,
      version: source.version,
      parts: patchPaths.length,
      ...(ended.length > 0 ? { staleCallsEnded: ended } : {}),
    });
    return result;
  }

  if (command === "export" || command === "check" || command === "clear") {
    const request = abs(requestPath ?? `changeover-request-${id}.sql`);
    const status = abs(statusPath ?? `changeover-status-${id}.sql`);
    writeFileSync(
      request,
      buildRequestInsertSql({ id, kind: command, createdAt }),
      "utf8",
    );
    writeFileSync(status, buildStatusSql(id), "utf8");
    Object.assign(files, { request, status });
    Object.assign(commands, {
      request: edgeExecuteCommand(databaseId, request),
      status: edgeExecuteCommand(databaseId, status),
    });
    return result;
  }

  if (command === "cleanup") {
    const cleanup = abs(cleanupPath ?? "center-records-cleanup.sql");
    writeFileSync(cleanup, buildCleanupSql(), "utf8");
    Object.assign(files, { cleanup });
    commands.cleanup = edgeExecuteCommand(databaseId, cleanup);
    return result;
  }

  const status = abs(statusPath ?? `changeover-status-${id}.sql`);
  writeFileSync(status, buildStatusSql(id), "utf8");
  Object.assign(files, { status });
  commands.status = edgeExecuteCommand(databaseId, status);
  return result;
}

function printResult(result) {
  const head = result.requestId
    ? `Changeover ${result.kind} request ${result.requestId} prepared (local only; nothing was sent).`
    : "Changeover cleanup file prepared (local only; nothing was sent).";
  const lines = [head];
  if (result.command === "import") {
    const patchCommands = Array.isArray(result.commands.patch)
      ? result.commands.patch
      : [result.commands.patch];
    if (result.staleCallsEnded?.length > 0) {
      lines.push(
        `Named stale calls imported as ended: ${formatCallBlockers(result.staleCallsEnded)}`,
      );
    }
    lines.push(
      `Local changeover records: ${result.count}, hash ${result.hash}; the request row carries these as expected values.`,
      patchCommands.length > 1
        ? `1. Apply the ${patchCommands.length} record patch files to the database in order (releaser):`
        : "1. Apply the one record patch to the database (releaser):",
      ...patchCommands.map((command) => `   ${command}`),
      "2. Write the request row (releaser):",
      `   ${result.commands.request}`,
      "3. Wait for the Center (due work checks at most every 15 s), then read the result row (releaser):",
      `   ${result.commands.status}`,
      `   Expect state=done, count=${result.count}, hash=${result.hash}, error empty.`,
      "4. Only after the import row is done and verified, remove the staged customer rows (releaser):",
      `   ${result.commands.cleanup}`,
    );
  } else if (result.command === "export" || result.command === "check" || result.command === "clear") {
    lines.push(
      "1. Write the request row (releaser):",
      `   ${result.commands.request}`,
      "2. Wait for the Center (due work checks at most every 15 s), then read the result row (releaser):",
      `   ${result.commands.status}`,
      result.command === "clear"
        ? "   Expect state=done with count (kept records), removed and hash, state=active while parts run, or state=failed with the error text."
        : "   Expect state=done with count and hash, or state=failed with the error text.",
    );
  } else if (result.command === "cleanup") {
    lines.push("1. Remove the staged customer rows from center_records (releaser):", `   ${result.commands.cleanup}`);
  } else {
    lines.push("1. Read the request result row (releaser):", `   ${result.commands.status}`);
  }
  const fileList = Object.values(result.files).flatMap((value) =>
    Array.isArray(value) ? value : [value],
  );
  lines.push(`Files: ${fileList.join(", ")}`);
  console.log(lines.join("\n"));
}

async function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`Changeover request stopped [${error.code ?? "ERROR"}]: ${error.message}`);
    process.exit(1);
    return;
  }
  if (parsed.help || !parsed.command) {
    console.log(usage());
    process.exit(parsed.help ? 0 : 1);
    return;
  }
  try {
    const args = parsed.args;
    const result = await prepareChangeoverRequest({
      command: parsed.command,
      dbPath: args.db ?? null,
      patchPath: args.patch ?? null,
      requestPath: args.request ?? args["request-file"] ?? null,
      statusPath: args.status ?? args["status-file"] ?? null,
      cleanupPath: args.cleanup ?? args["cleanup-file"] ?? null,
      requestId: args.id ?? args["request-id"] ?? null,
      at: args.at ?? new Date().toISOString(),
      databaseId: args["database-id"] ?? null,
      staleCalls: args["stale-call"] ?? [],
    });
    if (parsed.json) console.log(JSON.stringify(result, null, 2));
    else printResult(result);
  } catch (error) {
    console.error(`Changeover request stopped [${error.code ?? "ERROR"}]: ${error.message}`);
    process.exit(1);
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
