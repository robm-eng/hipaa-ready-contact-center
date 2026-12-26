// Pure call-time recording rules for the Center.
//
// (call, legs, event, settings) -> { changes, recording, commands, retryAt }
//
// The module never reads or writes storage and never touches a clock: every
// time comes from the event (`event.at` / `event.now`, milliseconds or ISO).
// Settings are the Center record `recording:settings`
// { recordCalls, noticeText, version }; missing means off.
//
// `call.recording` has the shape the screen reads:
//   { status, staff_paused, hold_paused, wanted, attempts, started_at, leg }
// status is only what Telnyx accepted (plus starting/stopping requests):
//   starting | on | paused | stopping | ended | failed
// `wanted` is the pause wish (hold_paused || staff_paused) while a recording
// is active. `attempts` counts refused-pause/stop retries already asked for
// (0, 1, then 2 after the retries at +1 s and +3 s). `leg` is the caller
// leg's call_control_id.
import { encodeClientState } from "../client-state.mjs";

const ACTIVE = new Set(["starting", "on", "paused"]);
const RETRY_DELAYS = [1000, 2000];

function bool(value) {
  return value === true || value === 1 || value === "1" || value === "true";
}

function timeMs(value) {
  if (value === undefined || value === null) return null;
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const n = Number(value);
  if (Number.isFinite(n) && value !== "") return n;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

function isoTime(event) {
  const ms = timeMs(event?.at ?? event?.now);
  return ms === null ? null : new Date(ms).toISOString();
}

function eventType(event) {
  return String(event?.type ?? event ?? "").trim();
}

export function recordingSettings(settings) {
  if (!settings || typeof settings !== "object") {
    return { recordCalls: false, noticeText: "", version: 0 };
  }
  const recordCalls = settings.recordCalls === true;
  return {
    recordCalls,
    noticeText: recordCalls ? String(settings.noticeText ?? "") : "",
    version: Number.isInteger(settings.version) ? settings.version : 0,
  };
}

// Reads the Center record (`recording:settings`) from a full state object.
export function recordingSettingsFromRecord(state) {
  return recordingSettings(state?.["recording:settings"]);
}

function legRole(leg) {
  return String(leg?.leg_role ?? leg?.role ?? "").trim().toLowerCase();
}

function legControlId(leg) {
  return String(leg?.call_control_id ?? leg?.control_id ?? leg?.callControlId ?? "").trim();
}

export function callerLegControlId(call, legs, event) {
  const given = event?.leg ?? event?.callerLeg ?? event?.caller_leg ?? null;
  if (typeof given === "string" && given.trim()) return given.trim();
  if (given && typeof given === "object") {
    const id = legControlId(given);
    if (id) return id;
  }
  const list = Array.isArray(legs) ? legs : Object.values(legs ?? {});
  const caller = list.find((leg) => {
    const role = legRole(leg);
    return (role === "customer" || role === "caller") && legControlId(leg);
  });
  if (caller) return legControlId(caller);
  const matching = list.find(
    (leg) => legControlId(leg) && leg?.work_item_id === call?.id && legRole(leg) === "customer",
  );
  return matching ? legControlId(matching) : null;
}

function cloneRecording(recording) {
  if (!recording || typeof recording !== "object") return null;
  const id = typeof recording.id === "string" && recording.id.trim() ? recording.id.trim() : null;
  return {
    ...(id ? { id } : {}),
    status: String(recording.status ?? "failed"),
    staff_paused: bool(recording.staff_paused),
    hold_paused: bool(recording.hold_paused),
    wanted: bool(recording.wanted),
    attempts: Number.isFinite(Number(recording.attempts)) ? Number(recording.attempts) : 0,
    started_at: recording.started_at ?? null,
    leg: recording.leg ?? null,
  };
}

// The Center call (live or finished) carries the recording id and its accepted
// state. The recording due work turns these into call_recordings rows beside
// the call path, so Answer never waits for the database.
export function recordingRowsFromState(state) {
  const rows = [];
  const add = (call, finished) => {
    if (!call || typeof call !== "object") return;
    const rec = call.recording;
    const id = typeof rec?.id === "string" && rec.id.trim() ? rec.id.trim() : null;
    if (!id) return;
    const callId = String(call.id ?? "").trim() || null;
    const callControlId =
      typeof rec.leg === "string" && rec.leg.trim() ? rec.leg.trim() : null;
    const callLegId =
      (typeof rec.callLegId === "string" && rec.callLegId.trim()) ||
      (typeof rec.call_leg_id === "string" && rec.call_leg_id.trim()) ||
      callControlId;
    const callSessionId =
      (typeof rec.callSessionId === "string" && rec.callSessionId.trim()) ||
      (typeof rec.call_session_id === "string" && rec.call_session_id.trim()) ||
      callId;
    rows.push({
      id,
      callId,
      callControlId,
      callLegId,
      callSessionId,
      status: String(rec.status ?? "starting"),
      staffPaused: bool(rec.staff_paused),
      holdPaused: bool(rec.hold_paused),
      startedAt: rec.started_at ?? null,
      callEnded:
        finished ||
        call.state === "ended" ||
        call.state === "transferred" ||
        rec.status === "ended" ||
        rec.status === "stopping",
    });
  };
  for (const [key, value] of Object.entries(state ?? {})) {
    if (!value || typeof value !== "object") continue;
    if (key.startsWith("call:")) add(value, false);
    else if (key.startsWith("history:") && value.call) add(value.call, true);
  }
  return rows.filter((row) => row.callId);
}

function nextId(call, action, event, attempt = 0) {
  const at = timeMs(event?.at ?? event?.now) ?? 0;
  const seq = Number.isFinite(Number(event?.seq)) ? Number(event.seq) : 0;
  return `rec-${call?.id ?? "call"}-${action}-${at}-${attempt}-${seq}`;
}

function startCommand(call, leg, event, recordingId) {
  const callId = call?.id ?? null;
  const clientState =
    event?.clientState ??
    event?.client_state ??
    encodeClientState({ role: "recording", sessionId: callId, recordingId: recordingId ?? null });
  return {
    type: "record_start",
    callId,
    leg,
    commandId: `rec-${callId}-start`,
    params: {
      format: "wav",
      channels: "dual",
      play_beep: false,
      client_state: clientState,
    },
    clientState,
    ...(recordingId ? { recordingId } : {}),
  };
}

function actionCommand(call, leg, action, event, extra = {}) {
  const attempt = Number.isFinite(Number(event?.attempt)) ? Number(event.attempt) : 0;
  const commandId = nextId(call, action.replace("record_", ""), event, attempt);
  const command = {
    type: action,
    callId: call?.id ?? null,
    leg,
    commandId,
  };
  if (action === "record_stop") {
    const clientState =
      event?.clientState ??
      event?.client_state ??
      (typeof call?.recording?.client_state === "string" ? call.recording.client_state : null);
    if (clientState) {
      command.clientState = clientState;
      command.params = { client_state: clientState };
    }
  }
  if (extra.delayMs) command.delayMs = extra.delayMs;
  if (extra.attempt !== undefined) command.attempt = extra.attempt;
  return command;
}

function result(recording, commands = [], retryAt = null) {
  const next = cloneRecording(recording);
  return {
    changes: next ? { recording: next } : {},
    recording: next,
    commands,
    ...(retryAt ? { retryAt } : {}),
  };
}

function emptyResult() {
  return { changes: {}, recording: null, commands: [] };
}

function pauseWanted(recording) {
  return Boolean(recording.hold_paused || recording.staff_paused);
}

function scheduleRetry(call, rec, action, event) {
  if (rec.attempts >= RETRY_DELAYS.length) return { command: null, retryAt: null };
  const delayMs = RETRY_DELAYS[rec.attempts];
  rec.attempts += 1;
  const attempt = rec.attempts;
  const nowMs = timeMs(event?.at ?? event?.now);
  const command = actionCommand(call, rec.leg, action, { ...event, attempt }, { delayMs, attempt });
  return { command, retryAt: nowMs === null ? null : nowMs + delayMs };
}

// Applies a pause-reason change and returns commands needed to reach the
// accepted state. The accepted state (status) never anticipates Telnyx.
function applyPauseWish(call, leg, rec, event, priorWanted) {
  const wanted = pauseWanted(rec);
  rec.wanted = wanted;
  const commands = [];
  if (rec.status === "on" && wanted && !priorWanted) {
    commands.push(actionCommand(call, rec.leg ?? leg, "record_pause", event));
  } else if (rec.status === "paused" && !wanted && priorWanted) {
    commands.push(actionCommand(call, rec.leg ?? leg, "record_resume", event));
  }
  return commands;
}

function handleAnswer(call, legs, event, settings) {
  const rec = cloneRecording(call?.recording);
  if (rec) return result(rec);
  if (!settings.recordCalls) return emptyResult();
  if (call?.recording_notice_state === "failed") return emptyResult();

  const direction = String(call?.direction ?? "inbound").toLowerCase();
  const who = String(event?.who ?? event?.by ?? "").toLowerCase();
  const expected = direction === "outbound" ? "customer" : "staff";
  const isExpected =
    who === expected ||
    (direction !== "outbound" && (who === "agent" || who === "person")) ||
    (direction === "outbound" && who === "caller");
  if (who && !isExpected) return emptyResult();
  if (
    call?.machine_detected === true ||
    call?.answered_by_machine === true ||
    call?.failed === true ||
    event?.machine === true ||
    event?.voicemail === true ||
    event?.machineDetected === true ||
    event?.machine_detected === true ||
    event?.failed === true
  ) {
    return emptyResult();
  }

  const leg = callerLegControlId(call, legs, event);
  if (!leg) return emptyResult();
  const legList = Array.isArray(legs) ? legs : Object.values(legs ?? {});
  const legRecord = legList.find((item) => legControlId(item) === leg) ?? null;
  if (
    legRecord &&
    (legRecord.machine_detected === true ||
      legRecord.machine === true ||
      legRecord.state === "failed" ||
      legRecord.state === "ended")
  ) {
    return emptyResult();
  }
  if (event?.record === false || event?.firstAnswer === false) return emptyResult();

  const recordingId =
    typeof (event?.recordingId ?? event?.recording_id) === "string"
      ? String(event?.recordingId ?? event?.recording_id).trim() || null
      : null;
  const next = {
    ...(recordingId ? { id: recordingId } : {}),
    status: "starting",
    staff_paused: false,
    hold_paused: bool(event?.hold_paused ?? event?.held),
    wanted: false,
    attempts: 0,
    started_at: null,
    leg,
  };
  if (event?.staff_paused === true) next.staff_paused = true;
  next.wanted = pauseWanted(next);
  const commands = [startCommand(call, leg, event, recordingId)];
  return result(next, commands);
}

function handleHoldOrPause(call, legs, event, type) {
  const rec = cloneRecording(call?.recording);
  if (!rec) return emptyResult();
  // Ended or failed recordings keep their final state; switching the setting
  // off stops new recordings only, so an existing recording still obeys.
  if (!ACTIVE.has(rec.status)) return result(rec);

  const priorWanted = pauseWanted(rec);
  if (
    type === "hold" ||
    type === "unhold" ||
    type === "hold_changed" ||
    type === "hold_state" ||
    type === "private_talk"
  ) {
    let held;
    if (type === "unhold") held = false;
    else if (type === "hold") held = event?.held !== false && event?.held !== 0;
    else if (type === "private_talk") {
      held = event?.held === undefined ? true : bool(event.held);
    } else held = bool(event?.held ?? event?.hold ?? true);
    rec.hold_paused = held;
  } else {
    const paused =
      type === "staff_pause"
        ? event?.paused !== false && event?.paused !== 0
        : bool(event?.paused ?? event?.staff_paused ?? event?.value ?? false);
    rec.staff_paused = paused;
  }
  if (priorWanted === pauseWanted(rec) && rec.wanted === pauseWanted(rec)) return result(rec);
  const leg = rec.leg ?? callerLegControlId(call, legs, event);
  const commands = applyPauseWish(call, leg, rec, event, priorWanted);
  return result(rec, commands);
}

function stopRecording(call, legs, rec, event) {
  if (!ACTIVE.has(rec.status)) return result(rec);
  const leg = rec.leg ?? callerLegControlId(call, legs, event);
  const wasStarting = rec.status === "starting";
  rec.status = "stopping";
  rec.wanted = pauseWanted(rec);
  rec.attempts = 0;
  if (wasStarting) return result(rec);
  return result(rec, [actionCommand(call, leg, "record_stop", event)]);
}

// Telnyx ends the recording with the recorded caller leg. Once that leg is
// confirmed closed there is nothing to stop with a command; just leave the
// active recording state. A stop command is only for a leg that may still be
// open (outside handover, or an accepted start after closure).
function endRecordingForClosedLeg(call, rec) {
  if (!ACTIVE.has(rec.status)) return result(rec);
  rec.status = "ended";
  rec.wanted = pauseWanted(rec);
  rec.attempts = 0;
  return result(rec);
}

function handleTransfer(call, legs, event) {
  const rec = cloneRecording(call?.recording);
  if (!rec) return emptyResult();
  const kind = String(event?.kind ?? event?.transfer ?? event?.to ?? "").toLowerCase();
  const continuous = new Set([
    "colleague",
    "internal",
    "agent",
    "staff",
    "bring_in",
    "bring-in",
    "three_way",
    "threeway",
    "conference",
    "warm_internal",
    "queue",
  ]);
  if (continuous.has(kind)) return result(rec);
  if (kind === "private" || kind === "private_talk" || kind === "private-talk") {
    return handleHoldOrPause(call, legs, { ...event, type: "hold", held: true }, "hold");
  }
  if (
    kind === "outside" ||
    kind === "external" ||
    kind === "cold" ||
    kind === "warm_external" ||
    kind === "last_staff_left"
  ) {
    if (event?.lastStaff === false || event?.last_staff === false) return result(rec);
    return stopRecording(call, legs, rec, event);
  }
  return result(rec);
}

function handleCommandResult(call, legs, event) {
  const rec = cloneRecording(call?.recording);
  if (!rec) return emptyResult();
  const rawAction = String(event?.command ?? event?.action ?? "").trim();
  const action = rawAction.startsWith("record_") ? rawAction : `record_${rawAction}`;
  const ok = event?.ok === true || event?.accepted === true;
  const refused = event?.refused === true || (event?.ok === false && event?.retry !== true);
  const retryAllowed = event?.permanent !== true && event?.retry !== false;

  if (action === "record_start") {
    if (!ok) {
      if (rec.status === "starting" || rec.status === "stopping") rec.status = "failed";
      return result(rec);
    }
    if (!rec.started_at) rec.started_at = isoTime(event);
    if (rec.status === "stopping" || rec.status === "ended") {
      if (rec.status === "stopping") {
        rec.attempts = 0;
        return result(rec, [actionCommand(call, rec.leg, "record_stop", event)]);
      }
      return result(rec);
    }
    if (rec.status !== "starting") return result(rec);
    rec.status = "on";
    rec.attempts = 0;
    rec.wanted = pauseWanted(rec);
    const commands = [];
    if (rec.wanted) commands.push(actionCommand(call, rec.leg, "record_pause", event));
    return result(rec, commands);
  }

  if (action === "record_pause") {
    if (ok) {
      if (rec.status === "stopping" || rec.status === "ended" || rec.status === "failed") {
        return result(rec);
      }
      rec.status = "paused";
      rec.attempts = 0;
      const wanted = pauseWanted(rec);
      rec.wanted = wanted;
      if (!wanted) {
        return result(rec, [actionCommand(call, rec.leg, "record_resume", event)]);
      }
      return result(rec);
    }
    if (rec.status !== "on" || !pauseWanted(rec) || !refused || !retryAllowed) return result(rec);
    const { command, retryAt } = scheduleRetry(call, rec, "record_pause", event);
    return result(rec, command ? [command] : [], retryAt);
  }

  if (action === "record_resume") {
    if (!ok) return result(rec);
    if (rec.status === "stopping" || rec.status === "ended" || rec.status === "failed") {
      return result(rec);
    }
    if (rec.status !== "paused" && rec.status !== "on") return result(rec);
    rec.status = "on";
    rec.attempts = 0;
    const wanted = pauseWanted(rec);
    rec.wanted = wanted;
    if (wanted) return result(rec, [actionCommand(call, rec.leg, "record_pause", event)]);
    return result(rec);
  }

  if (action === "record_stop") {
    if (ok) {
      if (rec.status === "stopping") rec.status = "ended";
      return result(rec);
    }
    if (rec.status !== "stopping" || !refused || !retryAllowed) return result(rec);
    const { command, retryAt } = scheduleRetry(call, rec, "record_stop", event);
    return result(rec, command ? [command] : [], retryAt);
  }

  return result(rec);
}

export function recordingRules(call, legs, event, settings) {
  const type = eventType(event);
  const parsedSettings = recordingSettings(settings);
  const rec = cloneRecording(call?.recording);

  switch (type) {
    case "answer":
    case "answered":
    case "call.answered":
    case "staff_answer":
    case "customer_answer":
      return handleAnswer(call, legs, event, parsedSettings);
    case "hold":
    case "unhold":
    case "hold_changed":
    case "hold_state":
    case "private_talk":
      return handleHoldOrPause(call, legs, event, type);
    case "staff_pause":
    case "staff_pause_changed":
      return handleHoldOrPause(call, legs, event, type);
    case "transfer":
    case "transfer_changed":
      return handleTransfer(call, legs, event);
    case "staff_removed":
    case "return_to_line":
    case "requeue":
      return handleHoldOrPause(call, legs, { ...event, type: "hold", held: true }, "hold");
    case "next_person":
    case "next_person_answered":
    case "staff_returned":
      return handleHoldOrPause(call, legs, { ...event, type: "unhold", held: false }, "hold");
    case "leg_closed":
    case "caller_leg_closed":
    case "hangup_closed": {
      if (!rec) return emptyResult();
      return endRecordingForClosedLeg(call, rec);
    }
    case "hangup":
    case "call.hangup":
    case "hangup_requested":
    case "hangup_refused":
    case "hangup_possibly_open":
    case "leg_possibly_open": {
      // Promise 4: a refused or unconfirmed hang-up never ends the recording.
      if (type === "hangup" || type === "call.hangup") {
        if (event?.closed === true && event?.refused !== true && event?.possiblyOpen !== true) {
          if (!rec) return emptyResult();
          return endRecordingForClosedLeg(call, rec);
        }
      }
      return rec ? result(rec) : emptyResult();
    }
    case "command_result":
    case "record_result":
      return handleCommandResult(call, legs, event);
    case "recording_error":
    case "recording.error": {
      if (!rec) return emptyResult();
      if (["starting", "on", "paused", "stopping"].includes(rec.status)) {
        rec.status = "failed";
        rec.wanted = false;
        rec.attempts = 0;
      }
      return result(rec);
    }
    default:
      return rec ? result(rec) : emptyResult();
  }
}

export const callRecordingRules = recordingRules;
export const callRules = recordingRules;
export default recordingRules;
