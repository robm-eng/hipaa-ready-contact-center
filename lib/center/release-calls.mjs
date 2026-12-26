// Release-time call checks shared by changeover, import requests and hosted
// transfers. Public messages name a call by id and state only: never caller
// numbers, names, staff ids or other record fields.
import { liveCall } from "../ui-state.mjs";

export const STALE_CALL_AGE_MS = 6 * 60 * 60 * 1000;
export const CALLING_CALLBACK_FAILED_REASON =
  "The old system was still calling this number when the new system started. Check with the caller before trying again.";

const CALL_TIME_FIELDS = [
  "updated_at",
  "ended_at",
  "created_at",
  "connected_at",
  "queue_entered_at",
  "first_offered_at",
  "last_offered_at",
  "acceptance_started_at",
  "ivr_stuck_at",
  "staff_lost_at",
  "staff_connected_at",
  "stream_started_at",
  "stream_attempt_started_at",
  "relay_check_at",
  "offered_at",
  "queued_at",
];

function isObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function callIdOf(key, call) {
  if (call?.id !== undefined && call?.id !== null && String(call.id) !== "") {
    return String(call.id);
  }
  return key.slice("call:".length);
}

function callStateOf(call) {
  return typeof call?.state === "string" && call.state ? call.state : "unknown";
}

function callEntries(records) {
  const entries = [];
  for (const key of Object.keys(records ?? {})) {
    if (!key.startsWith("call:")) continue;
    const call = records[key];
    entries.push({ key, id: callIdOf(key, call), state: callStateOf(call), call });
  }
  entries.sort(
    (a, b) =>
      a.id.localeCompare(b.id) ||
      a.state.localeCompare(b.state) ||
      a.key.localeCompare(b.key),
  );
  return entries;
}

export function releaseCallBlockers(records = {}) {
  return callEntries(records).map(({ id, state }) => ({ id, state }));
}

export function formatCallBlockers(blockers = []) {
  return blockers
    .map((item) => `${item?.id ?? "unknown"} (${item?.state ?? "unknown"})`)
    .join(", ");
}

export function normalizeStaleCallIds(input) {
  const list = Array.isArray(input) ? input : input == null || input === "" ? [] : [input];
  const out = [];
  const seen = new Set();
  for (const value of list) {
    const id = String(value ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function callLatestTime(call) {
  let latest = null;
  for (const field of CALL_TIME_FIELDS) {
    const ms = Date.parse(String(call?.[field] ?? ""));
    if (!Number.isFinite(ms)) continue;
    if (latest === null || ms > latest) latest = ms;
  }
  return latest;
}

export function isStaleCall(call, atMs) {
  const at = Number(atMs);
  if (!Number.isFinite(at)) return false;
  const latest = callLatestTime(call);
  return latest !== null && at - latest > STALE_CALL_AGE_MS;
}

export function staleCallCandidates(records = {}, atMs) {
  return callEntries(records)
    .filter(({ call }) => isStaleCall(call, atMs))
    .map(({ id, state }) => ({ id, state }));
}

export function markDetachedCallingCallback(callback, atIso) {
  return {
    ...callback,
    status: "failed",
    last_error: CALLING_CALLBACK_FAILED_REASON,
    next_try_at: null,
    offered_agent_id: null,
    offer_expires_at: null,
    agent_id: null,
    claimed_at: null,
    call_id: null,
    ended_at: callback.ended_at ?? atIso,
    updated_at: atIso,
  };
}

// A calling callback can point at two calls: source_call_id is the old missed
// call, call_id the running one. It counts as live when either one is live.
export function callingCallbackIsLive(records = {}, callback = null) {
  for (const id of [callback?.source_call_id, callback?.call_id]) {
    const value = String(id ?? "").trim();
    if (!value) continue;
    const call = records?.[`call:${value}`];
    if (call && liveCall(call)) return true;
  }
  return false;
}

function releaseCallError(code, message, details) {
  const error = new Error(message);
  error.code = code;
  if (details !== undefined) error.details = details;
  return error;
}

// Moves only the explicitly named, older-than-6-hours unfinished calls to
// history as ended. Never guesses: an unnamed old row stays blocked, an
// unknown or too-recent id is refused, and callers answer any live callback
// left behind with the same readable failed reason used by importLegacy.
export function endStaleCalls(records = {}, staleInput = [], atMs = Date.now()) {
  const ids = normalizeStaleCallIds(staleInput);
  const source = isObject(records) ? records : {};
  if (ids.length === 0) return { records: source, ended: [] };
  const at = Number(atMs);
  const safeAt = Number.isFinite(at) ? at : Date.now();
  const atIso = new Date(safeAt).toISOString();
  const byId = new Map();
  for (const entry of callEntries(source)) {
    const matches = byId.get(entry.id) ?? [];
    matches.push(entry);
    byId.set(entry.id, matches);
  }
  const ending = [];
  for (const id of ids) {
    const matches = byId.get(id) ?? [];
    if (matches.length === 0) {
      const history = source[`history:${id}`];
      if (
        isObject(history) &&
        isObject(history.call) &&
        ["ended", "transferred"].includes(history.call.state)
      ) {
        continue;
      }
      throw releaseCallError(
        "STALE_CALL_UNKNOWN",
        `Stale call ${id} is not an unfinished call in this import.`,
        { id },
      );
    }
    if (matches.length > 1) {
      throw releaseCallError(
        "STALE_CALL_UNKNOWN",
        `Call ${id} appears more than once; fix the record keys first.`,
        { id },
      );
    }
    const entry = matches[0];
    if (!isStaleCall(entry.call, safeAt)) {
      throw releaseCallError(
        "STALE_CALL_TOO_RECENT",
        `Call ${entry.id} (${entry.state}) is not older than 6 hours; finish it instead of naming it stale.`,
        { id: entry.id, state: entry.state },
      );
    }
    ending.push(entry);
  }
  if (ending.length === 0) return { records: source, ended: [] };

  const out = { ...source };
  const ended = [];
  for (const entry of ending) {
    const call = isObject(entry.call) ? entry.call : {};
    const existingEnded = Date.parse(String(call.ended_at ?? ""));
    const endedAt = Number.isFinite(existingEnded)
      ? new Date(existingEnded).toISOString()
      : atIso;
    const endedCall = {
      ...call,
      id: entry.id,
      state: "ended",
      ended_at: endedAt,
      updated_at: atIso,
      reconciled_at: call.reconciled_at ?? atIso,
      hangup_possibly_open: false,
      hangup_possibly_open_since: null,
      hangup_possibly_open_reason: null,
      hangup_watches: [],
      held: false,
      muted: false,
    };
    if (Array.isArray(call.parts)) {
      endedCall.parts = call.parts.map((part) =>
        isObject(part)
          ? {
              ...part,
              ended_at: part.ended_at ?? endedAt,
              outcome: part.outcome ?? "Imported as ended",
            }
          : part,
      );
    }
    const ownLegs = [];
    for (const [legKey, leg] of Object.entries(out)) {
      if (!legKey.startsWith("leg:")) continue;
      if (leg?.work_item_id !== entry.id) continue;
      const endedLeg = {
        ...leg,
        state: "ended",
        ended_at: leg.ended_at ?? endedAt,
        updated_at: atIso,
        possibly_open: false,
      };
      ownLegs.push(endedLeg);
      delete out[legKey];
    }
    const finishedAt = Date.parse(endedAt);
    out[`history:${entry.id}`] = {
      id: entry.id,
      call: endedCall,
      legs: ownLegs,
      finishedAt: Number.isFinite(finishedAt) ? finishedAt : safeAt,
    };
    delete out[entry.key];
    ended.push({ id: entry.id, state: entry.state });
  }
  for (const [key, callback] of Object.entries(out)) {
    if (!key.startsWith("callback:") || callback?.status !== "calling") continue;
    if (callingCallbackIsLive(out, callback)) continue;
    out[key] = markDetachedCallingCallback(callback, atIso);
  }
  return { records: out, ended };
}
