// Shared Sender wiring for the hosted actors and the local runtime: one port
// shape and one place that decides when the Sender wakes next.
import {
  CENTER_CALL_TIMEOUT_MS,
  HOOK_CALL_TIMEOUT_MS,
  withStepTimeout,
} from "../step-limit.mjs";
import { throwIfRefusal } from "./refusal.mjs";
import { runTickChecks } from "../tick.mjs";
import { processChangeoverRequests } from "../changeover-requests.mjs";

export { CENTER_CALL_TIMEOUT_MS, HOOK_CALL_TIMEOUT_MS };
export const DEFER_FIRST_WAIT_MS = 30_000;
export const DEFER_MAX_WAIT_MS = 300_000;
const MIN_REARM_MS = 1000;

// The history writer's wake hook: due() checks its retry backoff before asking
// the Center for pending rows, and nextAt() exposes the retry moment to arming.
export function createHistoryDueHook(writer) {
  const hook = (now) => writer.due(now);
  hook.hasWork = () => writer.hasPending();
  hook.nextAt = (now) =>
    typeof writer?.nextAt === "function" ? writer.nextAt(now) : null;
  return hook;
}

// Center background work runs here, in the Sender's own turns: relay/watch
// network checks and changeover SQL never hold a Center turn that presses use.
export function createCenterBackgroundHook({
  center,
  env = null,
  tickOptions = {},
  logger = console,
  readRecords = null,
} = {}) {
  if (
    !center ||
    typeof center.background !== "function" ||
    typeof center.backgroundResult !== "function"
  ) {
    return null;
  }
  async function hook(nowArg) {
    const now = Number(nowArg);
    let work = null;
    try {
      work = await center.background(now);
    } catch {
      return { ran: false };
    }
    if (!work) return { ran: false };
    const at = Number.isFinite(Number(work.now)) ? Number(work.now) : now;
    const payload = { now: at };
    if (work.checks) {
      const id = work.checks.id ?? null;
      try {
        const results = await runTickChecks(work.checks.pending, tickOptions);
        payload.checks = { id, results };
      } catch (error) {
        try {
          logger?.warn?.("center_background_checks_failed", {
            code: error?.code ?? null,
          });
        } catch {
          /* logging never blocks */
        }
        payload.checks = { id, results: null };
      }
    }
    if (work.changeover) {
      try {
        const result = await processChangeoverRequests({
          db: env?.DB ?? null,
          center: {
            submit: center.submit,
            ask: center.ask,
            read: async () => {
              if (typeof readRecords === "function") return await readRecords();
              if (typeof center.read === "function") return center.read();
              return {};
            },
          },
          now: at,
        });
        payload.changeover = result
          ? {
              ran: Boolean(result.ran),
              active: Boolean(result.active),
              nextAt: result.nextAt,
              requestId: result.requestId ?? null,
              kind: result.kind ?? null,
              state: result.state ?? null,
              ...(result.part !== undefined ? { part: result.part } : {}),
              ...(result.parts !== undefined ? { parts: result.parts } : {}),
              ...(result.count !== undefined ? { count: result.count } : {}),
              ...(result.hash !== undefined ? { hash: result.hash } : {}),
            }
          : null;
      } catch {
        payload.changeover = null;
      }
    }
    try {
      await center.backgroundResult(payload, at);
    } catch {
      /* the next alarm looks again */
    }
    return { ran: true };
  }
  hook.hasWork = () => false;
  hook.nextAt = () => null;
  return hook;
}

export function createSenderPort(center, { read = null } = {}) {
  if (!center || typeof center.due !== "function") {
    throw new TypeError("createSenderPort needs a center");
  }
  const port = {
    due: (now) => center.due(now),
    beginSend: (id, now) => center.beginSend(id, now),
    markResult: (id, outcome, now) => center.markResult(id, outcome, now),
    submit: async (event) => throwIfRefusal(await center.submit(event)),
    work: (now) => center.work(now),
    runDue: (now) => center.runDue(now),
    ask: async (name, args) => throwIfRefusal(await center.ask(name, args)),
    read: () =>
      typeof read === "function"
        ? read()
        : typeof center.read === "function"
          ? center.read()
          : {},
  };
  if (typeof center.background === "function") {
    port.background = (now) => center.background(now);
  }
  if (typeof center.backgroundResult === "function") {
    port.backgroundResult = (result, now) => center.backgroundResult(result, now);
  }
  return port;
}

// The single home for "when should the Sender wake next". Only rows the
// sender can act on count as immediate work; deferred rows use their backoff
// moment. A failed housekeeping step uses its failure backoff instead of the
// immediate 1 s retry. History and recording hooks keep their own exact retry
// moments (never closer than 1 s from now).
function hookHasWork(hook, now) {
  if (!hook || typeof hook.hasWork !== "function") return false;
  try {
    return Boolean(hook.hasWork(now));
  } catch {
    return true;
  }
}

function hookNextAt(hook, now) {
  if (!hook || typeof hook.nextAt !== "function") return null;
  try {
    const value = Number(hook.nextAt(now));
    return Number.isFinite(value) ? value : null;
  } catch {
    return null;
  }
}

export function senderNextAlarm({
  now,
  work = null,
  info = {},
  historyHook = null,
  recordingHook = null,
  supervisionHook = null,
} = {}) {
  const at = Number(now);
  if (!Number.isFinite(at)) return null;
  let nextAt = null;
  const add = (candidate) => {
    const value = Number(candidate);
    if (!Number.isFinite(value)) return;
    if (nextAt === null || value < nextAt) nextAt = value;
  };
  const deferred = Array.isArray(info?.deferred) ? info.deferred : [];
  const hasDeferred = deferred.length > 0;
  const failureDelayMs = Number(info?.failureDelayMs);
  const failed = Number.isFinite(failureDelayMs) && failureDelayMs > 0;
  if (failed) {
    add(at + failureDelayMs);
    return nextAt;
  }
  if (work?.hasCommands && (!hasDeferred || info?.sendable === true)) {
    const nextCommandAt = Number(work?.nextCommandAt);
    if (Number.isFinite(nextCommandAt) && nextCommandAt > at) add(nextCommandAt);
    else add(at + MIN_REARM_MS);
  }
  if (work?.hasHistory) {
    const historyDue =
      hookHasWork(historyHook, at) && hookNextAt(historyHook, at) !== null
        ? hookNextAt(historyHook, at)
        : null;
    add(
      historyDue !== null
        ? Math.max(at + MIN_REARM_MS, historyDue)
        : at + MIN_REARM_MS,
    );
  }
  for (const hook of [historyHook, recordingHook]) {
    if (!hookHasWork(hook, at)) continue;
    const due = hookNextAt(hook, at);
    if (due !== null) add(Math.max(at + MIN_REARM_MS, due));
  }
  if (hookHasWork(supervisionHook, at)) {
    const due = hookNextAt(supervisionHook, at);
    add(due !== null ? Math.max(at + MIN_REARM_MS, due) : at + MIN_REARM_MS);
  }
  if (hasDeferred) {
    const deferNextAt = Number(info?.deferNextAt);
    if (Number.isFinite(deferNextAt)) {
      add(Math.max(at + MIN_REARM_MS, deferNextAt));
    } else {
      add(at + DEFER_FIRST_WAIT_MS);
    }
  }
  const centerWake =
    work?.deadlineWakeAt !== undefined ? work.deadlineWakeAt : work?.nextAt;
  if (centerWake !== null && centerWake !== undefined) {
    const centerAt = Number(centerWake);
    if (Number.isFinite(centerAt)) add(Math.max(at + MIN_REARM_MS, centerAt));
  }
  return nextAt;
}

export function createSenderArm({
  getCenter,
  storage,
  clock = Date.now,
  getHistoryHook = () => null,
  getRecordingHook = () => null,
  getSupervisionHook = () => null,
}) {
  return async (nowArg, info = {}) => {
    const fallbackAt = Number(info?.fallbackAt);
    if (Number.isFinite(fallbackAt)) {
      await storage.setAlarm(fallbackAt);
      return;
    }
    const clockAt = Number(clock());
    const at = Number.isFinite(clockAt)
      ? clockAt
      : Number.isFinite(Number(nowArg))
        ? Number(nowArg)
        : Date.now();
    const center = typeof getCenter === "function" ? getCenter() : getCenter;
    const work = await withStepTimeout(
      () => center.work(at),
      CENTER_CALL_TIMEOUT_MS,
      "arm",
      "work",
    );
    const nextAt = senderNextAlarm({
      now: at,
      work,
      info,
      historyHook: typeof getHistoryHook === "function" ? getHistoryHook() : getHistoryHook,
      recordingHook:
        typeof getRecordingHook === "function" ? getRecordingHook() : getRecordingHook,
      supervisionHook:
        typeof getSupervisionHook === "function" ? getSupervisionHook() : getSupervisionHook,
    });
    const existing =
      typeof storage.getAlarm === "function" ? await storage.getAlarm() : undefined;
    if (nextAt === null) {
      if (existing !== null && existing !== undefined) await storage.deleteAlarm();
    } else if (existing !== nextAt) {
      await storage.setAlarm(nextAt);
    }
  };
}
