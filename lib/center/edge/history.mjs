// Hosted history store selection. Edge actors receive the SQLDB binding as
// env.DB (SqlDatabase: prepare/bind/batch). Without it a SQLite file in the
// function container would vanish, so finished calls stay in the Center
// instead of being written and marked moved.
import { defaultEnv } from "../../env-default.mjs";
import { prepareQuery } from "../../db.mjs";
import { SqliteHistoryStore } from "../../history/store.mjs";

let warned = false;

export function resetHostedHistoryWarning() {
  warned = false;
}

function sqlDatabaseAdapters(db) {
  const execute = async (statements) => {
    if (!Array.isArray(statements) || statements.length === 0) return [];
    const prepared = statements.map(({ sql: text, params }) => {
      const { query, params: values } = prepareQuery(text, params ?? []);
      return db.prepare(query).bind(...values);
    });
    const results = await db.batch(prepared);
    return results.map((entry) => ({
      results: Array.isArray(entry?.results) ? entry.results : [],
      meta: { changes: Number(entry?.meta?.changes ?? 0) },
    }));
  };
  const query = async (text, params = []) => {
    const { query, params: values } = prepareQuery(text, params ?? []);
    const result = await db.prepare(query).bind(...values).all();
    return Array.isArray(result?.results) ? result.results : [];
  };
  return { execute, query };
}

export function hasSqlDatabaseBinding(env) {
  const db = env?.DB;
  return Boolean(
    db &&
      typeof db.prepare === "function" &&
      typeof db.batch === "function",
  );
}

export function hostedHistoryStore({ env = defaultEnv(), logger = console } = {}) {
  if (hasSqlDatabaseBinding(env)) {
    return new SqliteHistoryStore(sqlDatabaseAdapters(env.DB));
  }
  if (!warned) {
    warned = true;
    try {
      logger?.warn?.("center_history_store_missing", {
        detail:
          "No SQLDB binding attached; finished calls and audit rows stay in the Center",
      });
    } catch {
      // A logger can never block Center or sender startup.
    }
  }
  return null;
}
