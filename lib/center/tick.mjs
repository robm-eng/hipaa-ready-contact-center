import {
  ACCEPTANCE_TIMEOUT_SECONDS,
  checkCallSignature,
  engineFromCallRecords,
} from "./calls.mjs";
import { relayHealthDeadline } from "../call-engine.mjs";
import { logger } from "../logger.mjs";
import { callbackNextMoment } from "../lines.mjs";
import { relayRoomStats } from "../softphone.mjs";
import { createTelnyxClient } from "../telnyx-client.mjs";
import { transferDeadlines } from "./transfers.mjs";
import { lineRule } from "../lines.mjs";
import { busyLinesEnabled } from "../access.mjs";
import { defaultEnv } from "../env-default.mjs";
import { unrefIdleTimer } from "../idle-timer.mjs";
import { copyLimits, copyOfLive } from "../copy-guard.mjs";
import { TOMBSTONE_PREFIX } from "./webhook-order.mjs";
import {
  WATCH_CONCURRENCY,
  WATCH_MAX_PER_TICK,
  WATCH_TIMEOUT_MS,
  runWatchChecks,
  watchTargets,
} from "./watch.mjs";

export { ACCEPTANCE_TIMEOUT_SECONDS };

const ACCEPTANCE_MS = ACCEPTANCE_TIMEOUT_SECONDS * 1000;
const TERMINAL_STATES = new Set(["ended", "transferred"]);
const DEFAULT_MIN_DELAY_MS = 25;
const DEFAULT_MAX_DELAY_MS = 60000;
const STALL_FIRST_WAIT_MS = 5000;
const STALL_MAX_WAIT_MS = 300000;
const MIN_REARM_MS = 1000;
// Deadline kinds whose result comes from a network/SQL check made outside the
// alarm turn. While such a check is in flight its wake is the hand-out
// deadline, never the still-due deadline time.
const CHECK_DEADLINE_KINDS = new Set([
  "call_watch",
  "relay_check",
  "relay_recover_timeout",
  "ring_stream_timeout",
  "staff_reconnect_timeout",
  "stream_timeout",
]);

export function isCheckDeadlineKind(kind) {
  return CHECK_DEADLINE_KINDS.has(String(kind));
}

function checkWatchSignature(records, legId) {
  const leg = records?.[`leg:${legId}`];
  const callId = leg?.work_item_id ?? null;
  const call = callId ? records?.[`call:${callId}`] : null;
  return [checkCallSignature(call), leg?.state ?? "", leg?.call_control_id ?? ""].join("||");
}
// Per-center stall waits: deadlineKey -> { waitMs, until }. A key includes
// the deadline time, so a moved deadline starts over at the first wait.
// The absolute until moment is recorded once and never moved by later reads.
// The durable copy lives in records.meta.stalls so an actor eviction keeps it.
const stallState = new WeakMap();

function deadlineKey(deadline) {
  const id =
    deadline?.tombstoneKey ??
    deadline?.callId ??
    deadline?.callbackId ??
    deadline?.agentId ??
    deadline?.room ??
    deadline?.lineId ??
    "";
  return `${deadline?.kind ?? ""}|${id}|${deadline?.legId ?? ""}|${deadline?.at ?? ""}`;
}

function storedStalls(records) {
  const raw = records?.meta?.stalls;
  if (!raw || typeof raw !== "object") return null;
  return new Map(Object.entries(raw));
}

function stallsFor(center, records = null) {
  const stored = storedStalls(records);
  if (stored) return stored;
  if (!center || typeof center !== "object") return null;
  let map = stallState.get(center);
  if (!map) {
    map = new Map();
    stallState.set(center, map);
  }
  return map;
}

function recordStalls(center, stalled, now = Date.now(), records = null) {
  const previous = stallsFor(center, records);
  const next = new Map();
  const nowMs = Number(now);
  for (const deadline of stalled ?? []) {
    const key = deadlineKey(deadline);
    const prev = previous?.get(key);
    const waitMs = Math.min(
      STALL_MAX_WAIT_MS,
      prev ? prev.waitMs * 2 : STALL_FIRST_WAIT_MS,
    );
    next.set(key, { waitMs, until: nowMs + waitMs });
  }
  if (center && typeof center === "object") stallState.set(center, next);
  return Object.fromEntries(next);
}

// The one home for "when should this center run next". A stalled deadline
// backs off; an overdue deadline nobody acted on never re-arms closer than
// 1 s; a future deadline keeps its exact time. The earliest of all deadlines
// wins so a stalled one never hides another due sooner.
export function nextRunAtFromDeadlines(center, deadlines, nowMs, records = null) {
  if (!deadlines || deadlines.length === 0) return null;
  const stalls =
    storedStalls(records) ??
    (center && typeof center === "object" ? stallState.get(center) : null);
  let min = null;
  for (const deadline of deadlines) {
    const stall = stalls?.get(deadlineKey(deadline));
    let at;
    if (stall) at = Math.max(Number(stall.until) || 0, nowMs + MIN_REARM_MS);
    else if (deadline.at <= nowMs) at = nowMs + MIN_REARM_MS;
    else at = deadline.at;
    if (min === null || at < min) min = at;
  }
  return min;
}

export function nextRunAt(center, records, now = Date.now()) {
  const nowMs = Number(now);
  const deadlines = callDeadlines(records, Number.isFinite(nowMs) ? nowMs : Date.now());
  return nextRunAtFromDeadlines(center, deadlines, nowMs, records);
}

// Read-only record view: the in-process Center avoids cloning every record
// for deadline scans; other centers (site copy, tests) fall back to read().
function recordsOf(center) {
  if (center && typeof center.records === "function") return center.records() ?? {};
  return center?.read?.() ?? {};
}

function parseTime(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function pushDeadline(list, kind, at, extra = {}) {
  if (!Number.isFinite(at)) return;
  list.push({ kind, at, ...extra });
}

// Every deadline the engine acts on, derived only from stored Center records
// (never from a timer kept in memory). Sorted earliest first.
export function callDeadlines(records, now = Date.now()) {
  const out = [];
  const all = records ?? {};
  const nowMs = Number.isFinite(Number(now)) ? Number(now) : Date.now();
  const settings = all.settings ?? {};
  const softphone = settings.softphone === true;
  const callbackOrdering = lineRule("callbackOrdering");
  const liveRules = lineRule("engineRoutesLines");
  const copyEnv = defaultEnv();
  const copyCapMs = copyOfLive(copyEnv) ? copyLimits(copyEnv).maxCallMinutes * 60 * 1000 : null;
  for (const key in all) {
    const first = key.charCodeAt(0);
    if (first === 99) {
      // "c": call: or callback:
      if (key.startsWith("call:")) {
        const call = all[key];
        if (!call || typeof call !== "object") continue;
        const possiblyOpen = call.state === "ended" && call.hangup_possibly_open === true;
        if (
          TERMINAL_STATES.has(call.state) &&
          !(call.state === "transferred" && call.transfer) &&
          !possiblyOpen
        ) {
          continue;
        }
        if (possiblyOpen) {
          const recheckAt = parseTime(call.hangup_recheck_at);
          if (recheckAt !== null) {
            pushDeadline(out, "hangup_recheck", recheckAt, { callId: call.id });
          }
        }

        if (copyCapMs !== null) {
          const started =
            parseTime(call.started_at) ??
            parseTime(call.connected_at) ??
            parseTime(call.created_at) ??
            parseTime(call.updated_at);
          if (started !== null) {
            pushDeadline(out, "copy_call_limit", started + copyCapMs, { callId: call.id });
          }
        }

        if (call.state === "queued" && call.queue_id) {
          const queue = all[`queue:${call.queue_id}`];
          const overflow = queue?.overflow_queue_id
            ? all[`queue:${queue.overflow_queue_id}`]
            : null;
          const wait = liveRules
            ? Number(queue?.max_wait_seconds ?? 0)
            : Number(queue?.max_wait_seconds ?? 600);
          const entered = parseTime(
            liveRules
              ? call.queue_entered_at ?? call.created_at
              : call.waiting_since ?? call.queue_entered_at ?? call.created_at,
          );
          if (
            queue &&
            overflow &&
            overflow.id !== queue.id &&
            Number.isFinite(wait) &&
            wait > 0 &&
            entered !== null
          ) {
            pushDeadline(out, "queue_max_wait", entered + wait * 1000, {
              callId: call.id,
              queueId: queue.id,
            });
          }
        }

        // The callback answer handler runs with the callback acting code, so the
        // deadline only exists under the same switch. Busy lines off keeps the
        // live behavior: no deadline and no handler.
        if (
          callbackOrdering &&
          !call.connected_at &&
          !["bridged", "held", "agent_answered"].includes(call.state)
        ) {
          const answerAt = parseTime(call.answer_deadline);
          if (answerAt !== null) {
            pushDeadline(out, "callback_answer_timeout", answerAt, { callId: call.id });
          }
        }

        if (call.state === "ivr") {
          const deadline = parseTime(call.ivr_stuck_at);
          if (deadline !== null) {
            pushDeadline(out, "ivr_stuck", deadline, { callId: call.id });
          } else if (call.ivr_prompted === true) {
            pushDeadline(out, "ivr_stuck", parseTime(call.created_at) ?? 0, {
              callId: call.id,
            });
          }
        }

        if (call.state === "agent_answered" && call.acceptance_required) {
          const started = parseTime(
            call.acceptance_started_at ?? call.updated_at ?? call.created_at,
          );
          if (started !== null) {
            pushDeadline(out, "acceptance_timeout", started + ACCEPTANCE_MS, {
              callId: call.id,
              agentId: call.agent_id ?? null,
            });
          }
        }

        if (call.state === "agent_ringing") {
          const offerAt = parseTime(call.offer_expires_at);
          if (offerAt !== null) {
            pushDeadline(out, "offer_timeout", offerAt, {
              callId: call.id,
              agentId: call.agent_id ?? call.offered_agent_id ?? null,
            });
          }
        }

        if (softphone && call.staff_audio === "browser") {
          if (
            ["agent_ringing", "queued"].includes(call.state) &&
            call.stream_ring === true &&
            call.stream_state === "starting"
          ) {
            const streamAt = parseTime(call.stream_expires_at);
            if (streamAt !== null) {
              pushDeadline(out, "ring_stream_timeout", streamAt, { callId: call.id });
            }
          }
          if (
            ["agent_answered", "customer_dialing"].includes(call.state) &&
            call.stream_state === "starting"
          ) {
            const streamAt = parseTime(call.stream_expires_at);
            if (streamAt !== null) {
              pushDeadline(out, "stream_timeout", streamAt, { callId: call.id });
            }
          }
          const returnAt = parseTime(call.staff_reconnect_expires_at);
          if (returnAt !== null) {
            const retryUntil = parseTime(call.staff_reconnect_retry_until);
            const nextCheck = parseTime(call.staff_reconnect_next_check_at);
            let at = returnAt;
            if (retryUntil !== null && retryUntil > returnAt) {
              at =
                nextCheck !== null
                  ? Math.min(Math.max(nextCheck, returnAt), retryUntil)
                  : retryUntil;
            }
            pushDeadline(out, "staff_reconnect_timeout", at, {
              callId: call.id,
              agentId: call.agent_id ?? null,
            });
          }
          const recoverAt = parseTime(call.relay_recover_expires_at);
          if (recoverAt !== null) {
            pushDeadline(out, "relay_recover_timeout", recoverAt, {
              callId: call.id,
              agentId: call.agent_id ?? null,
            });
          }
          if (
            call.agent_id &&
            call.connected_at &&
            ["bridged", "held"].includes(call.state) &&
            call.stream_state === "started" &&
            !(Number(call.relay_recover_attempts) > 0) &&
            parseTime(call.relay_recover_expires_at) === null
          ) {
            const relayAt = relayHealthDeadline(call);
            if (relayAt !== null) {
              pushDeadline(out, "relay_check", relayAt, { callId: call.id });
            }
          }
        }
        for (const deadline of transferDeadlines(call)) {
          pushDeadline(out, deadline.kind, deadline.at, { callId: call.id });
        }
      } else if (callbackOrdering && key.startsWith("callback:")) {
        const callback = all[key];
        if (!callback || typeof callback !== "object") continue;
        if (callback.status !== "pending") continue;
        if (callback.offered_agent_id) {
          const offerAt = parseTime(callback.offer_expires_at);
          if (offerAt !== null) {
            pushDeadline(out, "callback_offer_timeout", offerAt, { callbackId: callback.id });
          }
        }
        if (callback.order_since == null) {
          const lineId = callback.queue_id ?? callback.line_id ?? null;
          const line = lineId ? all[`queue:${lineId}`] ?? null : null;
          const at = callbackNextMoment(callback, line, nowMs);
          if (at != null && Number.isFinite(at)) {
            pushDeadline(out, "callback_due", at, { callbackId: callback.id });
          }
        }
      }
    } else if (first === 116 && key.startsWith(TOMBSTONE_PREFIX)) {
      const tombstone = all[key];
      if (!tombstone || typeof tombstone !== "object") continue;
      const expiresAt = Number(tombstone.expiresAt);
      if (Number.isFinite(expiresAt)) {
        pushDeadline(out, "webhook_tombstone", expiresAt, { tombstoneKey: key });
      }
    }
  }
  // Missed-hangup watchdog: one stored check per live leg with a control id.
  for (const target of watchTargets(all, nowMs)) {
    pushDeadline(out, "call_watch", target.at, {
      callId: target.callId,
      legId: target.legId,
      callControlId: target.callControlId,
    });
  }
  const graceUntil = Number(all["presence:grace"]?.until ?? 0);
  if (Number.isFinite(graceUntil) && graceUntil > 0) {
    pushDeadline(out, "presence_grace", graceUntil);
  }
  out.sort(
    (a, b) =>
      a.at - b.at ||
      String(a.kind).localeCompare(String(b.kind)) ||
      String(a.callId ?? "").localeCompare(String(b.callId ?? "")) ||
      String(a.legId ?? "").localeCompare(String(b.legId ?? "")) ||
      String(a.tombstoneKey ?? "").localeCompare(String(b.tombstoneKey ?? "")),
  );
  return out;
}

export function nextDeadline(records, now = Date.now()) {
  const deadlines = callDeadlines(records, now);
  return deadlines.length ? deadlines[0] : null;
}

// Lists the network checks that are due from stored records alone. tickEarly
// calls it after its early save; the Center background turn calls it when a
// restarted or fresh Center has no saved hand-out for a due check.
export function pendingTickChecks(records, deadlines, now) {
  const all = records ?? {};
  const at = Number(now);
  const list = Array.isArray(deadlines) ? deadlines : callDeadlines(all, at);
  let rooms = [];
  let relayLegTargets = [];
  let hasSoftphoneLate = false;
  const expectedCalls = {};
  const expectedWatch = {};
  const expectCall = (callId) => {
    if (!callId) return;
    const call = all[`call:${callId}`];
    if (call) expectedCalls[callId] = checkCallSignature(call);
  };
  if (all.settings?.softphone === true) {
    const engine = engineFromCallRecords(all);
    const streamCandidates = engine.pendingSoftphoneStreamTimeouts(at) ?? [];
    const staffCandidates = engine.pendingStaffReconnectChecks(at) ?? [];
    const relayCandidates = engine.pendingRelayHealthChecks(at) ?? [];
    relayLegTargets = (engine.pendingRelayRecoveryLegChecks(at) ?? []).map((candidate) => ({
      legId: candidate.legId ?? `relay-recover:${candidate.callId}`,
      callId: candidate.callId,
      callControlId: candidate.callControlId ?? "",
      at,
    }));
    const checksByRoom = new Map();
    const roomCheck = (room) => {
      if (!checksByRoom.has(room)) {
        checksByRoom.set(room, { room, stream: [], staff: [], relay: [] });
      }
      return checksByRoom.get(room);
    };
    for (const candidate of streamCandidates) {
      expectCall(candidate.call_id);
      roomCheck(candidate.room).stream.push(candidate);
    }
    for (const candidate of staffCandidates) {
      expectCall(candidate.call_id);
      roomCheck(candidate.room).staff.push(candidate);
    }
    for (const candidate of relayCandidates) {
      expectCall(candidate.call_id);
      roomCheck(candidate.room).relay.push(candidate);
    }
    for (const target of relayLegTargets) expectCall(target.callId);
    rooms = [...checksByRoom.keys()];
    const remaining = list.filter(
      (deadline) =>
        deadline.at <= at &&
        [
          "ring_stream_timeout",
          "stream_timeout",
          "staff_reconnect_timeout",
          "relay_check",
          "relay_recover_timeout",
        ].includes(deadline.kind),
    );
    hasSoftphoneLate =
      checksByRoom.size > 0 || remaining.length > 0 || relayLegTargets.length > 0;
  }
  const watchDue = list
    .filter((deadline) => deadline.kind === "call_watch" && deadline.at <= at)
    .map((deadline) => ({
      legId: deadline.legId,
      callId: deadline.callId,
      callControlId: deadline.callControlId,
      at: deadline.at,
      ...(deadline.legId
        ? { signature: checkWatchSignature(all, deadline.legId) }
        : {}),
    }));
  const watchChecked = watchDue.slice(0, WATCH_MAX_PER_TICK);
  const watchDeferred = watchDue.slice(WATCH_MAX_PER_TICK);
  for (const target of [...watchChecked, ...watchDeferred]) {
    expectCall(target.callId);
    if (target.legId) expectedWatch[target.legId] = checkWatchSignature(all, target.legId);
  }
  return {
    now: at,
    rooms,
    watchChecked,
    watchDeferred,
    relayLegTargets,
    expected: { calls: expectedCalls, watch: expectedWatch },
    dueKeys: list
      .filter((deadline) => deadline.at <= at)
      .map((deadline) => deadlineKey(deadline)),
    hasSoftphoneLate,
    shouldLate:
      hasSoftphoneLate ||
      watchChecked.length > 0 ||
      watchDeferred.length > 0 ||
      relayLegTargets.length > 0,
  };
}

// Runs one call.tick when at least one stored deadline is due. The early turn
// expires offers and runs queue work before any relay HTTP check; then each
// room with a pending stream or staff-return check gets one relay stats request
// (2 s limit), and a late turn applies those results and the stream/staff
// timeouts. When nothing is due it saves nothing and reports the next deadline.
export async function tickEarly(center, nowArg, options = {}) {
  if (
    !center ||
    typeof center.read !== "function" ||
    typeof center.submit !== "function"
  ) {
    throw new TypeError("tick needs a center with read and submit");
  }
  const now = Number(nowArg);
  if (!Number.isFinite(now)) throw new TypeError("tick now must be a finite number");
  const sender = options?.sender ?? null;
  const recordsBefore = recordsOf(center);
  const beforeDeadlines = callDeadlines(recordsBefore, now);
  const due = beforeDeadlines.filter((deadline) => deadline.at <= now);
  const dueKeys = new Set(due.map(deadlineKey));
  if (due.length === 0) {
    return {
      notDue: true,
      result: {
        ran: false,
        due: [],
        stalled: [],
        result: null,
        commandIds: [],
        nextAt: nextRunAtFromDeadlines(center, beforeDeadlines, now, recordsOf(center)),
      },
    };
  }
  const early = await center.submit({
    type: "call.tick",
    now,
    internal: true,
    options: {
      ...(options.tickOptions ?? {}),
      skipStreamTimeouts: true,
      skipStaffReconnect: true,
      skipRelayRecovery: true,
    },
  });
  // Offer expiry controls must go out before a slow stats request can hold
  // the turn: drain the commands the early save produced right away.
  if (sender && (early.commandIds ?? []).length > 0) {
    await sender.drain(now).catch(() => {});
  }
  const earlyResult = early.result && typeof early.result === "object" ? early.result : {};
  const midRecords = recordsOf(center);
  const afterEarlyDeadlines = callDeadlines(midRecords, now);
  const pending = pendingTickChecks(midRecords, afterEarlyDeadlines, now);
  return {
    notDue: false,
    now,
    due,
    dueKeys,
    early,
    earlyResult,
    midRecords,
    afterEarlyDeadlines,
    pending,
  };
}

export function emptyTickChecks(pending) {
  return {
    relayResults: [],
    watchResults: [],
    relayLegResults: [],
    watchDeferred: pending?.watchDeferred ?? [],
    hasSoftphoneLate: Boolean(pending?.hasSoftphoneLate),
  };
}

export async function runTickChecks(pending, options = {}) {
  const relayResults = [];
  const rooms = Array.isArray(pending?.rooms) ? pending.rooms : [];
  if (rooms.length > 0) {
    await Promise.all(
      rooms.map(async (room) => {
        try {
          const stats = await relayRoomStats({
            room,
            env: defaultEnv(),
            timeoutMs: 2000,
          });
          relayResults.push({ room, ok: true, stats });
        } catch (error) {
          logger.warn("relay_stats_check_failed", {
            room: room ?? null,
            status: error?.status ?? 0,
            code: error?.code ?? null,
          });
          relayResults.push({ room, ok: false });
        }
      }),
    );
  }
  const watchChecked = Array.isArray(pending?.watchChecked) ? pending.watchChecked : [];
  const relayLegTargets = Array.isArray(pending?.relayLegTargets)
    ? pending.relayLegTargets
    : [];
  let watchResults = [];
  let relayLegResults = [];
  if (watchChecked.length > 0 || relayLegTargets.length > 0) {
    const client = options.watchClient ?? options.client ?? createTelnyxClient();
    if (watchChecked.length > 0) {
      watchResults = await runWatchChecks(client, watchChecked, {
        timeoutMs: WATCH_TIMEOUT_MS,
        concurrency: WATCH_CONCURRENCY,
        now: pending.now,
      });
    }
    if (relayLegTargets.length > 0) {
      // Shares the one-minute per-leg cache with the live-leg watch above.
      relayLegResults = await runWatchChecks(client, relayLegTargets, {
        timeoutMs: WATCH_TIMEOUT_MS,
        concurrency: WATCH_CONCURRENCY,
        now: pending.now,
      });
      for (const result of relayLegResults) {
        if (
          result &&
          result.outcome !== "alive" &&
          result.outcome !== "ended" &&
          !result.cached
        ) {
          logger.warn("relay_leg_check_failed", {
            callId: result.callId ?? null,
            outcome: result.outcome ?? "unknown",
            reason: result.reason ?? null,
          });
        }
      }
    }
  }
  return {
    relayResults,
    watchResults,
    relayLegResults,
    watchDeferred: pending?.watchDeferred ?? [],
    hasSoftphoneLate: Boolean(pending?.hasSoftphoneLate),
  };
}

export async function tickLate(center, now, context, checks, options = {}) {
  const {
    due,
    dueKeys,
    early,
    earlyResult,
    afterEarlyDeadlines,
    pending,
  } = context;
  const relayResults = checks?.relayResults ?? [];
  const watchResults = checks?.watchResults ?? [];
  const relayLegResults = checks?.relayLegResults ?? [];
  const watchDeferred = checks?.watchDeferred ?? [];
  const hasSoftphoneLate = Boolean(checks?.hasSoftphoneLate);
  const expectedCalls = pending?.expected?.calls ?? null;
  const expectedWatch = pending?.expected?.watch ?? null;
  const recordsNow = recordsOf(center);
  const watchStillMatches = (result) => {
    if (!expectedWatch || !result?.legId) return true;
    const expected = expectedWatch[result.legId];
    if (expected === undefined) return true;
    const leg = recordsNow[`leg:${result.legId}`];
    const callId = result.callId ?? leg?.work_item_id ?? null;
    const call = callId ? recordsNow[`call:${callId}`] : null;
    const signature = [checkCallSignature(call), leg?.state ?? "", leg?.call_control_id ?? ""].join("||");
    return signature === expected;
  };
  const callStillMatches = (callId) => {
    if (!expectedCalls || !callId) return true;
    if (!Object.prototype.hasOwnProperty.call(expectedCalls, callId)) return true;
    return checkCallSignature(recordsNow[`call:${callId}`]) === expectedCalls[callId];
  };
  const freshWatchResults = watchResults.filter(watchStillMatches);
  const freshRelayLegResults = relayLegResults.filter((result) =>
    callStillMatches(result?.callId ?? null),
  );
  const freshWatchDeferred = watchDeferred.filter((target) => {
    if (!target?.legId) return true;
    if (!expectedWatch || expectedWatch[target.legId] === undefined) return true;
    const leg = recordsNow[`leg:${target.legId}`];
    const call = target.callId ? recordsNow[`call:${target.callId}`] : null;
    return [checkCallSignature(call), leg?.state ?? "", leg?.call_control_id ?? ""].join("||") === expectedWatch[target.legId];
  });
  let late = null;
  if (
    hasSoftphoneLate ||
    freshWatchResults.length > 0 ||
    freshWatchDeferred.length > 0 ||
    freshRelayLegResults.length > 0
  ) {
    late = await center.submit({
      type: "call.tick",
      now,
      internal: true,
      relayResults,
      relayLegResults: freshRelayLegResults,
      watchResults: freshWatchResults,
      watchDeferred: freshWatchDeferred,
      expectedCalls,
      options: { ...(options.tickOptions ?? {}), skipOffers: true },
    });
  }
  const lateResult = late?.result && typeof late.result === "object" ? late.result : {};
  const result = {
    ...earlyResult,
    ...lateResult,
    moved: [...(earlyResult.moved ?? []), ...(lateResult.moved ?? [])],
    expired: [...(earlyResult.expired ?? []), ...(lateResult.expired ?? [])],
    presenceGraceCleared: Boolean(
      earlyResult.presenceGraceCleared || lateResult.presenceGraceCleared,
    ),
  };
  const submitted = late ?? early;
  const recordsAfter = recordsOf(center);
  const afterDeadlines = callDeadlines(recordsAfter, now);
  const stalled = afterDeadlines.filter(
    (deadline) => deadline.at <= now && dueKeys.has(deadlineKey(deadline)),
  );
  const nextStalls = recordStalls(center, stalled, now, recordsAfter);
  if (typeof center.metaPatch === "function") {
    await center.metaPatch(
      { stalls: Object.keys(nextStalls).length > 0 ? nextStalls : null },
      now,
    );
  }
  const nextAt = nextRunAtFromDeadlines(
    center,
    afterDeadlines,
    now,
    typeof center.records === "function" ? center.records() : center.read(),
  );
  if (stalled.length > 0) {
    logger.warn("tick_deadline_unchanged", {
      now,
      deadlines: stalled.map((deadline) => ({ ...deadline })),
      moved: result.moved?.length ?? 0,
    });
  }
  return {
    ran: true,
    due,
    stalled,
    result,
    commandIds: [...(early.commandIds ?? []), ...(late?.commandIds ?? [])],
    version: submitted.version,
    nextAt,
  };
}

// Direct tick: early save, checks (network), then late save. Center alarms use
// tickEarly in the actor turn and let the Sender run runTickChecks/tickLate.
export async function tick(center, nowArg, options = {}) {
  const context = await tickEarly(center, nowArg, options);
  if (context.notDue) return context.result;
  let checks = emptyTickChecks(context.pending);
  if (context.pending.shouldLate) {
    checks = await runTickChecks(context.pending, options);
  }
  return tickLate(center, context.now, context, checks, options);
}

export function createTicker({
  center,
  clock = Date.now,
  minDelayMs = DEFAULT_MIN_DELAY_MS,
  maxDelayMs = DEFAULT_MAX_DELAY_MS,
  onResult = null,
  sender = null,
  logger = console,
} = {}) {
  if (
    !center ||
    typeof center.read !== "function" ||
    typeof center.submit !== "function"
  ) {
    throw new TypeError("createTicker needs a center with read and submit");
  }
  if (!Number.isFinite(minDelayMs) || minDelayMs < 0) {
    throw new TypeError("minDelayMs must be a non-negative number");
  }
  if (!Number.isFinite(maxDelayMs) || maxDelayMs < minDelayMs) {
    throw new TypeError("maxDelayMs must be a number at least minDelayMs");
  }
  if (onResult !== null && typeof onResult !== "function") {
    throw new TypeError("onResult must be a function or null");
  }

  let timer = null;
  let stopped = true;
  let inFlight = null;
  let unsubscribe = null;

  function clearTimer() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  // Earliest stored deadline (null when there is none). Used by the Sender's
  // overdue backstop as well as the ticker itself.
  function dueAt() {
    const next = nextDeadline(recordsOf(center));
    return next ? next.at : null;
  }

  function arm(nowArg) {
    clearTimer();
    const at = Number(nowArg ?? clock());
    const base = Number.isFinite(at) ? at : Date.now();
    const nextAt = nextRunAt(center, recordsOf(center), base);
    if (nextAt === null) return null;
    if (stopped) return nextAt;
    const wait = Math.min(maxDelayMs, Math.max(minDelayMs, Math.max(0, nextAt - base)));
    timer = setTimeout(() => {
      timer = null;
      wake(clock()).catch((error) => {
        logger.warn("ticker_tick_failed", {
          code: error?.code ?? null,
          message: error?.message ?? "failed",
        });
      });
    }, wait);
    unrefIdleTimer(timer);
    return nextAt;
  }

  function wake(nowArg) {
    if (inFlight) return inFlight;
    const run = Promise.resolve().then(async () => {
      const now = Number(nowArg ?? clock());
      const result = await tick(center, now, { sender });
      if (result.ran && typeof onResult === "function") {
        try {
          onResult(result);
        } catch {
          // A result listener can never break the ticker.
        }
      }
      return result;
    });
    inFlight = run;
    run
      .catch(() => {})
      .finally(() => {
        if (inFlight === run) inFlight = null;
        if (!stopped) arm(clock());
      });
    return run;
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    if (!unsubscribe && typeof center.subscribe === "function") {
      unsubscribe = center.subscribe(() => {
        if (!stopped && !inFlight) arm(clock());
      });
    }
    const now = Number(clock());
    const next = nextDeadline(recordsOf(center), now);
    if (next && next.at <= now) {
      wake(now).catch(() => {});
    } else {
      arm(now);
    }
  }

  async function idle() {
    if (inFlight) await Promise.allSettled([inFlight]);
  }

  function stop() {
    stopped = true;
    clearTimer();
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
  }

  return {
    dueAt,
    arm,
    wake,
    idle,
    start,
    stop,
    get running() {
      return !stopped;
    },
  };
}
