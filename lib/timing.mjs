// Small numeric-only timing helpers for press answers and Server-Timing.
const PRESS_TIMING = Symbol.for("cc.press.timing");

const SERVER_TIMING_FIELDS = Object.freeze([
  "site-total",
  "session-check",
  "center-trip",
  "center-reused",
  "front-total",
  "center",
  "center-method",
  "storage-count",
  "storage-ms",
  "sql-count",
  "sql-ms",
  "write-count",
  "write-ms",
  "sound-delivery",
  "page-build",
]);

export function nowMs() {
  try {
    if (globalThis.performance && typeof globalThis.performance.now === "function") {
      return globalThis.performance.now();
    }
  } catch {
    /* fall back to Date.now */
  }
  return Date.now();
}

export function msNumber(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(1_000_000_000, Math.round(number * 1000) / 1000);
}

export function msSince(startedAt) {
  return msNumber(nowMs() - Number(startedAt));
}

export function actorTimingFields(timing) {
  const source =
    timing && typeof timing === "object" && !Array.isArray(timing) ? timing : {};
  return {
    method: msNumber(source.method),
    storageCalls: msNumber(source.storageCalls),
    storageMs: msNumber(source.storageMs),
    sqlCalls: msNumber(source.sqlCalls),
    sqlMs: msNumber(source.sqlMs),
    writes: msNumber(source.writes),
    writeMs: msNumber(source.writeMs),
  };
}

export function setPressTiming(result, timing) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const clean = {};
  for (const key of [
    "centerTrip",
    "front",
    "center",
    "method",
    "storageCalls",
    "storageMs",
    "sqlCalls",
    "sqlMs",
    "writes",
    "writeMs",
    "sound",
    "page",
    "reused",
  ]) {
    if (timing && Object.prototype.hasOwnProperty.call(timing, key)) {
      clean[key] = msNumber(timing[key]);
    }
  }
  try {
    result[PRESS_TIMING] = clean;
  } catch {
    /* timing never changes the answer */
  }
  return result;
}

export function pressTiming(result) {
  if (!result || typeof result !== "object") return null;
  const timing = result[PRESS_TIMING];
  return timing && typeof timing === "object" ? timing : null;
}

export function serverTimingHeader(metrics = {}) {
  return SERVER_TIMING_FIELDS.map((name) => `${name};dur=${msNumber(metrics[name])}`).join(", ");
}
