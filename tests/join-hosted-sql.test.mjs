import test from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteHistoryStore } from "../lib/history/store.mjs";

const REPO = fileURLToPath(new URL("..", import.meta.url));

function stripSqlComments(text) {
  return String(text)
    .replace(/--[^\n]*/g, " ")
    .replace(/\/\*[\s\S]*?\*\//g, " ");
}

const DIALECT_NOW = /(?<![.\w$])now\s*\(\s*\)/i;
const SQL_SHAPE = /(^|[\s(])(?:select|insert|update|delete|create|alter|drop|replace|pragma|with)\b[\s\S]*\b(?:from|into|set|table|values|where|join|as)\b/i;

// Finds SQL strings that call the dialect-only now() function.
export function scanSqlNow(source, { sqlFile = false, where = "source" } = {}) {
  const text = String(source);
  const hits = [];
  const check = (body, kind, index) => {
    const clean = stripSqlComments(body);
    if (!DIALECT_NOW.test(clean)) return;
    if (!sqlFile && !SQL_SHAPE.test(clean)) return;
    const line = text.slice(0, Math.max(0, index)).split("\n").length;
    hits.push({ where, kind, line });
  };
  if (sqlFile) {
    check(text, "sql", 0);
    return hits;
  }
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    if (ch === "/" && next === "/") {
      i = text.indexOf("\n", i + 2);
      if (i < 0) break;
      continue;
    }
    if (ch === "/" && next === "*") {
      const close = text.indexOf("*/", i + 2);
      i = close < 0 ? text.length : close + 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      const start = i;
      const quote = ch;
      let body = "";
      i += 1;
      while (i < text.length) {
        const c = text[i];
        if (c === "\\") {
          body += text.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        body += c;
        i += 1;
      }
      const kind = quote === "`" ? "template" : quote === '"' ? "double" : "single";
      const cleanedBody = quote === "`" ? body.replace(/\$\{[^{}]*\}/g, " ") : body;
      if (SQL_SHAPE.test(cleanedBody)) check(cleanedBody, kind, start);
      continue;
    }
    i += 1;
  }
  return hits;
}

function runtimeFiles() {
  const roots = ["lib", "app", "migrations", "scripts"];
  const files = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir)) {
      if (entry === "node_modules" || entry === "build" || entry === ".next") continue;
      const full = path.join(dir, entry);
      const info = statSync(full);
      if (info.isDirectory()) walk(full);
      else if (/\.(mjs|js|jsx|ts|tsx|sql)$/.test(entry)) files.push(full);
    }
  };
  for (const root of roots) walk(path.join(REPO, root));
  return files;
}

test("2b scanner catches dialect now() in SQL strings and not in ordinary JS or literal 'now'", () => {
  assert.equal(scanSqlNow('const q = "insert into t (at) values (now())";').length, 1);
  assert.equal(scanSqlNow("const q = `update call_history set written_at = NOW( ) where id = ?`;").length, 1);
  assert.equal(scanSqlNow("create table t (at text default (now()))", { sqlFile: true }).length, 1);
  assert.equal(
    scanSqlNow("const q = `select strftime('%Y-%m-%dT%H:%M:%fZ','now') as at from t`;").length,
    0,
  );
  assert.equal(scanSqlNow("const at = Date.now(); const p = performance.now();").length, 0);
});

test("2b guard: no SQL sent to the hosted database uses now()", () => {
  const hits = [];
  for (const file of runtimeFiles()) {
    const relative = path.relative(REPO, file);
    if (relative.startsWith("lib/softphone-client/")) continue;
    const source = readFileSync(file, "utf8");
    hits.push(...scanSqlNow(source, { sqlFile: file.endsWith(".sql"), where: relative }));
  }
  assert.deepEqual(hits, [], `SQL now() found: ${JSON.stringify(hits)}`);
});

test("2b history store passes written_at as bound timestamp parameters into call_history and legs", async () => {
  const statements = [];
  const store = new SqliteHistoryStore({
    async execute(batch) {
      statements.push(...batch);
      return [];
    },
  });
  const finishedAt = 1_700_000_000_000;
  await store.write([
    {
      id: "call_sql_bound",
      finishedAt,
      call: {
        id: "call_sql_bound",
        state: "ended",
        direction: "inbound",
        created_at: new Date(finishedAt - 5000).toISOString(),
        ended_at: new Date(finishedAt).toISOString(),
        disposition: "Resolved",
      },
      legs: [
        {
          id: "leg_sql_bound",
          work_item_id: "call_sql_bound",
          leg_role: "customer",
          state: "ended",
        },
      ],
    },
  ]);
  assert.ok(statements.length >= 3);
  for (const statement of statements) {
    assert.doesNotMatch(statement.sql, DIALECT_NOW, `no now() in ${statement.sql}`);
  }
  const callInsert = statements.find((statement) => statement.sql.includes("insert into call_history"));
  const legInsert = statements.find((statement) => statement.sql.includes("insert into call_history_legs"));
  assert.ok(callInsert && legInsert);
  const callColumns = callInsert.sql.split("values")[0];
  assert.match(callColumns, /written_at/);
  assert.equal(callInsert.params.length, (callInsert.sql.match(/\?/g) ?? []).length);
  assert.equal(legInsert.params.length, 4);
  const callWritten = callInsert.params.at(-1);
  const legWritten = legInsert.params.at(-1);
  assert.match(callWritten, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(callWritten, legWritten);
});
