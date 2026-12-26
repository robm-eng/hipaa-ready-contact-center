import { batchSql } from "../db.mjs";

export const CENTER_STORE_VERSION_KEY = "main";

function conflictError() {
  return Object.assign(new Error("center_version_conflict"), {
    code: "CENTER_VERSION_CONFLICT",
    status: 409,
  });
}

function checkExpectedVersion(expectedVersion) {
  const value = Number(expectedVersion);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw Object.assign(new Error("invalid_expected_version"), {
      code: "INVALID_EXPECTED_VERSION",
      status: 400,
    });
  }
  return value;
}

// Turns a changed-records object into validated entries. All values are
// serialized before any write, so one bad value rejects the whole commit and
// the caller's objects can never alias stored records.
function normalizeChanged(changed) {
  if (!changed || typeof changed !== "object" || Array.isArray(changed)) {
    throw new TypeError("changed must be an object of record key to value or null");
  }
  const entries = [];
  for (const [key, value] of Object.entries(changed)) {
    if (typeof key !== "string" || !key) throw new TypeError("record keys must be non-empty strings");
    if (value === null) {
      entries.push({ key, value: null });
      continue;
    }
    if (value === undefined) throw new TypeError(`record ${key} is undefined; use null to delete`);
    const json = JSON.stringify(value);
    if (typeof json !== "string") {
      throw new TypeError(`record ${key} is not JSON data`);
    }
    entries.push({ key, value: json });
  }
  return entries;
}

export class MemoryStore {
  #version;
  #records;

  constructor({ records = {}, version = 0 } = {}) {
    this.#version = checkExpectedVersion(version);
    this.#records = {};
    for (const entry of normalizeChanged(records)) {
      if (entry.value !== null) this.#records[entry.key] = JSON.parse(entry.value);
    }
  }

  async load() {
    const records = {};
    for (const [key, value] of Object.entries(this.#records)) {
      records[key] = JSON.parse(JSON.stringify(value));
    }
    return { version: this.#version, records };
  }

  async commit(changed, { expectedVersion } = {}) {
    const expected = checkExpectedVersion(expectedVersion);
    if (expected !== this.#version) throw conflictError();
    const entries = normalizeChanged(changed);
    if (entries.length === 0) return { version: this.#version };
    const next = { ...this.#records };
    for (const entry of entries) {
      if (entry.value === null) delete next[entry.key];
      else next[entry.key] = JSON.parse(entry.value);
    }
    this.#records = next;
    this.#version = expected + 1;
    return { version: this.#version };
  }
}

export class SqliteStore {
  async load() {
    const entries = await batchSql([
      {
        sql: "select version from center_version where id = ?",
        params: [CENTER_STORE_VERSION_KEY],
      },
      {
        sql: "select key, value from center_records order by key",
        params: [],
      },
    ]);
    const version = Number(entries[0]?.results?.[0]?.version ?? 0);
    const records = {};
    for (const row of entries[1]?.results ?? []) {
      records[row.key] = JSON.parse(row.value);
    }
    return { version, records };
  }

  async commit(changed, { expectedVersion } = {}) {
    const expected = checkExpectedVersion(expectedVersion);
    const entries = normalizeChanged(changed);
    if (entries.length === 0) return { version: expected };
    const guard = "(select version from center_version where id = ?) = ?";
    const updatedAt = new Date().toISOString();
    const statements = entries.map((entry) => {
      if (entry.value === null) {
        return {
          sql: `delete from center_records where key = ? and ${guard}`,
          params: [entry.key, CENTER_STORE_VERSION_KEY, expected],
        };
      }
      return {
        sql: `insert into center_records (key, value, updated_at)
           select ?, ?, ?
           where ${guard}
           on conflict (key) do update set
             value = excluded.value,
             updated_at = excluded.updated_at
           where ${guard}`,
        params: [
          entry.key,
          entry.value,
          updatedAt,
          CENTER_STORE_VERSION_KEY,
          expected,
          CENTER_STORE_VERSION_KEY,
          expected,
        ],
      };
    });
    const nextVersion = expected + 1;
    statements.push({
      sql: `update center_version set version = ?, updated_at = ?
            where id = ? and version = ?`,
      params: [nextVersion, updatedAt, CENTER_STORE_VERSION_KEY, expected],
    });
    const results = await batchSql(statements);
    const versionResult = results[results.length - 1];
    if (Number(versionResult?.meta?.changes ?? 0) !== 1) {
      throw conflictError();
    }
    return { version: nextVersion };
  }
}
