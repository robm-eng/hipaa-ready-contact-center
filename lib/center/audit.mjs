// Shared audit row helpers for Center plans. Every plan that records an
// action (people, supervision) appends the history row in the same turn as
// the change it records. No storage, network or clock here: now comes in.
export const FAIL_PREFIX = "access:fail:";
export const LEGACY_AUDIT_PREFIX = "access:audit:";
export const AUDIT_HISTORY_PREFIX = "history:audit:";
export const SEQ_KEY = "access:seq";
export const SEQ_WIDTH = 6;

function isoAt(now) {
  return new Date(now).toISOString();
}

function maxSeqIn(keys, prefixes) {
  let max = 0;
  for (const key of keys) {
    for (const prefix of prefixes) {
      if (!key.startsWith(prefix)) continue;
      const value = Number(key.slice(prefix.length));
      if (Number.isInteger(value) && value > max) max = value;
    }
  }
  return max;
}

// Sequences come from one counter record so every append is O(1). The one
// scan of existing keys happens only when an older store has no counter yet.
export function nextSeq(state, changes, keys, slot) {
  const stored = changes[SEQ_KEY] ?? state[SEQ_KEY];
  let row;
  if (stored && typeof stored === "object") {
    row = { ...stored };
    const known = [...Object.keys(state), ...keys];
    if (!Number.isSafeInteger(row.fail) || row.fail < 0) {
      row.fail = maxSeqIn(known, [FAIL_PREFIX]);
    }
    if (!Number.isSafeInteger(row.audit) || row.audit < 0) {
      row.audit = maxSeqIn(known, [LEGACY_AUDIT_PREFIX, AUDIT_HISTORY_PREFIX]);
    }
  } else {
    const known = [...Object.keys(state), ...keys];
    row = {
      fail: maxSeqIn(known, [FAIL_PREFIX]),
      audit: maxSeqIn(known, [LEGACY_AUDIT_PREFIX, AUDIT_HISTORY_PREFIX]),
    };
  }
  row[slot] += 1;
  changes[SEQ_KEY] = row;
  if (!keys.includes(SEQ_KEY)) keys.push(SEQ_KEY);
  return row[slot];
}

export function seqKey(prefix, seq) {
  return `${prefix}${String(seq).padStart(SEQ_WIDTH, "0")}`;
}

// Audit rows leave the Center's live records as pending history rows. The
// history writer stores them, reads them back, then calls history.written.
export function appendAudit(state, changes, keys, entry, now) {
  const seq = nextSeq(state, changes, keys, "audit");
  const padded = String(seq).padStart(SEQ_WIDTH, "0");
  const id = `audit:${padded}`;
  const key = `${AUDIT_HISTORY_PREFIX}${padded}`;
  changes[key] = {
    id,
    kind: "audit",
    finishedAt: now,
    audit: {
      userId: entry.userId ?? null,
      role: entry.role ?? null,
      action: entry.action,
      resource: entry.resource ?? null,
      detail: entry.detail ?? "",
      at: isoAt(now),
    },
  };
  keys.push(key);
  return key;
}

export function appendAuditEvents(state, changes, keys, events, now) {
  for (const event of events ?? []) {
    appendAudit(state, changes, keys, event, now);
  }
}
