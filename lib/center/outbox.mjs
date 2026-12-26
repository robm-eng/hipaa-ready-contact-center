import { assertCommandType, commandIsAtMostOnce } from "./command-types.mjs";

export const LEASE_MS = 4000;
export const COMMAND_PREFIX = "cmd:";
export const RETRY_BASE_MS = 250;
export const MAX_RETRY_DELAY_MS = 2000;
export const MAX_ATTEMPTS = 6;
export const DEFAULT_EXPIRY_MS = 30000;
// Design section 3: hangup 30 s, stream 8 s, say/gather 3 s, DTMF 1 s.
export const EXPIRY_MS = {
  hangup: 30000,
  dial: 30000,
  transfer: 30000,
  stream_start: 8000,
  stream_stop: 8000,
  streaming_start: 8000,
  streaming_stop: 8000,
  playback_stop: 8000,
  record_start: 30000,
  record_pause: 30000,
  record_resume: 30000,
  record_stop: 30000,
  relay_control: 8000,
  speak: 3000,
  say: 3000,
  playback_start: 3000,
  gather: 3000,
  gather_stop: 8000,
  dtmf: 1000,
  send_dtmf: 1000,
};

export const DONE_PHASES = new Set([
  "sent",
  "failed",
  "failed_unknown",
  "superseded",
  "expired",
]);

const CONTROL_COMMANDS = new Set(["hold", "unhold", "mute", "unmute", "dtmf"]);
const RECORDING_COMMANDS = new Set([
  "record_start",
  "record_pause",
  "record_resume",
  "record_stop",
]);

function isRecordingRow(row) {
  if (!row || row.kind !== "command") return false;
  const type = row.command ?? row.params?.type;
  return RECORDING_COMMANDS.has(type);
}

function recordingRowCallId(row) {
  return row?.params?.sessionId ?? row?.callId ?? null;
}

// Cancels every not-yet-sent recording command for one call. A newer wish
// (or a stop after a refused pause) owns the call's recording from then on.
export function supersedePendingRecording(state, callId) {
  const changes = {};
  if (!callId) return changes;
  for (const row of allCommands(state)) {
    if (!isRecordingRow(row)) continue;
    if (row.phase !== "due") continue;
    if (recordingRowCallId(row) !== callId) continue;
    changes[commandKey(row.id)] = { ...cloneRow(row), phase: "superseded" };
  }
  return changes;
}

// Center events that follow a failed or expired saved row. Shared by the
// sender's failure path and Center's due turn so both paths emit the same
// facts (a failed dial, a control refusal, a possibly open hang-up).
export function failureFollowUps(row, rowAfter) {
  if (!row) return [];
  if (row.kind === "relay_control") {
    if (!rowAfter || !DONE_PHASES.has(rowAfter.phase)) return [];
    if (row.control) {
      return [
        {
          type: "call.confirmControl",
          callId: row.callId,
          control: row.control,
          ok: false,
          v: row.v ?? row.body?.v ?? null,
        },
      ];
    }
    return [{ type: "call.relayFailed", callId: row.callId, reason: "relay_failed" }];
  }
  if (row.kind !== "command") return [];
  const params = row.params ?? {};
  const type = row.command ?? params.type;
  const callId = params.sessionId ?? row.callId ?? null;
  if (!callId) return [];
  if (!rowAfter || !DONE_PHASES.has(rowAfter.phase)) return [];
  if (type === "dial") {
    if (!["failed", "failed_unknown", "expired"].includes(rowAfter.phase)) return [];
    return [
      {
        type: "call.dialFailed",
        callId,
        role: params.role ?? null,
        error: rowAfter.error ?? null,
        ...(rowAfter.detail ? { detail: rowAfter.detail } : {}),
      },
    ];
  }
  if (type === "hangup") {
    if (!["failed", "failed_unknown", "expired"].includes(rowAfter.phase)) return [];
    return [
      {
        type: "call.hangupPossiblyOpen",
        callId,
        callControlId: params.callControlId ?? null,
        callState: null,
        reason: rowAfter.error ?? "expired",
      },
    ];
  }
  if (RECORDING_COMMANDS.has(type)) {
    if (!["failed", "failed_unknown", "expired"].includes(rowAfter.phase)) return [];
    const refused = rowAfter.refused === true;
    return [
      {
        type: "call.recordingResult",
        callId,
        command: type,
        commandId: row.commandId ?? params.commandId ?? row.id ?? null,
        ok: false,
        ...(refused ? { refused: true } : { retry: true }),
        ...(rowAfter.error ? { error: rowAfter.error } : {}),
        leg: params.callControlId ?? params.leg ?? null,
      },
    ];
  }
  if (type === "bridge") {
    return [{ type: "call.commandFailed", callId, command: type }];
  }
  if (!CONTROL_COMMANDS.has(type)) return [];
  return [{ type: "call.confirmControl", callId, control: type, ok: false }];
}

export function commandKey(id) {
  return id.startsWith(COMMAND_PREFIX) ? id : `${COMMAND_PREFIX}${id}`;
}

export function isUnsentCommand(row) {
  return Boolean(row) && (row.phase === "due" || row.phase === "sending");
}

function commandName(spec) {
  if (typeof spec.command === "string") return spec.command;
  if (spec.command && typeof spec.command === "object") return spec.command.type ?? null;
  if (typeof spec.type === "string") return spec.type;
  return null;
}

// Commands that must never go twice: leg-creating commands, and commands
// Telnyx does not deduplicate whose repeat would act on a person twice.
function isAtMostOnce(spec) {
  if (spec.atMostOnce === true) return true;
  if (spec.atMostOnce === false) return false;
  return commandIsAtMostOnce(commandName(spec));
}

function validateCommandNames(spec, kind) {
  if (kind !== "command") return;
  const names = [];
  if (typeof spec.command === "string") names.push(spec.command);
  else if (spec.command && typeof spec.command === "object") names.push(spec.command.type ?? null);
  if (typeof spec.type === "string") names.push(spec.type);
  if (spec.params && typeof spec.params === "object" && spec.params.type !== undefined) {
    names.push(spec.params.type);
  }
  if (names.length === 0) names.push(null);
  for (const name of names) assertCommandType(name, { source: "enqueue" });
}

function cloneRow(row) {
  return row ? JSON.parse(JSON.stringify(row)) : row;
}

export function allCommands(state) {
  if (!state || typeof state !== "object") return [];
  const rows = [];
  for (const key in state) {
    if (!key.startsWith(COMMAND_PREFIX)) continue;
    const row = state[key];
    if (row && typeof row === "object") rows.push(row);
  }
  return rows.sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
}

export function unsentCommands(state) {
  return allCommands(state).filter(isUnsentCommand);
}

function isSoundBody(row) {
  return row?.kind === "relay_control" || row?.kind === "relay_warm";
}

function pendingSoundBody(state) {
  const pending = new Map();
  for (const row of allCommands(state)) {
    if (
      isSoundBody(row) &&
      row.callId &&
      (row.phase === "due" || row.phase === "sending") &&
      !row.atMostOnce
    ) {
      pending.set(row.callId, cloneRow(row));
    }
  }
  return pending;
}

// A state body supersedes any pending body for that call. A warm body only
// supersedes an older warm body, never a state body it could silently clear.
function supersedes(nextRow, oldRow) {
  if (nextRow.kind === "relay_control") return true;
  return oldRow?.kind === "relay_warm";
}

// Builds command rows with stable cmd_<seq> ids from meta.outboxSeq. A newer
// pending relay_control body for the same call supersedes the older one. A
// recording command carries the rule's own command_id (one per wish) and may
// wait delayMs before its first attempt; a newer recording command supersedes
// older not-yet-sent recording commands for the same call.
export function addCommands(state, specs = [], now) {
  const meta = state?.meta ?? {};
  let seq = Number(meta.outboxSeq ?? 0);
  // One addCommands call is one saved turn. Its first seq identifies the turn
  // on every row so the sender can keep same-turn waits narrow.
  const turn = seq + 1;
  const changes = {};
  const commands = [];
  const pendingBodies = pendingSoundBody(state);
  const pendingRecordings = new Map();
  for (const existing of allCommands(state)) {
    if (!isRecordingRow(existing) || existing.phase !== "due") continue;
    const callId = recordingRowCallId(existing);
    if (!callId) continue;
    const list = pendingRecordings.get(callId) ?? [];
    list.push(existing);
    pendingRecordings.set(callId, list);
  }

  for (const spec of specs) {
    seq += 1;
    const id = `cmd_${seq}`;
    const kind =
      spec.kind ?? (spec.body !== undefined ? "relay_control" : "command");
    validateCommandNames(spec, kind);
    const name = commandName(spec) ?? (kind === "relay_control" ? "relay_control" : null);
    const expiresAt =
      spec.expiresAt ?? now + (EXPIRY_MS[name] ?? DEFAULT_EXPIRY_MS);
    const explicitDelay = Number(spec.delayMs);
    const nextAttemptAt =
      Number.isFinite(explicitDelay) && explicitDelay > 0 ? now + explicitDelay : null;
    const row = {
      id,
      seq,
      kind,
      callId: spec.callId ?? null,
      body: spec.body === undefined ? null : cloneRow(spec.body),
      command: spec.command === undefined ? null : cloneRow(spec.command),
      params: spec.params === undefined ? null : cloneRow(spec.params),
      ...(spec.control === undefined ? {} : { control: spec.control }),
      commandId:
        typeof spec.commandId === "string" && spec.commandId.trim()
          ? spec.commandId
          : id,
      v: spec.v ?? null,
      atMostOnce: isAtMostOnce(spec),
      expiresAt,
      phase: "due",
      attempts: 0,
      leaseUntil: null,
      nextAttemptAt,
      result: null,
      turn,
      createdAt: now,
      sentAt: null,
    };
    if (isSoundBody(row) && row.callId && !row.atMostOnce) {
      const old = pendingBodies.get(row.callId);
      if (old && supersedes(row, old)) {
        const superseded = { ...old, phase: "superseded" };
        changes[commandKey(old.id)] = superseded;
        pendingBodies.delete(row.callId);
      }
      if (!pendingBodies.has(row.callId) || supersedes(row, pendingBodies.get(row.callId))) {
        pendingBodies.set(row.callId, row);
      }
    }
    if (isRecordingRow(row)) {
      const callId = recordingRowCallId(row);
      if (callId) {
        for (const old of pendingRecordings.get(callId) ?? []) {
          const key = commandKey(old.id);
          changes[key] = { ...(changes[key] ?? cloneRow(old)), phase: "superseded" };
        }
        pendingRecordings.set(callId, [row]);
      }
    }
    changes[commandKey(id)] = row;
    commands.push(row);
  }
  return { changes, commands, nextSeq: seq };
}

function dtmfCallId(row) {
  if (!row || row.kind !== "command") return null;
  const params = row.params ?? {};
  if ((row.command ?? params.type) !== "dtmf") return null;
  return params.sessionId ?? row.callId ?? null;
}

export function dueCommands(state, now, { leaseMs = LEASE_MS } = {}) {
  const rows = allCommands(state);
  // Pressed digits keep their order: only the earliest unsent digit for a
  // call may go, so a repeated digit is never overtaken by a later one.
  const firstDtmf = new Map();
  for (const row of rows) {
    if (DONE_PHASES.has(row.phase)) continue;
    if (row.expiresAt !== null && row.expiresAt !== undefined && now >= row.expiresAt) continue;
    const callId = dtmfCallId(row);
    if (callId && !firstDtmf.has(callId)) firstDtmf.set(callId, row.id);
  }
  return rows.filter((row) => {
    if (row.expiresAt !== null && row.expiresAt !== undefined && now >= row.expiresAt) {
      return false;
    }
    if (row.nextAttemptAt !== null && row.nextAttemptAt !== undefined && now < row.nextAttemptAt) {
      return false;
    }
    const callId = dtmfCallId(row);
    if (callId && firstDtmf.get(callId) !== row.id) return false;
    if (row.phase === "due") return true;
    if (row.phase === "sending" && !row.atMostOnce) {
      return Number(row.leaseUntil ?? 0) <= now;
    }
    return false;
  });
}

export function beginSend(row, now, { leaseMs = LEASE_MS } = {}) {
  if (!row || DONE_PHASES.has(row.phase)) return null;
  if (row.expiresAt !== null && row.expiresAt !== undefined && now >= row.expiresAt) {
    return null;
  }
  if (row.nextAttemptAt !== null && row.nextAttemptAt !== undefined && now < row.nextAttemptAt) {
    return null;
  }
  if (row.phase === "due") {
    return {
      ...cloneRow(row),
      phase: "sending",
      attempts: Number(row.attempts ?? 0) + 1,
      leaseUntil: now + leaseMs,
      nextAttemptAt: null,
    };
  }
  if (row.phase === "sending") {
    if (row.atMostOnce) return null;
    if (Number(row.leaseUntil ?? 0) > now) return null;
    return {
      ...cloneRow(row),
      phase: "sending",
      attempts: Number(row.attempts ?? 0) + 1,
      leaseUntil: now + leaseMs,
      nextAttemptAt: null,
    };
  }
  return null;
}

export function staleAtMostOnce(state, now) {
  return allCommands(state).filter(
    (row) =>
      row.atMostOnce &&
      row.phase === "sending" &&
      Number(row.leaseUntil ?? 0) <= now,
  );
}

// Rows past their expiry leave the due pool for good.
export function expireCommands(state, now) {
  const changes = {};
  for (const row of allCommands(state)) {
    if (DONE_PHASES.has(row.phase)) continue;
    if (row.expiresAt !== null && row.expiresAt !== undefined && now >= row.expiresAt) {
      changes[commandKey(row.id)] = {
        ...cloneRow(row),
        phase: "expired",
        leaseUntil: null,
        nextAttemptAt: null,
      };
    }
  }
  return changes;
}

// An at-most-once send whose lease ran out may have reached Telnyx. It is
// unknown, never sent again.
export function staleAtMostOnceChanges(state, now) {
  const changes = {};
  for (const row of staleAtMostOnce(state, now)) {
    changes[commandKey(row.id)] = {
      ...cloneRow(row),
      phase: "failed_unknown",
      error: row.error ?? "lease_expired",
      leaseUntil: null,
      nextAttemptAt: null,
    };
  }
  return changes;
}

export function markResult(row, outcome = {}, now) {
  if (!row) return null;
  if (row.phase === "sent") return cloneRow(row);
  const { ok = false, unknown = false, error = null, result = null, terminal = false } = outcome;
  const refused = outcome.refused === true;
  // A repeatable row sent straight from its saved turn (no beginSend claim)
  // is still in phase "due"; this result is its attempt.
  const attempts =
    row.phase === "due" ? Number(row.attempts ?? 0) + 1 : Number(row.attempts ?? 0);
  if (ok) {
    return {
      ...cloneRow(row),
      attempts,
      phase: "sent",
      result,
      error: null,
      leaseUntil: null,
      sentAt: now,
    };
  }
  const expired =
    row.expiresAt !== null &&
    row.expiresAt !== undefined &&
    now >= row.expiresAt;
  if (expired) {
    return {
      ...cloneRow(row),
      attempts,
      phase: "expired",
      result,
      error,
      leaseUntil: null,
      nextAttemptAt: null,
      ...(refused ? { refused: true } : {}),
    };
  }
  const explicitDelay = Number(outcome.delayMs);
  const delay = Number.isFinite(explicitDelay) && outcome.delayMs !== null && outcome.delayMs !== undefined
    ? Math.max(0, explicitDelay)
    : Math.min(MAX_RETRY_DELAY_MS, RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1));
  // An at-most-once dial refused with 429/90103/10011 was not placed, so it
  // may wait as Telnyx asked and send the same command_id again; a timeout or
  // 5xx stays final (reliability page: do not repeat a timed-out dial POST).
  if (row.atMostOnce && !terminal && outcome.retryAtMostOnce === true) {
    if (row.expiresAt !== null && row.expiresAt !== undefined && now + delay >= row.expiresAt) {
      return {
        ...cloneRow(row),
        attempts,
        phase: "expired",
        result,
        error: error ?? "expired",
        leaseUntil: null,
        nextAttemptAt: null,
        ...(refused ? { refused: true } : {}),
      };
    }
    return {
      ...cloneRow(row),
      attempts,
      phase: "due",
      result,
      error,
      leaseUntil: null,
      nextAttemptAt: now + delay,
      ...(refused ? { refused: true } : {}),
    };
  }
  if (row.atMostOnce || terminal) {
    // A clear refusal (unknown=false) is failed; only no answer is unknown.
    return {
      ...cloneRow(row),
      attempts,
      phase: unknown ? "failed_unknown" : "failed",
      result,
      error,
      leaseUntil: null,
      nextAttemptAt: null,
      ...(refused ? { refused: true } : {}),
    };
  }
  const isHangup = row.kind === "command" && (row.command ?? row.params?.type) === "hangup";
  if (attempts >= MAX_ATTEMPTS && !isHangup) {
    return {
      ...cloneRow(row),
      attempts,
      phase: "failed",
      result,
      error: error ?? "max_attempts",
      leaseUntil: null,
      nextAttemptAt: null,
      ...(refused ? { refused: true } : {}),
    };
  }
  // A hang-up keeps trying with the same command_id until its 30 s window
  // ends; once the next backoff would pass the window, mark it expired now so
  // the possibly-open follow-up always runs.
  if (
    isHangup &&
    row.expiresAt !== null &&
    row.expiresAt !== undefined &&
    now + delay >= row.expiresAt
  ) {
    return {
      ...cloneRow(row),
      attempts,
      phase: "expired",
      result,
      error: error ?? "expired",
      leaseUntil: null,
      nextAttemptAt: null,
      ...(refused ? { refused: true } : {}),
    };
  }
  return {
    ...cloneRow(row),
    attempts,
    phase: "due",
    result,
    error,
    leaseUntil: null,
    nextAttemptAt: now + delay,
    ...(refused ? { refused: true } : {}),
  };
}
