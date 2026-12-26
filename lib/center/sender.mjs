import {
  failureFollowUps,
  markResult as markRowResult,
  unsentCommands,
} from "./outbox.mjs";
import { classifyTelnyxError } from "../telnyx-errors.mjs";
import { noteSoftphoneTiming } from "./softphone-timing.mjs";
import { createAlarmBackoff } from "./edge/alarm-retry.mjs";
import { DEFER_FIRST_WAIT_MS, DEFER_MAX_WAIT_MS } from "./edge/sender-wiring.mjs";
import {
  CENTER_CALL_TIMEOUT_MS,
  HOOK_CALL_TIMEOUT_MS,
  withStepTimeout,
} from "./step-limit.mjs";
import { unrefIdleTimer } from "../idle-timer.mjs";

const DEFAULT_TIMEOUT_MS = 2500;
const DEFAULT_INTERVAL_MS = 1000;
const DEFAULT_TICK_OVERDUE_MS = 2000;
// A caller announcement may wait at most this long for the stream stop and
// relay pause saved before it. A failed or refused pause never holds words.
const SPEECH_STOP_WAIT_MS = 400;
const STOP_COMMANDS = new Set(["stream_stop", "gather_stop", "playback_stop", "streaming_stop"]);
const RECORDING_COMMANDS = new Set([
  "record_start",
  "record_pause",
  "record_resume",
  "record_stop",
]);

function timeoutError() {
  return Object.assign(new Error("command timed out"), {
    code: "TELNYX_TIMEOUT",
    status: 504,
    timeout: true,
  });
}

async function withTimeout(promise, timeoutMs) {
  let timer = null;
  const limit = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeoutError()), timeoutMs);
  });
  try {
    return await Promise.race([Promise.resolve().then(() => promise), limit]);
  } finally {
    clearTimeout(timer);
  }
}

// A clear refusal (Telnyx answered with an error) is failed; only a timeout,
// dropped connection or no answer is unknown. The decision itself lives in
// lib/telnyx-errors.mjs.
export function classifySendFailure(error, timedOut = false) {
  const decision = classifyTelnyxError(error, { timedOut });
  return { unknown: decision.unknown, error: decision.error };
}

// Builds the Center events that follow a saved command's Telnyx result. The
// saved executor never mutates engine records; this is where the dial control
// id, conference id, control result and stream acceptance become facts.
export function commandFollowUps(row, outcome) {
  if (!row) return [];
  if (row.kind === "relay_control" && row.control) {
    return [{ type: "call.confirmControl", callId: row.callId, control: row.control, ok: true }];
  }
  if (row.kind !== "command") return [];
  const params = row.params ?? {};
  const type = row.command ?? params.type;
  const callId = params.sessionId ?? row.callId ?? null;
  if (!callId) return [];
  if (RECORDING_COMMANDS.has(type)) {
    // Recording outcomes are facts the call rules decide on: a refused pause
    // is retried, a start accepted while pause was wanted pauses next, and a
    // demo run confirms the wish without touching Telnyx.
    return [
      {
        type: "call.recordingResult",
        callId,
        command: type,
        commandId: row.commandId ?? params.commandId ?? null,
        ok: true,
        ...(outcome?.simulated === true ? { simulated: true } : {}),
        leg: params.callControlId ?? params.leg ?? null,
      },
    ];
  }
  const events = [];
  if (outcome?.simulated === true) {
    // Demo mode confirms controls right away, like the old in-memory path;
    // bridging and stream start happen later through demo timers.
    if (["hold", "unhold", "mute", "unmute", "dtmf"].includes(type)) {
      const name = type === "unmute" ? "mute" : type === "unhold" ? "hold" : type;
      return [{ type: "call.confirmControl", callId, control: name, ok: true }];
    }
    return [];
  }
  if (type === "join_conference") {
    if (!outcome?.joined || outcome?.ignored) return [];
    return [
      {
        type: "call.recordConference",
        callId,
        conferenceId: outcome.conferenceId ?? null,
        participants: outcome.participants ?? [],
      },
    ];
  }
  if (type === "dial" && outcome?.callControlId) {
    events.push({
      type: "call.attachControlId",
      sessionId: callId,
      role: params.role ?? null,
      callControlId: outcome.callControlId,
    });
  } else if (type === "bridge") {
    if (outcome?.conferenceId) {
      events.push({
        type: "call.recordConference",
        callId,
        conferenceId: outcome.conferenceId,
        participants: outcome.conferenceParticipants ?? [],
      });
    }
    events.push({ type: "call.onBridged", sessionId: callId });
  } else if (["hold", "unhold", "mute", "unmute"].includes(type)) {
    if (outcome?.conferenceId) {
      events.push({
        type: "call.recordConference",
        callId,
        conferenceId: outcome.conferenceId,
        participants: outcome.conferenceParticipants ?? [],
      });
    }
    events.push({ type: "call.confirmControl", callId, control: type, ok: true });
  } else if (type === "dtmf") {
    events.push({ type: "call.confirmControl", callId, control: "dtmf", ok: true });
  } else if (type === "hangup") {
    if (outcome?.possiblyOpen === true) {
      events.push({
        type: "call.hangupPossiblyOpen",
        callId,
        callControlId: params.callControlId ?? null,
        callState: outcome.callState ?? null,
        reason: outcome.reason ?? null,
      });
    } else if (outcome?.hungup === true) {
      events.push({
        type: "call.hangupConfirmed",
        callId,
        callControlId: params.callControlId ?? null,
      });
    }
  } else if (type === "stream_start") {
    events.push({
      type: "call.onStreamStartAccepted",
      callId,
      commandId: row.commandId ?? params.commandId ?? null,
      streamId: outcome?.streamId ?? undefined,
    });
  }
  return events;
}

function commandTypeOf(row) {
  if (!row || row.kind !== "command") return null;
  const params = row.params ?? {};
  return row.command ?? params.type ?? null;
}

// A ring-time stream refused with a clear 4xx while caller audio was playing:
// the row is terminal (no blind resend) and the Center event lets the engine
// decide whether one retry is still allowed.
function ringStreamRefusal(row, classified, failure) {
  if (!row || row.kind !== "command") return null;
  const params = row.params ?? {};
  const type = row.command ?? params.type;
  if (type !== "stream_start" || params.ring !== true) return null;
  if (classified.unknown) return null;
  const status = Number(failure?.status);
  if (!Number.isFinite(status) || status < 400 || status >= 500) return null;
  const callId = params.sessionId ?? row.callId ?? null;
  if (!callId) return null;
  return {
    type: "call.ringStreamRefused",
    callId,
    commandId: params.commandId ?? null,
  };
}

function rowCallId(row) {
  return row?.callId ?? row?.params?.sessionId ?? null;
}

function rowSeq(row) {
  const seq = Number(row?.seq);
  return Number.isFinite(seq) ? seq : 0;
}

// Commands saved in one Center turn share `turn` (their first seq). Older
// stored rows without it fall back to createdAt, which was also per turn.
function rowTurn(row) {
  if (row?.turn !== undefined && row?.turn !== null) return row.turn;
  return row?.createdAt ?? null;
}

function sameTurn(a, b) {
  return rowTurn(a) === rowTurn(b);
}

function latestRow(rows) {
  let latest = null;
  for (const row of rows) {
    if (!latest || rowSeq(row) > rowSeq(latest)) latest = row;
  }
  return latest;
}

// Same-call ordering table:
// - playback_stop waits for the earlier relay talk body; stream_start waits
//   for the earlier playback_stop (or relay body), and for an earlier speak.
// - speak waits, only in the same turn, for an earlier stop and relay pause
//   (speaking:true), capped in dispatch so a hung or refused pause releases it.
// - gather waits for an earlier speak; hangup waits for the last earlier speak
//   so closing words are not cut off; recording commands wait for earlier sound
//   or playback_stop. Dial, bridge, answer and the rest stay parallel.
function matchingDependencies(row, candidates) {
  const type = commandTypeOf(row);
  const callId = rowCallId(row);
  if (!type || !callId) return [];
  const earlier = candidates.filter(
    (other) =>
      other &&
      other.id !== row.id &&
      rowCallId(other) === callId &&
      rowSeq(other) < rowSeq(row),
  );
  if (earlier.length === 0) return [];

  if (type === "playback_stop") {
    const dep = latestRow(earlier.filter((other) => other.kind === "relay_control"));
    return dep ? [dep] : [];
  }

  if (type === "stream_start") {
    const playbackStop = latestRow(
      earlier.filter((other) => commandTypeOf(other) === "playback_stop"),
    );
    const relay = latestRow(earlier.filter((other) => other.kind === "relay_control"));
    const speak = latestRow(earlier.filter((other) => commandTypeOf(other) === "speak"));
    const base = playbackStop ?? relay;
    if (base && speak && base.id !== speak.id) return [base, speak];
    return base ? [base] : speak ? [speak] : [];
  }

  if (type === "speak") {
    return earlier.filter((other) => {
      if (!sameTurn(row, other)) return false;
      if (STOP_COMMANDS.has(commandTypeOf(other))) return true;
      return other.kind === "relay_control" && other.body?.speaking === true;
    });
  }

  if (type === "gather" || type === "hangup") {
    const speak = latestRow(earlier.filter((other) => commandTypeOf(other) === "speak"));
    return speak ? [speak] : [];
  }

  if (RECORDING_COMMANDS.has(type)) {
    const dep = latestRow(
      earlier.filter(
        (other) =>
          other.kind === "relay_control" ||
          other.kind === "relay_warm" ||
          commandTypeOf(other) === "playback_stop",
      ),
    );
    return dep ? [dep] : [];
  }

  return [];
}

function waitForPromise(promise, maxWaitMs = null) {
  const settled = Promise.resolve(promise).catch(() => {});
  if (!Number.isFinite(maxWaitMs) || maxWaitMs <= 0) return settled;
  let timer = null;
  const limit = new Promise((resolve) => {
    timer = setTimeout(resolve, maxWaitMs);
    unrefIdleTimer(timer);
  });
  return Promise.race([settled, limit]).finally(() => clearTimeout(timer));
}

export function createSender({
  center,
  execute,
  clock = Date.now,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  intervalMs = DEFAULT_INTERVAL_MS,
  dueHooks = [],
  tick = null,
  tickOverdueMs = DEFAULT_TICK_OVERDUE_MS,
  logger = console,
  defer = null,
  arm = null,
} = {}) {
  if (!center || typeof center.due !== "function" || typeof center.beginSend !== "function") {
    throw new TypeError("createSender needs a center with due, beginSend and markResult");
  }
  if (typeof execute !== "function") {
    throw new TypeError("createSender needs an execute(row) function");
  }
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new TypeError("timeoutMs must be a positive number");
  }
  if (!Array.isArray(dueHooks) || dueHooks.some((hook) => typeof hook !== "function")) {
    throw new TypeError("dueHooks must be an array of functions");
  }
  if (defer !== null && typeof defer !== "function") {
    throw new TypeError("defer must be a function");
  }
  if (arm !== null && typeof arm !== "function") {
    throw new TypeError("arm must be a function or null");
  }

  let timer = null;
  let stopped = true;
  let unsubscribe = null;
  // Rows being sent right now by this sender. Another wake may run while a
  // slow send is in flight, and it must not send the same row twice.
  const active = new Set();
  const inFlight = new Map();
  const cycles = new Set();

  function warnWakeFailed(error) {
    logger.warn("sender_wake_failed", {
      code: error?.code ?? null,
      message: error?.message ?? "failed",
    });
  }

  const pendingResults = new Map();

  async function saveOutcome(rowId, payload, finishedAt) {
    let lastError = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const rowAfter = await center.markResult(rowId, payload, finishedAt);
        pendingResults.delete(rowId);
        return { rowAfter, error: null };
      } catch (error) {
        lastError = error;
        if (attempt < 2) {
          await new Promise((resolve) => setTimeout(resolve, 5 * (attempt + 1)));
        }
      }
    }
    pendingResults.set(rowId, { payload, finishedAt });
    logger.warn("sender_result_save_failed", {
      id: rowId,
      code: lastError?.code ?? null,
      message: lastError?.message ?? "failed",
    });
    return { rowAfter: null, error: lastError };
  }

  async function flushPendingResults() {
    if (pendingResults.size === 0) return;
    for (const [rowId, entry] of [...pendingResults]) {
      try {
        await center.markResult(rowId, entry.payload, entry.finishedAt);
        pendingResults.delete(rowId);
      } catch (error) {
        logger.warn("sender_result_save_failed", {
          id: rowId,
          code: error?.code ?? null,
          message: error?.message ?? "failed",
        });
      }
    }
  }

  async function sendOne(row, now) {
    // Only commands that must never go twice pay for a claim save. A retryable
    // command or a sound body leaves right after the turn that saved it.
    let claimed;
    if (row.atMostOnce) {
      claimed = await center.beginSend(row.id, now);
      if (!claimed) return { id: row.id, skipped: true };
    } else {
      claimed = row;
    }
    let outcome = null;
    let failure = null;
    try {
      outcome = await withTimeout(execute(claimed, now), timeoutMs);
      if (outcome?.skipped) {
        failure = Object.assign(new Error(`${claimed.command ?? claimed.kind} was skipped`), {
          code: "COMMAND_SKIPPED",
          status: 409,
        });
        outcome = null;
      }
    } catch (error) {
      failure = error;
    }
    const finishedAt = Number(clock());
    if (!failure) {
      const saved = await saveOutcome(
        claimed.id,
        {
          ok: true,
          result: outcome ?? null,
          followUps: commandFollowUps(claimed, outcome),
        },
        finishedAt,
      );
      if (!saved.rowAfter) {
        return {
          id: claimed.id,
          ok: false,
          error: saved.error?.code ?? "result_save_failed",
          message: saved.error?.message ?? "result save failed",
          phase: null,
        };
      }
      if (claimed.kind === "relay_control") {
        const view = typeof center.records === "function" ? center.records() : center.read();
        const call = claimed.callId ? view?.[`call:${claimed.callId}`] ?? null : null;
        noteSoftphoneTiming(claimed.callId, "controlMs", call, { now: finishedAt });
      }
      return { id: claimed.id, ok: true, phase: saved.rowAfter?.phase ?? "sent" };
    }
    const decision = classifyTelnyxError(failure, {
      command: commandTypeOf(claimed) ?? claimed.kind ?? null,
      timedOut: failure?.timeout === true,
      now: finishedAt,
    });
    if (decision.action === "done") {
      const doneOutcome = { ...(outcome ?? {}), alreadyEnded: true };
      const savedDone = await saveOutcome(
        claimed.id,
        {
          ok: true,
          result: doneOutcome,
          followUps: commandFollowUps(claimed, doneOutcome),
        },
        finishedAt,
      );
      if (!savedDone.rowAfter) {
        return {
          id: claimed.id,
          ok: false,
          error: savedDone.error?.code ?? "result_save_failed",
          message: savedDone.error?.message ?? "result save failed",
          phase: null,
        };
      }
      return { id: claimed.id, ok: true, phase: savedDone.rowAfter?.phase ?? "sent" };
    }
    const classified = { unknown: decision.unknown, error: decision.error };
    const ringRefusal = ringStreamRefusal(claimed, classified, failure);
    const terminal = failure?.terminal === true || decision.action === "never";
    // Telnyx retries a 5xx immediately with the same command_id. A relay
    // control error is not a Telnyx response (its wrapper always reports
    // status 502), so keep the outbox's growing backoff instead of burning
    // all attempts in one wake.
    const isRelayControl = claimed.kind === "relay_control" || claimed.kind === "relay_warm";
    const isRecord = RECORDING_COMMANDS.has(commandTypeOf(claimed));
    const delayMs =
      decision.action === "retry" && !isRelayControl
        ? 0
        : decision.action === "wait" && decision.waitMs !== null && decision.waitMs !== undefined
          ? decision.waitMs
          : undefined;
    const outboxOutcome = {
      ok: false,
      unknown: classified.unknown,
      error: classified.error,
      ...(failure?.details ? { detail: String(failure.details).slice(0, 200) } : {}),
      ...(ringRefusal || terminal ? { terminal: true } : {}),
      ...(isRecord && (decision.action === "never" || failure?.refused === true)
        ? { refused: true }
        : {}),
      ...(decision.rateLimited === true && !terminal ? { retryAtMostOnce: true } : {}),
      ...(delayMs === undefined ? {} : { delayMs }),
    };
    const predicted = markRowResult(claimed, outboxOutcome, finishedAt);
    const followUps = [];
    if (ringRefusal) followUps.push(ringRefusal);
    followUps.push(...failureFollowUps(claimed, predicted));
    const saved = await saveOutcome(
      claimed.id,
      { ...outboxOutcome, followUps },
      finishedAt,
    );
    const rowAfter = saved.rowAfter;
    if (!rowAfter) {
      return {
        id: claimed.id,
        ok: false,
        unknown: classified.unknown,
        error: saved.error?.code ?? "result_save_failed",
        message: saved.error?.message || "result save failed",
        code: saved.error?.code ?? "result_save_failed",
        status: Number.isFinite(Number(saved.error?.status))
          ? Number(saved.error.status)
          : undefined,
        phase: null,
      };
    }
    return {
      id: claimed.id,
      ok: false,
      unknown: classified.unknown,
      error: classified.error,
      message: failure?.message || classified.error,
      code: failure?.code ?? classified.error,
      status: Number.isFinite(Number(failure?.status)) ? Number(failure.status) : undefined,
      phase: rowAfter?.phase ?? null,
    };
  }

  function tickDeadline(now) {
    if (!tick || typeof tick.dueAt !== "function") return null;
    const raw = tick.dueAt(now);
    if (raw === null || raw === undefined) return null;
    const at = Number(raw);
    return Number.isFinite(at) ? at : null;
  }

  async function runBackstop(now) {
    if (tick && typeof tick.dueAt === "function" && typeof tick.run === "function") {
      const dueAt = tickDeadline(now);
      if (dueAt === null || now - dueAt <= tickOverdueMs) return null;
      return withStepTimeout(
        () => tick.run(now),
        CENTER_CALL_TIMEOUT_MS,
        "backstop",
        "tick",
      );
    }
    if (typeof center.work === "function" && typeof center.runDue === "function") {
      const work = await withStepTimeout(
        () => center.work(now),
        CENTER_CALL_TIMEOUT_MS,
        "backstop",
        "work",
      );
      const raw = work?.deadlineAt ?? work?.nextAt;
      const dueAt = raw === null || raw === undefined ? null : Number(raw);
      if (dueAt === null || !Number.isFinite(dueAt) || now - dueAt <= tickOverdueMs) {
        return null;
      }
      return withStepTimeout(
        () => center.runDue(now),
        CENTER_CALL_TIMEOUT_MS,
        "backstop",
        "runDue",
      );
    }
    return null;
  }

  async function runHooks(now, failures) {
    const results = [];
    await Promise.all(
      dueHooks.map(async (hook, index) => {
        try {
          results[index] = await withStepTimeout(
            () => hook(now),
            HOOK_CALL_TIMEOUT_MS,
            "hooks",
            `hook:${index}`,
          );
        } catch (error) {
          if (error?.code === "SENDER_STEP_TIMEOUT") {
            recordHouseFailure(failures, "hooks", error, error?.op ?? `hook:${index}`);
          } else {
            logger.warn("sender_due_hook_failed", {
              code: error?.code ?? null,
              message: error?.message ?? "failed",
            });
          }
          results[index] = { error: true };
        }
      }),
    );
    return results;
  }

  // Deferred rows (a secret is still missing) stay due but back off instead
  // of waking the Sender every second. The reason is logged once per change
  // and the wait doubles up to five minutes; a sendable row resets it.
  let deferState = { key: null, waitMs: 0, nextAt: null };
  let deferInfo = { deferred: [], sendable: false, deferNextAt: null };

  function noteDeferral(deferred, sendable, now) {
    if (deferred.length === 0) {
      deferState = { key: null, waitMs: 0, nextAt: null };
      deferInfo = { deferred: [], sendable, deferNextAt: null };
      return;
    }
    const reasons = [...new Set(deferred.map((entry) => entry.reason))].sort();
    const key = reasons.join(",");
    let waitMs = deferState.waitMs;
    let nextAt = deferState.nextAt;
    if (waitMs <= 0) {
      waitMs = DEFER_FIRST_WAIT_MS;
      nextAt = now + waitMs;
    } else if (nextAt === null || now >= nextAt) {
      waitMs = Math.min(DEFER_MAX_WAIT_MS, waitMs * 2);
      nextAt = now + waitMs;
    }
    if (key !== deferState.key) {
      logger.warn("sender_rows_deferred", {
        fields: key,
        rows: deferred.length,
        wait_ms: waitMs,
        next_at: nextAt,
      });
    }
    deferState = { key, waitMs, nextAt };
    deferInfo = { deferred, sendable, deferNextAt: nextAt };
  }

  async function sendDue(now) {
    const rows = await withStepTimeout(
      () => center.due(now),
      CENTER_CALL_TIMEOUT_MS,
      "send",
      "due",
    );
    const ready = [];
    const deferred = [];
    for (const row of rows) {
      if (active.has(row.id)) continue;
      let reason = null;
      if (defer) {
        try {
          reason = defer(row, now);
        } catch {
          reason = null;
        }
      }
      if (reason) {
        // Keep the row due and untouched: no claim, no attempt, no failure.
        deferred.push({ id: row.id, reason: String(reason) });
        continue;
      }
      ready.push(row);
    }
    const dispatched = new Map();
    const dispatch = (row) => {
      if (dispatched.has(row.id)) return dispatched.get(row.id);
      active.add(row.id);
      const promise = Promise.resolve()
        .then(async () => {
          const candidates = [
            ...ready,
            ...[...inFlight.values()].map((entry) => entry.row),
          ];
          const deps = matchingDependencies(row, candidates);
          if (deps.length > 0) {
            const maxWaitMs = commandTypeOf(row) === "speak" ? SPEECH_STOP_WAIT_MS : null;
            await Promise.all(
              deps.map((dep) => {
                const depPromise =
                  dispatched.get(dep.id) ?? inFlight.get(dep.id)?.promise ?? dispatch(dep);
                return waitForPromise(depPromise, maxWaitMs);
              }),
            );
          }
          return sendOne(row, now);
        })
        .finally(() => {
          active.delete(row.id);
          inFlight.delete(row.id);
        });
      dispatched.set(row.id, promise);
      inFlight.set(row.id, { row, promise });
      return promise;
    };
    noteDeferral(deferred, ready.length > 0, now);
    const results = await Promise.all(ready.map((row) => dispatch(row)));
    return { rows: ready.length, results, deferred };
  }

  // Housekeeping (backstop, history/recording hooks, arming) is single-flight:
  // at most one run at a time, and requests that arrive meanwhile share one
  // more run after it. Row sending is its own lane so a busy housekeeping run
  // never holds up a newly saved command, and a slow send never holds the
  // housekeeping lane.
  let houseActive = false;
  let housePending = null;
  const houseBackoff = createAlarmBackoff();

  function logStepFailure(step, error, op = null) {
    logger.warn("sender_housekeeping_step_failed", {
      step,
      ...(op ? { op } : {}),
      code: error?.code ?? null,
      status: Number.isFinite(Number(error?.status)) ? Number(error.status) : null,
      timeout: error?.timeout === true,
      message: error?.message ?? "failed",
    });
  }

  function recordHouseFailure(failures, step, error, op = null) {
    const waitMs = houseBackoff.next();
    failures.push({ step, error, op, waitMs });
    logStepFailure(step, error, op);
    return waitMs;
  }

  function armClock(fallback) {
    const at = Number(clock());
    return Number.isFinite(at) ? at : fallback;
  }

  async function runBackstopStep(now, failures) {
    try {
      return await runBackstop(now);
    } catch (error) {
      if (error?.code !== "SENDER_STEP_TIMEOUT") {
        logger.warn("sender_tick_backstop_failed", {
          code: error?.code ?? null,
          message: error?.message ?? "failed",
        });
      }
      recordHouseFailure(failures, "backstop", error, error?.op ?? null);
      return null;
    }
  }

  // Only one arm call runs at a time. A run that sent rows arms once more
  // after its send finishes (so a future backstop for a row that just went
  // out is cleared); that tail arm must not overlap the housekeeping lane's.
  let armTail = Promise.resolve();
  function withArmLock(fn) {
    const run = armTail.then(fn, fn);
    armTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function runArmStep(now, failures, info = {}) {
    if (typeof arm !== "function") return;
    const payload = { ...deferInfo, ...info };
    if (failures.length > 0 && payload.failureDelayMs === undefined) {
      payload.failureDelayMs = failures[failures.length - 1].waitMs;
    }
    const at = armClock(now);
    try {
      await withArmLock(() => arm(at, payload));
    } catch (error) {
      const waitMs = recordHouseFailure(
        failures,
        "arm",
        error,
        error?.op ?? "work",
      );
      const retryAt = armClock(at);
      try {
        await withArmLock(() =>
          arm(retryAt, {
            ...payload,
            failureDelayMs: waitMs,
            fallbackAt: retryAt + waitMs,
          }),
        );
      } catch (fallbackError) {
        recordHouseFailure(failures, "arm", fallbackError, "fallback");
        throw fallbackError;
      }
    }
  }

  async function runQueuedHousekeeping(now, initialFailures = []) {
    const failures = [...initialFailures];
    const ticked = await runBackstopStep(now, failures);
    const hooks = await runHooks(now, failures);
    await runArmStep(now, failures);
    if (failures.length === 0) houseBackoff.reset();
    return { ticked: Boolean(ticked), hooks, failedSteps: failures.map((f) => f.step) };
  }

  // One active housekeeping run plus at most one coalesced queued rerun
  // (latest now wins). Every caller awaits the run that covers its request.
  function requestHousekeeping(now, initialFailures = []) {
    if (houseActive) {
      if (!housePending) {
        let resolve;
        let reject;
        const promise = new Promise((res, rej) => {
          resolve = res;
          reject = rej;
        });
        housePending = { now, initialFailures: [...initialFailures], promise, resolve, reject };
      } else {
        housePending.now = Math.max(housePending.now, now);
        housePending.initialFailures.push(...initialFailures);
      }
      return housePending.promise;
    }
    houseActive = true;
    let resolveFirst;
    let rejectFirst;
    const firstPromise = new Promise((res, rej) => {
      resolveFirst = res;
      rejectFirst = rej;
    });
    void (async () => {
      let pending = { now, initialFailures, resolve: resolveFirst, reject: rejectFirst };
      try {
        while (pending) {
          try {
            const result = await runQueuedHousekeeping(
              pending.now,
              pending.initialFailures,
            );
            pending.resolve(result);
          } catch (error) {
            pending.reject(error);
          }
          pending = housePending;
          housePending = null;
        }
      } finally {
        houseActive = false;
        // A request can never arrive between the loop check and this line
        // (no await in between), so this is only a guard against a lost wake.
        if (housePending) {
          const leftover = housePending;
          housePending = null;
          leftover.resolve({ ticked: false, hooks: [], failedSteps: [] });
        }
      }
    })();
    return firstPromise;
  }

  async function runOnce(nowArg) {
    const now = Number(nowArg ?? clock());
    if (!Number.isFinite(now)) throw new TypeError("now must be a finite number");
    await flushPendingResults();
    // Start the housekeeping lane before awaiting this run's own sends, so
    // callers arriving while it is busy coalesce into one queued rerun and a
    // slow send never holds the lane.
    const housePromise = requestHousekeeping(now);
    let sendFailures = null;
    let sent;
    try {
      sent = await sendDue(now);
    } catch (error) {
      sendFailures = [];
      recordHouseFailure(sendFailures, "send", error, error?.op ?? "due");
      sent = { rows: 0, results: [], deferred: [] };
    }
    let house = await housePromise;
    if (sendFailures) {
      const retry = await requestHousekeeping(now, sendFailures);
      house = {
        ticked: Boolean(house.ticked || retry.ticked),
        hooks: retry.hooks ?? house.hooks,
        failedSteps: [
          ...new Set([...(house.failedSteps ?? []), ...(retry.failedSteps ?? [])]),
        ],
      };
    }
    const failedSteps = house.failedSteps ?? [];
    if ((sent.rows ?? 0) > 0 && failedSteps.length === 0 && !sendFailures) {
      // The lane may have armed before this run's rows finished sending
      // (e.g. while a slow send was in flight). Re-arm once now that they are
      // out and any deferral is cleared, so no stale future alarm remains.
      await runArmStep(now, []);
    }
    return {
      ...sent,
      ticked: house.ticked,
      hooks: house.hooks,
      ...(failedSteps.length > 0 ? { failedSteps } : {}),
    };
  }

  // Runs until every due command is sent, including commands started by a
  // concurrent wake. Tests and background ticks use this; request routes never
  // wait for sends, because the reply goes out after the save.
  async function drain(nowArg, { maxSteps = 200 } = {}) {
    const now = Number(nowArg ?? clock());
    let last = null;
    for (let step = 0; step < maxSteps; step += 1) {
      last = await runOnce(now);
      if (inFlight.size > 0) {
        await Promise.allSettled([...inFlight.values()].map((entry) => entry.promise));
      }
      const due = await center.due(now);
      if (inFlight.size === 0 && due.length === 0) return last;
    }
    throw new Error("sender drain did not settle");
  }

  // A hook with no pending work says so; a plain function hook is assumed to
  // have work every wake so existing callers keep waking.
  function hookHasWork(hook, now) {
    if (typeof hook?.hasWork !== "function") return true;
    try {
      return Boolean(hook.hasWork(now));
    } catch {
      return true;
    }
  }

  function hasWork(now) {
    if (pendingResults.size > 0) return true;
    if (dueHooks.some((hook) => hookHasWork(hook, now))) return true;
    if (tickDeadline(now) !== null) return true;
    const records = typeof center.records === "function" ? center.records() : center.read();
    for (const [key, value] of Object.entries(records)) {
      if (key.startsWith("call:") && value) return true;
    }
    return unsentCommands(records).length > 0;
  }

  function hookNextAt(hook, now) {
    if (typeof hook?.nextAt !== "function") return null;
    try {
      const at = Number(hook.nextAt(now));
      return Number.isFinite(at) ? at : null;
    } catch {
      return null;
    }
  }

  function schedule() {
    if (stopped || timer) return;
    const now = Number(clock());
    if (!hasWork(now)) return;
    let delay = null;
    for (const hook of dueHooks) {
      const at = hookNextAt(hook, now);
      if (at !== null && at > now) delay = delay === null ? at - now : Math.min(delay, at - now);
    }
    timer = setTimeout(() => {
      timer = null;
      wake().catch(() => {});
    }, delay === null ? intervalMs : Math.max(1, delay));
    unrefIdleTimer(timer);
  }

  // Runs one cycle and re-arms the alarm when work remains. A wake never waits
  // for an earlier cycle: its active sends are skipped by row id, and anything
  // newly saved goes out at once.
  function wake(nowArg) {
    const run = Promise.resolve().then(() => runOnce(nowArg));
    cycles.add(run);
    run
      .then(
        () => {},
        () => {},
      )
      .finally(() => {
        cycles.delete(run);
        if (!stopped) schedule();
      });
    return run;
  }

  async function idle() {
    for (;;) {
      const pending = [...cycles, ...[...inFlight.values()].map((entry) => entry.promise)];
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
      if (cycles.size === 0 && inFlight.size === 0) return;
    }
  }

  function start() {
    if (!stopped) return;
    stopped = false;
    if (typeof center.subscribe === "function") {
      unsubscribe = center.subscribe(() => {
        if (stopped) return;
        wake().catch(warnWakeFailed);
      });
    }
    wake().catch(warnWakeFailed);
  }

  function stop() {
    stopped = true;
    if (unsubscribe) {
      unsubscribe();
      unsubscribe = null;
    }
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return {
    runOnce,
    drain,
    wake,
    idle,
    start,
    stop,
    hasWork,
    get running() {
      return !stopped;
    },
  };
}
