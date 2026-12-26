// Missed-hangup watchdog for live calls. Telnyx call.hangup webhooks can be
// lost; every live leg with a call_control_id is checked with Retrieve Call
// Status (GET /v2/calls/{call_control_id}) on a stored timer.
// https://developers.telnyx.com/api-reference/call-information/retrieve-a-call-status
// One rule for the two leg watchers: this module looks after legs of live
// calls, hangup-recheck owns legs we tried to hang up (possibly open). Both
// ask through checkLegWatch, which classifies with lib/telnyx-errors.mjs and
// never asks Telnyx about the same leg twice inside one minute.
import {
  callStateOf,
  classifyCallStatus,
  classifyWatchError,
} from "./telnyx-errors.mjs";

export { classifyCallStatus, classifyWatchError } from "./telnyx-errors.mjs";

const TERMINAL_STATES = new Set(["ended", "transferred"]);
export const LEG_ASK_MIN_INTERVAL_MS = 60000;

// A real Telnyx client is created per tick/send, but its leg questions share
// one process cache keyed by call_control_id. Test/fake clients keep their own
// cache so separate fake scenarios never leak into each other.
const sharedAskCache = new Map();
let clientAskCaches = new WeakMap();

function askCacheFor(client) {
  if (client && client.sharedLegAskCache === true) return sharedAskCache;
  if (!client || (typeof client !== "object" && typeof client !== "function")) {
    return sharedAskCache;
  }
  let cache = clientAskCaches.get(client);
  if (!cache) {
    cache = new Map();
    clientAskCaches.set(client, cache);
  }
  return cache;
}

function pruneAskCache(cache, nowMs) {
  for (const [key, entry] of cache) {
    const at = Number(entry?.at);
    if (!Number.isFinite(at) || nowMs - at >= LEG_ASK_MIN_INTERVAL_MS) {
      cache.delete(key);
    }
  }
}

export function resetLegAskCache() {
  sharedAskCache.clear();
  clientAskCaches = new WeakMap();
}

export function legAskCacheSize() {
  return sharedAskCache.size;
}

export const WATCH_INTERVAL_MS = 120000;
export const WATCH_RETRY_BASE_MS = 5000;
export const WATCH_RETRY_MAX_MS = 60000;
export const WATCH_DEFER_MS = 5000;
export const WATCH_MAX_PER_TICK = 8;
export const WATCH_CONCURRENCY = 4;
export const WATCH_TIMEOUT_MS = 2000;

function parseTime(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export function watchEnabled(records) {
  const settings = records?.settings ?? {};
  return settings.mode === "live" && Boolean(String(settings.connectionId ?? "").trim());
}

// Live legs with a Telnyx control id on calls that are still open. No mode
// gate here so startup reconciliation can reuse the same list. Possibly-open
// legs belong to hangup recheck and are never watched as live legs.
export function liveWatchLegs(records) {
  const out = [];
  for (const [key, leg] of Object.entries(records ?? {})) {
    if (!key.startsWith("leg:") || !leg || typeof leg !== "object") continue;
    const callControlId = String(leg.call_control_id ?? "").trim();
    if (!callControlId || leg.state === "ended" || leg.possibly_open === true) continue;
    const callId = leg.work_item_id ?? null;
    if (!callId) continue;
    const call = records[`call:${callId}`];
    if (!call || typeof call !== "object") continue;
    if (call.hangup_possibly_open === true) continue;
    if (TERMINAL_STATES.has(call.state) && !(call.state === "transferred" && call.transfer)) {
      continue;
    }
    out.push({
      legId: String(leg.id ?? key.slice("leg:".length)),
      callId,
      callControlId,
    });
  }
  out.sort((a, b) => a.legId.localeCompare(b.legId));
  return out;
}

function defaultWatchDueAt(records, leg, nowMs) {
  const rawLeg = records?.[`leg:${leg.legId}`] ?? {};
  const call = records?.[`call:${leg.callId}`] ?? {};
  const times = [
    rawLeg.updated_at,
    rawLeg.created_at,
    call.connected_at,
    call.updated_at,
    call.created_at,
  ]
    .map(parseTime)
    .filter((value) => value !== null);
  if (times.length === 0) return nowMs;
  return Math.max(...times) + WATCH_INTERVAL_MS;
}

export function watchTargets(records, now = Date.now()) {
  if (!watchEnabled(records)) return [];
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const out = [];
  for (const leg of liveWatchLegs(records)) {
    const stored = records[`watch:${leg.legId}`];
    let at = null;
    if (stored && stored.callControlId === leg.callControlId) {
      const storedAt = Number(stored.nextCheckAt);
      if (Number.isFinite(storedAt)) at = storedAt;
    }
    if (at === null) at = defaultWatchDueAt(records, leg, nowMs);
    out.push({ ...leg, at });
  }
  out.sort((a, b) => a.at - b.at || a.legId.localeCompare(b.legId));
  return out;
}

export function watchRetryDelayMs(attempt) {
  const step = Math.max(1, Math.floor(Number(attempt) || 1)) - 1;
  return Math.min(WATCH_RETRY_MAX_MS, WATCH_RETRY_BASE_MS * 2 ** step);
}

function safeWatchErrorReason(error) {
  if (error?.code) return String(error.code).slice(0, 80);
  if (error?.status) return `status_${Number(error.status)}`;
  return "watch_error";
}

function withTimeout(promise, timeoutMs) {
  const ms = Number(timeoutMs);
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve(promise);
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error("Telnyx call status check timed out");
      error.status = 504;
      error.code = "TELNYX_TIMEOUT";
      reject(error);
    }, ms);
    if (typeof timer.unref === "function") timer.unref();
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function checkLegWatch(
  client,
  target,
  { timeoutMs = WATCH_TIMEOUT_MS, now = Date.now() } = {},
) {
  const base = {
    legId: target?.legId ?? null,
    callId: target?.callId ?? null,
    callControlId: String(target?.callControlId ?? "").trim(),
  };
  if (!base.callControlId) {
    return { ...base, outcome: "unknown", reason: "missing_call_control_id", callState: null };
  }
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const signature = target?.signature ?? null;
  const cache = askCacheFor(client);
  const cached = cache.get(base.callControlId);
  if (
    cached &&
    nowMs - cached.at < LEG_ASK_MIN_INTERVAL_MS &&
    (signature === null || cached.signature === signature)
  ) {
    return {
      ...base,
      outcome: cached.outcome,
      ...(cached.reason ? { reason: cached.reason } : {}),
      callState: cached.callState ?? null,
      cached: true,
    };
  }
  if (cached) cache.delete(base.callControlId);
  const send = (outcome, extra = {}) => {
    const callState = extra.callState ?? null;
    // A failed question must not hide a later real answer; only settled
    // outcomes (alive/ended) are remembered for the minute.
    if (outcome === "alive" || outcome === "ended") {
      pruneAskCache(cache, nowMs);
      cache.set(base.callControlId, {
        at: nowMs,
        outcome,
        reason: extra.reason ?? null,
        callState,
        signature,
      });
    }
    return { ...base, outcome, ...extra, callState };
  };
  const path = `/calls/${encodeURIComponent(base.callControlId)}`;
  try {
    let pending;
    if (typeof client?.request === "function") {
      pending = client.request("GET", path, undefined, { timeoutMs });
    } else if (typeof client?.getCall === "function") {
      pending = client.getCall(base.callControlId);
    } else {
      throw Object.assign(new Error("watch client unavailable"), {
        status: 503,
        code: "WATCH_NO_CLIENT",
      });
    }
    const response = await withTimeout(pending, timeoutMs);
    const outcome = classifyCallStatus(response);
    const callState = callStateOf(response);
    if (outcome === "alive" || outcome === "ended") return send(outcome, { callState });
    return send("unknown", { callState, reason: "unrecognized_call_status" });
  } catch (error) {
    if (classifyWatchError(error) === "ended") {
      return send("ended", { reason: "ended_at_telnyx" });
    }
    return send("error", { reason: safeWatchErrorReason(error) });
  }
}

export async function runWatchChecks(
  client,
  targets = [],
  { timeoutMs = WATCH_TIMEOUT_MS, concurrency = WATCH_CONCURRENCY, now = Date.now() } = {},
) {
  const list = Array.isArray(targets) ? targets : [];
  if (list.length === 0) return [];
  const results = new Array(list.length);
  let nextIndex = 0;
  const workers = Math.max(
    1,
    Math.min(Math.floor(Number(concurrency) || 1), list.length),
  );
  async function worker() {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= list.length) return;
      results[index] = await checkLegWatch(client, list[index], { timeoutMs, now });
    }
  }
  await Promise.all(Array.from({ length: workers }, () => worker()));
  return results;
}

function watchRecordKey(legId) {
  return `watch:${legId}`;
}

function putWatchRecord(state, keys, legId, record) {
  const key = watchRecordKey(legId);
  state[key] = record;
  if (!keys.includes(key)) keys.push(key);
}

function removeWatchRecord(state, keys, legId) {
  const key = watchRecordKey(legId);
  if (Object.prototype.hasOwnProperty.call(state, key)) {
    delete state[key];
    if (!keys.includes(key)) keys.push(key);
  }
}

// Applies check results and deferred targets to the stored watch records. A
// confirmed-ended leg has no watch record left; live/error/unknown results set
// the next stored check time so a deadline never stays due unchanged.
export function recordWatchResults(state, { now = Date.now(), results = [], deferred = [] } = {}) {
  const keys = [];
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  for (const result of Array.isArray(results) ? results : []) {
    const legId = result?.legId ?? null;
    if (!legId) continue;
    const callId = result.callId ?? null;
    const callControlId = result.callControlId ?? null;
    const key = watchRecordKey(legId);
    const existing = state[key] ?? null;
    const baseAttempts =
      existing && existing.callControlId === callControlId ? Number(existing.attempts) || 0 : 0;
    const outcome = result.outcome;
    if (outcome === "alive") {
      putWatchRecord(state, keys, legId, {
        legId,
        callId,
        callControlId,
        nextCheckAt: at + WATCH_INTERVAL_MS,
        attempts: 0,
        lastCheckedAt: at,
        lastOutcome: "alive",
      });
    } else if (outcome === "error" || outcome === "unknown") {
      const attempts = baseAttempts + 1;
      putWatchRecord(state, keys, legId, {
        legId,
        callId,
        callControlId,
        nextCheckAt: at + watchRetryDelayMs(attempts),
        attempts,
        lastCheckedAt: at,
        lastOutcome: outcome,
      });
    } else if (outcome === "ended") {
      removeWatchRecord(state, keys, legId);
    }
  }
  for (const target of Array.isArray(deferred) ? deferred : []) {
    const legId = target?.legId ?? null;
    if (!legId) continue;
    const callId = target.callId ?? null;
    const callControlId = target.callControlId ?? null;
    const key = watchRecordKey(legId);
    const existing = state[key] ?? null;
    const matching = existing && existing.callControlId === callControlId;
    putWatchRecord(state, keys, legId, {
      legId,
      callId,
      callControlId,
      nextCheckAt: at + WATCH_DEFER_MS,
      attempts: matching ? Number(existing.attempts) || 0 : 0,
      lastCheckedAt: matching ? existing.lastCheckedAt ?? null : null,
      lastOutcome: "deferred",
    });
  }
  return keys;
}

// Drops watch records whose leg is gone, ended, or now has another control id.
export function syncWatchRecords(state, now = Date.now()) {
  const keys = [];
  const live = new Map();
  if (watchEnabled(state)) {
    for (const leg of liveWatchLegs(state)) live.set(leg.legId, leg);
  }
  for (const key of Object.keys(state ?? {})) {
    if (!key.startsWith("watch:")) continue;
    const legId = key.slice("watch:".length);
    const record = state[key];
    const target = live.get(legId);
    if (!target || record?.callControlId !== target.callControlId) {
      delete state[key];
      keys.push(key);
    }
  }
  return keys;
}
