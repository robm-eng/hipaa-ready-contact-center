// Durable sender hook state: an evicted actor loses memory, so retry and
// recording-minute backoff live in actor storage beside the alarm.
export async function readActorState(storage, key, defaults = {}) {
  try {
    const raw = await storage.get(key);
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    return value && typeof value === "object" ? { ...defaults, ...value } : { ...defaults };
  } catch {
    return { ...defaults };
  }
}

export function actorStateSaver(storage, key, state) {
  let last = JSON.stringify(state);
  return async () => {
    const next = JSON.stringify(state);
    if (next === last) return;
    await storage.put(key, JSON.parse(next));
    last = next;
  };
}

export function durableHistoryHook({ hook, writer, state, save }) {
  const wrapped = async (now) => {
    if (state.pending && state.retryAt !== null && now < Number(state.retryAt)) {
      return { written: 0, removed: 0, failed: 0 };
    }
    const result = await hook(now);
    const pending = Boolean(writer?.hasPending?.());
    const failed =
      Number(result?.failed ?? 0) > 0 ||
      (pending && Number(result?.written ?? 0) === 0 && Number(result?.removed ?? 0) === 0);
    if (failed) {
      state.failures = Math.min(30, Number(state.failures ?? 0) + 1);
      state.retryAt = now + Math.min(300000, 1000 * 2 ** (state.failures - 1));
    } else {
      state.failures = 0;
      state.retryAt = null;
    }
    state.pending = pending;
    await save();
    return result;
  };
  wrapped.hasWork = () => Boolean(state.pending);
  wrapped.nextAt = () => (state.pending && state.retryAt !== null ? Number(state.retryAt) : null);
  return wrapped;
}

export function durableRecordingHook({
  hook,
  state,
  save,
  minuteMs = 60000,
  maxMs = 60 * 60 * 1000,
}) {
  function due(now) {
    if (state.pending && state.retryAt !== null) return now >= Number(state.retryAt);
    const last = state.lastMinuteAt === null ? null : Number(state.lastMinuteAt);
    return last === null || !Number.isFinite(last) || now - last >= minuteMs;
  }
  const wrapped = async (now) => {
    if (!due(now)) {
      if (typeof hook.syncRows === "function") await hook.syncRows(now);
      return { ok: true, settings: null, tick: null };
    }
    const result = await hook(now);
    state.lastMinuteAt = now;
    if (hook.failed?.()) {
      state.failures = Math.min(30, Number(state.failures ?? 0) + 1);
      state.retryAt = now + Math.min(maxMs, minuteMs * 2 ** (state.failures - 1));
      state.pending = true;
    } else {
      state.failures = 0;
      state.retryAt = null;
      state.pending = Boolean(hook.hasWork?.());
    }
    await save();
    return result;
  };
  wrapped.hasWork = () => Boolean(state.pending);
  wrapped.nextAt = (now) => {
    if (!state.pending) return null;
    if (state.retryAt !== null) return Math.max(now + 1000, Number(state.retryAt));
    const last = Number(state.lastMinuteAt);
    return Math.max(now + 1000, (Number.isFinite(last) ? last : now) + minuteMs);
  };
  wrapped.refreshSettings = (now) => hook.refreshSettings?.(now);
  wrapped.checkPending = async () => {
    state.pending = Boolean(await hook.checkPending?.());
    await save();
    return state.pending;
  };
  return wrapped;
}
