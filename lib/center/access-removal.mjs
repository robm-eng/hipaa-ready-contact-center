// Pure record transforms for removing a person during calls and for dropping
// supervision when a role change takes listen, coach or join away.
// No storage, network, clock or Date.now() here: Center passes now and saves
// the returned changes and command specs in the same turn. All call/transfer
// rules live in lib/transfers.mjs (removeStaffFromCall); this file runs those
// rules on an engine copy and executes their commands through the same table
// as the transfers adapter.
import { relayWanted, removeStaffFromCall } from "../transfers.mjs";
import { onCallChanged, removalLog } from "../supervision.mjs";
import { captureEngineRecords, engineFromCallRecords } from "./engine-turn.mjs";
import { toCommandSpec } from "./lines.mjs";
import { runTransferCommands } from "./transfers.mjs";

const iso = (ms) => new Date(ms).toISOString();
const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function diffRecords(before, after) {
  const changes = {};
  const keys = [];
  for (const key of Object.keys(after)) {
    if (same(before[key], after[key])) continue;
    changes[key] = clone(after[key]);
    keys.push(key);
  }
  return { changes, keys };
}

function runCommands(engine, callId, commands, now, outbox) {
  const ctx = { engine, callId, now, events: [], notices: [] };
  outbox.push(...runTransferCommands(ctx, commands ?? []).map(toCommandSpec));
}

// Removing staff can end or requeue a call or take away a coach/join target.
// Let the supervision rules settle every remaining session and rebuild the
// single body command before the removal's commands run.
function reconcileSupervision(call, commands, now) {
  if (!Array.isArray(call?.supervision) || call.supervision.length === 0) {
    return { call, commands, log: [] };
  }
  const changed = onCallChanged(call, { now });
  if (!changed?.ok || changed.saveFirst !== true) {
    return { call, commands, log: [] };
  }
  const next = changed.call;
  let hasBody = false;
  const nextCommands = (commands ?? []).map((cmd) => {
    if (cmd?.t !== "body") return cmd;
    hasBody = true;
    return { ...cmd, body: relayWanted(next) };
  });
  if (!hasBody && (changed.commands ?? []).some((cmd) => cmd?.t === "body")) {
    nextCommands.push({ t: "body", body: relayWanted(next) });
  }
  return { call: next, commands: nextCommands, log: changed.log ?? [] };
}

export function applyStaffRemoval(state, { staffId, now }) {
  const engine = engineFromCallRecords(state);
  const before = captureEngineRecords(engine);
  const initial = engine.snapshot({ view: false });
  const callbacksById = new Map(initial.callbacks.map((callback) => [callback.id, callback]));
  const outbox = [];
  const affectedCallIds = [];
  const log = [];
  const requeuedCallbacks = new Set();
  const stamp = iso(now);

  for (const rawCall of initial.calls) {
    const callbackId = rawCall.callback_id ?? null;
    const callback = callbackId ? callbacksById.get(callbackId) ?? null : null;
    const result = removeStaffFromCall(rawCall, {
      staffId,
      now,
      reason: "removed",
      callback,
    });
    if (!result.ok) continue;
    const lostLog = removalLog(rawCall.id, rawCall.supervision, result.call?.supervision, { now });
    const reconciled = reconcileSupervision(result.call, result.commands ?? [], now);
    const call = reconciled.call;
    const callChanged = !same(call, rawCall);
    const commands = reconciled.commands;
    if (!callChanged && !commands.length) continue;
    engine.replaceRecords({ calls: [call] });
    runCommands(engine, call.id, commands, now, outbox);
    if (callChanged) affectedCallIds.push(call.id);
    log.push(...lostLog, ...reconciled.log);
    const finalCall = engine.callById(call.id) ?? call;
    if (finalCall.state === "queued" && finalCall.callback_id) {
      requeuedCallbacks.add(finalCall.callback_id);
    }
  }

  for (const rawCallback of engine.snapshot({ view: false }).callbacks) {
    const callback = clone(rawCallback);
    let changed = false;
    if (callback.offered_agent_id === staffId) {
      callback.offered_agent_id = null;
      callback.offer_expires_at = null;
      callback.updated_at = stamp;
      changed = true;
    }
    if (callback.status === "calling" && callback.agent_id === staffId) {
      callback.agent_id = null;
      callback.updated_at = stamp;
      if (!requeuedCallbacks.has(callback.id)) {
        callback.status = "pending";
        callback.call_id = null;
        callback.offered_agent_id = null;
        callback.offer_expires_at = null;
        if (!callback.order_since) callback.order_since = callback.waiting_since ?? stamp;
      }
      changed = true;
    }
    if (changed) engine.replaceRecords({ callbacks: [callback] });
  }

  const agent = engine.getAgent(staffId);
  if (agent && typeof agent === "object") {
    engine.replaceRecords({
      agents: [
        {
          ...clone(agent),
          status: "Offline",
          pending_status: null,
          updated_at: stamp,
        },
      ],
    });
  }

  const after = captureEngineRecords(engine);
  const { changes, keys } = diffRecords(before, after);
  return { changes, keys, commands: outbox, affectedCallIds, log };
}

export function applySupervisionDrop(state, { staffId, now, rights = null, reason = "access_removed" }) {
  const engine = engineFromCallRecords(state);
  const before = captureEngineRecords(engine);
  const initial = engine.snapshot({ view: false });
  const outbox = [];
  const affectedCallIds = [];
  const log = [];

  for (const rawCall of initial.calls) {
    if (rawCall.state === "ended") continue;
    const result = removeStaffFromCall(rawCall, {
      staffId,
      now,
      reason,
      supervisionOnly: true,
      supervisionRights: rights,
    });
    if (!result.ok) continue;
    const lostLog = removalLog(rawCall.id, rawCall.supervision, result.call?.supervision, {
      now,
      reason,
    });
    const reconciled = reconcileSupervision(result.call, result.commands ?? [], now);
    const call = reconciled.call;
    const callChanged = !same(call, rawCall);
    const commands = reconciled.commands;
    if (!callChanged && !commands.length) continue;
    engine.replaceRecords({ calls: [call] });
    runCommands(engine, call.id, commands, now, outbox);
    if (callChanged) affectedCallIds.push(call.id);
    log.push(...lostLog, ...reconciled.log);
  }

  const after = captureEngineRecords(engine);
  const { changes, keys } = diffRecords(before, after);
  return { changes, keys, commands: outbox, affectedCallIds, log };
}
