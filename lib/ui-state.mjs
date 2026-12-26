// Pure view helpers shared by the contact-center workspace. Keeping these out
// of the React components makes the dashboard behavior easy to test without a
// browser.

export const OPEN_CALL_STATES = [
  "initiating",
  "agent_ringing",
  "agent_answered",
  "customer_dialing",
  "bridged",
  "held",
  "transferring",
];

export const finished = (call) =>
  Boolean(call) && ["ended", "transferred"].includes(call.state);

export const needsWrap = (call) =>
  finished(call) &&
  !call.reconciled_at &&
  !call.disposition &&
  (call.state === "transferred" || Boolean(call.connected_at));

// A finished part on a transfer call still needs its person's outcome form.
export const partAwaitingOutcome = (call) =>
  Boolean(call) &&
  Array.isArray(call.parts) &&
  call.parts.some((part) => part.ended_at != null && part.outcome == null);

// Everything still on the desk: ringing, waiting, active, held, or in wrap-up,
// including a transfer call kept live until every part has an outcome.
export const liveCall = (call) =>
  Boolean(call) &&
  (!finished(call) ||
    call.hangup_possibly_open === true ||
    needsWrap(call) ||
    partAwaitingOutcome(call));

// Merge finished calls fetched for the current screen into the live snapshot.
// Live rows win on a duplicate id; order matches the engine snapshot.
export function mergeSnapshotWithFinished(snapshot, parts = []) {
  const calls = new Map();
  const legs = new Map();
  const callbacks = new Map();
  for (const call of snapshot?.calls ?? []) calls.set(call.id, call);
  for (const leg of snapshot?.legs ?? []) legs.set(leg.id, leg);
  for (const callback of snapshot?.callbacks ?? []) callbacks.set(callback.id, callback);
  for (const part of parts) {
    if (!part) continue;
    for (const call of part.calls ?? [])
      if (!calls.has(call.id)) calls.set(call.id, call);
    for (const leg of part.legs ?? []) if (!legs.has(leg.id)) legs.set(leg.id, leg);
    for (const callback of part.callbacks ?? [])
      if (!callbacks.has(callback.id)) callbacks.set(callback.id, callback);
  }
  return {
    ...snapshot,
    calls: [...calls.values()].sort((a, b) =>
      String(b.created_at).localeCompare(String(a.created_at)),
    ),
    legs: [...legs.values()],
    callbacks: [...callbacks.values()].sort((a, b) =>
      String(b.created_at).localeCompare(String(a.created_at)),
    ),
  };
}

// Fetch one finished-calls scope. A failed request is retried once after a
// short pause so History/Supervisor can tell "still loading", "failed", and
// "no calls" apart instead of silently showing an empty list.
export async function fetchFinishedScope(
  url,
  { request, retryMs = 1000, wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {},
) {
  let lastError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const data = await request(url);
      return { ok: true, data };
    } catch (error) {
      lastError = error;
      if (attempt === 0) await wait(retryMs);
    }
  }
  return { ok: false, error: lastError };
}

// The staff name on a finished call, as History shows it. A scoped agent
// view only carries their own staff row, so a call they handed to someone
// else falls back to the name saved on the call's transfer part.
export function callOwnerName(staff = [], call = null) {
  if (!call) return "Unassigned";
  const direct = (staff ?? []).find((a) => a.id === call.agent_id)?.display_name;
  if (direct) return direct;
  const part = Array.isArray(call.parts)
    ? call.parts.find((p) => p && p.agent_id === call.agent_id && p.name)
    : null;
  return part?.name || "Unassigned";
}

export function callStateLabel(call) {
  if (!call) return "Ready";
  if (call.state === "queued") return "Waiting in line";
  if (call.state === "initiating" || call.state === "agent_ringing") return "Ringing staff phone";
  if (call.state === "agent_answered") return "Staff answered";
  if (call.state === "customer_dialing") return "Dialing caller";
  if (call.state === "bridged") return "Connected";
  if (call.state === "held") return "On hold";
  if (call.state === "transferring") return "Transferring";
  if (call.state === "ended" || call.state === "transferred") return "Wrap-up";
  return call.state;
}

export function initials(name) {
  const parts = String(name ?? "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

function mergeRows(existing = [], incoming = []) {
  const byId = new Map();
  for (const row of existing) if (row?.id !== undefined) byId.set(String(row.id), row);
  for (const row of incoming) {
    if (row?.id === undefined) continue;
    byId.set(String(row.id), row);
  }
  return [...byId.values()];
}

export const HELD_PRESS_MS = 5000;

function heldAnswerNotSaved(state) {
  const agents = state?.snapshot?.agents ?? [];
  return agents.some((agent) => agent?.softphone_notice?.code === "answer_not_saved");
}

function heldPressOf(state) {
  const held = state?.heldPress;
  if (!held || typeof held !== "object") return null;
  const version = Number(held.version ?? state?.version);
  const until = Number(held.until);
  return {
    pressId: held.pressId ?? null,
    version: Number.isFinite(version) ? version : Number(state?.version),
    until: Number.isFinite(until) ? until : null,
  };
}

function stampHeldPress(state, previous) {
  const held = state?.heldPress;
  if (!held || typeof held !== "object") return state;
  const version = Number(held.version ?? state?.version);
  const until = Number(held.until);
  return {
    ...state,
    heldPress: {
      pressId: held.pressId ?? null,
      version: Number.isFinite(version) ? version : Number(state?.version),
      until: Number.isFinite(until) ? until : Date.now() + HELD_PRESS_MS,
    },
  };
}

// Applies one server answer to the desk state. An answer older than the state
// already on screen never overwrites it; a partial press answer merges only
// the rows it carries and waits for the normal refresh to bring the rest;
// "unchanged" keeps the last state as it is. After a held Answer press the
// press result stays on screen until a state with a newer version arrives,
// 5 s pass, or an answer-not-saved notice appears, so an equal-version poll
// cannot turn Connected back to ringing before the save lands.
export function applyDeskState(previous, incoming) {
  if (!incoming || typeof incoming !== "object") return previous;
  const previousVersion = Number(previous?.version);
  const incomingVersion = Number(incoming?.version);
  if (
    previous &&
    Number.isFinite(previousVersion) &&
    Number.isFinite(incomingVersion) &&
    incomingVersion < previousVersion
  ) {
    return previous;
  }
  if (incoming.unchanged === true) {
    if (!previous) return previous;
    return {
      ...previous,
      ...(Number.isFinite(incomingVersion) ? { version: incomingVersion } : {}),
      ...(incoming.viewer ? { viewer: incoming.viewer } : {}),
    };
  }
  const previousHeld = heldPressOf(previous);
  if (
    previousHeld &&
    incoming.heldPress === undefined &&
    !heldAnswerNotSaved(incoming) &&
    !(
      Number.isFinite(incomingVersion) &&
      Number.isFinite(Number(previousHeld.version)) &&
      incomingVersion > Number(previousHeld.version)
    ) &&
    !(previousHeld.until !== null && Date.now() >= previousHeld.until)
  ) {
    return previous;
  }
  if (incoming.partial === true) {
    if (!previous?.snapshot) return previous;
    const snapshot = previous.snapshot;
    const part = incoming.snapshot ?? {};
    const removedCallIds = new Set((incoming.removedCallIds ?? []).map(String));
    const removedCallbackIds = new Set(
      (incoming.removedCallbackIds ?? []).map(String),
    );
    const agentId =
      part.agents?.[0]?.id ??
      incoming.agentId ??
      incoming.viewer?.agentId ??
      previous.viewer?.agentId ??
      null;
    const existingCallbacks = snapshot.callbacks ?? [];
    const keptCallbacks = agentId
      ? existingCallbacks.filter(
          (callback) =>
            callback.agent_id !== agentId && callback.offered_agent_id !== agentId,
        )
      : existingCallbacks;
    const callbacksWithPart = part.callbacks
      ? mergeRows(keptCallbacks, part.callbacks)
      : existingCallbacks;
    const merged = {
      ...snapshot,
      calls: (part.calls ? mergeRows(snapshot.calls, part.calls) : snapshot.calls ?? []).filter(
        (call) => !removedCallIds.has(String(call.id)),
      ),
      legs: (part.legs ? mergeRows(snapshot.legs, part.legs) : snapshot.legs ?? []).filter(
        (leg) => !removedCallIds.has(String(leg.work_item_id)),
      ),
      agents: part.agents ? mergeRows(snapshot.agents, part.agents) : snapshot.agents ?? [],
      callbacks: callbacksWithPart.filter(
        (callback) => !removedCallbackIds.has(String(callback.id)),
      ),
    };
    const { partial: _partial, snapshot: _snapshot, ...rest } = incoming;
    return stampHeldPress(
      {
        ...previous,
        ...rest,
        ...(incoming.viewer ? { viewer: incoming.viewer } : {}),
        snapshot: merged,
      },
      previous,
    );
  }
  let next = previous
    ? { ...incoming, ...(incoming.viewer ? {} : { viewer: previous.viewer }) }
    : incoming;
  if (next.heldPress !== undefined) {
    next = stampHeldPress(next, previous);
  } else if (previous?.heldPress !== undefined) {
    const { heldPress: _held, ...clean } = next;
    next = clean;
  }
  return next;
}

// Serial coordination for the desk state reader and command poster.
// - A read is allowed while a command is pending so a confirmed server
//   publish can reach the screen early.
// - Reads started before a command result, or superseded by a command finish,
//   are discarded through the serial token.
// - A command still requires the previous read to have succeeded (unblocked).
export function createDeskSync() {
  let serial = 0;
  let reading = false;
  let dirty = false;
  let lock = false;
  let blocked = true;
  let commandFailed = false;
  let expired = false;
  let idleWaiters = [];
  const releaseIdle = () => {
    if (!idleWaiters.length) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  };
  return {
    isExpired: () => expired,
    block() {
      blocked = true;
    },
    clearBlocked() {
      blocked = false;
      commandFailed = false;
    },
    isBlocked: () => blocked,
    expire() {
      blocked = true;
      commandFailed = true;
      expired = true;
      releaseIdle();
    },
    invalidate() {
      serial += 1;
    },
    beginRead() {
      if (expired) return null;
      if (reading) {
        dirty = true;
        return null;
      }
      reading = true;
      return serial;
    },
    isCurrent(token) {
      return token === serial;
    },
    isReading: () => reading,
    readIdle() {
      if (!reading) return Promise.resolve();
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
    endRead() {
      reading = false;
      releaseIdle();
      if (!dirty) return false;
      dirty = false;
      return true;
    },
    beginCommand({ allowStale = false } = {}) {
      // A stale page from a failed read may still try a press (the server
      // answers in plain words); after a failed command the desk waits for a
      // fresh read to succeed before accepting the next one.
      if (lock || (blocked && !(allowStale && !commandFailed))) return false;
      lock = true;
      serial += 1;
      return true;
    },
    commandApplied() {
      serial += 1;
    },
    endCommand() {
      lock = false;
      blocked = true;
      commandFailed = true;
      serial += 1;
      dirty = false;
    },
    // A successful command already applied the server's reply to the screen,
    // so the desk can accept the next press at once without waiting for a
    // fresh read. Failures still use endCommand() and wait for a read.
    succeedCommand() {
      lock = false;
      blocked = false;
      commandFailed = false;
      serial += 1;
    },
  };
}

// After a command ends, a read that was already in flight predates the command
// and will be discarded. Wait for it to finish, then run a read that starts
// after the command before the caller clears its pending state.
export async function finishDeskCommand(sync, refresh) {
  while (!sync.isExpired() && sync.isReading()) await sync.readIdle();
  await refresh();
}
