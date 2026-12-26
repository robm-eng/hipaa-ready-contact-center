// Shared retry schedule for actor alarm handlers. A failed alarm turn waits
// longer each time (1 s doubling to 5 min) and starts over after a success.
export const ALARM_BACKOFF_FIRST_MS = 1000;
export const ALARM_BACKOFF_MAX_MS = 300000;

export function createAlarmBackoff({
  firstMs = ALARM_BACKOFF_FIRST_MS,
  maxMs = ALARM_BACKOFF_MAX_MS,
} = {}) {
  let failures = 0;
  return {
    next() {
      const waitMs = Math.min(maxMs, firstMs * 2 ** Math.min(failures, 20));
      failures += 1;
      return waitMs;
    },
    reset() {
      failures = 0;
    },
    get failures() {
      return failures;
    },
  };
}

// A failed Center or Sender alarm turn logs one structured warning and re-arms
// with the next backoff wait. Both the hosted actors and the local runtime use
// this exact path so one cannot swallow a failure or drop the retry alone.
export function logAlarmFailure(actor, error, logger = console) {
  const status = Number(error?.status);
  try {
    logger.warn(
      JSON.stringify({
        ts: new Date().toISOString(),
        level: "warn",
        msg: `${actor}_alarm_failed`,
        code: error?.code ?? null,
        status: Number.isFinite(status) ? status : null,
        message: String(error?.message ?? error ?? "failed"),
      }),
    );
  } catch {
    /* logging never blocks an alarm retry */
  }
}

export async function handleAlarmFailure({
  actor,
  error,
  backoff,
  setAlarm,
  now = Date.now,
  logger = console,
} = {}) {
  const waitMs = backoff.next();
  logAlarmFailure(actor, error, logger);
  try {
    await setAlarm(Number(now()) + waitMs);
  } catch {
    /* storage failure leaves the alarm to the next turn */
  }
  return waitMs;
}

const ALARM_BACKOFF_KEY = "__alarm_backoff";

// Durable copy of the same schedule: an actor evicted between alarms must not
// start again at one second and storm.
export async function durableAlarmFailure({
  actor,
  error,
  storage,
  setAlarm,
  now = Date.now,
  logger = console,
} = {}) {
  let failures = 0;
  try {
    const raw = await storage.get(ALARM_BACKOFF_KEY);
    const value = typeof raw === "string" ? JSON.parse(raw) : raw;
    failures = Math.max(0, Number(value?.failures ?? 0) || 0);
  } catch {
    failures = 0;
  }
  const waitMs = Math.min(ALARM_BACKOFF_MAX_MS, ALARM_BACKOFF_FIRST_MS * 2 ** Math.min(failures, 20));
  logAlarmFailure(actor, error, logger);
  try {
    await storage.put(ALARM_BACKOFF_KEY, { failures: failures + 1 });
  } catch {
    /* storage failure leaves the alarm to the next turn */
  }
  try {
    await setAlarm(Number(now()) + waitMs);
  } catch {
    /* storage failure leaves the alarm to the next turn */
  }
  return waitMs;
}

export async function resetDurableAlarmBackoff(storage) {
  try {
    await storage.delete(ALARM_BACKOFF_KEY);
  } catch {
    /* best effort: the next failure starts at the first wait */
  }
}
