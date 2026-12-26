// Center store over a Telnyx Edge actor's key-value storage: one key per
// Center record plus one version key. The actor runtime serializes turns;
// the version guard still catches a stale caller.
import { nowMs } from "../../timing.mjs";

const VERSION_KEY = "__center_version";
const RECORD_PREFIX = "r:";
const PAGE_LIMIT = 1000;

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

function canonicalJson(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
}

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
    if (typeof json !== "string") throw new TypeError(`record ${key} is not JSON data`);
    entries.push({ key, value: json });
  }
  return entries;
}

export class ActorStore {
  #storage;
  #stats;
  // Last known stored JSON per record key, so a write whose content is
  // unchanged never reaches storage. Seeded by load() and kept in step with
  // successful commits.
  #stored = new Map();

  constructor({ storage } = {}) {
    if (
      !storage ||
      typeof storage.get !== "function" ||
      typeof storage.list !== "function" ||
      typeof storage.transaction !== "function"
    ) {
      throw new TypeError("ActorStore needs an actor storage with get, list and transaction");
    }
    this.#storage = storage;
    this.#stats = { storageCalls: 0, storageMs: 0, writes: 0, writeMs: 0 };
  }

  stats() {
    return { ...this.#stats };
  }

  async #counted(task) {
    const startedAt = nowMs();
    this.#stats.storageCalls += 1;
    try {
      return await task();
    } finally {
      this.#stats.storageMs += nowMs() - startedAt;
    }
  }

  async load() {
    const rawVersion = await this.#counted(() => this.#storage.get(VERSION_KEY));
    const version = Number(rawVersion ?? 0);
    const records = {};
    let startAfter = null;
    for (;;) {
      const options = { prefix: RECORD_PREFIX, limit: PAGE_LIMIT };
      if (startAfter !== null) options.startAfter = startAfter;
      const page = await this.#counted(() => this.#storage.list(options));
      for (const [storageKey, raw] of page) {
        const key = String(storageKey).slice(RECORD_PREFIX.length);
        const parsed = typeof raw === "string" ? JSON.parse(raw) : raw;
        records[key] = parsed;
        this.#stored.set(
          key,
          typeof raw === "string" ? raw : JSON.stringify(raw),
        );
      }
      if (page.size < PAGE_LIMIT) break;
      const last = [...page.keys()].at(-1);
      if (!last || last === startAfter) break;
      startAfter = last;
    }
    return { version, records };
  }

  async commit(changed, { expectedVersion } = {}) {
    const expected = checkExpectedVersion(expectedVersion);
    const allEntries = normalizeChanged(changed);
    const entries = [];
    for (const entry of allEntries) {
      if (entry.value === null) {
        if (this.#stored.has(entry.key)) entries.push(entry);
        continue;
      }
      const before = this.#stored.get(entry.key);
      if (before !== undefined) {
        if (before === entry.value) continue;
        try {
          if (canonicalJson(JSON.parse(before)) === canonicalJson(JSON.parse(entry.value))) {
            continue;
          }
        } catch {
          // Fall through and write when the stored copy cannot be compared.
        }
      }
      entries.push(entry);
    }
    // A transaction callback that throws poisons the whole actor turn even
    // when the caller catches it, so the expected version conflict is
    // returned as a value and raised after the transaction closes.
    let outcome;
    const writeStartedAt = nowMs();
    this.#stats.storageCalls += 1;
    try {
      outcome = await this.#storage.transaction(async (txn) => {
        const current = Number((await txn.get(VERSION_KEY)) ?? 0);
        if (current !== expected) return { conflict: true };
        if (entries.length === 0) return { version: expected };
        const results = await Promise.allSettled(
          entries.map((entry) => {
            const storageKey = `${RECORD_PREFIX}${entry.key}`;
            return entry.value === null ? txn.delete(storageKey) : txn.put(storageKey, entry.value);
          }),
        );
        const failed = results.find((result) => result.status === "rejected");
        if (failed) throw failed.reason;
        const nextVersion = expected + 1;
        await txn.put(VERSION_KEY, nextVersion);
        return { version: nextVersion };
      });
    } finally {
      const elapsed = nowMs() - writeStartedAt;
      this.#stats.storageMs += elapsed;
      this.#stats.writeMs += elapsed;
    }
    if (outcome && outcome.conflict) throw conflictError();
    if (entries.length > 0) {
      for (const entry of entries) {
        if (entry.value === null) this.#stored.delete(entry.key);
        else this.#stored.set(entry.key, entry.value);
      }
      this.#stats.writes += entries.length + 1;
    }
    return outcome;
  }
}
