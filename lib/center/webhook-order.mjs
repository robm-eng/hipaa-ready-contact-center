// Short-lived tombstones for voice webhook events that arrive before the call
// exists locally. A call.hangup for an unknown call_control_id is remembered so
// a later call.initiated/answered/attach for the same control id cannot start a
// live call for an already-ended leg.
// https://developers.telnyx.com/api-reference/callbacks/call-hangup
// https://developers.telnyx.com/api-reference/callbacks/call-initiated
export const HANGUP_TOMBSTONE_TTL_MS = 10 * 60 * 1000;
export const TOMBSTONE_PREFIX = "tombstone:";

export function tombstoneKey(callControlId) {
  const id = String(callControlId ?? "").trim();
  return id ? `${TOMBSTONE_PREFIX}${id}` : null;
}

export function recordHangupTombstone(records, callControlId, now = Date.now()) {
  const id = String(callControlId ?? "").trim();
  if (!id || !records || typeof records !== "object") return null;
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const key = `${TOMBSTONE_PREFIX}${id}`;
  records[key] = {
    callControlId: id,
    endedAt: at,
    expiresAt: at + HANGUP_TOMBSTONE_TTL_MS,
  };
  return key;
}

export function activeHangupTombstone(records, callControlId, now = Date.now()) {
  const key = tombstoneKey(callControlId);
  if (!key || !records || typeof records !== "object") return null;
  const row = records[key];
  if (!row || typeof row !== "object") return null;
  const expiresAt = Number(row.expiresAt);
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  if (!Number.isFinite(expiresAt) || at >= expiresAt) return null;
  return row;
}

export function hasActiveHangupTombstone(records, callControlId, now = Date.now()) {
  return Boolean(activeHangupTombstone(records, callControlId, now));
}

// A late hangup for a call already disposed into history is not an unknown
// control id; it must not bump the state version or add a tombstone.
export function historyHasControlId(records, callControlId) {
  const id = String(callControlId ?? "").trim();
  if (!id || !records || typeof records !== "object") return false;
  for (const [key, value] of Object.entries(records)) {
    if (!key.startsWith("history:") || !value || typeof value !== "object") continue;
    const legs = Array.isArray(value.legs) ? value.legs : [];
    if (legs.some((leg) => String(leg?.call_control_id ?? "") === id)) return true;
  }
  return false;
}

export function pruneExpiredHangupTombstones(records, now = Date.now()) {
  const deleted = [];
  if (!records || typeof records !== "object") return deleted;
  const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  for (const key of Object.keys(records)) {
    if (!key.startsWith(TOMBSTONE_PREFIX)) continue;
    const row = records[key];
    const expiresAt = Number(row?.expiresAt);
    if (!Number.isFinite(expiresAt) || at >= expiresAt) {
      delete records[key];
      deleted.push(key);
    }
  }
  return deleted;
}
