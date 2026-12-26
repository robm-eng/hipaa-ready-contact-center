// Stateful Actors key-value storage rules, shared by the local runtime
// stand-in and the test actor harness.
export const STORAGE_LIST_DEFAULT_LIMIT = 128;
export const STORAGE_LIST_MAX_LIMIT = 1000;
export const RESERVED_STORAGE_KEY_PREFIX = "__telnyx_";

export function assertWritableStorageKey(key) {
  const text = String(key);
  if (text.startsWith(RESERVED_STORAGE_KEY_PREFIX)) {
    const error = new Error("This storage key is reserved for the runtime");
    error.code = "RESERVED_STORAGE_KEY";
    throw error;
  }
  return key;
}

function compareKeys(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function normalizeListLimit(raw) {
  if (raw === undefined || raw === null) return STORAGE_LIST_DEFAULT_LIMIT;
  const limit = Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > STORAGE_LIST_MAX_LIMIT) {
    throw new RangeError(
      `storage.list limit must be an integer between 1 and ${STORAGE_LIST_MAX_LIMIT} (got ${String(raw)})`,
    );
  }
  return limit;
}

// entries: iterable of [key, value] pairs. Returns an array of [key, value]
// pairs in the platform's order: lexicographic, reversed if asked, with
// prefix/start (inclusive)/startAfter (exclusive)/end (exclusive) bounds
// applied before the limit.
export function listStorageEntries(entries, options = {}) {
  const opts = options && typeof options === "object" ? options : {};
  const prefix = opts.prefix === undefined || opts.prefix === null ? "" : String(opts.prefix);
  const start = opts.start;
  const startAfter = opts.startAfter;
  const end = opts.end;
  const reverse = opts.reverse === true;
  const limit = normalizeListLimit(opts.limit);
  const rows = [];
  for (const [key, value] of entries) {
    if (prefix && !key.startsWith(prefix)) continue;
    if (start !== undefined && start !== null && !(key >= String(start))) continue;
    if (startAfter !== undefined && startAfter !== null && !(key > String(startAfter))) {
      continue;
    }
    if (end !== undefined && end !== null && !(key < String(end))) continue;
    rows.push([key, value]);
  }
  rows.sort(([a], [b]) => compareKeys(a, b));
  if (reverse) rows.reverse();
  return rows.slice(0, limit);
}
