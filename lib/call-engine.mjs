import { AGENTS, QUEUES, SAMPLE_CONTACTS, CLINICIANS } from "./seed-data.mjs";
import { newId } from "./ids.mjs";
import { lineRule } from "./lines.mjs";
import { createLiveLineRules } from "./live-line-rules.mjs";
import { relayWanted } from "./transfers.mjs";
import { liveCall } from "./ui-state.mjs";
import { hangupRecheckDelayMs } from "./hangup-recheck.mjs";
import { IVR_MENU_TIMEOUT_MS, IVR_STUCK_GRACE_MS, ivrPromptWindowMs } from "./ivr.mjs";
import { menuSsml, startingMenu } from "./menus.mjs";
import {
  buildRepeatGather,
  chooseMenuStep,
  clearCallMenu,
  menuForCall,
  menuValidDigits,
  speakMenuMessage,
} from "./menu-calls.mjs";
import {
  DEFAULT_DISPOSITIONS,
  DEFAULT_NUMBER_ROUTES,
  destinationError,
  withinBusinessHours,
} from "./routing.mjs";
import {
  ALREADY_ON_CALL_MESSAGE,
  CALLBACK_PHONE_FORMAT_MESSAGE,
  CALL_NOT_AVAILABLE_MESSAGE,
  DESTINATION_REQUIRED_MESSAGE,
  FINISH_WRAP_UP_MESSAGE,
  NO_STAFF_PHONE_SAVED_MESSAGE,
  STAFF_PHONE_BUSY_MESSAGE,
  STAFF_PHONE_FORMAT_MESSAGE,
  STAFF_PHONE_KIND_MESSAGE,
  STAFF_PHONE_REQUIRED_MESSAGE,
  STAFF_PHONE_SIP_FORMAT_MESSAGE,
} from "./refusal-messages.mjs";

const TERMINAL = new Set(["ended"]);
const AGENT_STATUSES = new Set(["Available", "Busy", "Away", "Break", "Offline"]);
const CALLBACK_CONFIRMATION =
  "Thank you. We have your callback request and will call you back during business hours.";
const ROUTE_HOLD_MESSAGE = "Thanks. Please hold while we connect you.";

// Browser softphone (version 1): ring time, how long Answer may wait for the
// media stream to come up, and how fresh browser presence must be to offer.
const SOFTPHONE_OFFER_TIMEOUT_MS = 25000;
const SOFTPHONE_STREAM_TIMEOUT_MS = 20000;
// Hard limit from Answer if Telnyx never accepts streaming_start (hung request
// or a restart between Answer and acceptance). Replaced by the 20 s limit as
// soon as Telnyx accepts the start request.
const SOFTPHONE_STREAM_START_LIMIT_MS = 45000;
// A staff tab that drops mid-call has this long to come back (page reload or
// crash reopen). After that the caller returns to the front of their line.
const SOFTPHONE_RETURN_GRACE_MS = 45000;
// If the relay cannot be reached when the return deadline passes, keep asking
// on later ticks for this long before returning the caller anyway.
const SOFTPHONE_STAFF_RECHECK_EXTRA_MS = 30000;
// While a relay stats check is failing, ask again once a second instead of
// spinning the ticker.
const SOFTPHONE_STAFF_RECHECK_INTERVAL_MS = 1000;
// Connected browser calls are checked against the relay every two minutes.
// A failed or slow stats check never changes call handling; it only asks again
// later with growing waits. Only a clear "no caller sound" answer starts the
// three stream_start recovery attempts; before a recovery result is acted on
// the customer leg is checked with Telnyx.
export const SOFTPHONE_RELAY_CHECK_INTERVAL_MS = 120000;
export const SOFTPHONE_RELAY_CHECK_RETRY_MS = 5000;
export const SOFTPHONE_RELAY_CHECK_RETRY_MAX_MS = 120000;
export const SOFTPHONE_RELAY_RECOVERY_MAX_ATTEMPTS = 3;
export const SOFTPHONE_RELAY_SILENCE_SECONDS = 15;
const SOFTPHONE_PRESENCE_MAX_AGE_MS = 60000;
// After a process restart, heartbeats refill presence within 20 s. Existing
// ringing/live calls keep a known ready+granted presence for this grace period
// instead of being taken away because the saved last-seen time is old.
const SOFTPHONE_RESTART_PRESENCE_GRACE_MS = 60000;
const SOFTPHONE_MIC_STATES = new Set(["granted", "denied", "prompt", "none"]);

function clone(value) {
  return structuredClone(value);
}

function nowIso() {
  return new Date().toISOString();
}

function digitsOnly(value) {
  return String(value ?? "").replace(/\D/g, "");
}

// Relay event times arrive as epoch ms (real relay) or an ISO string (local
// stand-in). Normalize both so out-of-order events can be compared.
function eventTimeMs(value, fallback = Date.now()) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

// Caller notice wait: about 14 characters a second plus 4 seconds, at most 40 s.
export function recordingNoticeWaitMs(text) {
  const length = String(text ?? "").trim().length;
  return Math.min(40000, Math.round((length / 14) * 1000) + 4000);
}

// Next relay health check for a connected browser call: the stored deadline,
// or a fresh two-minute window from the last known stream/connect timestamp.
export function relayHealthDeadline(call) {
  if (!call || typeof call !== "object") return null;
  const stored = Date.parse(call.relay_check_at ?? "");
  if (Number.isFinite(stored)) return stored;
  const bases = [call.stream_started_at, call.connected_at, call.updated_at, call.created_at]
    .map((value) => Date.parse(value ?? ""))
    .filter(Number.isFinite);
  if (!bases.length) return null;
  return Math.max(...bases) + SOFTPHONE_RELAY_CHECK_INTERVAL_MS;
}

export function createCallEngine(seed = {}) {
  // Browser presence lives outside the persisted snapshot (its own table in
  // the runtime); the engine keeps the in-memory copy for offers and answer.
  const browserPresence = new Map();
  let presenceGraceUntilMs = 0;
  // Recording notice wording and turn clock stay out of the saved snapshot.
  let recordingNoticeText = "";
  let turnNowMs = null;
  const state = {
    agents: clone(seed.agents ?? [...AGENTS, ...CLINICIANS]),
    queues: clone(seed.queues ?? QUEUES),
    contacts: clone(seed.contacts ?? SAMPLE_CONTACTS),
    routes: clone(seed.routes ?? DEFAULT_NUMBER_ROUTES),
    dispositions: clone(seed.dispositions ?? DEFAULT_DISPOSITIONS),
    calls: [],
    legs: [],
    callbacks: [],
    settings: {
      autoRing: false,
      connectionId: "",
      fromNumber: "",
      retentionDays: 30,
      mode: "demo",
      ...(seed.settings ?? {}),
    },
  };
  normalizeAgents();
  // Live copy rules live in one file so they can be removed in one stroke.
  const { pickAgent, tickQueues, offerQueuedCalls, routeIvrLive } = createLiveLineRules({
    state,
    clone,
    nowIso,
    touch,
    callById,
    legsFor,
    legRole,
    failedAgentEndpoints,
    setCallState,
    skillMatch,
    proficiency,
    agentById,
    agentHasActiveCall,
    agentHasPendingWrap,
    endpointBusy,
    browserPresenceEligible,
    browserCall,
    callerSpeakCommand,
    recordingNoticeGate,
    markCallerSpeechStarted,
    pauseWaitingStreamForSpeech,
    beginAgentDial,
    queueWaitState,
    refreshQueuePositions,
    routeForNumber,
    createCallbackInternal,
    chooseMenuStep,
    buildRepeatGather,
    menuForCall,
    clearCallMenu,
    speakMenuMessage,
    CALLBACK_CONFIRMATION,
    ROUTE_HOLD_MESSAGE,
  });

  function normalizeAgents() {
    for (const agent of state.agents) {
      if (agent.softphone_notice === undefined) agent.softphone_notice = null;
    }
  }

  function agentById(id) {
    return state.agents.find((agent) => agent.id === id) ?? null;
  }

  function callById(id) {
    return state.calls.find((call) => call.id === id) ?? null;
  }

  function callbackById(id) {
    return state.callbacks.find((callback) => callback.id === id) ?? null;
  }

  function legByControlId(callControlId) {
    return state.legs.find((leg) => leg.call_control_id === callControlId) ?? null;
  }

  function legsFor(callId) {
    return state.legs.filter((leg) => leg.work_item_id === callId);
  }

  function legsForCall(callId) {
    return clone(legsFor(callId));
  }

  function legRole(callId, role) {
    const matches = state.legs.filter(
      (leg) => leg.work_item_id === callId && leg.leg_role === role,
    );
    return matches.find((leg) => leg.state !== "ended") ?? matches.at(-1) ?? null;
  }

  function failedAgentEndpoints(callId) {
    const call = callById(callId);
    if (!call || call.connected_at) return [];
    return state.legs
      .filter(
        (leg) =>
          leg.work_item_id === callId &&
          leg.leg_role === "agent" &&
          leg.state === "ended",
      )
      .map((leg) => String(leg.endpoint_value ?? "").trim())
      .filter(Boolean);
  }

  function touch(call) {
    call.updated_at = nowIso();
  }

  function setCallState(call, next) {
    const leavingMenu = call.state === "ivr" && next !== "ivr";
    call.state = next;
    if (leavingMenu || next === "ended" || next === "transferred") clearCallMenu(call);
    if (next === "ended") {
      call.close_after_clips = false;
      call.say_active = false;
    }
    touch(call);
  }

  function addLeg(call, role, endpointType, endpointValue) {
    const leg = {
      id: newId("leg"),
      work_item_id: call.id,
      leg_role: role,
      endpoint_type: endpointType ?? null,
      endpoint_value: endpointValue ?? null,
      call_control_id: null,
      state: "pending",
      created_at: nowIso(),
      updated_at: nowIso(),
    };
    state.legs.push(leg);
    return leg;
  }

  function skillMatch(agent, skill) {
    return (agent.skills ?? []).some((entry) => entry.skill === skill);
  }

  function proficiency(agent, skill) {
    return (agent.skills ?? []).find((entry) => entry.skill === skill)?.proficiency ?? 0;
  }

  function agentHasActiveCall(agentId) {
    return state.calls.some(
      (call) =>
        call.agent_id === agentId &&
        !TERMINAL.has(call.state) &&
        call.state !== "queued" &&
        call.state !== "transferred",
    );
  }

  function agentHasPendingWrap(agentId) {
    return state.calls.some(
      (call) =>
        call.agent_id === agentId &&
        ["ended", "transferred"].includes(call.state) &&
        !call.disposition &&
        (call.state === "transferred" || Boolean(call.connected_at)),
    );
  }

  function endpointBusy(agent) {
    const endpoint = String(agent?.endpoint_value ?? "").trim();
    if (!endpoint) return false;
    return state.calls.some((call) => {
      if (["queued", "transferred", "ended"].includes(call.state)) return false;
      if (!call.agent_id) return false;
      const holder = agentById(call.agent_id);
      return Boolean(holder) && String(holder.endpoint_value ?? "").trim() === endpoint;
    });
  }

  function setBrowserPresence(agentId, patch = {}, nowMs = Date.now()) {
    const agent = agentById(agentId);
    if (!agent) throw Object.assign(new Error("Unknown agent"), { status: 404 });
    const lastSeenMs = Number.isFinite(Number(patch.lastSeenMs)) ? Number(patch.lastSeenMs) : nowMs;
    const micValue = SOFTPHONE_MIC_STATES.has(patch.mic) ? patch.mic : "none";
    const entry = {
      tab: String(patch.tab ?? ""),
      ready: patch.ready === true,
      mic: micValue,
      epoch: typeof patch.epoch === "string" && patch.epoch ? patch.epoch : null,
      seq: Number.isInteger(patch.seq) && patch.seq >= 0 ? patch.seq : null,
      last_seen_ms: lastSeenMs,
      updated_at: new Date(nowMs).toISOString(),
    };
    browserPresence.set(agent.id, entry);
    return clone(entry);
  }

  function getBrowserPresence(agentId) {
    const entry = browserPresence.get(agentId);
    return entry ? clone(entry) : null;
  }

  function presentReadyEntry(agentId) {
    const entry = browserPresence.get(agentId);
    if (!entry) return null;
    if (entry.ready !== true) return null;
    if (entry.mic !== "granted") return null;
    const seen = Number(entry.last_seen_ms);
    if (!Number.isFinite(seen)) return null;
    return { seen };
  }

  function browserPresenceEligible(agentId, nowMs = turnNowMs ?? Date.now()) {
    const found = presentReadyEntry(agentId);
    if (!found) return false;
    return (
      nowMs - found.seen <= SOFTPHONE_PRESENCE_MAX_AGE_MS &&
      found.seen - nowMs <= SOFTPHONE_PRESENCE_MAX_AGE_MS
    );
  }

  // Restart grace protects only a call already ringing or live for this
  // person; it never makes an absent person eligible for a new offer.
  function browserPresenceEligibleForExistingCall(agentId, nowMs = turnNowMs ?? Date.now()) {
    if (browserPresenceEligible(agentId, nowMs)) return true;
    if (nowMs > presenceGraceUntilMs) return false;
    return Boolean(presentReadyEntry(agentId));
  }

  function setPresenceGraceUntil(ms) {
    presenceGraceUntilMs = Number.isFinite(Number(ms)) ? Number(ms) : 0;
  }

  function presenceGraceDeadline() {
    return presenceGraceUntilMs;
  }

  function browserCall(call) {
    return Boolean(state.settings.softphone && call && call.staff_audio === "browser");
  }

  function setAgentNotice(agent, code, message) {
    if (!agent) return;
    agent.softphone_notice = {
      code: String(code ?? "notice"),
      message: String(message ?? ""),
      at: nowIso(),
    };
  }

  function clearAgentNotice(agent) {
    if (agent) agent.softphone_notice = null;
  }

  function nextRelayControl(call, wanted = {}) {
    call.relay_version = (Number(call.relay_version) || 0) + 1;
    const body = {
      v: call.relay_version,
      talk: [...(wanted.talk ?? [])],
      consult: [...(wanted.consult ?? [])],
      listen: [...(wanted.listen ?? [])],
      hold: wanted.hold === true,
      waiting: wanted.waiting === true,
      speaking: wanted.speaking === true,
      end: wanted.end === true,
    };
    if (Array.isArray(wanted.gate) && wanted.gate.length) body.gate = [...wanted.gate];
    if (Array.isArray(wanted.coach) && wanted.coach.length) {
      body.coach = wanted.coach.map((item) => ({ by: item.by, to: [...(item.to ?? [])] }));
    }
    if (wanted.rec !== undefined && wanted.rec !== null) body.rec = wanted.rec;
    // A state replay while line clips are still playing must keep the clips,
    // or the relay cuts them and a closing call never hears "say_done".
    const say = Array.isArray(call.say_clips) ? call.say_clips : [];
    if (call.say_active === true && say.length > 0) {
      body.say = [...say];
      if (call.say_id != null) body.say_id = call.say_id;
    }
    if (body.end) call.relay_end_sent = true;
    return { type: "relay_control", sessionId: call.id, room: call.id, body };
  }

  // Waiting-in-line music: an inbound browser call between the end of the
  // queue announcement and Answer. The relay plays the tune on the caller's
  // stream only while waiting and not speaking, so staff never hear it.
  function waitingPhaseForCall(call) {
    return Boolean(
      browserCall(call) &&
        call.direction === "inbound" &&
        ["queued", "agent_ringing"].includes(call.state),
    );
  }

  function callerSpeechActive(call) {
    return (call?.caller_speech?.state ?? "unknown") !== "none" || call?.say_active === true;
  }

  function waitingMusicForCall(call) {
    return (
      waitingPhaseForCall(call) &&
      call.caller_speech?.state === "none" &&
      call.say_active !== true
    );
  }

  // One source of truth for the relay_control a browser call should have right
  // now: talk, hold and the rest, from the call's state. Used whenever a call
  // is answered or held and again on telnyx_connected / staff_connected,
  // because a fresh relay room has no talk permission yet. Before Answer it
  // never gives talk to staff.
  function relayControlForCall(callOrId) {
    const call = typeof callOrId === "string" ? callById(callOrId) : callOrId;
    if (!call || !browserCall(call) || TERMINAL.has(call.state) || call.state === "transferred") {
      return null;
    }
    const waitingPhase = waitingPhaseForCall(call);
    const answered =
      !waitingPhase &&
      (Boolean(call.connected_at) || ["agent_answered", "bridged", "held"].includes(call.state));
    const holdPending = call.hold_pending ?? null;
    const hold = !answered
      ? true
      : holdPending === "hold" ||
        (holdPending !== "unhold" && (call.state === "held" || call.held === true));
    const waiting = !answered && waitingPhase;
    const speaking = waiting && callerSpeechActive(call);
    if (!answered) {
      return nextRelayControl(call, {
        talk: [],
        consult: [],
        listen: [],
        hold: true,
        waiting,
        speaking,
        end: false,
      });
    }
    // One body for talk, hold, listening, coaching, joining and gates: the
    // supervision entries live on the call and survive hold and handover.
    const view = hold
      ? { ...call, state: "held", held: true }
      : call.state === "bridged"
        ? call
        : { ...call, state: "bridged", held: false };
    const wanted = relayWanted(view);
    return nextRelayControl(call, { ...wanted, waiting, speaking, end: false });
  }

  // Warm the relay room while the call is still ringing or dialing so Answer
  // never waits for a new room to be created. Fire-and-forget: talk is empty
  // and the version is fixed at creation.
  function nextRelayWarm(call) {
    return {
      type: "relay_warm",
      sessionId: call.id,
      room: call.id,
      body: {
        v: Date.now(),
        talk: [],
        consult: [],
        listen: [],
        hold: false,
        end: false,
      },
    };
  }

  // Caller-leg speech tracking. A fresh call starts unknown (or none for a
  // brand-new outbound leg that never received a speak), turns active when a
  // speak or gather-with-speech command is sent to the caller's leg, and turns
  // none only when the matching ended event for that last command arrives.
  function markCallerSpeechStarted(call, kind = "speak", explicitId = null) {
    const seq = (Number(call.caller_speech?.seq) || 0) + 1;
    const id = explicitId || `${call.id}:${kind}:${seq}:${newId("sp")}`;
    call.caller_speech = { state: "active", id, kind, seq };
    touch(call);
    return id;
  }

  function callerSpeakCommand(call, customer, payload) {
    const speechId = markCallerSpeechStarted(call, "speak");
    return {
      type: "speak",
      sessionId: call.id,
      callControlId: customer.call_control_id,
      payload,
      speechId,
      commandId: speechId,
      clientState: { role: "speak", sessionId: call.id, speechId },
    };
  }

  function noteCallerSpeechStarted(callId, kind = "speak", options = {}) {
    const call = callById(callId);
    if (!call) return null;
    let explicitId = null;
    if (options?.speechId) explicitId = String(options.speechId);
    else if (kind === "gather") {
      const attempt = Number.isInteger(options?.attempt) ? options.attempt : 0;
      explicitId = `${call.id}:gather:${attempt}`;
    }
    return markCallerSpeechStarted(call, kind, explicitId);
  }

  function noteCallerSpeechEnded(callId, speechId) {
    const call = callById(callId);
    if (!call) return { changed: false, call: null };
    if (call.state === "ended") return { changed: false, call: clone(call) };
    const target = speechId == null ? "" : String(speechId);
    const current = call.caller_speech;
    if (!target || !current || current.state !== "active" || current.id !== target) {
      return { changed: false, call: clone(call) };
    }
    call.caller_speech = { ...current, state: "none" };
    touch(call);
    return { changed: true, call: clone(call) };
  }

  function setRecordingNotice(text) {
    recordingNoticeText = typeof text === "string" ? text.trim() : "";
  }

  function setTurnNow(now) {
    const ms = Number(now);
    turnNowMs = Number.isFinite(ms) ? ms : null;
  }

  function currentRecordingNotice() {
    return typeof recordingNoticeText === "string" ? recordingNoticeText.trim() : "";
  }

  // Recording notice plays on the caller's leg before anyone is offered the
  // call. A failed notice lets the call go on unrecorded; it never blocks the
  // queue.
  function recordingNoticeGate(call) {
    const notice = currentRecordingNotice();
    if (!notice) return { pending: false, speak: null };
    if (call.recording_notice_state === "done" || call.recording_notice_state === "failed") {
      return { pending: false, speak: null };
    }
    if (call.recording_notice_state === "playing") return { pending: true, speak: null };
    const customer = legRole(call.id, "customer");
    if (!customer?.call_control_id) {
      call.recording_notice_state = "failed";
      call.recording_notice_pending = null;
      touch(call);
      return { pending: false, speak: null };
    }
    const command = callerSpeakCommand(call, customer, notice);
    command.clientState = { ...(command.clientState ?? {}), notice: "recording" };
    command.recordingNotice = true;
    const waitMs = recordingNoticeWaitMs(notice);
    const startedAt = turnNowMs ?? Date.now();
    call.recording_notice_state = "playing";
    call.recording_notice_at = new Date(startedAt).toISOString();
    call.recording_notice_wait_ms = waitMs;
    call.recording_notice_pending = {
      until: new Date(startedAt + waitMs).toISOString(),
    };
    touch(call);
    return { pending: true, speak: command };
  }

  // Starts the notice for queued calls that do not have one yet and restores
  // the lines pending guard from the saved wait deadline.
  function prepareRecordingNotices(now = Date.now(), waitMs = 6000) {
    const notice = currentRecordingNotice();
    if (!notice) return { changed: false, commands: [] };
    let changed = false;
    const commands = [];
    for (const call of state.calls) {
      if (call.state !== "queued" || call.agent_id) continue;
      if (call.recording_notice_state === "done" || call.recording_notice_state === "failed") {
        continue;
      }
      if (call.recording_notice_state === "playing") {
        if (!call.recording_notice_pending) {
          const started = Date.parse(call.recording_notice_at ?? "");
          const wait =
            Number(call.recording_notice_wait_ms) > 0
              ? Number(call.recording_notice_wait_ms)
              : waitMs;
          if (Number.isFinite(started)) {
            call.recording_notice_pending = {
              until: new Date(started + wait).toISOString(),
            };
            touch(call);
            changed = true;
          }
        }
        continue;
      }
      const gate = recordingNoticeGate(call);
      if (gate.speak) {
        commands.push(gate.speak);
        changed = true;
      }
    }
    return { changed, commands };
  }

  // Recording notice finished (call.speak.ended) or failed: note it and let
  // the queue offer the call now.
  function noteRecordingNoticeEnded(callId, speechId = null) {
    const call = callById(callId);
    if (!call || call.recording_notice_state !== "playing") {
      return { changed: false, commands: [] };
    }
    if (
      speechId &&
      call.caller_speech?.id &&
      String(call.caller_speech.id) !== String(speechId)
    ) {
      return { changed: false, commands: [] };
    }
    call.recording_notice_state = "done";
    call.recording_notice_pending = null;
    touch(call);
    return {
      changed: true,
      commands: lineRule("engineRoutesLines") ? offerQueuedCalls() : [],
    };
  }

  function noteRecordingNoticeFailed(callId) {
    const call = callById(callId);
    if (!call) return { changed: false, commands: [] };
    if (!["playing", "pending"].includes(call.recording_notice_state)) {
      return { changed: false, commands: [] };
    }
    call.recording_notice_state = "failed";
    call.recording_notice_pending = null;
    touch(call);
    return {
      changed: true,
      commands: lineRule("engineRoutesLines") ? offerQueuedCalls() : [],
    };
  }

  function expireRecordingNotices(now = Date.now(), waitMs = 6000) {
    let changed = false;
    for (const call of state.calls) {
      if (call.state !== "queued" || call.recording_notice_state !== "playing") continue;
      const started = Date.parse(call.recording_notice_at ?? "");
      const callWait =
        Number(call.recording_notice_wait_ms) > 0 ? Number(call.recording_notice_wait_ms) : waitMs;
      if (!Number.isFinite(started) || now - started < callWait) continue;
      call.recording_notice_state = "failed";
      call.recording_notice_pending = null;
      touch(call);
      changed = true;
    }
    return {
      changed,
      commands: changed && lineRule("engineRoutesLines") ? offerQueuedCalls() : [],
    };
  }

  function clearRelayWatch(call) {
    call.relay_check_at = null;
    call.relay_check_failures = 0;
    call.relay_recover_attempts = 0;
    call.relay_recover_expires_at = null;
    call.relay_leg_check_failures = 0;
  }

  function clearStreamState(call) {
    call.stream_state = null;
    call.stream_started_at = null;
    call.stream_expires_at = null;
    call.stream_command_id = null;
    call.stream_id = null;
    call.stream_attempt_started_at = null;
    call.stream_via_dial = false;
    call.stream_answer_sent = false;
    call.stream_ring = false;
    call.stream_line = false;
    call.ring_stream_retry_pending = false;
    clearRelayWatch(call);
  }

  function streamActive(call) {
    return Boolean(
      call.stream_state || call.stream_via_dial || call.stream_answer_sent || call.stream_ring,
    );
  }

  function streamStopCommand(call, callControlId = null) {
    const target = callControlId ?? legRole(call.id, "customer")?.call_control_id;
    if (!target) return null;
    return { type: "stream_stop", sessionId: call.id, callControlId: target };
  }

  // One place starts a browser media-stream attempt. The 20 s stream limit
  // starts when Telnyx accepts streaming_start, not at Answer or offer; the
  // 45 s hard limit covers a hung request or a restart until then.
  function beginStreamAttempt(
    call,
    { ring = false, callControlId = null, stopSkipped = false, nowMs = Date.now() } = {},
  ) {
    call.stream_seq = (Number(call.stream_seq) || 0) + 1;
    call.stream_ring = ring;
    if (ring) {
      call.ring_stream_attempted = true;
      call.ring_stream_attempts = (Number(call.ring_stream_attempts) || 0) + 1;
      call.ring_stream_retry_pending = false;
    } else {
      call.ring_stream_retry_pending = false;
    }
    call.stream_state = "starting";
    call.stream_started_at = null;
    call.stream_expires_at = new Date(nowMs + SOFTPHONE_STREAM_START_LIMIT_MS).toISOString();
    call.stream_command_id = `${call.id}:stream:${call.stream_seq}:${newId("s")}`;
    call.stream_id = null;
    call.stream_via_dial = false;
    call.stream_answer_sent = false;
    call.stream_attempt_started_at = new Date(nowMs).toISOString();
    call.stream_stop_skipped = stopSkipped;
    touch(call);
    return {
      type: "stream_start",
      sessionId: call.id,
      callControlId,
      room: call.id,
      commandId: call.stream_command_id,
      streamSeq: call.stream_seq,
      ring,
      stopSkipped,
    };
  }

  // Start the caller's media stream as soon as the call is offered to a
  // ready browser phone, so Answer only opens the relay's talk permission.
  // A hold or queue announcement may still be playing at the offer: never
  // stop it for a ring attempt. If Telnyx refuses streaming_start because
  // audio is playing, the attempt is cleared and the speech-ended path
  // retries once while the phone still rings (at most two ring attempts).
  function startRingStream(callId, agentId = null) {
    const call = callById(callId);
    const noop = {
      call: call ? clone(call) : null,
      commands: [],
      changed: false,
    };
    if (!call || !browserCall(call) || TERMINAL.has(call.state)) return noop;
    if (call.state !== "agent_ringing" || call.direction !== "inbound") return noop;
    const offered = call.agent_id ?? call.offered_agent_id ?? null;
    if (!offered || (agentId && offered !== agentId)) return noop;
    if (call.offered_agent_id && call.agent_id && call.offered_agent_id !== call.agent_id) {
      return noop;
    }
    if (["starting", "started"].includes(call.stream_state)) return noop;
    if (call.ring_stream_attempted) {
      if (call.ring_stream_retry_pending !== true) return noop;
      if ((Number(call.ring_stream_attempts) || 1) >= 2) return noop;
      if (call.caller_speech?.state === "active") return noop;
    }
    const customer = legRole(call.id, "customer");
    if (!customer?.call_control_id) return noop;
    const streamStart = beginStreamAttempt(call, {
      ring: true,
      callControlId: customer.call_control_id,
      stopSkipped: true,
    });
    return {
      call: clone(call),
      changed: true,
      commands: [streamStart],
    };
  }

  // Waiting-in-line music stream: only after the queue announcement ended
  // (caller_speech none) and nobody has been offered yet. A refused attempt is
  // retried once when speech ends, like the ring stream.
  function startWaitingStream(callId) {
    const call = callById(callId);
    const noop = {
      call: call ? clone(call) : null,
      commands: [],
      changed: false,
    };
    if (!call || !waitingMusicForCall(call)) return noop;
    if (call.state !== "queued") return noop;
    if (["starting", "started"].includes(call.stream_state)) return noop;
    if (call.ring_stream_attempted) {
      if (call.ring_stream_retry_pending !== true) return noop;
      if ((Number(call.ring_stream_attempts) || 1) >= 2) return noop;
    }
    const customer = legRole(call.id, "customer");
    if (!customer?.call_control_id) return noop;
    const streamStart = beginStreamAttempt(call, {
      ring: true,
      callControlId: customer.call_control_id,
      stopSkipped: true,
    });
    return { call: clone(call), changed: true, commands: [streamStart] };
  }

  // Caller speech ended: if the call is still waiting in line, update the
  // relay (music allowed now) and make sure the caller stream is open: the
  // waiting stream while queued, the ring stream while an offer rings.
  function waitingMusicAfterSpeech(callId) {
    const call = callById(callId);
    const noop = {
      call: call ? clone(call) : null,
      commands: [],
      changed: false,
    };
    if (!call || !waitingMusicForCall(call)) return noop;
    const commands = [];
    const control = relayControlForCall(call);
    if (control) commands.push(control);
    if (!["starting", "started"].includes(call.stream_state)) {
      if (call.state === "queued") {
        const waiting = startWaitingStream(call.id);
        commands.push(...waiting.commands);
      } else if (call.state === "agent_ringing") {
        const ring = startRingStream(call.id, call.offered_agent_id ?? call.agent_id ?? null);
        commands.push(...ring.commands);
      }
    }
    return { call: clone(call), commands, changed: commands.length > 0 };
  }

  // An announcement is about to play to a caller who was hearing the waiting
  // tune: stop and clear the waiting stream, reset the retry allowance, and
  // tell the relay speaking true before the speech command goes out.
  function pauseWaitingStreamForSpeech(callId) {
    const call = callById(callId);
    const noop = {
      call: call ? clone(call) : null,
      commands: [],
      changed: false,
    };
    if (!call) return noop;
    const commands = [];
    if (streamActive(call)) {
      const stop = streamStopCommand(call);
      if (stop) commands.push(stop);
      clearStreamState(call);
      call.ring_stream_attempted = false;
      call.ring_stream_attempts = 0;
      touch(call);
    }
    if (waitingPhaseForCall(call) && callerSpeechActive(call)) {
      const control = relayControlForCall(call);
      if (control) commands.push(control);
    }
    return { call: clone(call), commands, changed: commands.length > 0 };
  }

  // A ring attempt refused because caller audio was still playing is cleared
  // without stopping the announcement. The one retry waits for speech to end.
  function noteRingStreamRefused(callId, commandId = null) {
    const call = callById(callId);
    const noop = {
      call: call ? clone(call) : null,
      commands: [],
      changed: false,
    };
    if (!call || TERMINAL.has(call.state)) return noop;
    if (!["agent_ringing", "queued"].includes(call.state)) return noop;
    if (call.staff_audio !== "browser" || call.stream_ring !== true) return noop;
    if (commandId && call.stream_command_id !== commandId) return noop;
    clearStreamState(call);
    call.ring_stream_retry_pending =
      (Number(call.ring_stream_attempts) || 0) < 2;
    touch(call);
    return { call: clone(call), commands: [], changed: true };
  }

  // Retry while the phone is still ringing only when a ring attempt is still
  // available: a call saved before the offer-time fix (no attempt yet), or
  // one cleared by a refusal once caller speech has ended. Never touches a
  // call with nothing to retry.
  function retryRingStreams() {
    const commands = [];
    for (const call of state.calls) {
      if (call.direction !== "inbound" || !browserCall(call)) continue;
      if (call.state === "queued") {
        // A waiting-in-line caller with a refused attempt retries once when
        // the announcement has ended.
        if (!waitingMusicForCall(call)) continue;
        if (call.ring_stream_retry_pending !== true) continue;
        if ((Number(call.ring_stream_attempts) || 1) >= 2) continue;
        const retry = startWaitingStream(call.id);
        if (retry.commands.length) commands.push(...retry.commands);
        continue;
      }
      if (call.state !== "agent_ringing") continue;
      if (call.ring_stream_attempted) {
        if (call.ring_stream_retry_pending !== true) continue;
        if ((Number(call.ring_stream_attempts) || 1) >= 2) continue;
        if (call.caller_speech?.state === "active") continue;
      }
      const ring = startRingStream(call.id, call.offered_agent_id ?? call.agent_id ?? null);
      if (ring.commands.length) commands.push(...ring.commands);
    }
    return commands;
  }

  function softphoneStreamStartCommands(call, customerCallControlId) {
    const skipStop = Boolean(customerCallControlId) && call.caller_speech?.state === "none";
    const streamStart = beginStreamAttempt(call, {
      callControlId: customerCallControlId,
      stopSkipped: skipStop,
    });
    const commands = [relayControlForCall(call)];
    if (customerCallControlId && !skipStop) {
      commands.push({
        type: "playback_stop",
        sessionId: call.id,
        callControlId: customerCallControlId,
      });
    }
    commands.push(streamStart);
    return commands;
  }

  function releaseAgent(agentId, fallback = "Available") {
    const agent = agentById(agentId);
    if (!agent) return null;
    if (agentHasActiveCall(agentId)) return agent;
    if (agent.status === "Busy" || agent.pending_status) {
      const next =
        agent.pending_status && AGENT_STATUSES.has(agent.pending_status)
          ? agent.pending_status
          : fallback;
      agent.status = next;
      agent.pending_status = null;
      agent.updated_at = nowIso();
    }
    return agent;
  }

  function lookupContact(number) {
    const clean = String(number ?? "").trim();
    if (!clean) return null;
    const digits = digitsOnly(clean);
    return (
      state.contacts.find((contact) => {
        const contactDigits = digitsOnly(contact.number);
        return (
          contact.number === clean ||
          (contactDigits.length >= 10 &&
            digits.length >= 10 &&
            contactDigits.slice(-10) === digits.slice(-10))
        );
      }) ?? null
    );
  }

  function routeForNumber(number) {
    const target = String(number ?? "").trim();
    if (!target) return null;
    return (
      state.routes.find((route) => route.phone_number === target && route.enabled !== false) ??
      null
    );
  }

  function waitingCalls(queueId, excludeId = null) {
    return state.calls
      .filter(
        (call) =>
          call.state === "queued" &&
          call.queue_id === queueId &&
          call.id !== excludeId,
      )
      .sort(
        (a, b) =>
          (b.priority ?? 0) - (a.priority ?? 0) ||
          String(a.created_at).localeCompare(String(b.created_at)),
      );
  }

  function refreshQueuePositions() {
    for (const queue of state.queues) {
      waitingCalls(queue.id).forEach((call, index) => {
        call.queue_position = index + 1;
      });
    }
  }

  function queueWaitState(callId, now = Date.now()) {
    const call = callById(callId);
    if (!call) throw Object.assign(new Error("Unknown call"), { status: 404 });
    const queue = state.queues.find((item) => item.id === call.queue_id) ?? null;
    const waiting = call.state === "queued" && queue ? waitingCalls(queue.id) : [];
    const index = waiting.findIndex((item) => item.id === call.id);
    const position = index >= 0 ? index + 1 : call.state === "queued" ? 1 : 0;
    const entered = Date.parse(call.queue_entered_at ?? call.created_at);
    const waitSeconds = Number.isFinite(entered) ? Math.max(0, Math.floor((now - entered) / 1000)) : 0;
    const maxWait = queue?.max_wait_seconds ?? null;
    const holdMessage = queue?.hold_message || null;
    const announcement = holdMessage
      ? `${holdMessage} You are number ${position} in line.`
      : `Please hold. You are number ${position} in line.`;
    return {
      call_id: call.id,
      queue_id: call.queue_id,
      position,
      waiting: waiting.length,
      wait_seconds: waitSeconds,
      max_wait_seconds: maxWait,
      overflow_queue_id: queue?.overflow_queue_id ?? null,
      hold_message: holdMessage,
      announcement,
      business_hours: queue?.business_hours ?? null,
    };
  }

  // D22: move callers waiting longer than max_wait_seconds to the overflow
  // queue and return announcements so the runtime can speak them.
  function createCallbackInternal(input = {}) {
    const phone = String(input.phone ?? input.callerNumber ?? input.number ?? "").trim();
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) {
      throw Object.assign(new Error(CALLBACK_PHONE_FORMAT_MESSAGE), { status: 400 });
    }
    const queue =
      state.queues.find((item) => item.id === input.queueId) ?? state.queues[0];
    const callback = {
      id: newId("cb"),
      phone,
      name: String(input.name ?? input.callerLabel ?? "Callback request").trim() || "Callback request",
      reason: String(input.reason ?? "Callback requested").trim() || "Callback requested",
      queue_id: queue.id,
      skill: queue.skill,
      source: input.source ?? "manual",
      source_call_id: input.callId ?? null,
      scheduled_at: input.scheduledAt ?? null,
      status: "pending",
      call_id: null,
      agent_id: null,
      disposition: null,
      last_error: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      started_at: null,
      ended_at: null,
    };
    state.callbacks.push(callback);
    return { callback: clone(callback) };
  }

  // liveOnly skips the finished-call history before copying, so requests
  // that never return finished calls do not pay to clone them. view:false
  // skips the per-line summary the Center's internal turn copy never reads.
  function snapshot({ liveOnly = false, view = true } = {}) {
    const now = Date.now();
    const calls = liveOnly ? state.calls.filter((call) => liveCall(call)) : state.calls;
    const legs = liveOnly
      ? (() => {
          const ids = new Set(calls.map((call) => call.id));
          return state.legs.filter((leg) => ids.has(leg.work_item_id));
        })()
      : state.legs;
    const callbacks = liveOnly
      ? state.callbacks.filter((callback) =>
          ["pending", "calling", "failed"].includes(callback.status),
        )
      : state.callbacks;
    const snap = {
      agents: clone(state.agents),
      queues: clone(state.queues),
      contacts: clone(state.contacts),
      routes: clone(state.routes),
      dispositions: clone(state.dispositions),
      calls: clone(calls).sort((a, b) =>
        String(b.created_at).localeCompare(String(a.created_at)),
      ),
      legs: clone(legs),
      callbacks: clone(callbacks).sort((a, b) =>
        String(b.created_at).localeCompare(String(a.created_at)),
      ),
      settings: clone(state.settings),
    };
    if (!view) return snap;
    snap.queuesView = state.queues.map((queue) => {
        const queueCalls = state.calls.filter((call) => call.queue_id === queue.id);
        const waitingCalls = queueCalls.filter((call) => call.state === "queued");
        const activeCalls = queueCalls.filter(
          (call) => !["queued", "ended", "transferred"].includes(call.state),
        );
        const longestWait = waitingCalls.reduce((longest, call) => {
          const created = Date.parse(call.created_at);
          const seconds = Number.isFinite(created) ? Math.max(0, (now - created) / 1000) : 0;
          return Math.max(longest, seconds);
        }, 0);
        return {
          ...queue,
          waiting: waitingCalls.length,
          active: activeCalls.length,
          longest_wait_seconds: Math.floor(longestWait),
          available_agents: state.agents.filter(
            (agent) =>
              agent.status === "Available" &&
              agent.kind !== "clinician" &&
              skillMatch(agent, queue.skill),
          ).length,
          busy_agents: state.agents.filter(
            (agent) => agent.status === "Busy" && skillMatch(agent, queue.skill),
          ).length,
      };
    });
    return snap;
  }

  function hydrate(saved, options = {}) {
    if (!saved) return;
    const preserveCallerSpeech = options?.preserveCallerSpeech === true;
    if (Array.isArray(saved.agents)) state.agents = clone(saved.agents);
    if (Array.isArray(saved.queues)) state.queues = clone(saved.queues);
    if (Array.isArray(saved.contacts)) state.contacts = clone(saved.contacts);
    if (Array.isArray(saved.routes)) state.routes = clone(saved.routes);
    if (Array.isArray(saved.dispositions)) state.dispositions = clone(saved.dispositions);
    if (Array.isArray(saved.calls)) state.calls = clone(saved.calls);
    for (const call of state.calls) {
      if (preserveCallerSpeech && call.caller_speech && typeof call.caller_speech === "object") {
        // Center turns rebuild the engine from records it saved itself: keep
        // the speaking state so the ended event can still match across turns.
        const speechState = ["active", "none", "unknown"].includes(call.caller_speech.state)
          ? call.caller_speech.state
          : "unknown";
        call.caller_speech = {
          state: speechState,
          id: call.caller_speech.id ?? null,
          kind: call.caller_speech.kind ?? null,
          seq: Number(call.caller_speech.seq) || 0,
        };
      } else {
        // Rebuilt after a restart or loaded from older data: never trust a saved
        // speaking state, because events may have been missed. Fail safe: unknown.
        // Exception: a waiting-in-line browser call saved with speech already
        // finished (none) keeps that state, so the relay is told waiting true,
        // speaking false and the waiting tune resumes without an offer.
        const waitingNone =
          call.staff_audio === "browser" &&
          call.direction === "inbound" &&
          ["queued", "agent_ringing"].includes(call.state) &&
          call.caller_speech?.state === "none";
        call.caller_speech = {
          state: waitingNone ? "none" : "unknown",
          id: null,
          kind: null,
          seq: Number(call.caller_speech?.seq) || 0,
        };
      }
      call.stream_stop_skipped = preserveCallerSpeech
        ? call.stream_stop_skipped === true
        : false;
      call.ring_stream_attempted = call.ring_stream_attempted === true;
      call.ring_stream_attempts = Number.isInteger(call.ring_stream_attempts)
        ? Math.max(0, call.ring_stream_attempts)
        : call.ring_stream_attempted
          ? 1
          : 0;
      call.ring_stream_retry_pending = call.ring_stream_retry_pending === true;
      call.stream_ring = call.stream_ring === true;
      call.stream_line = call.stream_line === true;
      call.relay_check_at = Number.isFinite(Date.parse(call.relay_check_at ?? ""))
        ? call.relay_check_at
        : null;
      call.relay_check_failures =
        Number.isInteger(call.relay_check_failures) && call.relay_check_failures > 0
          ? call.relay_check_failures
          : 0;
      call.relay_recover_attempts =
        Number.isInteger(call.relay_recover_attempts) && call.relay_recover_attempts > 0
          ? call.relay_recover_attempts
          : 0;
      call.relay_recover_expires_at = Number.isFinite(
        Date.parse(call.relay_recover_expires_at ?? ""),
      )
        ? call.relay_recover_expires_at
        : null;
      call.relay_leg_check_failures =
        Number.isInteger(call.relay_leg_check_failures) && call.relay_leg_check_failures > 0
          ? call.relay_leg_check_failures
          : 0;
      // Calls saved before the menu deadline existed, or loaded after a
      // restart, get one fresh 15 s window from start-up.
      if (call.state === "ivr" && !Number.isFinite(Date.parse(call.ivr_stuck_at ?? ""))) {
        call.ivr_stuck_at = new Date(Date.now() + IVR_STUCK_GRACE_MS).toISOString();
      }
    }
    if (Array.isArray(saved.legs)) state.legs = clone(saved.legs);
    if (Array.isArray(saved.callbacks)) state.callbacks = clone(saved.callbacks);
    if (saved.settings) state.settings = { ...state.settings, ...clone(saved.settings) };
    normalizeAgents();
  }

  // Put records changed on a lines copy back into the engine by id. New
  // callbacks are appended; existing records are replaced whole so fields
  // added by the lines rules survive the next snapshot.
  function replaceRecords(patch = {}) {
    for (const [listName, incoming] of [
      ["agents", patch.agents],
      ["queues", patch.queues],
      ["calls", patch.calls],
      ["legs", patch.legs],
      ["callbacks", patch.callbacks],
    ]) {
      if (!Array.isArray(incoming)) continue;
      for (const record of incoming) {
        if (!record?.id) continue;
        const index = state[listName].findIndex((item) => item.id === record.id);
        if (index >= 0) state[listName][index] = clone(record);
        else state[listName].push(clone(record));
      }
    }
  }

  function getAgent(agentId) {
    const agent = agentById(agentId);
    return agent ? clone(agent) : null;
  }

  function upsertAgent(patch) {
    if (!patch?.id) throw Object.assign(new Error("Agent id is required"), { status: 400 });
    const existing = agentById(patch.id);
    if (existing) Object.assign(existing, patch, { updated_at: nowIso() });
    else state.agents.push({ softphone_notice: null, ...patch, updated_at: nowIso() });
    return { agent: clone(agentById(patch.id)) };
  }

  function upsertQueue(patch) {
    if (!patch?.id) throw Object.assign(new Error("Queue id is required"), { status: 400 });
    const existing = state.queues.find((queue) => queue.id === patch.id);
    if (existing) Object.assign(existing, patch);
    else state.queues.push({ ...patch });
    return { queue: clone(state.queues.find((queue) => queue.id === patch.id)) };
  }

  function upsertRoute(route) {
    if (!route?.phone_number) throw Object.assign(new Error("phone_number is required"), { status: 400 });
    const existing = state.routes.find((item) => item.phone_number === route.phone_number);
    if (existing) Object.assign(existing, route);
    else state.routes.push({ ...route });
    return { route: clone(state.routes.find((item) => item.phone_number === route.phone_number)) };
  }

  function removeRoute(phoneNumber) {
    state.routes = state.routes.filter((item) => item.phone_number !== phoneNumber);
    return { removed: phoneNumber };
  }

  function setDispositions(list) {
    state.dispositions = [...new Set((Array.isArray(list) ? list : []).map((item) => String(item).trim()).filter(Boolean))];
    return { dispositions: clone(state.dispositions) };
  }

  function updateSettings(patch) {
    state.settings = { ...state.settings, ...patch };
    return { settings: clone(state.settings) };
  }

  function clearAgentStatusNotice(agentId) {
    const agent = agentById(agentId);
    if (!agent || !agent.status_notice) return false;
    agent.status_notice = null;
    return true;
  }

  function setAgentStatus(agentId, status) {
    if (!AGENT_STATUSES.has(status)) {
      throw Object.assign(new Error("Unsupported agent status"), { status: 400 });
    }
    const agent = agentById(agentId);
    if (!agent) throw Object.assign(new Error("Unknown agent"), { status: 404 });
    if (status === "Busy") {
      agent.status = "Busy";
      agent.pending_status = null;
    } else if (agentHasActiveCall(agent.id) || agentHasPendingWrap(agent.id)) {
      // Reference parity: a status change during a call or wrap-up becomes the pending
      // status applied when the agent finishes wrap-up.
      agent.pending_status = status;
    } else {
      agent.status = status;
      agent.pending_status = null;
    }
    agent.updated_at = nowIso();
    if (agent.status !== "Available") {
      for (const call of state.calls) {
        if (call.state === "queued" && call.offered_agent_id === agent.id) {
          call.offered_agent_id = null;
          touch(call);
        }
      }
    }
    if (lineRule("engineRoutesLines")) {
      const offers = offerQueuedCalls();
      return { agent: clone(agent), offers, commands: offers };
    }
    return { agent: clone(agent), offers: [], commands: [] };
  }

  function setAgentEndpoint(agentId, endpointType, endpointValue) {
    const agent = agentById(agentId);
    if (!agent) throw Object.assign(new Error("Unknown agent"), { status: 404 });
    if (!["pstn", "sip"].includes(endpointType)) {
      throw Object.assign(new Error(STAFF_PHONE_KIND_MESSAGE), { status: 400 });
    }
    const value = String(endpointValue ?? "").trim();
    if (!value) throw Object.assign(new Error(STAFF_PHONE_REQUIRED_MESSAGE), { status: 400 });
    if (endpointType === "pstn" && !/^\+[1-9]\d{7,14}$/.test(value)) {
      throw Object.assign(new Error(STAFF_PHONE_FORMAT_MESSAGE), { status: 400 });
    }
    if (endpointType === "sip" && !/^sip:[^\s]+$/i.test(value)) {
      throw Object.assign(new Error(STAFF_PHONE_SIP_FORMAT_MESSAGE), { status: 400 });
    }
    agent.endpoint_type = endpointType;
    agent.endpoint_value = value;
    if (endpointType === "pstn") agent.pstn_endpoint = value;
    else agent.sip_endpoint = value;
    agent.updated_at = nowIso();
    return { agent: clone(agent) };
  }

  // Used when a test run ends and there is no valid phone to put back.
  function clearAgentEndpoint(agentId) {
    const agent = agentById(agentId);
    if (!agent) throw Object.assign(new Error("Unknown agent"), { status: 404 });
    agent.endpoint_value = "";
    agent.pstn_endpoint = "";
    agent.updated_at = nowIso();
    return { agent: clone(agent) };
  }

  function createCall(fields) {
    const call = {
      id: newId("call"),
      direction: fields.direction,
      state: fields.state,
      queue_id: fields.queue_id ?? null,
      agent_id: fields.agent_id ?? null,
      skill: fields.skill ?? null,
      contact_id: fields.contact_id ?? null,
      caller_label: fields.caller_label ?? "Sample caller",
      caller_number: fields.caller_number ?? null,
      destination_number: fields.destination_number ?? null,
      reason: fields.reason ?? "",
      muted: false,
      held: false,
      disposition: null,
      wrap_notes: null,
      conference_id: null,
      conference_participants: [],
      callback_id: fields.callback_id ?? null,
      offered_agent_id: fields.offered_agent_id ?? null,
      declined_agent_ids: [],
      ivr_stage: fields.ivr_stage ?? null,
      ivr_choice: null,
      ivr_attempt: fields.ivr_attempt ?? 0,
      ivr_attempts: fields.ivr_attempts ?? 0,
      last_dtmf: null,
      pending_hangup_call_control_id: null,
      failure_reason: null,
      connected_at: null,
      priority: fields.priority ?? 0,
      queue_position: null,
      queue_entered_at: fields.queue_entered_at ?? nowIso(),
      first_offered_at: null,
      last_offered_at: null,
      acceptance_required: false,
      acceptance_started_at: null,
      control_state: {},
      muted_pending: null,
      hold_pending: null,
      dial_seq: 0,
      after_hours: false,
      routing_number: fields.routing_number ?? null,
      ivr_prompt: fields.ivr_prompt ?? null,
      ivr_valid_digits: fields.ivr_valid_digits ?? lineRule("validDigits"),
      menu: fields.menu ?? null,
      menu_version: fields.menu_version ?? null,
      ivr_stuck_at: fields.ivr_stuck_at ?? null,
      staff_audio: fields.staff_audio ?? (state.settings.softphone ? "browser" : null),
      relay_version: 0,
      relay_end_sent: false,
      offer_expires_at: null,
      stream_state: null,
      stream_started_at: null,
      stream_expires_at: null,
      stream_seq: 0,
      stream_command_id: null,
      stream_id: null,
      stream_attempt_started_at: null,
      staff_lost_at: null,
      staff_connected_at: null,
      first_staff_frame_at: null,
      staff_reconnect_expires_at: null,
      staff_reconnect_retry_until: null,
      staff_reconnect_next_check_at: null,
      stream_via_dial: false,
      stream_answer_sent: false,
      stream_stop_skipped: false,
      ring_stream_attempted: false,
      ring_stream_attempts: 0,
      ring_stream_retry_pending: false,
      stream_ring: false,
      stream_line: false,
      relay_check_at: null,
      relay_check_failures: 0,
      relay_recover_attempts: 0,
      relay_recover_expires_at: null,
      relay_leg_check_failures: 0,
      caller_speech: { state: "unknown", id: null, kind: null, seq: 0 },
      avoid_agent_ids: [],
      cleanup: null,
      created_at: nowIso(),
      updated_at: nowIso(),
      ended_at: null,
    };
    state.calls.push(call);
    return call;
  }

  function enqueueInbound(input) {
    const contact = lookupContact(input.caller_number);
    const queue =
      state.queues.find((item) => item.id === input.queue_id) ??
      state.queues.find((item) => item.id === contact?.queue_id) ??
      state.queues[0];
    const call = createCall({
      direction: "inbound",
      state: "queued",
      queue_id: queue.id,
      skill: queue.skill,
      contact_id: contact?.id ?? null,
      caller_label: input.caller_label ?? contact?.label ?? "Inbound caller",
      caller_number: input.caller_number ?? null,
      destination_number: input.destination_number ?? null,
      reason: input.reason ?? contact?.reason ?? queue.description,
      priority: input.priority ?? queue.priority ?? 0,
      queue_entered_at: input.queue_entered_at ?? nowIso(),
    });
    const customer = addLeg(call, "customer", "pstn", call.caller_number);
    customer.call_control_id = input.call_control_id || `demo-inbound-${call.id}`;
    customer.state = "answered";
    if (lineRule("engineRoutesLines")) {
      refreshQueuePositions();
      const gate = recordingNoticeGate(call);
      const commands = [];
      if (gate.speak) commands.push(gate.speak);
      if (!gate.pending) {
        const offered = pickAgent(queue.skill);
        call.offered_agent_id = offered?.id ?? null;
        if ((state.settings.autoRing || browserCall(call)) && offered) {
          commands.push(...beginAgentDial(call, offered).commands);
        }
      } else {
        call.offered_agent_id = null;
      }
      return { call: clone(call), commands };
    }
    call.offered_agent_id = null;
    const gate = recordingNoticeGate(call);
    return { call: clone(call), commands: gate.speak ? [gate.speak] : [] };
  }

  function startInboundIvr(input) {
    const contact = lookupContact(input.caller_number);
    const route = routeForNumber(input.destination_number);
    const menu = input.menu && typeof input.menu === "object"
      ? clone(input.menu)
      : startingMenu({
          route: route?.enabled === false ? null : route,
          queues: state.queues,
          organizationName: state.settings.organizationName ?? "Contact Center",
          brandGreeting: state.settings.brandGreeting,
        });
    const defaultQueue =
      state.queues.find((item) => item.id === menu?.silence?.lineId) ??
      state.queues.find((item) => item.id === route?.default_queue) ??
      state.queues[0] ??
      null;
    const hours = route?.business_hours ?? defaultQueue?.business_hours ?? null;
    const now = input.now ?? Date.now();
    const afterHours =
      lineRule("afterHoursGreeting") && Boolean(hours) && !withinBusinessHours(hours, now);
    const afterHoursMessage =
      route?.after_hours_message ||
      defaultQueue?.after_hours_message ||
      lineRule("afterHoursDefault");
    const promptPayload = menuSsml(menu, { afterHoursMessage: afterHours ? afterHoursMessage : null });
    const validDigits = menuValidDigits(menu);
    const call = createCall({
      direction: "inbound",
      state: "ivr",
      queue_id: null,
      skill: null,
      contact_id: contact?.id ?? null,
      caller_label: contact?.label ?? "Inbound caller",
      caller_number: input.caller_number ?? null,
      destination_number: input.destination_number ?? null,
      reason: contact?.reason ?? "Inbound call",
      ivr_stage: afterHours ? "after_hours" : "menu",
      routing_number: input.destination_number ?? null,
      ivr_prompt: promptPayload,
      ivr_valid_digits: validDigits,
      menu,
      menu_version: input.menuVersion ?? null,
      priority: defaultQueue?.priority ?? 0,
    });
    call.after_hours = afterHours;
    call.after_hours_message = afterHours ? afterHoursMessage : null;
    // The whole single menu message (with its 4 s pause) plus the gather wait.
    call.ivr_stuck_at = new Date(
      now + ivrPromptWindowMs(promptPayload, IVR_MENU_TIMEOUT_MS),
    ).toISOString();
    const customer = addLeg(call, "customer", "pstn", call.caller_number);
    customer.call_control_id = input.call_control_id || `demo-inbound-${call.id}`;
    customer.state = "answered";
    return {
      call: clone(call),
      contact: contact ? clone(contact) : null,
      commands: [],
      after_hours: afterHours,
      menu_prompt: call.ivr_prompt,
      valid_digits: validDigits,
    };
  }

  // Off (CC_BUSY_LINES off) uses the live f3679c9 engine rules.
  function routeIvr(callId, digits, options = {}) {
    if (lineRule("engineRoutesLines")) return routeIvrLive(callId, digits, options);
    const call = callById(callId);
    if (!call) throw Object.assign(new Error("Unknown call"), { status: 404 });
    if (
      call.state !== "ivr" ||
      call.ivr_stage === "routed" ||
      call.ivr_stage === "callback" ||
      call.ivr_stage === "message"
    ) {
      return { call: clone(call), commands: [], ignored: true };
    }
    const raw = String(digits ?? "").trim();
    const customer = legRole(call.id, "customer");
    const route = routeForNumber(call.routing_number ?? call.destination_number);
    const menu = menuForCall(call, { route, queues: state.queues, settings: state.settings });
    const decision = chooseMenuStep(call, { menu, digits, options });
    if (decision.ignored) {
      return { call: clone(call), commands: [], ignored: true, staleAttempt: true };
    }
    const eventAttempt = Number.isInteger(options.attempt) ? options.attempt : 0;
    const stopOldGather = decision.validKey && (call.ivr_attempt ?? 0) > eventAttempt;
    const gatherStopCommands = () =>
      stopOldGather && customer?.call_control_id
        ? [
            {
              type: "gather_stop",
              sessionId: call.id,
              callControlId: customer.call_control_id,
              role: "customer",
            },
          ]
        : [];

    if (decision.retry) {
      touch(call);
      const gatherCommand = buildRepeatGather(call, {
        menu,
        callControlId: customer?.call_control_id ?? null,
        markSpeech: markCallerSpeechStarted,
        nowMs: Date.now(),
      });
      return {
        call: clone(call),
        commands: [gatherCommand],
        routed_by: null,
        reason: decision.reason,
        retry: true,
        attempt: call.ivr_attempt,
      };
    }

    const ending = decision.ending;
    call.ivr_choice = raw || "timeout";
    if (ending?.kind === "message") {
      const commands = [...gatherStopCommands()];
      const speak = speakMenuMessage(call, customer, ending.text, {
        callerSpeakCommand,
        nowMs: Date.now(),
      });
      if (speak) commands.push(speak);
      touch(call);
      return { call: clone(call), commands, routed_by: raw || "timeout" };
    }
    clearCallMenu(call);
    const timeoutQueueId = route?.default_queue ?? state.queues[0]?.id ?? "q_intake";
    const callbackMenu = ending?.kind === "callback";
    const queueId =
      ending?.kind === "line" || ending?.kind === "callback"
        ? ending.lineId || timeoutQueueId
        : timeoutQueueId;
    const queue = state.queues.find((item) => item.id === queueId) ?? state.queues[0];
    call.queue_id = queue.id;
    call.skill = queue.skill;
    call.priority = queue.priority ?? 0;
    call.ivr_stage = callbackMenu ? "callback" : "routed";
    if (!call.contact_id) call.reason = queue.description;
    touch(call);
    const commands = [...gatherStopCommands()];
    const gate = recordingNoticeGate(call);
    if (gate.speak) commands.push(gate.speak);
    return {
      call: clone(call),
      queue: clone(queue),
      queueId: queue.id,
      callbackMenu,
      commands,
      routed_by: raw || "timeout",
    };
  }

  // A caller left in the menu with no webhook progress is moved to the
  // default queue once, through the same timeout path a missed gather uses.
  // A caller left in a message ending is hung up instead.
  function expireStuckIvr(now = Date.now()) {
    const routed = [];
    const commands = [];
    for (const call of state.calls) {
      if (call.state !== "ivr" || call.direction !== "inbound") continue;
      const deadline = Date.parse(call.ivr_stuck_at ?? "");
      if (!Number.isFinite(deadline) || now < deadline) continue;
      const customer = legRole(call.id, "customer");
      if (customer && customer.state === "ended") continue;
      if (call.ivr_stage === "message") {
        const ended = hangup(call.id, { reason: "message_done" });
        routed.push(call.id);
        commands.push(...(ended.commands ?? []));
        continue;
      }
      const result = routeIvr(call.id, "", {
        reason: "timeout",
        attempt: call.ivr_attempt ?? 0,
        skipRetry: true,
      });
      if (result.ignored) continue;
      routed.push(call.id);
      commands.push(...result.commands);
    }
    return { routed, commands };
  }

  function beginAgentDial(call, agent) {
    call.agent_id = agent.id;
    call.offered_agent_id = agent.id;
    call.first_offered_at ??= nowIso();
    call.last_offered_at = nowIso();
    agent.status = "Busy";
    agent.last_assigned_at = nowIso();
    agent.updated_at = nowIso();
    clearAgentNotice(agent);
    let leg = legsFor(call.id).find(
      (item) => item.leg_role === "agent" && item.state !== "ended",
    );
    if (browserCall(call) || state.settings.softphone) {
      call.staff_audio = "browser";
      if (!leg) leg = addLeg(call, "agent", "browser", null);
      leg.endpoint_type = "browser";
      leg.endpoint_value = null;
      leg.call_control_id = null;
      leg.state = "ringing";
      leg.updated_at = nowIso();
      call.offer_expires_at = new Date(Date.now() + SOFTPHONE_OFFER_TIMEOUT_MS).toISOString();
      const keepRingStream = ["starting", "started"].includes(call.stream_state);
      if (!keepRingStream) clearStreamState(call);
      call.connected_at = null;
      setCallState(call, "agent_ringing");
      const commands = [nextRelayWarm(call)];
      if (!keepRingStream) {
        const ring = startRingStream(call.id, agent.id);
        if (ring.commands.length) commands.push(...ring.commands);
      }
      return { commands };
    }
    if (!leg) leg = addLeg(call, "agent", agent.endpoint_type, agent.endpoint_value);
    leg.endpoint_type = agent.endpoint_type;
    leg.endpoint_value = agent.endpoint_value;
    leg.call_control_id = null;
    leg.state = "dialing";
    leg.updated_at = nowIso();
    const customerNumber = call.direction === "outbound" ? call.destination_number : call.caller_number;
    setCallState(call, "agent_ringing");
    const commands = [
      {
        type: "dial",
        role: "agent",
        sessionId: call.id,
        dialId: leg.id,
        to: agent.endpoint_value,
        clientState: {
          role: "agent",
          sessionId: call.id,
          customerNumber,
          customerCallControlId: legRole(call.id, "customer")?.call_control_id ?? null,
        },
      },
    ];
    return { commands };
  }

  // Open the caller's media stream when the caller enters a line. The stream
  // stays open while they wait, are offered to staff and talk; it closes on
  // call end. Returns the stream command plus the pre-answer hold control.
  function startLineStream(callId) {
    const call = callById(callId);
    if (!call || TERMINAL.has(call.state) || call.state === "transferred") {
      return { call: call ? clone(call) : null, commands: [] };
    }
    if (!state.settings.softphone) return { call: clone(call), commands: [] };
    if (["starting", "started"].includes(call.stream_state)) {
      return { call: clone(call), commands: [] };
    }
    call.staff_audio = "browser";
    const customer = legRole(call.id, "customer");
    if (!customer?.call_control_id) return { call: clone(call), commands: [] };
    const commands = [];
    const skipStop = call.caller_speech?.state === "none";
    if (!skipStop) {
      commands.push({
        type: "playback_stop",
        sessionId: call.id,
        callControlId: customer.call_control_id,
      });
      if (call.caller_speech?.state === "active") {
        call.caller_speech = { ...call.caller_speech, state: "none" };
      }
    }
    const streamStart = beginStreamAttempt(call, {
      callControlId: customer.call_control_id,
      stopSkipped: skipStop,
    });
    call.stream_line = true;
    commands.push(streamStart);
    return { call: clone(call), commands };
  }

  // Offer a queued line call to the person lines.chooseOffers chose.
  function offerLineCall(callId, agentId) {
    const call = callById(callId);
    const agent = agentById(agentId);
    if (!call || !agent || TERMINAL.has(call.state) || call.state !== "queued") {
      return { call: call ? clone(call) : null, commands: [] };
    }
    if (!state.settings.autoRing && !browserCall(call) && !state.settings.softphone) {
      call.offered_agent_id = agent.id;
      touch(call);
      return { call: clone(call), commands: [] };
    }
    const started = beginAgentDial(call, agent);
    return { call: clone(call), commands: started.commands };
  }

  function startOutbound({
    agentId,
    destination,
    callerLabel,
    reason,
    callbackId = null,
    contact = undefined,
    queueId = null,
    skill = null,
  }) {
    const agent = agentById(agentId);
    if (!agent) throw Object.assign(new Error("Unknown agent"), { status: 404 });
    const reservedCallback = callbackId ? callbackById(callbackId) : null;
    const reservedClaimant =
      Boolean(reservedCallback) &&
      reservedCallback.status === "calling" &&
      reservedCallback.agent_id === agent.id;
    if (state.settings.softphone) {
      if (agent.status !== "Available" && !reservedClaimant) {
        throw Object.assign(new Error(CALL_NOT_AVAILABLE_MESSAGE), { status: 409 });
      }
      if (agentHasPendingWrap(agent.id)) {
        throw Object.assign(new Error(FINISH_WRAP_UP_MESSAGE), { status: 409 });
      }
      if (agentHasActiveCall(agent.id)) {
        throw Object.assign(new Error(ALREADY_ON_CALL_MESSAGE), { status: 409 });
      }
      if (!browserPresenceEligible(agent.id)) {
        throw Object.assign(
          new Error("Your phone is not ready. Allow the microphone and try again."),
          { status: 409, code: "SOFTPHONE_NOT_READY" },
        );
      }
      const dialTo = String(destination ?? "").trim();
      if (!dialTo) throw Object.assign(new Error(DESTINATION_REQUIRED_MESSAGE), { status: 400 });
      destinationError(dialTo, { mode: state.settings.mode ?? "demo" });
      const matched = contact === undefined ? lookupContact(dialTo) : contact;
      const call = createCall({
        direction: "outbound",
        state: "customer_dialing",
        agent_id: agent.id,
        offered_agent_id: agent.id,
        staff_audio: "browser",
        caller_label: callerLabel || matched?.label || "Outbound contact",
        destination_number: dialTo,
        caller_number: dialTo,
        reason: reason || matched?.reason || "Outbound click-to-call",
        contact_id: matched?.id ?? null,
        queue_id: queueId ?? null,
        skill: skill ?? null,
        callback_id: callbackId,
      });
      call.staff_audio = "browser";
      call.stream_via_dial = true;
      call.stream_answer_sent = false;
      call.caller_speech = { state: "none", id: null, kind: null, seq: 0 };
      const customer = addLeg(call, "customer", dialTo.startsWith("sip:") ? "sip" : "pstn", dialTo);
      customer.state = "dialing";
      const agentLeg = addLeg(call, "agent", "browser", null);
      agentLeg.endpoint_type = "browser";
      agentLeg.endpoint_value = null;
      agentLeg.call_control_id = null;
      agentLeg.state = "answered";
      agent.status = "Busy";
      agent.last_assigned_at = nowIso();
      agent.updated_at = nowIso();
      clearAgentNotice(agent);
      call.first_offered_at ??= nowIso();
      call.last_offered_at = nowIso();
      setCallState(call, "customer_dialing");
      const commands = [
        nextRelayWarm(call),
        {
          type: "dial",
          role: "customer",
          sessionId: call.id,
          dialId: customer.id,
          to: dialTo,
          streamInDial: true,
          room: call.id,
          clientState: { role: "customer", sessionId: call.id },
        },
      ];
      return { call: clone(call), commands };
    }
    if (!agent.endpoint_value) throw Object.assign(new Error(NO_STAFF_PHONE_SAVED_MESSAGE), { status: 400 });
    if (agent.status !== "Available" && !reservedClaimant) {
      throw Object.assign(new Error(CALL_NOT_AVAILABLE_MESSAGE), { status: 409 });
    }
    if (agentHasPendingWrap(agent.id)) {
      throw Object.assign(new Error(FINISH_WRAP_UP_MESSAGE), { status: 409 });
    }
    if (endpointBusy(agent)) {
      throw Object.assign(new Error(STAFF_PHONE_BUSY_MESSAGE), { status: 409 });
    }
    const to = String(destination ?? "").trim();
    if (!to) throw Object.assign(new Error(DESTINATION_REQUIRED_MESSAGE), { status: 400 });
    // D15: enforce destination validation on the server for every outbound dial.
    destinationError(to, { mode: state.settings.mode ?? "demo" });
    const matched = contact === undefined ? lookupContact(to) : contact;
    const call = createCall({
      direction: "outbound",
      state: "initiating",
      agent_id: agent.id,
      caller_label: callerLabel || matched?.label || "Outbound contact",
      destination_number: to,
      caller_number: to,
      reason: reason || matched?.reason || "Outbound click-to-call",
      contact_id: matched?.id ?? null,
      queue_id: queueId ?? null,
      skill: skill ?? null,
      callback_id: callbackId,
    });
    addLeg(call, "customer", to.startsWith("sip:") ? "sip" : "pstn", to);
    const started = beginAgentDial(call, agent);
    return { call: clone(call), commands: started.commands };
  }

  function answerQueued(agentId, callId) {
    const agent = agentById(agentId);
    const call = callById(callId);
    if (!agent || !call) throw Object.assign(new Error("Unknown call or agent"), { status: 404 });
    if (call.staff_audio === "browser" || state.settings.softphone) {
      return answerQueuedBrowser(agent, call);
    }
    if (call.state !== "queued") throw Object.assign(new Error("Call is not queued"), { status: 409 });
    if (call.offered_agent_id && call.offered_agent_id !== agentId) {
      throw Object.assign(new Error("Call is offered to another agent"), { status: 409 });
    }
    if (agent.status !== "Available") throw Object.assign(new Error("Agent is not Available"), { status: 409 });
    if (agentHasPendingWrap(agent.id)) {
      throw Object.assign(new Error("Finish wrap-up before taking another call"), { status: 409 });
    }
    if (endpointBusy(agent)) {
      throw Object.assign(new Error("This staff phone is already on a call"), { status: 409 });
    }
    if (
      failedAgentEndpoints(call.id).includes(String(agent.endpoint_value ?? "").trim())
    ) {
      throw Object.assign(
        new Error("That staff phone did not answer this call. Use a different phone."),
        { status: 409 },
      );
    }
    if (!skillMatch(agent, call.skill)) {
      throw Object.assign(new Error("Agent skill does not match this queue"), { status: 409 });
    }
    const started = beginAgentDial(call, agent);
    return { call: clone(call), commands: started.commands };
  }

  function answerQueuedBrowser(agent, call) {
    if (TERMINAL.has(call.state) || call.state === "transferred") {
      throw Object.assign(new Error("This call has already ended."), { status: 409, code: "CALL_ENDED" });
    }
    if (call.agent_id && call.agent_id !== agent.id) {
      throw Object.assign(new Error("This call was already answered by someone else."), {
        status: 409,
        code: "CALL_TAKEN",
      });
    }
    if (call.offered_agent_id && call.offered_agent_id !== agent.id) {
      throw Object.assign(new Error("This call is offered to another person."), {
        status: 409,
        code: "CALL_OFFERED_ELSEWHERE",
      });
    }
    if (
      call.agent_id === agent.id &&
      ["agent_answered", "bridged", "held"].includes(call.state)
    ) {
      return { call: clone(call), commands: [] };
    }
    if (!["queued", "agent_ringing"].includes(call.state)) {
      throw Object.assign(new Error("This call is not ringing."), { status: 409, code: "CALL_NOT_RINGING" });
    }
    const ownOffer = call.state === "agent_ringing" && call.agent_id === agent.id;
    if (!(agent.status === "Available" || (ownOffer && agent.status === "Busy"))) {
      throw Object.assign(new Error("You need to be Available to take this call."), { status: 409 });
    }
    if (agentHasPendingWrap(agent.id)) {
      throw Object.assign(new Error("Finish wrap-up before taking another call."), { status: 409 });
    }
    const otherActive = state.calls.some(
      (item) =>
        item.id !== call.id &&
        item.agent_id === agent.id &&
        !TERMINAL.has(item.state) &&
        !["queued", "transferred"].includes(item.state),
    );
    if (otherActive) {
      throw Object.assign(new Error("You are already on a call."), { status: 409 });
    }
    if (!skillMatch(agent, call.skill)) {
      throw Object.assign(new Error("This call needs a different team."), { status: 409 });
    }
    const presenceReady = ownOffer
      ? browserPresenceEligibleForExistingCall(agent.id)
      : browserPresenceEligible(agent.id);
    if (!presenceReady) {
      throw Object.assign(
        new Error("Your phone is not ready. Allow the microphone and try again."),
        { status: 409, code: "SOFTPHONE_NOT_READY" },
      );
    }
    call.agent_id = agent.id;
    call.offered_agent_id = agent.id;
    call.staff_audio = "browser";
    call.offer_expires_at = null;
    call.acceptance_required = false;
    call.acceptance_started_at = null;
    call.control_state = {};
    agent.status = "Busy";
    agent.last_assigned_at = nowIso();
    agent.updated_at = nowIso();
    clearAgentNotice(agent);
    const leg = legRole(call.id, "agent") ?? addLeg(call, "agent", "browser", null);
    leg.endpoint_type = "browser";
    leg.endpoint_value = null;
    leg.call_control_id = null;
    leg.state = "answered";
    leg.updated_at = nowIso();
    const customer = legRole(call.id, "customer");
    const customerControlId = customer?.call_control_id ?? null;
    if (
      (call.stream_ring === true || call.stream_line === true || call.stream_state === "started") &&
      ["starting", "started"].includes(call.stream_state)
    ) {
      // The caller's stream already started while the phone was ringing.
      // Answer only opens the sound: one relay control, never a second stream.
      if (call.stream_state === "started") {
        call.held = false;
        call.connected_at ??= nowIso();
        setCallState(call, "bridged");
        for (const item of legsFor(call.id)) {
          if (item.state !== "ended" && item.leg_role !== "consult") item.state = "bridged";
          item.updated_at = nowIso();
        }
      } else {
        setCallState(call, "agent_answered");
      }
      touch(call);
      const commands = [relayControlForCall(call)];
      // The stream was opened while the phone rang, so no stream_start runs
      // here; if the hold/queue announcement is still playing (or its state
      // is unknown), stop it once on the caller leg. The stop is deferred
      // with the other slow browser commands, so talk opens without waiting
      // for its reply.
      if (customerControlId && call.caller_speech?.state !== "none") {
        commands.push({
          type: "playback_stop",
          sessionId: call.id,
          callControlId: customerControlId,
        });
      }
      return { call: clone(call), commands };
    }
    setCallState(call, "agent_answered");
    const commands = softphoneStreamStartCommands(call, customerControlId);
    return { call: clone(call), commands };
  }

  function rejectQueuedBrowser(call, agentId, decliningAgent) {
    const wasQueued = call.state === "queued";
    if (wasQueued) {
      if (call.offered_agent_id === agentId) call.offered_agent_id = null;
      touch(call);
      if (lineRule("engineRoutesLines")) {
        const exclude = [
          ...(call.avoid_agent_ids ?? []),
          ...(call.declined_agent_ids ?? []),
        ];
        const next = pickAgent(call.skill, null, exclude);
        call.offered_agent_id = next?.id ?? null;
        if (next) beginAgentDial(call, next);
        return {
          call: clone(call),
          commands: [],
          agentId: agentId ?? null,
          nextAgentId: next?.id ?? null,
        };
      }
      return {
        call: clone(call),
        commands: [],
        agentId: agentId ?? null,
        nextAgentId: null,
      };
    }
    const notice = "You declined the call.";
    if (call.direction === "outbound") {
      const previousAgentId = call.agent_id ?? null;
      const previousAgent = previousAgentId ? agentById(previousAgentId) : null;
      const commands = [];
      if (!call.relay_end_sent) commands.push(nextRelayControl(call, { end: true }));
      for (const leg of legsFor(call.id)) {
        if (leg.call_control_id && leg.state !== "ended" && leg.leg_role !== "agent") {
          commands.push({
            type: "hangup",
            sessionId: call.id,
            callControlId: leg.call_control_id,
            role: leg.leg_role,
          });
        }
        leg.state = "ended";
        leg.updated_at = nowIso();
      }
      call.agent_id = null;
      call.offered_agent_id = null;
      call.offer_expires_at = null;
      clearStreamState(call);
      call.connected_at = null;
      call.held = false;
      call.muted = false;
      call.control_state = {};
      call.acceptance_required = false;
      call.acceptance_started_at = null;
      setCallState(call, "ended");
      call.ended_at = nowIso();
      call.failure_reason = "agent_declined";
      releaseAgent(previousAgentId);
      setAgentNotice(previousAgent, "declined", notice);
      return { call: clone(call), commands, agentId: previousAgentId, nextAgentId: null };
    }
    const result = softphoneReturnCaller(call, { reason: "agent_declined", notice, code: "declined" });
    const commands = [...(result.commands ?? [])];
    if (lineRule("engineRoutesLines")) {
      const exclude = [
        agentId,
        ...(call.avoid_agent_ids ?? []),
        ...(call.declined_agent_ids ?? []),
      ].filter(Boolean);
      const excludeEndpoints = [...failedAgentEndpoints(call.id)].filter(Boolean);
      const next = pickAgent(call.skill, null, exclude, excludeEndpoints);
      call.offered_agent_id = next?.id ?? null;
      touch(call);
      if (next) commands.push(...beginAgentDial(call, next).commands);
      return { ...result, call: clone(call), commands, nextAgentId: next?.id ?? null };
    }
    return { ...result, commands };
  }

  function softphoneReturnCaller(call, options = {}) {
    const previousAgentId = call.agent_id ?? call.offered_agent_id ?? null;
    const previousAgent = previousAgentId ? agentById(previousAgentId) : null;
    const commands = [];
    clearRelayWatch(call);
    const streamWasActive = streamActive(call);
    if (previousAgentId) {
      call.avoid_agent_ids = [...new Set([...(call.avoid_agent_ids ?? []), previousAgentId])];
    }
    if (previousAgent) {
      setAgentNotice(previousAgent, options.code ?? "call_not_connected", options.notice ?? "The call did not connect.");
    }
    for (const leg of legsFor(call.id)) {
      if (leg.leg_role === "agent") {
        leg.state = "ended";
        leg.updated_at = nowIso();
      }
    }
    call.agent_id = null;
    call.offered_agent_id = null;
    call.offer_expires_at = null;
    call.acceptance_required = false;
    call.acceptance_started_at = null;
    call.control_state = {};
    call.held = false;
    call.muted = false;
    call.muted_pending = null;
    call.hold_pending = null;
    call.connected_at = null;
    call.staff_lost_at = null;
    call.staff_connected_at = null;
    call.staff_reconnect_expires_at = null;
    call.staff_reconnect_retry_until = null;
    call.staff_reconnect_next_check_at = null;
    call.conference_id = null;
    call.conference_participants = [];
    releaseAgent(previousAgentId, "Available");

    if (call.direction === "outbound") {
      if (options.stopStream && streamWasActive) {
        const stop = streamStopCommand(call);
        if (stop) commands.push(stop);
      }
      clearStreamState(call);
      if (!call.relay_end_sent) commands.push(nextRelayControl(call, { end: true }));
      for (const leg of legsFor(call.id)) {
        if (leg.leg_role !== "customer" || leg.state === "ended") continue;
        if (leg.call_control_id) {
          commands.push({
            type: "hangup",
            sessionId: call.id,
            callControlId: leg.call_control_id,
            role: "customer",
          });
        }
        leg.state = "ended";
        leg.updated_at = nowIso();
      }
      setCallState(call, "ended");
      call.ended_at = nowIso();
      call.failure_reason = String(options.reason ?? "stream_failed").slice(0, 120);
      return {
        call: clone(call),
        commands,
        agentId: previousAgentId,
        nextAgentId: null,
      };
    }

    setCallState(call, "queued");
    call.queue_position = null;
    // An inbound caller's live stream stays open while they wait in line (the
    // waiting music keeps playing) or move to the next person. A failure or a
    // caller that is being sent away stops and clears it.
    const liveInboundStream =
      call.direction === "inbound" &&
      (call.stream_ring === true || call.stream_line === true) &&
      streamWasActive;
    const keepStream = liveInboundStream && !options.stopStream;
    if (!keepStream) {
      if (streamWasActive) {
        const stop = streamStopCommand(call);
        if (stop) commands.push(stop);
      }
      clearStreamState(call);
    }
    const relayControl = relayControlForCall(call);
    if (relayControl) commands.push(relayControl);
    call.offered_agent_id = null;
    touch(call);
    return {
      call: clone(call),
      commands,
      agentId: previousAgentId,
      nextAgentId: null,
    };
  }

  // A live queued ring/line stream stays open so the waiting music keeps
  // playing; only dead ring flags are cleared, without a stop command.
  function settleRingStreams() {
    const callIds = [];
    const commands = [];
    for (const call of state.calls) {
      if (call.state !== "queued" || call.stream_ring !== true) continue;
      if (["starting", "started"].includes(call.stream_state)) continue;
      clearStreamState(call);
      touch(call);
      callIds.push(call.id);
    }
    return { callIds, commands, changed: callIds.length > 0 };
  }

  function browserStreamFailed(callId, reason, meta = {}) {
    const call = callById(callId);
    const noop = {
      call: call ? clone(call) : null,
      commands: [],
      changed: false,
    };
    if (!call || TERMINAL.has(call.state) || call.state === "transferred") return noop;
    if (call.staff_audio !== "browser") return noop;
    // A streaming.failed webhook only counts for the call's current stream
    // attempt. A late failure from a superseded attempt must never touch a
    // talking call.
    const eventStreamId = meta?.streamId ? String(meta.streamId) : null;
    if (eventStreamId) {
      if (call.stream_id && eventStreamId !== call.stream_id) return noop;
      if (!call.stream_id) {
        const occurredAt = Date.parse(meta?.occurredAt ?? "");
        const attemptStart = Date.parse(call.stream_attempt_started_at ?? "");
        if (Number.isFinite(occurredAt) && Number.isFinite(attemptStart) && occurredAt < attemptStart) {
          return noop;
        }
      }
    }
    // A ring-time stream failure while the phone is still ringing only stops
    // the stream and clears the attempt: the call stays offered and the staff
    // person keeps ringing. Answer later falls back to today's stream_start.
    if (call.state === "agent_ringing" && call.stream_ring === true) {
      const commands = [];
      const stop = streamStopCommand(call);
      if (stop) commands.push(stop);
      clearStreamState(call);
      touch(call);
      return {
        call: clone(call),
        commands,
        changed: true,
        nextAgentId: null,
      };
    }
    // A waiting-in-line stream failure only stops the stream: the caller
    // stays in the queue and the next speech-ended or offer path reopens it.
    if (call.state === "queued" && (call.stream_ring === true || call.stream_line === true)) {
      const commands = [];
      const stop = streamStopCommand(call);
      if (stop) commands.push(stop);
      clearStreamState(call);
      call.ring_stream_attempted = false;
      call.ring_stream_attempts = 0;
      touch(call);
      return {
        call: clone(call),
        commands,
        changed: true,
        nextAgentId: null,
      };
    }
    const connected = Boolean(call.connected_at) || ["bridged", "held"].includes(call.state);
    const active =
      connected ||
      ["agent_answered", "customer_dialing"].includes(call.state) ||
      call.stream_state === "starting";
    if (!active) return noop;
    let notice;
    if (call.direction === "outbound") {
      notice = connected
        ? "Sound dropped. The call ended. Check your connection and try again."
        : "Could not connect the call. Check your connection and try again.";
    } else {
      notice = connected
        ? "Sound dropped. The caller is back in line."
        : "Could not connect the call. The caller is back in line.";
    }
    const result = softphoneReturnCaller(call, {
      reason: reason || "stream_failed",
      notice,
      code: "stream_failed",
      stopStream:
        meta?.stopStream === true || call.stream_ring === true || call.stream_line === true,
    });
    return { ...result, changed: true };
  }

  function onRelayTelnyxLost(callId) {
    const call = callById(callId);
    if (!call || TERMINAL.has(call.state) || call.state === "transferred") {
      return { call: call ? clone(call) : null, commands: [], changed: false };
    }
    if (call.staff_audio !== "browser") {
      return { call: clone(call), commands: [], changed: false };
    }
    const connected = Boolean(call.connected_at) || ["bridged", "held"].includes(call.state);
    // Telnyx reconnects the media stream by itself. Before the call is
    // connected the 8 s stream limit and streaming.failed cover a failure;
    // once connected only a streaming.failed webhook gives up.
    if (!connected) {
      return { call: clone(call), commands: [], changed: false };
    }
    if (call.agent_id) {
      const agent = agentById(call.agent_id);
      setAgentNotice(agent, "sound_dropped", "Sound dropped. Reconnecting.");
      if (agent) agent.updated_at = nowIso();
    }
    return { call: clone(call), commands: [], changed: true };
  }

  // The relay reports that a staff tab's audio socket closed (page reload,
  // crash, network drop). A connected browser call stays with the person for
  // 45 s so they can come back before the caller is returned to the queue.
  function onStaffLost(callId, userId, atValue = Date.now()) {
    const call = callById(callId);
    const noop = {
      call: call ? clone(call) : null,
      commands: [],
      changed: false,
    };
    if (!call || !browserCall(call) || TERMINAL.has(call.state) || call.state === "transferred") {
      return noop;
    }
    if (!userId || (call.agent_id && call.agent_id !== userId)) return noop;
    const connected = Boolean(call.connected_at) || ["bridged", "held"].includes(call.state);
    if (!connected) return noop;
    const agent = agentById(userId);
    if (!agent) return noop;
    const at = eventTimeMs(atValue);
    const connectedAt = Date.parse(call.staff_connected_at ?? "");
    if (Number.isFinite(connectedAt) && connectedAt >= at) return noop;
    let changed = false;
    const lostAt = Date.parse(call.staff_lost_at ?? "");
    if (!Number.isFinite(lostAt) || at > lostAt) {
      call.staff_lost_at = new Date(at).toISOString();
      changed = true;
    }
    if (!call.staff_reconnect_expires_at) {
      call.staff_reconnect_expires_at = new Date(at + SOFTPHONE_RETURN_GRACE_MS).toISOString();
      changed = true;
    }
    if (
      agent.softphone_notice?.code !== "browser_lost" ||
      agent.softphone_notice?.message !== "Your browser lost the call. Reconnecting."
    ) {
      setAgentNotice(agent, "browser_lost", "Your browser lost the call. Reconnecting.");
      changed = true;
    }
    if (changed) touch(call);
    return {
      call: clone(call),
      commands: [],
      changed,
      agent: clone(agent),
    };
  }

  // The staff tab rejoined the room. Ignore a late connected event that is
  // older than the last lost event, clear the return deadline and notice.
  function onStaffConnected(callId, userId, atValue = Date.now()) {
    const call = callById(callId);
    const noop = {
      call: call ? clone(call) : null,
      commands: [],
      changed: false,
    };
    if (!call || !browserCall(call) || TERMINAL.has(call.state) || call.state === "transferred") {
      return noop;
    }
    if (!userId || (call.agent_id && call.agent_id !== userId)) return noop;
    const connected = Boolean(call.connected_at) || ["bridged", "held"].includes(call.state);
    if (!connected) {
      // Before Answer a reconnect still tells the room to keep talk empty so
      // the staff tab cannot hear the caller or let the caller hear it.
      const silent = relayControlForCall(call);
      return {
        call: clone(call),
        commands: silent ? [silent] : [],
        changed: false,
      };
    }
    const at = eventTimeMs(atValue);
    const lostAt = Date.parse(call.staff_lost_at ?? "");
    if (Number.isFinite(lostAt) && at < lostAt) return noop;
    let changed = false;
    const previousConnected = Date.parse(call.staff_connected_at ?? "");
    if (!Number.isFinite(previousConnected) || at > previousConnected) {
      call.staff_connected_at = new Date(at).toISOString();
      changed = true;
    }
    if (call.staff_reconnect_expires_at) {
      call.staff_reconnect_expires_at = null;
      changed = true;
    }
    if (call.staff_reconnect_retry_until) {
      call.staff_reconnect_retry_until = null;
      changed = true;
    }
    if (call.staff_reconnect_next_check_at) {
      call.staff_reconnect_next_check_at = null;
      changed = true;
    }
    const agent = agentById(userId);
    if (agent?.softphone_notice?.code === "browser_lost") {
      agent.softphone_notice = null;
      agent.updated_at = nowIso();
      changed = true;
    }
    if (changed) touch(call);
    const replay = relayControlForCall(call);
    return {
      call: clone(call),
      commands: replay ? [replay] : [],
      changed,
    };
  }

  // Telnyx accepted streaming_start: start the 20 s wait for the stream to
  // report connected from this moment instead of from the Answer click.
  function onStreamStartAccepted(callId, commandId = null, now = Date.now(), streamId = null) {
    const call = callById(callId);
    if (!call || TERMINAL.has(call.state) || call.state === "transferred") {
      return { call: call ? clone(call) : null, commands: [], changed: false };
    }
    if (call.stream_state !== "starting") {
      return { call: clone(call), commands: [], changed: false };
    }
    if (commandId && call.stream_command_id && call.stream_command_id !== commandId) {
      return { call: clone(call), commands: [], changed: false };
    }
    if (streamId) call.stream_id = String(streamId);
    call.stream_started_at = new Date(now).toISOString();
    call.stream_expires_at = new Date(now + SOFTPHONE_STREAM_TIMEOUT_MS).toISOString();
    if (
      (Number(call.relay_recover_attempts) || 0) > 0 ||
      Boolean(call.relay_recover_expires_at)
    ) {
      call.relay_recover_expires_at = new Date(
        now + SOFTPHONE_STREAM_TIMEOUT_MS,
      ).toISOString();
    }
    touch(call);
    return { call: clone(call), commands: [], changed: true };
  }

  function pendingSoftphoneStreamTimeouts(now = Date.now()) {
    if (!state.settings.softphone) return [];
    const out = [];
    for (const call of state.calls) {
      if (call.staff_audio !== "browser") continue;
      const ringStream =
        ["agent_ringing", "queued"].includes(call.state) && call.stream_ring === true;
      if (!ringStream && !["agent_answered", "customer_dialing"].includes(call.state)) continue;
      if (call.stream_state !== "starting") continue;
      const streamAt = Date.parse(call.stream_expires_at ?? "");
      if (!Number.isFinite(streamAt) || streamAt > now) continue;
      out.push({ call_id: call.id, room: call.id, agent_id: call.agent_id ?? null });
    }
    return out;
  }

  // Connected browser calls whose staff return deadline has passed. Before the
  // caller is taken away the runtime asks the relay whether the person's
  // sound socket is back; the staff_connected message may have been lost.
  function pendingStaffReconnectChecks(now = Date.now()) {
    if (!state.settings.softphone) return [];
    const out = [];
    for (const call of state.calls) {
      if (!browserCall(call)) continue;
      if (TERMINAL.has(call.state) || call.state === "transferred") continue;
      if (!call.agent_id) continue;
      const connected = Boolean(call.connected_at) || ["bridged", "held"].includes(call.state);
      if (!connected) continue;
      const returnAt = Date.parse(call.staff_reconnect_expires_at ?? "");
      if (!Number.isFinite(returnAt) || returnAt > now) continue;
      const retryUntil = Date.parse(call.staff_reconnect_retry_until ?? "");
      if (Number.isFinite(retryUntil) && retryUntil <= now) continue;
      const nextCheck = Date.parse(call.staff_reconnect_next_check_at ?? "");
      if (Number.isFinite(nextCheck) && nextCheck > now) continue;
      out.push({
        call_id: call.id,
        room: call.id,
        agent_id: call.agent_id,
        return_at: call.staff_reconnect_expires_at,
      });
    }
    return out;
  }

  // The relay stats check failed (unreachable or timed out). Wait and ask
  // again on later ticks, up to 30 s past the return deadline, then act.
  function deferStaffReconnect(callId, now = Date.now()) {
    const call = callById(callId);
    if (!call || !call.staff_reconnect_expires_at) return { changed: false };
    const returnAt = Date.parse(call.staff_reconnect_expires_at);
    if (!Number.isFinite(returnAt)) return { changed: false };
    if (!call.staff_reconnect_retry_until) {
      call.staff_reconnect_retry_until = new Date(
        returnAt + SOFTPHONE_STAFF_RECHECK_EXTRA_MS,
      ).toISOString();
    }
    const retryUntil = Date.parse(call.staff_reconnect_retry_until);
    if (Number.isFinite(retryUntil) && retryUntil <= now) return { changed: false };
    const nextCheckMs = Math.min(
      Number.isFinite(retryUntil) ? retryUntil : now + SOFTPHONE_STAFF_RECHECK_INTERVAL_MS,
      now + SOFTPHONE_STAFF_RECHECK_INTERVAL_MS,
    );
    const nextCheck = new Date(nextCheckMs).toISOString();
    if (call.staff_reconnect_next_check_at === nextCheck) return { changed: false };
    call.staff_reconnect_next_check_at = nextCheck;
    touch(call);
    return {
      changed: true,
      call: clone(call),
      retryUntil: call.staff_reconnect_retry_until,
      nextCheckAt: call.staff_reconnect_next_check_at,
    };
  }

  // Start (or retry) one relay recovery attempt: keep the connected call and
  // its agent, ask Telnyx for a fresh streaming_start with a new command id,
  // and give it the standard 45 s start limit to report streaming.started.
  // https://developers.telnyx.com/api-reference/call-commands/streaming-start
  // https://developers.telnyx.com/docs/voice/programmable-voice/media-streaming
  function beginRelayRecovery(call, at) {
    call.relay_recover_attempts = (Number(call.relay_recover_attempts) || 0) + 1;
    call.relay_check_at = null;
    call.relay_check_failures = 0;
    call.relay_leg_check_failures = 0;
    if (call.agent_id) {
      const agent = agentById(call.agent_id);
      if (agent) {
        setAgentNotice(agent, "sound_dropped", "Sound dropped. Reconnecting.");
        agent.updated_at = nowIso();
      }
    }
    const customer = legRole(call.id, "customer");
    const customerControlId = customer?.call_control_id ?? null;
    const stopSkipped = Boolean(customerControlId) && call.caller_speech?.state === "none";
    const streamStart = beginStreamAttempt(call, {
      callControlId: customerControlId,
      stopSkipped,
      nowMs: at,
    });
    call.relay_recover_expires_at = new Date(at + SOFTPHONE_STREAM_START_LIMIT_MS).toISOString();
    call.stream_expires_at = call.relay_recover_expires_at;
    touch(call);
    return streamStart;
  }

  // Connected browser calls with a started stream whose relay health check is
  // due. Called outside the Center turn so the tick can fetch relay stats.
  function pendingRelayHealthChecks(now = Date.now()) {
    if (!state.settings.softphone) return [];
    const out = [];
    for (const call of state.calls) {
      if (!browserCall(call)) continue;
      if (TERMINAL.has(call.state) || call.state === "transferred") continue;
      if (!call.agent_id || !call.connected_at) continue;
      if (!["bridged", "held"].includes(call.state)) continue;
      if (call.stream_state !== "started") continue;
      if ((Number(call.relay_recover_attempts) || 0) > 0) continue;
      if (call.relay_recover_expires_at) continue;
      const at = relayHealthDeadline(call);
      if (at === null || at > now) continue;
      out.push({ call_id: call.id, room: call.id, agent_id: call.agent_id, at });
    }
    return out;
  }

  // Calls whose three relay recoveries failed and now need Telnyx to say
  // whether the customer leg is still alive before anything is decided.
  function pendingRelayRecoveryLegChecks(now = Date.now()) {
    if (!state.settings.softphone) return [];
    const out = [];
    for (const call of state.calls) {
      if (!browserCall(call)) continue;
      if (TERMINAL.has(call.state) || call.state === "transferred") continue;
      if (!call.agent_id || !call.connected_at) continue;
      if (!["bridged", "held"].includes(call.state)) continue;
      if ((Number(call.relay_recover_attempts) || 0) < SOFTPHONE_RELAY_RECOVERY_MAX_ATTEMPTS) {
        continue;
      }
      const at = Date.parse(call.relay_recover_expires_at ?? "");
      if (!Number.isFinite(at) || at > now) continue;
      const leg = legsFor(call.id).find(
        (item) => item && item.leg_role === "customer" && item.call_control_id,
      );
      out.push({
        callId: call.id,
        call_id: call.id,
        room: call.id,
        legId: leg?.id ?? null,
        callControlId: leg?.call_control_id ? String(leg.call_control_id) : "",
      });
    }
    return out;
  }

  // Apply one relay stats result for a connected browser call. Healthy keeps
  // the call and reschedules; telnyxConnected false starts a fresh stream
  // request; repeated stats failures retry twice and then return/end the call.
  function applyRelayHealthResult(callId, result, at = Date.now()) {
    const call = callById(callId);
    const noop = {
      call: call ? clone(call) : null,
      commands: [],
      expired: [],
      changed: false,
    };
    if (!call || !browserCall(call) || TERMINAL.has(call.state) || call.state === "transferred") {
      return noop;
    }
    if (!call.agent_id || !call.connected_at || !["bridged", "held"].includes(call.state)) {
      return noop;
    }
    if (call.stream_state !== "started") return noop;
    if (result?.ok !== true) {
      // Our check failed or timed out. The call is left exactly as it is; just
      // ask the sound program again later, waiting longer each time.
      const failures = (Number(call.relay_check_failures) || 0) + 1;
      call.relay_check_failures = failures;
      const wait = Math.min(
        SOFTPHONE_RELAY_CHECK_RETRY_MAX_MS,
        SOFTPHONE_RELAY_CHECK_RETRY_MS * 2 ** (failures - 1),
      );
      call.relay_check_at = new Date(at + wait).toISOString();
      touch(call);
      return { call: clone(call), commands: [], expired: [], changed: true };
    }
    const silentSeconds = Number(result.callerSoundSilentSeconds);
    const clearNoCallerSound =
      result.telnyxConnected === false ||
      (Number.isFinite(silentSeconds) &&
        silentSeconds >= SOFTPHONE_RELAY_SILENCE_SECONDS);
    if (clearNoCallerSound) {
      const streamStart = beginRelayRecovery(call, at);
      return {
        call: clone(call),
        commands: [streamStart],
        expired: [],
        changed: true,
      };
    }
    const previousAgent = call.agent_id ? agentById(call.agent_id) : null;
    const hadNotice = previousAgent?.softphone_notice?.code === "sound_dropped";
    call.relay_check_failures = 0;
    call.relay_check_at = new Date(at + SOFTPHONE_RELAY_CHECK_INTERVAL_MS).toISOString();
    let changed = true;
    let commands = [];
    if (hadNotice) {
      const replay = onRelayTelnyxConnected(call.id, at);
      commands = [...(replay.commands ?? [])];
      changed = changed || replay.changed === true;
      // onStreamStarted keeps an existing relay_check_at; reschedule from this
      // health check result so the next check is always a full interval away.
      call.relay_check_at = new Date(at + SOFTPHONE_RELAY_CHECK_INTERVAL_MS).toISOString();
    }
    touch(call);
    return {
      call: clone(call),
      commands,
      expired: [],
      changed,
    };
  }

  function expireSoftphone(now = Date.now(), options = {}) {
    const expired = [];
    const commands = [];
    const connectedRoomIds = options.connectedRoomIds ?? null;
    for (const call of [...state.calls]) {
      // An ended or transferred call must never be touched by a late return
      // deadline (for example the caller hung up during the 45 s gap).
      if (TERMINAL.has(call.state) || call.state === "transferred") continue;
      // External-phone (or imported) offers carry their own expiry too. The
      // live browser offer path below keeps its own browser-only rules.
      if (!state.settings.softphone || call.staff_audio !== "browser") {
        if (!options.skipOffers && call.state === "agent_ringing") {
          const offerAt = Date.parse(call.offer_expires_at ?? "");
          if (Number.isFinite(offerAt) && offerAt <= now) {
            const previousAgentId = call.agent_id ?? call.offered_agent_id ?? null;
            const result = softphoneReturnCaller(call, {
              reason: "offer_timeout",
              notice: "You missed a call.",
              code: "missed_call",
            });
            commands.push(...result.commands);
            expired.push({
              call_id: call.id,
              agent_id: previousAgentId,
              previous_agent_id: previousAgentId,
              next_agent_id: result.nextAgentId ?? null,
              reason: "offer_timeout",
            });
          }
        }
        continue;
      }
      if (
        !options.skipStreamTimeouts &&
        ["agent_ringing", "queued"].includes(call.state) &&
        call.stream_ring === true &&
        call.stream_state === "starting"
      ) {
        const streamAt = Date.parse(call.stream_expires_at ?? "");
        if (
          Number.isFinite(streamAt) &&
          streamAt <= now &&
          !(connectedRoomIds && connectedRoomIds.has?.(call.id))
        ) {
          const previousAgentId = call.agent_id ?? call.offered_agent_id ?? null;
          const result = browserStreamFailed(call.id, "ring_stream_timeout");
          if (result.changed) {
            commands.push(...result.commands);
            expired.push({
              call_id: call.id,
              agent_id: previousAgentId,
              previous_agent_id: previousAgentId,
              next_agent_id: null,
              reason: "ring_stream_timeout",
            });
            continue;
          }
        }
      }
      if (!options.skipOffers && call.state === "agent_ringing") {
        const offerAt = Date.parse(call.offer_expires_at ?? "");
        if (!Number.isFinite(offerAt) || offerAt > now) continue;
        const previousAgentId = call.agent_id ?? call.offered_agent_id ?? null;
        const result = softphoneReturnCaller(call, {
          reason: "offer_timeout",
          notice: "You missed a call.",
          code: "missed_call",
        });
        commands.push(...result.commands);
        expired.push({
          call_id: call.id,
          agent_id: previousAgentId,
          previous_agent_id: previousAgentId,
          next_agent_id: result.nextAgentId ?? null,
          reason: "offer_timeout",
        });
        continue;
      }
      if (call.staff_reconnect_expires_at) {
        const returnAt = Date.parse(call.staff_reconnect_expires_at);
        const retryUntil = Date.parse(call.staff_reconnect_retry_until ?? "");
        const waitingForRelay =
          options.skipStaffReconnect === true ||
          (Number.isFinite(retryUntil) && retryUntil > now);
        if (Number.isFinite(returnAt) && returnAt <= now && !waitingForRelay) {
          const previousAgentId = call.agent_id ?? null;
          const notice =
            call.direction === "outbound"
              ? "Your browser lost the call. The call ended."
              : "Your browser lost the call. The caller is back in line.";
          const result = softphoneReturnCaller(call, {
            reason: "browser_lost_timeout",
            notice,
            code: "browser_lost_timeout",
          });
          commands.push(...result.commands);
          expired.push({
            call_id: call.id,
            agent_id: previousAgentId,
            previous_agent_id: previousAgentId,
            next_agent_id: result.nextAgentId ?? null,
            reason: "browser_lost_timeout",
          });
          continue;
        }
      }
      if (!options.skipRelayRecovery && call.relay_recover_expires_at) {
        const recoverAt = Date.parse(call.relay_recover_expires_at);
        if (Number.isFinite(recoverAt) && recoverAt <= now && call.connected_at) {
          const attempts = Number(call.relay_recover_attempts) || 0;
          if (attempts < SOFTPHONE_RELAY_RECOVERY_MAX_ATTEMPTS) {
            commands.push(beginRelayRecovery(call, now));
            continue;
          }
          const previousAgentId = call.agent_id ?? null;
          const legResults = Array.isArray(options.relayLegResults)
            ? options.relayLegResults
            : [];
          const legResult = legResults.find(
            (item) => item && (item.callId === call.id || item.call_id === call.id),
          );
          if (!legResult || (legResult.outcome !== "alive" && legResult.outcome !== "ended")) {
            // Our Telnyx question failed or was unclear. Change nothing about
            // call handling; ask again later with a growing wait.
            const failures = (Number(call.relay_leg_check_failures) || 0) + 1;
            call.relay_leg_check_failures = failures;
            const wait = Math.min(
              SOFTPHONE_RELAY_CHECK_RETRY_MAX_MS,
              SOFTPHONE_RELAY_CHECK_RETRY_MS * 2 ** (failures - 1),
            );
            call.relay_recover_expires_at = new Date(now + wait).toISOString();
            touch(call);
            continue;
          }
          call.relay_leg_check_failures = 0;
          if (legResult.outcome === "ended") {
            const wasRelayOpen = browserCall(call) && !call.relay_end_sent;
            const done = reconcileCall(call.id, "relay_lost_leg_ended");
            if (!done?.call) continue;
            if (wasRelayOpen) {
              const after = callById(call.id);
              if (after) {
                const version = (Number(after.relay_version) || 0) + 1;
                after.relay_version = version;
                after.relay_end_sent = true;
                commands.push({
                  type: "relay_control",
                  sessionId: call.id,
                  room: call.id,
                  body: {
                    v: version,
                    talk: [],
                    consult: [],
                    listen: [],
                    hold: false,
                    waiting: false,
                    speaking: false,
                    end: true,
                  },
                });
              }
            }
            expired.push({
              call_id: call.id,
              agent_id: previousAgentId,
              previous_agent_id: previousAgentId,
              next_agent_id: null,
              reason: "relay_lost_leg_ended",
            });
            continue;
          }
          if (call.direction === "outbound") {
            // The caller's phone line is still alive at Telnyx. Never hang up
            // a person because our sound stream did not come back; tell staff
            // the line is open and leave Hang up in their hands.
            if (call.agent_id) {
              const agent = agentById(call.agent_id);
              if (agent) {
                setAgentNotice(
                  agent,
                  "sound_lost",
                  "Sound did not come back. The line is still open. Hang up if you cannot hear the caller.",
                );
                agent.updated_at = nowIso();
              }
            }
            call.relay_recover_attempts = 0;
            call.relay_recover_expires_at = null;
            call.relay_check_at = null;
            call.relay_check_failures = 0;
            call.relay_leg_check_failures = 0;
            touch(call);
            continue;
          }
          // Inbound caller is still alive at Telnyx: return them to the front
          // of their line (queued callers hear the hold sound), same turn.
          const result = softphoneReturnCaller(call, {
            reason: "relay_lost",
            notice: "Sound did not come back. The caller is back in line.",
            code: "stream_failed",
          });
          if (result.changed !== false) {
            commands.push(...result.commands);
            expired.push({
              call_id: call.id,
              agent_id: previousAgentId,
              previous_agent_id: previousAgentId,
              next_agent_id: result.nextAgentId ?? null,
              reason: "relay_lost",
            });
            continue;
          }
        }
      }
      if (
        !options.skipStreamTimeouts &&
        ["agent_answered", "customer_dialing"].includes(call.state) &&
        call.stream_state === "starting"
      ) {
        const streamAt = Date.parse(call.stream_expires_at ?? "");
        if (!Number.isFinite(streamAt) || streamAt > now) continue;
        if (connectedRoomIds && connectedRoomIds.has?.(call.id)) continue;
        const previousAgentId = call.agent_id ?? null;
        const result = browserStreamFailed(call.id, "stream_timeout");
        if (!result.changed) continue;
        commands.push(...result.commands);
        expired.push({
          call_id: call.id,
          agent_id: previousAgentId,
          previous_agent_id: previousAgentId,
          next_agent_id: result.nextAgentId ?? null,
          reason: "stream_timeout",
        });
      }
    }
    return { expired, commands };
  }

  function rejectQueued(agentId, callId) {
    const call = callById(callId);
    if (!call) throw Object.assign(new Error("Unknown call"), { status: 404 });
    // D3: an agent hangup in agent_answered/customer_dialing must release the
    // agent and requeue (inbound) or cleanly end (outbound), never throw 409
    // and strand the caller.
    if (!["queued", "initiating", "agent_ringing", "agent_answered", "customer_dialing"].includes(call.state)) {
      throw Object.assign(new Error("Call is not ringing or queued"), { status: 409 });
    }
    if (
      call.state === "queued" &&
      call.offered_agent_id &&
      agentId &&
      call.offered_agent_id !== agentId
    ) {
      throw Object.assign(new Error("This call is offered to another agent"), { status: 409 });
    }
    if (
      call.state !== "queued" &&
      agentId &&
      call.agent_id &&
      call.agent_id !== agentId
    ) {
      throw Object.assign(new Error("This call is offered to another agent"), { status: 409 });
    }
    const commands = [];
    const decliningAgent = agentId ? agentById(agentId) : null;
    if (decliningAgent) {
      call.declined_agent_ids = [
        ...new Set([...(call.declined_agent_ids ?? []), decliningAgent.id]),
      ];
    }
    if (browserCall(call)) {
      return rejectQueuedBrowser(call, agentId, decliningAgent);
    }
    const previousAgentId = call.state !== "queued" ? call.agent_id : null;
    const priorAgent = previousAgentId ? agentById(previousAgentId) : null;

    if (call.state !== "queued" && previousAgentId) {
      const leg = legRole(call.id, "agent");
      if (leg?.call_control_id && leg.state !== "ended") {
        commands.push({
          type: "hangup",
          sessionId: call.id,
          callControlId: leg.call_control_id,
          role: "agent",
        });
      }
      if (leg) {
        leg.state = "ended";
        leg.updated_at = nowIso();
      }
      call.agent_id = null;
      call.offered_agent_id = null;
      call.acceptance_required = false;
      call.acceptance_started_at = null;
      call.control_state = {};
      const previous = priorAgent;
      if (previous) {
        previous.status = previous.pending_status || "Available";
        previous.pending_status = null;
        previous.updated_at = nowIso();
      }
      // D4: clear connection fields so the no-answer path on the next offer
      // requeues instead of treating the call as connected and hanging up.
      call.connected_at = null;
      call.conference_id = null;
      call.conference_participants = [];
      call.held = false;
      call.muted = false;
      call.muted_pending = null;
      call.hold_pending = null;
      call.ivr_stage = call.ivr_stage === "after_hours" ? "after_hours" : "menu";
      call.pending_hangup_call_control_id = null;
      if (call.direction === "outbound") {
        for (const item of legsFor(call.id)) {
          if (item.leg_role === "customer" && item.call_control_id && item.state !== "ended") {
            commands.push({
              type: "hangup",
              sessionId: call.id,
              callControlId: item.call_control_id,
              role: "customer",
            });
          }
          if (item.leg_role !== "agent") item.state = "ended";
        }
        setCallState(call, "ended");
        call.ended_at = nowIso();
        call.failure_reason = "agent_hung_up_before_answer";
        return { call: clone(call), commands, agentId: previousAgentId };
      }
      setCallState(call, "queued");
      call.queue_position = null;
      if (lineRule("engineRoutesLines")) refreshQueuePositions();
    } else if (call.offered_agent_id === agentId) {
      call.offered_agent_id = null;
    }

    if (lineRule("engineRoutesLines")) {
      const exclude = [agentId, previousAgentId].filter(Boolean);
      const excludeEndpoints = [
        ...failedAgentEndpoints(call.id),
        previousAgentId ? agentById(previousAgentId)?.endpoint_value : null,
        decliningAgent?.endpoint_value,
      ].filter(Boolean);
      const next = pickAgent(call.skill, null, exclude, excludeEndpoints);
      call.offered_agent_id = next?.id ?? null;
      touch(call);
      if ((state.settings.autoRing || browserCall(call)) && next) {
        commands.push(...beginAgentDial(call, next).commands);
      }
      return { call: clone(call), commands };
    }
    call.offered_agent_id = null;
    touch(call);
    return { call: clone(call), commands };
  }

  function attachControlId(sessionId, role, callControlId) {
    const call = callById(sessionId);
    if (!call || !callControlId) return null;
    const leg = legRole(sessionId, role) ?? addLeg(call, role, null, null);
    leg.call_control_id = callControlId;
    leg.updated_at = nowIso();
    return leg;
  }

  function completeAgentAnswer(call, callControlId) {
    call.acceptance_required = false;
    call.acceptance_started_at = null;
    setCallState(call, "agent_answered");
    const commands = [];
    if (call.direction === "outbound") {
      setCallState(call, "customer_dialing");
      const customer = legRole(call.id, "customer");
      if (customer) customer.state = "dialing";
      call.dial_seq = (call.dial_seq ?? 0) + 1;
      commands.push({
        type: "dial",
        role: "customer",
        sessionId: call.id,
        dialId: customer?.id ?? newId("dial"),
        to: call.destination_number,
        clientState: {
          role: "customer",
          sessionId: call.id,
          agentCallControlId: callControlId,
        },
      });
    } else {
      const customer = legRole(call.id, "customer");
      if (customer?.call_control_id) {
        commands.push({
          type: "bridge",
          sessionId: call.id,
          agentCallControlId: callControlId,
          customerCallControlId: customer.call_control_id,
        });
      }
    }
    return { call: clone(call), commands };
  }

  function onAgentAnswered(sessionId, callControlId, options = {}) {
    const call = callById(sessionId);
    if (!call || TERMINAL.has(call.state)) return { commands: [] };
    // Replay guard: a retried call.answered delivery must never regress a call
    // that is already bridged, held, or transferred, or re-bridge an already
    // answered non-acceptance leg.
    if (["bridged", "held", "transferred"].includes(call.state)) {
      return { commands: [] };
    }
    const existingLeg = legRole(sessionId, "agent");
    if (call.state === "agent_answered" && !call.acceptance_required && existingLeg?.state === "answered") {
      return { commands: [] };
    }
    const leg = attachControlId(sessionId, "agent", callControlId) ?? legRole(sessionId, "agent");
    if (leg) leg.state = "answered";
    // D6: voicemail or an unverified answering machine must never count as an
    // answered agent leg. Hold the call in agent_answered until a human
    // explicitly accepts it.
    const machine = options.machine === true || options.voicemail === true;
    if (machine || call.acceptance_required) {
      if (leg) leg.machine_detected = Boolean(machine) || leg.machine_detected;
      call.acceptance_required = true;
      call.acceptance_started_at = call.acceptance_started_at ?? nowIso();
      setCallState(call, "agent_answered");
      touch(call);
      return {
        call: clone(call),
        commands: [],
        awaitingAcceptance: true,
        machineDetected: Boolean(machine),
      };
    }
    if (options.requireAcceptance === true) {
      call.acceptance_required = true;
      call.acceptance_started_at = call.acceptance_started_at ?? nowIso();
      setCallState(call, "agent_answered");
      touch(call);
      return {
        call: clone(call),
        commands: [],
        awaitingAcceptance: true,
      };
    }
    return completeAgentAnswer(call, callControlId);
  }

  function acceptAgentLeg(callId) {
    const call = callById(callId);
    if (!call) throw Object.assign(new Error("Unknown call"), { status: 404 });
    if (call.state !== "agent_answered" || !call.acceptance_required) {
      throw Object.assign(new Error("Call is not waiting for acceptance"), { status: 409 });
    }
    const leg = legRole(call.id, "agent");
    if (leg) leg.machine_detected = false;
    return completeAgentAnswer(call, leg?.call_control_id ?? null);
  }

  // D6: if the answering party never presses 1 (for example a voicemail or an
  // agent who missed the prompt), do not strand the caller. After the timeout
  // treat the leg like an agent hangup before answer: release the agent and
  // requeue an inbound caller (or end an outbound attempt).
  function expireAcceptance(now = Date.now(), timeoutSeconds = 30) {
    const expired = [];
    const commands = [];
    const limitMs = Math.max(1, Number(timeoutSeconds) || 30) * 1000;
    for (const call of state.calls) {
      if (call.state !== "agent_answered" || !call.acceptance_required) continue;
      const started = Date.parse(call.acceptance_started_at ?? call.updated_at ?? call.created_at);
      if (!Number.isFinite(started) || now - started < limitMs) continue;
      const agentId = call.agent_id;
      const result = rejectQueued(agentId, call.id);
      commands.push(...result.commands);
      expired.push({
        call_id: call.id,
        agent_id: agentId,
        previous_agent_id: result.agentId ?? null,
        reason: "acceptance_timeout",
      });
    }
    return { expired, commands };
  }

  function onCustomerAnswered(sessionId, callControlId, agentCallControlId) {
    const call = callById(sessionId);
    if (!call || TERMINAL.has(call.state)) return { commands: [] };
    if (call.staff_audio === "browser") {
      const existing = legRole(sessionId, "customer");
      const answeredLeg = attachControlId(sessionId, "customer", callControlId) ?? existing;
      if (answeredLeg) answeredLeg.state = "answered";
      const customerControlId = callControlId ?? answeredLeg?.call_control_id ?? null;
      if (call.stream_via_dial) {
        // The dial request carried the stream settings, so Telnyx is already
        // connecting (or has connected) the stream. Send the room control and
        // stop any playback once, even if streaming.started arrived first.
        if (call.stream_answer_sent) {
          touch(call);
          return { call: clone(call), commands: [] };
        }
        call.stream_answer_sent = true;
        if (!["starting", "started"].includes(call.stream_state)) {
          call.stream_seq = (Number(call.stream_seq) || 0) + 1;
          call.stream_state = "starting";
          call.stream_started_at = null;
          call.stream_expires_at = new Date(Date.now() + SOFTPHONE_STREAM_TIMEOUT_MS).toISOString();
          call.stream_command_id = null;
          call.stream_id = null;
          call.stream_attempt_started_at = new Date().toISOString();
        }
        if (call.stream_state === "started") {
          call.held = false;
          call.connected_at ??= nowIso();
          setCallState(call, "bridged");
          for (const leg of legsFor(call.id)) {
            if (leg.state !== "ended" && leg.leg_role !== "consult") leg.state = "bridged";
            leg.updated_at = nowIso();
          }
        } else if (!["bridged", "held", "transferred"].includes(call.state)) {
          setCallState(call, "agent_answered");
        }
        const skipStop = Boolean(customerControlId) && call.caller_speech?.state === "none";
        call.stream_stop_skipped = skipStop;
        touch(call);
        const commands = [relayControlForCall(call)];
        if (customerControlId && !skipStop) {
          commands.push({
            type: "playback_stop",
            sessionId: call.id,
            callControlId: customerControlId,
          });
        }
        return { call: clone(call), commands };
      }
      if (
        ["bridged", "held", "transferred"].includes(call.state) ||
        ["starting", "started"].includes(call.stream_state)
      ) {
        touch(call);
        return { call: clone(call), commands: [] };
      }
      if (call.stream_ring === true) {
        // A ring-time stream belongs to the person already answering; never
        // start a second one from a customer-leg event.
        touch(call);
        return { call: clone(call), commands: [] };
      }
      setCallState(call, "agent_answered");
      const commands = softphoneStreamStartCommands(call, customerControlId);
      return { call: clone(call), commands };
    }
    if (["bridged", "held", "transferred"].includes(call.state)) {
      return { commands: [] };
    }
    const existingLeg = legRole(sessionId, "customer");
    const alreadyAnswered =
      existingLeg?.state === "answered" &&
      (!existingLeg.call_control_id || existingLeg.call_control_id === callControlId);
    const leg = attachControlId(sessionId, "customer", callControlId) ?? existingLeg;
    if (leg) leg.state = "answered";
    const agentId = agentCallControlId || legRole(sessionId, "agent")?.call_control_id;
    const commands = [];
    if (!alreadyAnswered && agentId && callControlId) {
      commands.push({
        type: "bridge",
        sessionId: call.id,
        agentCallControlId: agentId,
        customerCallControlId: callControlId,
      });
    }
    return { call: clone(call), commands };
  }

  function onBridged(sessionId) {
    const call = callById(sessionId);
    if (
      !call ||
      TERMINAL.has(call.state) ||
      ["transferred", "bridged", "held"].includes(call.state)
    ) {
      return {};
    }
    call.held = false;
    call.connected_at ??= nowIso();
    setCallState(call, "bridged");
    for (const leg of legsFor(call.id)) {
      if (leg.state !== "ended" && leg.leg_role !== "consult") leg.state = "bridged";
    }
    return { call: clone(call) };
  }

  function recordConference(callId, conferenceId, participants = []) {
    const call = callById(callId);
    if (!call || !conferenceId) return {};
    call.conference_id = conferenceId;
    const seen = new Set(call.conference_participants ?? []);
    for (const id of Array.isArray(participants) ? participants : []) {
      if (id) seen.add(id);
    }
    call.conference_participants = [...seen];
    touch(call);
    return { call: clone(call) };
  }

  function onStreamStarted(callId, now = Date.now()) {
    const call = callById(callId);
    if (!call || TERMINAL.has(call.state) || call.state === "transferred") {
      return { call: call ? clone(call) : null, commands: [], changed: false };
    }
    if (call.staff_audio !== "browser") {
      return { call: clone(call), commands: [], changed: false };
    }
    // Only a stream the call is waiting for or using may mark started: a late
    // streaming.started for a call back in line, or a relay/Telnyx reconnect
    // while ringing with no live ring-time stream, must not claim one exists.
    const liveState =
      ["agent_answered", "customer_dialing", "bridged", "held"].includes(call.state) ||
      (["agent_ringing", "queued", "ivr"].includes(call.state) &&
        ["starting", "started"].includes(call.stream_state));
    if (!liveState) {
      return { call: clone(call), commands: [], changed: false };
    }
    const at = Number.isFinite(Number(now)) ? Number(now) : Date.now();
    const recovering =
      (Number(call.relay_recover_attempts) || 0) > 0 ||
      Boolean(call.relay_recover_expires_at);
    let changed = false;
    if (call.stream_state !== "started" || call.stream_expires_at !== null) {
      call.stream_state = "started";
      call.stream_started_at ??= nowIso();
      call.stream_expires_at = null;
      changed = true;
    }
    if (recovering) {
      call.relay_recover_attempts = 0;
      call.relay_recover_expires_at = null;
      call.relay_check_failures = 0;
      changed = true;
    }
    if (call.agent_id) {
      const agent = agentById(call.agent_id);
      if (agent?.softphone_notice?.code === "sound_dropped") {
        clearAgentNotice(agent);
        agent.updated_at = nowIso();
        changed = true;
      }
    }
    if (call.state === "agent_answered") {
      call.held = false;
      call.connected_at ??= nowIso();
      setCallState(call, "bridged");
      for (const leg of legsFor(call.id)) {
        if (leg.state !== "ended" && leg.leg_role !== "consult") leg.state = "bridged";
        leg.updated_at = nowIso();
      }
      changed = true;
    }
    if (
      call.agent_id &&
      call.connected_at &&
      ["bridged", "held"].includes(call.state)
    ) {
      const hasRelayCheck = Number.isFinite(Date.parse(call.relay_check_at ?? ""));
      if (!hasRelayCheck || recovering) {
        const next = new Date(at + SOFTPHONE_RELAY_CHECK_INTERVAL_MS).toISOString();
        if (call.relay_check_at !== next) {
          call.relay_check_at = next;
          changed = true;
        }
      }
    }
    if (changed) touch(call);
    return { call: clone(call), commands: [], changed };
  }

  // The relay reports when it sent the first staff audio frame to the
  // caller's leg. Keep the earliest time on the call so timing checks can read
  // it from app state without the relay room secret.
  function onFirstStaffFrame(callId, atValue = Date.now()) {
    const call = callById(callId);
    const noop = {
      call: call ? clone(call) : null,
      commands: [],
      changed: false,
    };
    if (!call) return noop;
    const at = eventTimeMs(atValue);
    const previous = Date.parse(call.first_staff_frame_at ?? "");
    if (Number.isFinite(previous) && previous <= at) return noop;
    call.first_staff_frame_at = new Date(at).toISOString();
    touch(call);
    return { call: clone(call), commands: [], changed: true };
  }

  function onRelayTelnyxConnected(callId, now = Date.now()) {
    const result = onStreamStarted(callId, now);
    const call = callById(callId);
    const replay = relayControlForCall(call);
    if (!replay) return result;
    return {
      ...result,
      call: clone(call),
      commands: [...(result.commands ?? []), replay],
    };
  }

  function requireActive(callId) {
    const call = callById(callId);
    if (!call) throw Object.assign(new Error("Unknown call"), { status: 404 });
    if (!["bridged", "held"].includes(call.state)) {
      throw Object.assign(new Error("Call is not active"), { status: 409 });
    }
    return call;
  }

  function setControl(call, control, status) {
    call.control_state = { ...(call.control_state ?? {}), [control]: status };
  }

  function hold(callId) {
    const call = requireActive(callId);
    // Hold waits for Telnyx confirmation, like mute. The screen must not claim
    // the caller is on hold while audio can still flow.
    call.hold_pending = "hold";
    setControl(call, "hold", "pending");
    touch(call);
    const customer = legRole(call.id, "customer");
    return {
      call: clone(call),
      commands: [{ type: "hold", sessionId: call.id, customerCallControlId: customer?.call_control_id ?? null }],
    };
  }

  // Staff Pause/Resume is a saved wish on the call; the turn-end recording
  // rules turn it into record_pause/record_resume and only Telnyx acceptance
  // moves the accepted status shown on screen.
  function setRecordingStaffPaused(callId, paused) {
    const call = callById(callId);
    if (!call) return { ok: false, error: "unknown_call" };
    call.recording_staff_paused = paused === true;
    touch(call);
    return { ok: true, paused: call.recording_staff_paused };
  }

  function unhold(callId) {
    const call = callById(callId);
    if (!call || call.state !== "held") throw Object.assign(new Error("Call is not held"), { status: 409 });
    call.hold_pending = "unhold";
    setControl(call, "hold", "pending");
    touch(call);
    const customer = legRole(call.id, "customer");
    return {
      call: clone(call),
      commands: [{ type: "unhold", sessionId: call.id, customerCallControlId: customer?.call_control_id ?? null }],
    };
  }

  function mute(callId, muted) {
    const call = requireActive(callId);
    // D17: mute is pending until the runtime confirms the command succeeded.
    call.muted_pending = Boolean(muted);
    setControl(call, "mute", "pending");
    touch(call);
    const agent = legRole(call.id, "agent");
    return {
      call: clone(call),
      commands: [
        {
          type: muted ? "mute" : "unmute",
          sessionId: call.id,
          agentCallControlId: agent?.call_control_id ?? null,
        },
      ],
    };
  }

  // Apply a hold/unhold/mute/unmute/dtmf command result. Failed or skipped
  // control commands leave the call alive and expose a failure state.
  function confirmControl(callId, control, ok = true, version = null) {
    const call = callById(callId);
    if (!call) return null;
    const name = control === "unmute" ? "mute" : control === "unhold" ? "hold" : control;
    if (!ok) {
      // A failed saved row restores the call only when its change is still the
      // latest one for this call; a newer Hold/Resume already owns the state.
      if (version != null && Number(call.relay_version) !== Number(version)) {
        return { call: clone(call) };
      }
      if (name === "hold" && !["ended", "transferred"].includes(call.state)) {
        const wasHold = control === "hold";
        if (wasHold && call.state === "held") {
          call.held = false;
          setCallState(call, "bridged");
        } else if (!wasHold && call.state === "bridged") {
          call.held = true;
          setCallState(call, "held");
        }
        const agent = call.agent_id ? state.agents.find((a) => a.id === call.agent_id) : null;
        if (agent) {
          setAgentNotice(
            agent,
            wasHold ? "hold_failed" : "unhold_failed",
            wasHold
              ? "The caller could not be put on hold. Try again."
              : "The caller is still on hold. Try again.",
          );
        }
      }
      setControl(call, name, "failed");
      if (name === "hold") {
        // The pending transition never happened; the caller stays connected
        // in the previous state (bridged for hold, held for unhold).
        call.hold_pending = null;
      } else if (name === "mute") {
        call.muted_pending = null;
      }
      touch(call);
      return { call: clone(call) };
    }
    if (name === "hold" && !call.hold_pending && call.control_state?.hold === "confirmed") {
      return { call: clone(call) };
    }
    setControl(call, name, "confirmed");
    if (name === "hold") {
      const agent = call.agent_id ? state.agents.find((a) => a.id === call.agent_id) : null;
      if (agent && ["hold_failed", "unhold_failed"].includes(agent.softphone_notice?.code)) {
        clearAgentNotice(agent);
      }
      const pending = call.hold_pending;
      if (pending === "hold") {
        if (call.state === "bridged") {
          call.held = true;
          setCallState(call, "held");
        }
      } else if (pending === "unhold") {
        if (call.state === "held") {
          call.held = false;
          setCallState(call, "bridged");
        }
      } else {
        call.held = call.state === "held";
      }
      call.hold_pending = null;
    } else if (name === "mute") {
      call.muted = Boolean(call.muted_pending);
      call.muted_pending = null;
    } else if (name === "dtmf") {
      call.last_dtmf = call.pending_digits ?? call.last_dtmf;
      call.pending_digits = null;
    }
    touch(call);
    return { call: clone(call) };
  }

  function sendDtmf(callId, digits) {
    const call = requireActive(callId);
    const clean = String(digits ?? "").replace(/[^0-9A-D*#wW]/g, "");
    if (!clean) throw Object.assign(new Error("DTMF digits required"), { status: 400 });
    const customer = legRole(call.id, "customer");
    call.pending_digits = clean;
    setControl(call, "dtmf", "pending");
    touch(call);
    return {
      call: clone(call),
      commands: [
        {
          type: "dtmf",
          sessionId: call.id,
          customerCallControlId: customer?.call_control_id ?? null,
          digits: clean,
          callState: call.state,
        },
      ],
    };
  }

  // A call that Telnyx refused before it started is not a staff hang-up.
  // Say that it could not be placed, and name the likely fix when known.
  function dialFailedNotice({ code = "", detail = "" } = {}) {
    const codeText = String(code ?? "").trim();
    const text = `${detail ?? ""} ${codeText}`.toLowerCase();
    if (
      /connection|credential|authori[sz]|authentic|api key|permission|profile|account|from number|caller number|not permitted|forbidden/.test(
        text,
      )
    ) {
      return {
        code: "dial_failed_setup",
        message: "The call could not be placed. Check the phone setup in Setup and try again.",
      };
    }
    if (
      /destination|invalid number|phone number|e\.?164|unallocated|not a valid number|wrong number/.test(
        text,
      )
    ) {
      return {
        code: "dial_failed_number",
        message: "The call could not be placed. Check the number and try again.",
      };
    }
    if (["10001", "10002", "10016", "10027"].includes(codeText)) {
      return {
        code: "dial_failed_number",
        message: "The call could not be placed. Check the number and try again.",
      };
    }
    if (["10009", "10010", "10013", "10015", "10017"].includes(codeText)) {
      return {
        code: "dial_failed_setup",
        message: "The call could not be placed. Check the phone setup in Setup and try again.",
      };
    }
    return { code: "dial_failed", message: "The call could not be placed." };
  }

  // Plain words for an outgoing call that ended before the customer answered.
  // https://developers.telnyx.com/api-reference/callbacks/call-hangup documents these hangup_cause values only, so undocumented aliases are ignored.
  function outboundHangupNotice(reason) {
    const cause = String(reason ?? "").trim().toLowerCase();
    if (cause === "user_busy") {
      return { code: "line_busy", message: "The line was busy." };
    }
    if (cause === "no_answer" || cause === "timeout") {
      return { code: "no_answer", message: "Nobody answered." };
    }
    return { code: "call_failed", message: "The call could not be completed." };
  }

  function hangupBrowserCall(call, options = {}) {
    const actor = options.actor ?? "staff";
    const isCaller = actor === "caller";
    const commands = [];
    const connected = Boolean(call.connected_at) || ["bridged", "held"].includes(call.state);
    const agentId = call.agent_id ?? null;
    const agent = agentId ? agentById(agentId) : null;
    clearRelayWatch(call);

    function endLegs() {
      for (const leg of legsFor(call.id)) {
        if (leg.call_control_id && leg.state !== "ended") {
          commands.push({
            type: "hangup",
            sessionId: call.id,
            callControlId: leg.call_control_id,
            role: leg.leg_role,
          });
        }
        leg.state = "ended";
        leg.updated_at = nowIso();
      }
    }

    if (isCaller) {
      if (call.direction === "inbound" && streamActive(call)) {
        const stop = streamStopCommand(call);
        if (stop) commands.push(stop);
        clearStreamState(call);
      }
      if (!call.relay_end_sent) commands.push(nextRelayControl(call, { end: true }));
      endLegs();
      setCallState(call, "ended");
      call.ended_at = nowIso();
      call.held = false;
      call.muted = false;
      call.pending_hangup_call_control_id = null;
      call.offer_expires_at = null;
      if (options.reason) call.failure_reason = String(options.reason).slice(0, 120);
      if (agent) {
        if (call.direction === "outbound" && !connected) {
          const failure =
            options.reason === "dial_failed"
              ? dialFailedNotice({ code: options.error, detail: options.detail })
              : outboundHangupNotice(options.reason);
          setAgentNotice(agent, failure.code, failure.message);
        } else {
          setAgentNotice(agent, "caller_hangup", "The caller hung up.");
        }
        if (connected) {
          agent.status = "Busy";
          agent.updated_at = nowIso();
        } else {
          releaseAgent(agentId, "Available");
        }
      }
      return { call: clone(call), commands, agentId };
    }

    if (call.state === "queued") {
      if (!call.relay_end_sent) commands.push(nextRelayControl(call, { end: true }));
      endLegs();
      call.offered_agent_id = null;
      call.offer_expires_at = null;
      setCallState(call, "ended");
      call.ended_at = nowIso();
      call.held = false;
      call.muted = false;
      if (options.reason) call.failure_reason = String(options.reason).slice(0, 120);
      return { call: clone(call), commands, agentId: null };
    }

    if (call.direction === "outbound" && !connected) {
      if (!call.relay_end_sent) commands.push(nextRelayControl(call, { end: true }));
      endLegs();
      call.agent_id = null;
      call.offered_agent_id = null;
      call.offer_expires_at = null;
      clearStreamState(call);
      call.connected_at = null;
      call.acceptance_required = false;
      call.acceptance_started_at = null;
      call.control_state = {};
      call.held = false;
      call.muted = false;
      setCallState(call, "ended");
      call.ended_at = nowIso();
      call.failure_reason = String(options.reason ?? "agent_hung_up_before_answer").slice(0, 120);
      if (agent) {
        if (options.reason === "dial_failed") {
          const failure = dialFailedNotice({ code: options.error, detail: options.detail });
          setAgentNotice(agent, failure.code, failure.message);
        } else {
          setAgentNotice(
            agent,
            options.code ?? "hung_up_early",
            options.notice ?? "You hung up before the call connected.",
          );
        }
      }
      releaseAgent(agentId, "Available");
      return { call: clone(call), commands, agentId };
    }

    if (call.direction === "inbound" && !connected && agentId) {
      if (options.reason === "dial_failed") {
        const failure = dialFailedNotice({ code: options.error, detail: options.detail });
        return softphoneReturnCaller(call, {
          reason: "dial_failed",
          notice: failure.message,
          code: failure.code,
        });
      }
      return softphoneReturnCaller(call, {
        reason: options.reason ?? "agent_hung_up_before_answer",
        notice: options.notice ?? "You hung up before the call connected.",
        code: options.code ?? "hung_up_early",
      });
    }

    if (!call.relay_end_sent) commands.push(nextRelayControl(call, { end: true }));
    endLegs();
    setCallState(call, "ended");
    call.ended_at = nowIso();
    call.held = false;
    call.muted = false;
    call.pending_hangup_call_control_id = null;
    call.offer_expires_at = null;
    call.stream_expires_at = null;
    if (options.reason) call.failure_reason = String(options.reason).slice(0, 120);
    if (agent) {
      agent.status = "Busy";
      agent.updated_at = nowIso();
      if (options.notice) {
        setAgentNotice(agent, options.code ?? "call_ended", options.notice);
      }
    }
    return { call: clone(call), commands, agentId };
  }

  function possiblyOpenHangupCommands(call) {
    const commands = [];
    for (const leg of legsFor(call.id)) {
      if (leg.possibly_open === true && leg.call_control_id) {
        commands.push({
          type: "hangup",
          sessionId: call.id,
          callControlId: leg.call_control_id,
          role: leg.leg_role,
          recheck: true,
        });
      }
    }
    return commands;
  }

  // A hang-up Telnyx refused (or never answered) leaves the leg marked as
  // possibly open until Telnyx says it ended. The person sees plain words and
  // Hang up; Center also rechecks on a growing, jittered schedule.
  function noteHangupPossiblyOpen(callId, patch = {}, at = Date.now()) {
    const call = callById(callId);
    if (!call) return { call: null, hangupPossiblyOpen: false, commands: [] };
    const ms = Number.isFinite(Number(at)) ? Number(at) : Date.now();
    const iso = new Date(ms).toISOString();
    const newly = call.hangup_possibly_open !== true;
    call.hangup_possibly_open = true;
    call.hangup_retrying = false;
    call.hangup_possibly_open_since = newly ? iso : (call.hangup_possibly_open_since ?? iso);
    call.hangup_possibly_open_reason = patch.reason ?? call.hangup_possibly_open_reason ?? null;
    call.hangup_confirmed_at = null;
    const attempts = Number.isInteger(call.hangup_recheck_attempts)
      ? call.hangup_recheck_attempts
      : 0;
    call.hangup_recheck_attempts = attempts;
    call.hangup_recheck_at = new Date(
      ms + hangupRecheckDelayMs(call.id, attempts + 1),
    ).toISOString();
    if (call.ended_at == null) call.ended_at = iso;
    const legs = legsFor(call.id);
    const targets = patch.callControlId
      ? legs.filter((leg) => leg.call_control_id === patch.callControlId)
      : legs.filter((leg) => leg.call_control_id);
    for (const leg of targets) {
      leg.possibly_open = true;
      leg.possibly_open_state = patch.callState ?? null;
      leg.possibly_open_reason = patch.reason ?? null;
      leg.possibly_open_at = iso;
      leg.updated_at = iso;
    }
    touch(call);
    return { call: clone(call), hangupPossiblyOpen: true, commands: [] };
  }

  function confirmHangup(callId, patch = {}, at = Date.now()) {
    const call = callById(callId);
    if (!call) return { call: null, hangupConfirmed: false, commands: [] };
    const ms = Number.isFinite(Number(at)) ? Number(at) : Date.now();
    const iso = new Date(ms).toISOString();
    for (const leg of legsFor(call.id)) {
      if (
        patch.callControlId &&
        leg.call_control_id &&
        leg.call_control_id !== patch.callControlId
      ) {
        continue;
      }
      if (leg.possibly_open === true) {
        leg.possibly_open = false;
        leg.possibly_open_state = null;
        leg.possibly_open_reason = null;
        leg.updated_at = iso;
      }
    }
    const remaining = legsFor(call.id).some((leg) => leg.possibly_open === true);
    if (remaining) {
      call.hangup_possibly_open = true;
      call.hangup_confirmed_at = null;
    } else {
      call.hangup_possibly_open = false;
      call.hangup_possibly_open_since = null;
      call.hangup_possibly_open_reason = null;
      call.hangup_retrying = false;
      call.hangup_recheck_at = null;
      call.hangup_recheck_attempts = 0;
      call.hangup_confirmed_at = iso;
    }
    touch(call);
    return { call: clone(call), hangupConfirmed: !remaining, commands: [] };
  }

  function recheckHangup(callId, at = Date.now()) {
    const call = callById(callId);
    if (!call) return { call: null, commands: [], ignored: true };
    if (call.hangup_possibly_open !== true) {
      return { call: clone(call), commands: [], ignored: true };
    }
    call.hangup_recheck_attempts = (Number(call.hangup_recheck_attempts) || 0) + 1;
    call.hangup_recheck_at = null;
    call.hangup_retrying = true;
    const commands = possiblyOpenHangupCommands(call);
    touch(call);
    return { call: clone(call), commands };
  }

  function hangup(callId, options = {}) {
    const call = callById(callId);
    if (!call) throw Object.assign(new Error("Unknown call"), { status: 404 });
    if (call.state === "ended") {
      if (call.hangup_possibly_open === true) {
        call.hangup_recheck_attempts = (Number(call.hangup_recheck_attempts) || 0) + 1;
        call.hangup_recheck_at = null;
        call.hangup_retrying = true;
        const commands = possiblyOpenHangupCommands(call);
        touch(call);
        return { call: clone(call), commands, agentId: call.agent_id };
      }
      return { call: clone(call), commands: [], agentId: call.agent_id };
    }
    if (call.staff_audio === "browser") {
      return hangupBrowserCall(call, options);
    }
    const wasConnected = Boolean(call.connected_at) || ["bridged", "held"].includes(call.state);
    const commands = [];
    for (const leg of legsFor(call.id)) {
      if (leg.call_control_id && leg.state !== "ended") {
        commands.push({
          type: "hangup",
          sessionId: call.id,
          callControlId: leg.call_control_id,
          role: leg.leg_role,
        });
      }
      leg.state = "ended";
      leg.updated_at = nowIso();
    }
    const agentId = call.agent_id;
    setCallState(call, "ended");
    call.ended_at = nowIso();
    call.held = false;
    call.muted = false;
    call.pending_hangup_call_control_id = null;
    if (options.reason) call.failure_reason = String(options.reason).slice(0, 120);
    if (agentId) {
      const agent = agentById(agentId);
      if (agent && !wasConnected) {
        if (agent.status === "Busy") {
          agent.status = agent.pending_status || "Available";
          agent.pending_status = null;
          agent.updated_at = nowIso();
          if (
            lineRule("engineRoutesLines") &&
            agent.status === "Available" &&
            (state.settings.autoRing || state.settings.softphone)
          ) {
            commands.push(...offerQueuedCalls());
          }
        }
      } else if (agent) {
        // Keep the agent in wrap-up until the call is disposed.
        agent.status = "Busy";
        agent.updated_at = nowIso();
      }
    }
    return { call: clone(call), commands, agentId };
  }

  function failCall(callId, reason = "call_failed", options = {}) {
    const call = callById(callId);
    if (!call) return { call: null, commands: [] };
    const result = hangup(callId, { ...options, reason });
    return { ...result, call: clone(call) };
  }

  function dispose(callId, disposition, notes) {
    const call = callById(callId);
    if (!call) throw Object.assign(new Error("Unknown call"), { status: 404 });
    if (call.state !== "ended" && call.state !== "transferred") {
      throw Object.assign(new Error("Disposition is available after the call ends"), { status: 409 });
    }
    if (call.disposition) {
      throw Object.assign(new Error("Call is already disposed"), { status: 409 });
    }
    const outcome = String(disposition ?? "").trim();
    if (!outcome) {
      throw Object.assign(new Error("Disposition outcome is required"), { status: 400 });
    }
    call.disposition = outcome;
    call.wrap_notes = String(notes ?? "").trim();
    if (call.state === "transferred") {
      setCallState(call, "ended");
      call.ended_at ??= nowIso();
    }
    call.ended_at ??= nowIso();
    const commands = [];
    if (call.agent_id) {
      const released = releaseAgent(call.agent_id, "Available");
      if (
        lineRule("engineRoutesLines") &&
        released?.status === "Available" &&
        (state.settings.autoRing || state.settings.softphone)
      ) {
        commands.push(...offerQueuedCalls());
      }
    }
    touch(call);
    return { call: clone(call), commands };
  }

  // D10: reconcile a local active call that Telnyx no longer reports as active.
  // Releases the staff member and ends the call without leaving wrap-up stuck.
  function reconcileCall(callId, reason = "reconciled_missing_at_telnyx") {
    const call = callById(callId);
    if (!call) return { call: null, calls: [] };
    if (TERMINAL.has(call.state)) {
      return { call: clone(call), calls: [] };
    }
    for (const leg of legsFor(call.id)) {
      leg.state = "ended";
      leg.updated_at = nowIso();
    }
    const agentId = call.agent_id;
    call.connected_at = call.connected_at ?? null;
    call.failure_reason = String(reason).slice(0, 120);
    call.held = false;
    call.muted = false;
    call.control_state = {};
    call.muted_pending = null;
    call.hold_pending = null;
    call.pending_digits = null;
    call.acceptance_required = false;
    call.acceptance_started_at = null;
    clearRelayWatch(call);
    call.state = "ended";
    call.ended_at = nowIso();
    call.reconciled_at = nowIso();
    touch(call);
    if (agentId) {
      const agent = agentById(agentId);
      if (agent) {
        agent.status = agent.pending_status || "Available";
        agent.pending_status = null;
        agent.updated_at = nowIso();
      }
    }
    return { call: clone(call), calls: [clone(call)] };
  }

  function findCallByControlId(callControlId) {
    const leg = legByControlId(callControlId);
    return leg ? callById(leg.work_item_id) : null;
  }

  function markLegControl(callControlId, patch) {
    const leg = legByControlId(callControlId);
    if (!leg) return null;
    Object.assign(leg, patch, { updated_at: nowIso() });
    return leg;
  }

  function legForControlId(callControlId) {
    return legByControlId(callControlId);
  }

  return {
    snapshot,
    hydrate,
    getAgent,
    upsertAgent,
    upsertQueue,
    upsertRoute,
    removeRoute,
    setDispositions,
    updateSettings,
    clearAgentStatusNotice,
    setAgentStatus,
    releaseAgent,
    setAgentEndpoint,
    clearAgentEndpoint,
    enqueueInbound,
    startInboundIvr,
    routeIvr,
    expireStuckIvr,
    tickQueues,
    offerQueuedCalls,
    queueWaitState,
    refreshQueuePositions,
    startOutbound,
    answerQueued,
    rejectQueued,
    attachControlId,
    noteCallerSpeechStarted,
    noteCallerSpeechEnded,
    setRecordingNotice,
    setTurnNow,
    prepareRecordingNotices,
    noteRecordingNoticeEnded,
    noteRecordingNoticeFailed,
    expireRecordingNotices,
    onAgentAnswered,
    onCustomerAnswered,
    onBridged,
    recordConference,
    onStreamStarted,
    onStreamStartAccepted,
    startRingStream,
    startWaitingStream,
    waitingMusicAfterSpeech,
    waitingPhaseForCall,
    waitingMusicForCall,
    pauseWaitingStreamForSpeech,
    noteRingStreamRefused,
    retryRingStreams,
    pendingSoftphoneStreamTimeouts,
    pendingStaffReconnectChecks,
    pendingRelayHealthChecks,
    pendingRelayRecoveryLegChecks,
    applyRelayHealthResult,
    deferStaffReconnect,
    replaceRecords,
    startLineStream,
    offerLineCall,
    onRelayTelnyxConnected,
    onFirstStaffFrame,
    relayControlForCall,
    settleRingStreams,
    browserStreamFailed,
    onRelayTelnyxLost,
    onStaffLost,
    onStaffConnected,
    expireSoftphone,
    setBrowserPresence,
    getBrowserPresence,
    browserPresenceEligible,
    setPresenceGraceUntil,
    presenceGraceDeadline,
    hold,
    unhold,
    mute,
    sendDtmf,
    acceptAgentLeg,
    expireAcceptance,
    confirmControl,
    reconcileCall,
    noteHangupPossiblyOpen,
    setRecordingStaffPaused,
    confirmHangup,
    recheckHangup,
    hangup,
    failCall,
    dispose,
    findCallByControlId,
    legForControlId,
    markLegControl,
    callById,
    callbackById,
    legsForCall,
  };
}
