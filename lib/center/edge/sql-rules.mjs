// Stateful Actors SQL platform rules.
// Sources: docs Stateful Actors SQL "Transactions"/"Limits"/"The Surface",
// Actor Storage (`ctx.storage.sql`, `transactionSync`), and the SQL database
// client guard in `@telnyx/edge-runtime/dist/sql-database.js` (`exec` takes no
// bound params).
//
// Our stand-ins use node:sqlite under these rules: 2 MiB bound-value cap,
// 32,766 bound parameters per statement, foreign keys ON, >MAX_SAFE_INTEGER
// reads throw RangeError (node:sqlite does this natively), raw transaction
// control statements are rejected, and `transactionSync` is synchronous only.
import { Buffer } from "node:buffer";

export const SQL_MAX_PARAM_BYTES = 2 * 1024 * 1024;
export const SQL_MAX_PARAMS = 32766;

const TRANSACTION_CONTROL = new Set([
  "BEGIN",
  "COMMIT",
  "ROLLBACK",
  "SAVEPOINT",
  "RELEASE",
  "END",
]);

export class SqlParameterTooLargeError extends Error {
  constructor(size, limit = SQL_MAX_PARAM_BYTES) {
    super(
      `SQL parameter too large: bound value is ${size} bytes, over the ${limit}-byte (2 MiB) limit`,
    );
    this.name = "SqlParameterTooLargeError";
    this.size = size;
    this.limit = limit;
  }
}

export class SqlTransactionControlError extends Error {
  constructor(keyword) {
    super(
      `Raw transaction-control statement ${keyword} is not allowed; use ctx.storage.transactionSync()`,
    );
    this.name = "SqlTransactionControlError";
    this.keyword = keyword;
  }
}

export class SqlAsyncTransactionError extends Error {
  constructor() {
    super("transactionSync callback must be synchronous; async callbacks commit nothing");
    this.name = "SqlAsyncTransactionError";
  }
}

// Bytes a bound value contributes against the 2 MiB per-bound-value limit.
export function sqlBindValueBytes(value) {
  if (value === null || value === undefined) return 0;
  if (typeof value === "string") return Buffer.byteLength(value, "utf8");
  if (value instanceof ArrayBuffer) return value.byteLength;
  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
    return 8;
  }
  if (value instanceof Date) return Buffer.byteLength(value.toISOString(), "utf8");
  try {
    return Buffer.byteLength(JSON.stringify(value) ?? "", "utf8");
  } catch {
    return Buffer.byteLength(String(value), "utf8");
  }
}

export function assertSqlBindings(params = []) {
  const list = params ?? [];
  if (list.length > SQL_MAX_PARAMS) {
    throw new Error(
      `too many SQL variables (${list.length} bound, maximum ${SQL_MAX_PARAMS})`,
    );
  }
  for (const value of list) {
    const size = sqlBindValueBytes(value);
    if (size > SQL_MAX_PARAM_BYTES) throw new SqlParameterTooLargeError(size);
  }
}

function stripLeadingTrivia(raw) {
  let text = String(raw ?? "");
  for (;;) {
    text = text.replace(/^\s+/, "");
    if (text.startsWith("--")) {
      const nl = text.indexOf("\n");
      text = nl === -1 ? "" : text.slice(nl + 1);
      continue;
    }
    if (text.startsWith("/*")) {
      const end = text.indexOf("*/");
      text = end === -1 ? "" : text.slice(end + 2);
      continue;
    }
    return text;
  }
}

function firstKeyword(text) {
  const match = /^([A-Za-z]+)/.exec(text);
  return match ? match[1].toUpperCase() : "";
}

// Best-effort SQL statement splitter (quotes and comments respected). Returns
// each raw statement slice plus its leading keyword.
export function splitSqlStatements(sql) {
  const text = String(sql ?? "");
  const out = [];
  let start = 0;
  let i = 0;
  const push = (end) => {
    const raw = text.slice(start, end);
    const body = stripLeadingTrivia(raw);
    if (!body) return;
    const keyword = firstKeyword(body);
    if (!keyword) return;
    out.push({ text: raw.trim(), keyword });
  };
  while (i < text.length) {
    const ch = text[i];
    if (ch === "'" || ch === '"' || ch === "`") {
      const quote = ch;
      i += 1;
      while (i < text.length) {
        if (text[i] === quote) {
          if (text[i + 1] === quote) {
            i += 2;
            continue;
          }
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }
    if (ch === "[") {
      i += 1;
      while (i < text.length && text[i] !== "]") i += 1;
      i += 1;
      continue;
    }
    if (ch === "-" && text[i + 1] === "-") {
      while (i < text.length && text[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    if (ch === ";") {
      push(i);
      start = i + 1;
    }
    i += 1;
  }
  push(text.length);
  return out;
}

// Raw BEGIN/COMMIT/ROLLBACK/SAVEPOINT/RELEASE/END are refused anywhere in the
// SQL text, before any statement in the script runs.
export function assertNoSqlTransactionControl(sql) {
  for (const statement of splitSqlStatements(sql)) {
    if (TRANSACTION_CONTROL.has(statement.keyword)) {
      throw new SqlTransactionControlError(statement.keyword);
    }
  }
}

// `env.<DB>.exec(query)` and `db.exec(query)` take no bound parameters; the
// SDK rejects a second argument rather than silently dropping it.
export function assertExecNoExtraArgs(argCount, label = "env.<DB>") {
  if (argCount > 1) {
    throw new Error(
      `${label}.exec() takes no bound params — use prepare().bind() for parameterized statements.`,
    );
  }
}

export function enableSqlForeignKeys(db) {
  db.exec("PRAGMA foreign_keys = ON");
}

export function beginSqlSavepoint(db, name) {
  db.exec(`SAVEPOINT ${name}`);
}

export function releaseSqlSavepoint(db, name) {
  db.exec(`RELEASE SAVEPOINT ${name}`);
}

export function rollbackSqlSavepoint(db, name) {
  try {
    db.exec(`ROLLBACK TO SAVEPOINT ${name}`);
  } finally {
    try {
      db.exec(`RELEASE SAVEPOINT ${name}`);
    } catch {
      // The rollback itself already restored the state.
    }
  }
}

function normalizeSqlBindValue(value) {
  if (value === undefined) return null;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value instanceof Date) return value.toISOString();
  return value;
}

function normalizeSqlRow(row) {
  const out = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Uint8Array) {
      out[key] = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
    } else {
      out[key] = value;
    }
  }
  return out;
}

// Single-pass cursor: toArray() drains what is left; a second call returns [].
export function createSqlCursor(rows = []) {
  let index = 0;
  return {
    toArray() {
      const rest = rows.slice(index);
      index = rows.length;
      return rest;
    },
    [Symbol.iterator]() {
      return {
        next() {
          if (index >= rows.length) return { value: undefined, done: true };
          const value = rows[index];
          index += 1;
          return { value, done: false };
        },
        [Symbol.iterator]() {
          return this;
        },
      };
    },
  };
}

// Actor `ctx.storage.sql`: synchronous exec with positional bindings. Multiple
// statements run in order; bindings apply to the last statement and the
// cursor is over its rows. Later statement errors leave earlier statements
// applied unless wrapped in transactionSync.
export function createActorSqlStorage(db) {
  return {
    exec(query, ...bindings) {
      const text = String(query ?? "");
      assertNoSqlTransactionControl(text);
      const statements = splitSqlStatements(text);
      if (statements.length === 0) return createSqlCursor([]);
      assertSqlBindings(bindings);
      const params = bindings.map(normalizeSqlBindValue);
      for (let i = 0; i < statements.length - 1; i += 1) {
        db.exec(statements[i].text);
      }
      const last = statements[statements.length - 1].text;
      const prepared = db.prepare(last);
      if (prepared.columns().length > 0) {
        return createSqlCursor(prepared.all(...params).map(normalizeSqlRow));
      }
      prepared.run(...params);
      return createSqlCursor([]);
    },
  };
}

// Actor `ctx.storage.transactionSync(fn)`: runs fn synchronously, commits on
// return (passing the return value through), rolls back on throw. An async
// callback (thenable result) rolls back everything and throws
// SqlAsyncTransactionError. A thrown transactionSync does NOT poison the
// enclosing turn (unlike async `storage.transaction`).
export function createSqlTransactionSync(db) {
  let seq = 0;
  return function transactionSync(fn) {
    if (typeof fn !== "function") {
      throw new TypeError("transactionSync expects a function");
    }
    const name = `cc_txn_${(seq += 1)}`;
    beginSqlSavepoint(db, name);
    let result;
    try {
      result = fn();
    } catch (error) {
      rollbackSqlSavepoint(db, name);
      throw error;
    }
    if (
      result !== null &&
      (typeof result === "object" || typeof result === "function") &&
      typeof result.then === "function"
    ) {
      rollbackSqlSavepoint(db, name);
      try {
        Promise.resolve(result).catch(() => {});
      } catch {
        // Swallow a thenable whose catch throws; the transaction already rolled back.
      }
      throw new SqlAsyncTransactionError();
    }
    releaseSqlSavepoint(db, name);
    return result;
  };
}

// Convenience for stand-ins that need both pieces over one database.
export function createActorSql(db) {
  enableSqlForeignKeys(db);
  return {
    sql: createActorSqlStorage(db),
    transactionSync: createSqlTransactionSync(db),
  };
}
