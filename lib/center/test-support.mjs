// Test-only hooks for people/session fixtures. Nothing here holds a copy of
// people or sessions in production: records are read straight from the open
// local app while a test runs, and overrides live only in this process.
import { sql, sqlSync } from "../db.mjs";

const STATE_KEY = Symbol.for("aie.people.testState.v2");
const RESOLVED_KEY = Symbol.for("cc.center.app.resolved");

function state() {
  let current = globalThis[STATE_KEY];
  if (!current) {
    current = { resetPending: false, patches: [], staffStates: new Map() };
    globalThis[STATE_KEY] = current;
  }
  if (!(current.staffStates instanceof Map)) current.staffStates = new Map();
  return current;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function resolvedApp() {
  return globalThis[RESOLVED_KEY] ?? null;
}

export function testAppOpen() {
  return Boolean(resolvedApp()?.center);
}

export function testRecords() {
  try {
    return resolvedApp()?.center?.read() ?? {};
  } catch {
    return {};
  }
}

export function testStaffOverride(staffId) {
  if (!staffId) return null;
  return state().staffStates.get(staffId) ?? null;
}

function recordsWithPrefix(prefix) {
  const all = testRecords();
  return Object.keys(all)
    .filter((key) => key.startsWith(prefix))
    .sort()
    .map((key) => all[key]);
}

async function clearTables() {
  for (const statement of [
    "delete from center_records",
    "delete from audit_log",
    "insert or ignore into center_version (id, version) values ('main', 0)",
    "update center_version set version = 0 where id = 'main'",
  ]) {
    try {
      await sql(statement);
    } catch {
      // A fresh in-memory database may not have the table yet.
    }
  }
}

async function flushPatches({ openApp, closeApp }) {
  const patches = state().patches.splice(0);
  if (patches.length === 0) return;
  const app = await openApp();
  try {
    for (let attempt = 0; attempt < 20; attempt += 1) {
      const current = await app.store.load();
      const changed = {};
      for (const patch of patches) {
        const key = `session:${patch.sessionId}`;
        const session = changed[key] ?? current.records[key];
        if (!session) continue;
        const already = Object.entries(patch.fields).every(
          ([field, value]) => session[field] === value,
        );
        if (already) continue;
        changed[key] = { ...session, ...patch.fields };
      }
      if (Object.keys(changed).length === 0) break;
      try {
        await app.store.commit(changed, { expectedVersion: current.version });
        break;
      } catch (error) {
        if (error?.code !== "CENTER_VERSION_CONFLICT" || attempt === 19) throw error;
      }
    }
  } finally {
    await closeApp();
  }
}

// Applies any pending test reset or session patch before a route reads or
// writes. In production both flags stay empty and this is a no-op.
export async function applyTestSupport({ openApp, closeApp }) {
  const current = state();
  if (current.resetPending) {
    current.resetPending = false;
    current.patches = [];
    await closeApp();
    await clearTables();
  }
  if (current.patches.length > 0) await flushPatches({ openApp, closeApp });
}

export function resetPeopleTestState() {
  const current = state();
  current.resetPending = true;
  current.patches = [];
  current.staffStates.clear();
}

export function setStaffStateForTests(staffId, value) {
  const current = state();
  if (!value) current.staffStates.delete(staffId);
  else current.staffStates.set(staffId, { ...value });
}

function storedTime(value) {
  return typeof value === "number" ? new Date(value).toISOString() : value;
}

export function setSessionIdleForTests(sessionId, idleAt) {
  const session = testRecords()[`session:${sessionId}`];
  if (!session) return false;
  state().patches.push({ sessionId, fields: { idle_at: storedTime(idleAt) } });
  return true;
}

export function setSessionExpiresForTests(sessionId, expiresAt) {
  const session = testRecords()[`session:${sessionId}`];
  if (!session) return false;
  state().patches.push({ sessionId, fields: { expires_at: storedTime(expiresAt) } });
  return true;
}

export function stateForTests() {
  return {
    people: recordsWithPrefix("person:").map(cloneJson),
    sessions: recordsWithPrefix("session:").map(cloneJson),
    login_fails: recordsWithPrefix("access:fail:").map(cloneJson),
  };
}

export function listAuditForTests() {
  const rows = [];
  const pending = testRecords();
  const seen = new Set();
  for (const key of Object.keys(pending).sort()) {
    const value = pending[key];
    if (key.startsWith("access:audit:")) {
      rows.push(cloneJson(value));
    } else if (key.startsWith("history:audit:") && value?.audit) {
      rows.push(cloneJson(value.audit));
      seen.add(`${value.audit.action}|${value.audit.at}|${value.audit.resource ?? ""}`);
    }
  }
  let stored = [];
  try {
    stored = sqlSync(
      "select audit_key, user_id, role, action, resource, detail, created_at from audit_log order by id asc",
    );
  } catch {
    stored = [];
  }
  for (const row of stored) {
    const item = {
      userId: row.user_id,
      role: row.role,
      action: row.action,
      resource: row.resource,
      detail: row.detail ?? "",
      at: row.created_at,
    };
    if (seen.has(`${item.action}|${item.at}|${item.resource ?? ""}`)) continue;
    seen.add(`${item.action}|${item.at}|${item.resource ?? ""}`);
    rows.push(item);
  }
  return rows;
}
