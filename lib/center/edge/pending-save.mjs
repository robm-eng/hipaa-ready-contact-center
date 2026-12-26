// The Sender's durable copy of an unsaved browser Answer press. The front
// fires savePress at once; if Center lost the press (restart) or storage
// failed, the Sender keeps the whole press and retries Center.savePress with
// backoff until the press is saved or re-decided with a correction notice.
// Only a real storage-unavailable answer keeps the press retrying; any other
// failure (bad payload, code error, 4xx, reply without ok) gets two tries and
// then drops with a notice. A kept press is dropped after 60 s either way.
export const PENDING_PRESS_KEY = "__sender_save_press";
export const PENDING_PRESS_MAX_AGE_MS = 60_000;
const MAX_BACKOFF_MS = 30_000;
const FIRST_BACKOFF_MS = 1_000;
const MAX_POISON_TRIES = 2;

export async function queuePendingPress(storage, payload, now) {
  if (!storage || typeof storage.put !== "function" || !payload) return null;
  const id = String(payload?.pressId ?? payload?.id ?? "");
  const existing = await storage.get(PENDING_PRESS_KEY);
  if (
    existing?.payload &&
    id &&
    String(existing.payload?.pressId ?? existing.payload?.id ?? "") === id
  ) {
    return existing;
  }
  const at = Number(now) || 0;
  const record = {
    payload,
    failures: 0,
    poisonFailures: 0,
    createdAt: at,
    retryAt: at,
  };
  await storage.put(PENDING_PRESS_KEY, record);
  return record;
}

function createdTime(record, at) {
  const created = Number(record?.createdAt);
  if (Number.isFinite(created)) return created;
  const retryAt = Number(record?.retryAt);
  if (Number.isFinite(retryAt)) return Math.max(0, retryAt - FIRST_BACKOFF_MS);
  return at;
}

function isStorageUnavailable(result, error) {
  if (result?.retry === true) return true;
  const source = result && typeof result === "object" ? result : error;
  if (!source || typeof source !== "object") return false;
  if (source.code === "CENTER_STORE_UNAVAILABLE") return true;
  return source.retry === true;
}

function dropItem(record, reason) {
  const payload = record?.payload ?? {};
  const event = payload?.event && typeof payload.event === "object" ? payload.event : {};
  const agentId =
    event.agentId ?? payload.agentId ?? event.input?.agentId ?? null;
  const callId =
    event.callId ?? payload.callId ?? event.input?.callId ?? null;
  const pressId = String(
    payload?.pressId ?? payload?.id ?? event.id ?? "",
  );
  return { pressId, agentId, callId, reason };
}

async function dropPending(storage, record, reason, { notify, log } = {}) {
  await storage.delete(PENDING_PRESS_KEY);
  const item = dropItem(record, reason);
  if (typeof notify === "function") {
    try {
      await notify(item);
    } catch {
      /* the notice is best effort; the page also corrects from saved state */
    }
  }
  if (typeof log === "function") {
    try {
      log(`pending_press_dropped reason=${reason}`);
    } catch {
      /* logging never blocks the Sender */
    }
  }
  return {
    pending: false,
    at: null,
    dropped: true,
    reason,
  };
}

export async function flushPendingPress({ storage, savePress, notify, log, now }) {
  if (!storage || typeof storage.get !== "function" || typeof savePress !== "function") {
    return { pending: false, at: null };
  }
  const record = await storage.get(PENDING_PRESS_KEY);
  if (!record || !record.payload) return { pending: false, at: null };
  const at = Number(now) || 0;
  const created = createdTime(record, at);
  if (at - created >= PENDING_PRESS_MAX_AGE_MS) {
    return await dropPending(storage, record, "expired", { notify, log });
  }
  if (record.retryAt !== null && record.retryAt !== undefined && at < Number(record.retryAt)) {
    return { pending: true, at: Number(record.retryAt), remaining: true };
  }
  let result = null;
  let thrown = null;
  try {
    result = await savePress(record.payload);
  } catch (error) {
    thrown = error;
    result = null;
  }
  const ok = Boolean(result && typeof result === "object" && result.ok === true);
  if (ok) {
    await storage.delete(PENDING_PRESS_KEY);
    return { pending: false, at: null, result };
  }
  if (isStorageUnavailable(result, thrown)) {
    const failures = Number(record.failures || 0) + 1;
    const delay = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (failures - 1));
    const next = {
      ...record,
      createdAt: created,
      failures,
      retryAt: at + delay,
    };
    await storage.put(PENDING_PRESS_KEY, next);
    return { pending: true, at: next.retryAt, retry: true };
  }
  const poisonFailures = Number(record.poisonFailures || 0) + 1;
  if (poisonFailures >= MAX_POISON_TRIES) {
    return await dropPending(storage, record, "poison", { notify, log });
  }
  const failures = Number(record.failures || 0) + 1;
  const delay = Math.min(MAX_BACKOFF_MS, FIRST_BACKOFF_MS * 2 ** (failures - 1));
  const next = {
    ...record,
    createdAt: created,
    failures,
    poisonFailures,
    retryAt: at + delay,
  };
  await storage.put(PENDING_PRESS_KEY, next);
  return { pending: true, at: next.retryAt, poison: true };
}

export async function pendingPressNextAt(storage, now) {
  if (!storage || typeof storage.get !== "function") return null;
  const record = await storage.get(PENDING_PRESS_KEY);
  if (!record || !record.payload) return null;
  const at = Number(now) || 0;
  const retryAt = Number(record.retryAt);
  if (Number.isFinite(retryAt) && retryAt > at) return retryAt;
  return at;
}
