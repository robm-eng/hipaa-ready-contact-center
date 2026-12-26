// Center adapter for the pure call recording rules. One call's live state is
// `call.recording`; settings come from the Center record `recording:settings`
// (`{ recordCalls, noticeText, version }`, missing means off). Commands are
// converted to saved outbox specs here so turn plans only deal in records.
import {
  recordingRules,
  recordingSettingsFromRecord,
} from "../recording/call-rules.mjs";
import { newId } from "../ids.mjs";
import { relayWanted } from "../transfers.mjs";
import { onCallChanged } from "../supervision.mjs";
import { appendAudit } from "./audit.mjs";
import { toCommandSpec } from "./lines.mjs";

// The Center keeps one small record so a call can decide whether to record
// without asking anyone: recording:settings {recordCalls, noticeText, version}.
// The SQL settings row is the source of truth; the recording due hook submits
// this one event at start and whenever the setting changes.
const RECORD_KEY = "recording:settings";

function cleanText(value) {
  return String(value ?? "").trim().slice(0, 400);
}

export function recordingSettingsPlan(state, event) {
  const source = event.record && typeof event.record === "object" ? event.record : event;
  const recordCalls = source.recordCalls === true;
  const noticeText = recordCalls ? cleanText(source.noticeText) : "";
  const current =
    state[RECORD_KEY] && typeof state[RECORD_KEY] === "object" ? state[RECORD_KEY] : null;
  const currentVersion = Number.isInteger(current?.version) ? current.version : 0;
  const unchanged =
    current &&
    current.recordCalls === recordCalls &&
    current.noticeText === noticeText &&
    currentVersion > 0;
  const record = unchanged
    ? { recordCalls: current.recordCalls, noticeText: current.noticeText, version: currentVersion }
    : {
        recordCalls,
        noticeText,
        version: Math.max(0, currentVersion) + 1,
      };
  return {
    changes: { [RECORD_KEY]: record },
    commands: [],
    result: { record: { ...record }, changed: !unchanged },
  };
}

export { RECORD_KEY as RECORDING_SETTINGS_KEY };

function noop(result = { ok: true, ignored: true }) {
  return { changes: {}, keys: [], commands: [], result, recording: null };
}

function legsForCall(state, callId, history) {
  if (!state?.[`call:${callId}`] && history?.call) {
    return Array.isArray(history.legs) ? history.legs : [];
  }
  const legs = [];
  for (const [key, value] of Object.entries(state ?? {})) {
    if (!key.startsWith("leg:") || !value || typeof value !== "object") continue;
    if (value.work_item_id === callId) legs.push(value);
  }
  return legs;
}

function withTime(event, now) {
  const at = event?.at ?? event?.now ?? now;
  return { ...(event ?? {}), at };
}

function sameRecording(a, b) {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

// Runs the pure rules over one stored call record (live `call:<id>` or a
// finished `history:<id>`) and returns record changes plus outbox specs.
export function applyCallRecording(state, callId, event, now) {
  if (!callId) return noop();
  const liveKey = `call:${callId}`;
  const historyKey = `history:${callId}`;
  const live =
    state?.[liveKey] && typeof state[liveKey] === "object" ? state[liveKey] : null;
  const history =
    state?.[historyKey] && typeof state[historyKey] === "object" ? state[historyKey] : null;
  const call = live ?? (history?.call && typeof history.call === "object" ? history.call : null);
  if (!call) return noop();
  const legs = legsForCall(state, callId, history);
  const settings = recordingSettingsFromRecord(state);
  const outcome = recordingRules(call, legs, withTime(event, now), settings);
  const recording = outcome?.recording ?? null;
  const changes = {};
  const keys = [];
  if (outcome?.changes && Object.prototype.hasOwnProperty.call(outcome.changes, "recording")) {
    if (live) {
      changes[liveKey] = { ...live, recording };
      keys.push(liveKey);
    } else if (history?.call) {
      changes[historyKey] = { ...history, call: { ...history.call, recording } };
      keys.push(historyKey);
    }
  }
  const commands = (outcome?.commands ?? []).map(toCommandSpec);
  if (live) {
    const updated = changes[liveKey] ?? live;
    if (Array.isArray(updated?.supervision) && updated.supervision.length > 0) {
      const synced = onCallChanged(updated, { now });
      if (synced?.ok && synced.saveFirst === true) {
        changes[liveKey] = synced.call;
        if (!keys.includes(liveKey)) keys.push(liveKey);
        if ((synced.commands ?? []).some((cmd) => cmd?.t === "body")) {
          commands.push({ kind: "relay_control", callId, body: relayWanted(synced.call) });
        }
        for (const row of synced.log ?? []) appendAudit(state, changes, keys, row, now);
      }
    }
  }
  return {
    changes,
    keys,
    commands,
    recording,
    outcome,
    result: {
      ok: true,
      ...(recording ? { recording } : {}),
      ...(outcome?.retryAt ? { retryAt: outcome.retryAt } : {}),
    },
  };
}

// Runs the pure rules against the in-memory engine for one turn and writes
// `call.recording` back before the engine snapshot, so the change saves in
// the same turn as the call event (Answer, hold, hang-up, ...).
export function applyRecordingToEngine(engine, state, callId, event, now) {
  const call = callId ? engine.callById(callId) : null;
  if (!call) return { commands: [], recording: null, changed: false, retryAt: null };
  const legs = engine.legsForCall?.(callId) ?? [];
  const settings = recordingSettingsFromRecord(state);
  const outcome = recordingRules(call, legs, withTime(event, now), settings);
  const recording = outcome?.recording ?? null;
  const hasRecordingChange = Boolean(
    outcome?.changes && Object.prototype.hasOwnProperty.call(outcome.changes, "recording"),
  );
  let changed = false;
  if (hasRecordingChange && !sameRecording(call.recording, recording)) {
    engine.replaceRecords({ calls: [{ ...call, recording }] });
    changed = true;
  }
  const commands = (outcome?.commands ?? []).map(toCommandSpec);
  return {
    commands,
    recording,
    outcome,
    changed,
    retryAt: outcome?.retryAt ?? null,
  };
}

// A saved recording command's result (accepted, refused, expired): the pure
// rules decide what Telnyx accepted, schedule a pause/stop retry, or mark a
// failed start. Never touches Telnyx directly.
export function recordingResultPlan(state, event, now) {
  const callId = event?.callId ?? null;
  if (!callId) return noop();
  const mapped = {
    type: "record_result",
    command: event.command ?? event.action ?? null,
    ok: event.ok === true,
    ...(event.refused === true ? { refused: true } : {}),
    ...(event.retry === true ? { retry: true } : {}),
    ...(event.permanent === true ? { permanent: true } : {}),
    ...(event.attempt !== undefined ? { attempt: event.attempt } : {}),
    at: event.at ?? event.now ?? now,
    ...(event.leg ? { leg: event.leg } : {}),
    ...(event.seq !== undefined ? { seq: event.seq } : {}),
  };
  return applyCallRecording(state, callId, mapped, now);
}

// A call.recording.error webhook: the file was lost (upload refused), the call
// itself is untouched. Only the call's recording state becomes failed.
export function recordingErrorPlan(state, event, now) {
  const callId = event?.callId ?? null;
  if (!callId) return noop({ ok: true, ignored: true });
  return applyCallRecording(
    state,
    callId,
    {
      type: "recording_error",
      at: event.at ?? event.now ?? now,
      ...(event.reason ? { reason: event.reason } : {}),
    },
    now,
  );
}

export function recordingPlans() {
  return {
    "recording.settings": recordingSettingsPlan,
    "call.recordingResult": recordingResultPlan,
    "call.recordingError": recordingErrorPlan,
  };
}

function callerLegOf(call, legs) {
  const list = Array.isArray(legs) ? legs : [];
  return (
    list.find(
      (leg) =>
        leg &&
        (leg.work_item_id == null || !call?.id || leg.work_item_id === call.id) &&
        String(leg.leg_role ?? leg.role ?? "").toLowerCase() === "customer",
    ) ?? null
  );
}

function recordingTurnView(call, legs) {
  const transfer = call?.transfer ?? null;
  const leg = callerLegOf(call, legs);
  const outbound = String(call?.direction ?? "inbound").toLowerCase() === "outbound";
  const blockedLeg = Boolean(
    leg &&
      (leg.machine_detected === true ||
        leg.machine === true ||
        leg.state === "failed" ||
        leg.state === "ended"),
  );
  const machineCall =
    call?.machine_detected === true ||
    call?.answered_by_machine === true ||
    call?.failed === true;
  const customerAnswered =
    outbound &&
    Boolean(leg && leg.state === "answered") &&
    !blockedLeg &&
    !machineCall &&
    !["ended", "transferred"].includes(call?.state);
  const connected =
    (Boolean(call?.connected_at) ||
      ["bridged", "held"].includes(call?.state) ||
      customerAnswered) &&
    !machineCall &&
    !(leg && (leg.machine_detected === true || leg.machine === true || leg.state === "failed"));
  const consulting = Boolean(
    transfer &&
      !transfer.handed_off_at &&
      transfer.state === "consulting" &&
      transfer.kind === "talk_first",
  );
  const waiting = Boolean(
    connected && !call?.agent_id && ["queued", "agent_ringing"].includes(call?.state),
  );
  const held = call?.state === "held" || call?.held === true;
  const staffPaused =
    typeof call?.recording_staff_paused === "boolean"
      ? call.recording_staff_paused
      : call?.staff_paused === true || call?.recording?.staff_paused === true;
  return {
    connected,
    holdPaused: held || consulting || waiting,
    staffPaused,
    leg,
    closed: Boolean(
      leg &&
        leg.state === "ended" &&
        leg.possibly_open !== true &&
        call?.hangup_possibly_open !== true &&
        (call?.hangup_confirmed_at || leg.hangup_confirmed === true),
    ),
  };
}

// One comparison for the end of a call turn: before/after call and legs in,
// one rules event or null. Every recording change (start, hold, private talk,
// waiting for the next person, staff pause, really closed caller leg, outside
// transfer) comes from here; single call events never call the rules.
export function recordingTurnEvent(beforeCall, afterCall, beforeLegs, afterLegs, type, event) {
  if (!beforeCall || !afterCall) return null;
  const before = recordingTurnView(beforeCall, beforeLegs);
  const after = recordingTurnView(afterCall, afterLegs);
  const rec = beforeCall.recording ?? null;
  const at = event?.at ?? event?.now ?? null;
  if (!rec && !after.connected) return null;
  if (!rec) {
    if (before.connected || !after.connected) return null;
    return {
      type: "answer",
      who: String(afterCall.direction ?? "inbound").toLowerCase() === "outbound" ? "customer" : "staff",
      leg: after.leg?.call_control_id ?? null,
      held: after.holdPaused,
      ...(at != null ? { at } : {}),
    };
  }
  if (!after.closed && before.closed) return null;
  const closedNow =
    after.closed &&
    (!before.closed ||
      type === "call.hangupReceived" ||
      type === "call.hangupConfirmed" ||
      type === "call.hangupPossiblyOpen");
  if (closedNow) {
    const confirmed =
      afterCall.hangup_confirmed_at || after.leg?.hangup_confirmed === true || type === "call.hangupReceived";
    if (confirmed) {
      return { type: "leg_closed", leg: after.leg?.call_control_id ?? null, ...(at != null ? { at } : {}) };
    }
  }
  // A call that has ended (hang-up requested) is not unheld or resumed: the
  // recording stays as it is until the caller leg is confirmed closed, then
  // leg_closed stops it. Otherwise ending a held call would send record_resume
  // to a call Telnyx no longer accepts commands for.
  if (afterCall.state === "ended") return null;
  const transfer = afterCall.transfer ?? null;
  const wasTransfer = beforeCall.transfer ?? null;
  const outsideLive =
    (transfer && transfer.target?.kind === "outside" && transfer.state === "outside_live") ||
    afterCall.state === "transferred" ||
    Boolean(afterCall.outside_live_at && !beforeCall.outside_live_at);
  const wasOutside =
    (wasTransfer && wasTransfer.target?.kind === "outside" && wasTransfer.state === "outside_live") ||
    beforeCall.state === "transferred" ||
    Boolean(beforeCall.outside_live_at);
  if (outsideLive && !wasOutside) {
    return { type: "transfer", kind: "outside", lastStaff: true, ...(at != null ? { at } : {}) };
  }
  if (after.staffPaused !== (rec.staff_paused === true)) {
    return { type: "staff_pause", paused: after.staffPaused, ...(at != null ? { at } : {}) };
  }
  const priorHold = rec.hold_paused === true;
  if (after.holdPaused !== priorHold) {
    return {
      type: after.holdPaused ? "hold" : "unhold",
      held: after.holdPaused,
      ...(at != null ? { at } : {}),
    };
  }
  return null;
}

// Applies the one turn comparison to every call record the engine changed and
// returns raw commands for the same saved turn. Returns null at once when the
// setting is off and no call carries a recording (the common case).
export function applyTurnRecording(engine, before, state, type, event, now) {
  const settings = recordingSettingsFromRecord(state ?? before);
  let anyRecording = false;
  for (const [key, value] of Object.entries(before ?? {})) {
    if (key.startsWith("call:") && value && typeof value === "object" && value.recording) {
      anyRecording = true;
      break;
    }
  }
  if (!settings.recordCalls && !anyRecording) return null;
  const activeSettings = settings;
  const commands = [];
  let changed = false;
  for (const [key, beforeCall] of Object.entries(before ?? {})) {
    if (!key.startsWith("call:") || !beforeCall || typeof beforeCall !== "object") continue;
    const callId = beforeCall.id ?? key.slice("call:".length);
    const afterCall = engine.callById(callId);
    if (!afterCall) continue;
    const beforeLegs = [];
    for (const [legKey, leg] of Object.entries(before ?? {})) {
      if (legKey.startsWith("leg:") && leg && leg.work_item_id === callId) beforeLegs.push(leg);
    }
    const afterLegs = engine.legsForCall?.(callId) ?? [];
    const rulesEvent = recordingTurnEvent(
      beforeCall,
      afterCall,
      beforeLegs,
      afterLegs,
      type,
      event,
    );
    if (!rulesEvent) continue;
    const withAt = { ...rulesEvent, ...(rulesEvent.at == null ? { at: event?.at ?? event?.now ?? now } : {}) };
    if (
      withAt.type === "answer" &&
      activeSettings.recordCalls &&
      !afterCall.recording &&
      !withAt.recordingId
    ) {
      withAt.recordingId = newId("rec");
    }
    const outcome = recordingRules(afterCall, afterLegs, withAt, activeSettings);
    if (!outcome) continue;
    const recording = outcome.recording ?? null;
    const hasChange = Boolean(
      outcome.changes && Object.prototype.hasOwnProperty.call(outcome.changes, "recording"),
    );
    if (hasChange && !sameRecording(afterCall.recording ?? null, recording)) {
      engine.replaceRecords({ calls: [{ ...afterCall, recording }] });
      changed = true;
    }
    if (Array.isArray(outcome.commands) && outcome.commands.length) {
      commands.push(...outcome.commands);
    }
  }
  return commands.length || changed ? { commands, changed } : null;
}
