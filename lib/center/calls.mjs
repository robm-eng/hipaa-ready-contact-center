import { createCallEngine } from "../call-engine.mjs";
import { IVR_MENU_TIMEOUT_MS, ivrGatherCommand } from "../ivr.mjs";
import { liveMenuFor } from "./menus.mjs";
import {
  isTransferCall,
  relayTransferTurn,
  tickTransfers,
  transferCallerEndedTurn,
  transferPlans,
  withTransfer,
} from "./transfers.mjs";
import { openOwnerPart } from "../transfers.mjs";
import {
  captureEngineRecords,
  clone,
  engineFromCallRecords,
  extractCommands,
} from "./engine-turn.mjs";
import {
  LINE_UI_PLANS,
  applyLineKey,
  callbackAttemptOnEnd,
  callbackOutcomeCommands,
  expireStuckMenu,
  lineRelayEvent,
  menuStuckDeadline,
  noteLinesAnswered,
  offerLines,
  offerReleasedCalls,
  offerWaitingCalls,
  ringStreamAfterSpeech,
  routeMenuChoice,
  runEnginePlan,
  stampMissingStuckIvrDeadlines,
  tickLineTurn,
} from "./lines.mjs";
import { recordWatchResults, syncWatchRecords } from "./watch.mjs";
import { appendSupervisionRows, relaySupervisionTurn } from "./supervision.mjs";
import { defaultEnv } from "../env-default.mjs";
import { copyLimits, copyOfLive } from "../copy-guard.mjs";
import { noteSoftphoneTiming } from "./softphone-timing.mjs";
import { recordingPlans } from "./recording.mjs";
import {
  historyHasControlId,
  pruneExpiredHangupTombstones,
  recordHangupTombstone,
} from "./webhook-order.mjs";

export { engineFromCallRecords, captureEngineRecords };
export { hangupRecheckDelayMs } from "../hangup-recheck.mjs";

function parseTimeMs(value) {
  if (value === null || value === undefined || value === "") return null;
  const ms = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

export const ACCEPTANCE_TIMEOUT_SECONDS = 30;
// Spoken to the agent leg when an answer is not verified as a human; the
// agent accepts by pressing 1 on their phone.
export const AGENT_ACCEPT_PROMPT = "You have a new call. Press 1 to accept this call.";

function enginePlan(type, invoke) {
  return (state, event, now) =>
    runEnginePlan(
      state,
      now,
      type,
      event,
      (engine) => {
        const outcome = invoke(engine, event, now);
        // softphone_connect_timing: same stages and ring-time base as the
        // live runtime (see lib/center/softphone-timing.mjs).
        if (type === "call.onStreamStartAccepted") {
          noteSoftphoneTiming(event.callId, "streamMs", engine.callById(event.callId));
        } else if (type === "call.onStreamStarted" && outcome?.changed !== false) {
          noteSoftphoneTiming(event.callId, "streamMs", engine.callById(event.callId));
        }
        if (type === "call.startOutbound" && outcome?.call?.id && copyOfLive(defaultEnv())) {
          const version = copyLimits(defaultEnv()).version;
          const live = engine.callById(outcome.call.id);
          if (live) {
            live.copy_version = version;
            outcome.call = { ...outcome.call, copy_version: version };
          }
        }
        return outcome;
      },
      (engine) => offerWaitingCalls(engine, now),
    );
}

// A missed call.hangup watchdog result: Telnyx Retrieve Call Status reports the
// leg is no longer alive. End the call, free wrap-up, hang up any live peer leg
// and tell a browser relay to stop. Alive/error/unknown results change nothing.
// https://developers.telnyx.com/api-reference/call-information/retrieve-a-call-status
function applyWatchResults(engine, watchResults) {
  const commands = [];
  const reconciled = [];
  for (const result of Array.isArray(watchResults) ? watchResults : []) {
    if (!result || result.outcome !== "ended") continue;
    const callId = result.callId ?? null;
    if (!callId || reconciled.includes(callId)) continue;
    const call = engine.callById(callId);
    if (!call || call.state === "ended" || call.state === "transferred") continue;
    const legsBefore = engine.legsForCall(callId) ?? [];
    const matched = legsBefore.find(
      (leg) =>
        leg.call_control_id &&
        ((result.legId && leg.id === result.legId) ||
          (result.callControlId && leg.call_control_id === result.callControlId)),
    );
    if (!matched || matched.state === "ended") continue;
    const peerLegs = legsBefore.filter(
      (leg) =>
        leg.state !== "ended" &&
        leg.call_control_id &&
        leg.id !== matched.id &&
        leg.call_control_id !== matched.call_control_id,
    );
    const relayEnd = call.staff_audio === "browser" && !call.relay_end_sent;
    const done = engine.reconcileCall(callId, "reconciled_call_ended_at_telnyx");
    if (!done?.call) continue;
    for (const leg of peerLegs) {
      commands.push({
        type: "hangup",
        sessionId: callId,
        callControlId: leg.call_control_id,
        role: leg.leg_role,
      });
    }
    if (relayEnd) {
      const after = engine.callById(callId);
      if (after) {
        const version = (Number(after.relay_version) || 0) + 1;
        after.relay_version = version;
        after.relay_end_sent = true;
        commands.push({
          type: "relay_control",
          sessionId: callId,
          room: callId,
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
    reconciled.push(callId);
  }
  return { commands, reconciled };
}

// One tick event covers every stored deadline: queue overflow, acceptance
// timeout, softphone offer/stream/staff-reconnect timeouts and presence grace.
// What a check was made for. A late result is applied only while these
// fields on the current record still match the state the check asked about.
export function checkCallSignature(call) {
  if (!call || typeof call !== "object") return "";
  return [
    call.state,
    call.hold_pending,
    call.stream_state,
    call.stream_expires_at,
    call.stream_ring,
    call.staff_reconnect_expires_at,
    call.staff_reconnect_next_check_at,
    call.staff_reconnect_retry_until,
    call.relay_recover_expires_at,
    call.relay_recover_attempts,
    call.agent_id,
    call.connected_at,
    call.updated_at,
  ]
    .map((value) => (value === undefined || value === null ? "" : String(value)))
    .join("|");
}

function tickPlan(state, event, now) {
  const at = event.now ?? now;
  const watchResults = Array.isArray(event.watchResults) ? event.watchResults : [];
  const watchDeferred = Array.isArray(event.watchDeferred) ? event.watchDeferred : [];
  const dueRechecks = Object.entries(state ?? {})
    .filter(([key, call]) => key.startsWith("call:") && call && call.hangup_possibly_open === true)
    .filter(([, call]) => {
      const recheckAt = parseTimeMs(call.hangup_recheck_at);
      return recheckAt !== null && recheckAt <= at;
    })
    .map(([, call]) => call.id);
  const expectedCalls =
    event.expectedCalls && typeof event.expectedCalls === "object" ? event.expectedCalls : null;
  const stillExpected = (callId) => {
    if (!expectedCalls || !callId) return true;
    if (!Object.prototype.hasOwnProperty.call(expectedCalls, callId)) return true;
    const call = state?.[`call:${callId}`];
    return checkCallSignature(call) === expectedCalls[callId];
  };
  const out = runEnginePlan(state, at, null, event, (engine) => {
    const copyCommands = [];
    const copyEnv = defaultEnv();
    if (copyOfLive(copyEnv)) {
      const capMs = copyLimits(copyEnv).maxCallMinutes * 60 * 1000;
      for (const [key, record] of Object.entries(state ?? {})) {
        if (!key.startsWith("call:") || !record || typeof record !== "object") continue;
        if (record.state === "ended" || record.state === "transferred") continue;
        const started =
          parseTimeMs(record.started_at) ??
          parseTimeMs(record.connected_at) ??
          parseTimeMs(record.created_at) ??
          parseTimeMs(record.updated_at);
        if (started === null || started + capMs > at) continue;
        const ended = engine.hangup(record.id, { reason: "copy_call_limit" });
        copyCommands.push(...(ended?.commands ?? []));
      }
    }
    // Relay stats results arrive in the late tick phase. A connected room means
    // the stream really did start; a failed stats check gives the staff person
    // the extra recheck window before the caller is taken away.
    const connectedRoomIds = new Set();
    const relayCommands = [];
    const relayExpired = [];
    const relayResults = Array.isArray(event.relayResults) ? event.relayResults : [];
    if (relayResults.length > 0) {
      const streamCandidates = engine.pendingSoftphoneStreamTimeouts(at) ?? [];
      const staffCandidates = engine.pendingStaffReconnectChecks(at) ?? [];
      const healthCandidates = engine.pendingRelayHealthChecks(at) ?? [];
      for (const result of relayResults) {
        const room = result?.room ?? null;
        if (!room) continue;
        const streams = streamCandidates.filter(
          (candidate) => candidate.room === room && stillExpected(candidate.call_id),
        );
        const staff = staffCandidates.filter(
          (candidate) => candidate.room === room && stillExpected(candidate.call_id),
        );
        const health = healthCandidates.filter(
          (candidate) => candidate.room === room && stillExpected(candidate.call_id),
        );
        if (result.ok === true) {
          const stats = result.stats ?? {};
          if (stats.telnyxConnected === true) {
            for (const candidate of streams) {
              const started = engine.onStreamStarted(candidate.call_id, at);
              if (started?.changed !== false) connectedRoomIds.add(candidate.call_id);
            }
          }
          if (staff.length) {
            const browsers = Array.isArray(stats.browsers) ? stats.browsers : [];
            for (const candidate of staff) {
              const present = browsers.some(
                (browser) => browser && browser.user === candidate.agent_id,
              );
              if (present) {
                engine.onStaffConnected(candidate.call_id, candidate.agent_id, at);
              }
            }
          }
          for (const candidate of health) {
            const applied = engine.applyRelayHealthResult(
              candidate.call_id,
              {
                ok: true,
                telnyxConnected: stats.telnyxConnected === true,
                callerSoundSilentSeconds: stats.callerSoundSilentSeconds,
              },
              at,
            );
            relayCommands.push(...(applied?.commands ?? []));
            relayExpired.push(...(applied?.expired ?? []));
          }
        } else {
          for (const candidate of staff) {
            engine.deferStaffReconnect(candidate.call_id, at);
          }
          for (const candidate of health) {
            const applied = engine.applyRelayHealthResult(
              candidate.call_id,
              { ok: false },
              at,
            );
            relayCommands.push(...(applied?.commands ?? []));
            relayExpired.push(...(applied?.expired ?? []));
          }
        }
      }
    }
    const options = { ...(event.options ?? {}) };
    if (connectedRoomIds.size > 0) options.connectedRoomIds = connectedRoomIds;
    if (Array.isArray(event.relayLegResults) && event.relayLegResults.length > 0) {
      options.relayLegResults = event.relayLegResults.filter(
        (result) => !result?.callId || stillExpected(result.callId),
      );
    }
    const watchTurn = applyWatchResults(engine, watchResults);
    const expiredNotices = engine.expireRecordingNotices?.(at) ?? { changed: false, commands: [] };
    const preparedNotices = engine.prepareRecordingNotices?.(at) ?? { changed: false, commands: [] };
    const linesTicked = tickLineTurn(engine, at);
    const { routed: ivrStuck, commands: stuckCommands } = expireStuckMenu(engine, at);
    const offerCommands = offerLines(engine, at);
    const acceptance = engine.expireAcceptance(at, ACCEPTANCE_TIMEOUT_SECONDS);
    const softphone = engine.expireSoftphone
      ? engine.expireSoftphone(at, options) ?? { expired: [], commands: [] }
      : { expired: [], commands: [] };
    const afterExpiredCommands = [...offerLines(engine, at), ...offerReleasedCalls(engine, at)];
    const ringRetry = engine.retryRingStreams ? engine.retryRingStreams() : [];
    const transferTick = tickTransfers(engine, at);
    const recheckCommands = dueRechecks.flatMap(
      (callId) => engine.recheckHangup(callId, at)?.commands ?? [],
    );
    let presenceGraceCleared = false;
    const graceUntil = Number(engine.presenceGraceDeadline?.() ?? 0);
    if (graceUntil > 0 && graceUntil <= at) {
      engine.setPresenceGraceUntil(0);
      presenceGraceCleared = true;
    }
    return {
      ok: true,
      moved: (linesTicked.events ?? [])
        .filter((item) => item?.type === "overflowed")
        .map((item) => ({
          call_id: item.callId,
          from: item.fromLineId ?? null,
          to: item.toLineId ?? null,
        })),
      expired: [
        ...(acceptance.expired ?? []),
        ...(softphone.expired ?? []),
        ...relayExpired,
      ],
      ivrStuck,
      presenceGraceCleared,
      watchReconciled: watchTurn.reconciled,
      events: [...(linesTicked.events ?? []), ...(transferTick.events ?? [])],
      notices: transferTick.notices ?? [],
      commands: [
        ...copyCommands,
        ...(expiredNotices.commands ?? []),
        ...(preparedNotices.commands ?? []),
        ...(linesTicked.commands ?? []),
        ...stuckCommands,
        ...offerCommands,
        ...(acceptance.commands ?? []),
        ...relayCommands,
        ...(softphone.commands ?? []),
        ...afterExpiredCommands,
        ...ringRetry,
        ...(transferTick.commands ?? []),
        ...watchTurn.commands,
        ...recheckCommands,
      ],
    };
  });
  // A menu call saved before the deadline existed was stamped with a fresh
  // window by hydrate, which the before/after diff cannot see. Save it here so
  // the deadline is durable after the tick.
  const keys = [...(out.keys ?? [])];
  for (const key of recordWatchResults(state, {
    now: at,
    results: watchResults,
    deferred: watchDeferred,
  })) {
    if (!keys.includes(key)) keys.push(key);
  }
  for (const key of syncWatchRecords(state, at)) {
    if (!keys.includes(key)) keys.push(key);
  }
  for (const key of stampMissingStuckIvrDeadlines(state)) {
    if (!keys.includes(key)) keys.push(key);
  }
  for (const key of pruneExpiredHangupTombstones(state, at)) {
    if (!keys.includes(key)) keys.push(key);
  }
  return { ...out, keys };
}

// Every engine method that routes, webhooks, the ticker, the sound program's
// events and callbacks use, as an event type in one table.
const EVENT_ARGS = {
  "call.enqueueInbound": (engine, event) => [event.input],
  "call.startOutbound": (engine, event) => [event.input],
  "call.rejectQueued": (engine, event) => [event.agentId, event.callId],
  "call.attachControlId": (engine, event) => [
    event.sessionId,
    event.role,
    event.callControlId,
  ],
  "call.noteCallerSpeechStarted": (engine, event) => [
    event.callId,
    event.kind,
    event.options ?? {},
  ],
  "call.noteCallerSpeechEnded": (engine, event) => [event.callId, event.speechId],
  "call.onCustomerAnswered": (engine, event) => [
    event.sessionId,
    event.callControlId,
    event.agentCallControlId,
  ],
  "call.onBridged": (engine, event) => [event.sessionId],
  "call.recordConference": (engine, event) => [
    event.callId,
    event.conferenceId,
    event.participants ?? [],
  ],
  "call.onStreamStarted": (engine, event, now) => [event.callId, event.now ?? now],
  "call.onStreamStartAccepted": (engine, event, now) => [
    event.callId,
    event.commandId,
    event.now ?? now,
    event.streamId,
  ],
  "call.browserStreamFailed": (engine, event) => [
    event.callId,
    event.reason,
    event.meta ?? {},
  ],
  "call.onStaffLost": (engine, event, now) => [event.callId, event.userId, event.at ?? now],
  "call.deferStaffReconnect": (engine, event, now) => [event.callId, event.now ?? now],
  "call.setBrowserPresence": (engine, event, now) => [
    event.agentId,
    event.patch ?? {},
    event.now ?? now,
  ],
  "call.setPresenceGraceUntil": (engine, event) => [event.until],
  "call.hold": (engine, event) => [event.callId],
  "call.unhold": (engine, event) => [event.callId],
  "call.mute": (engine, event) => [event.callId, event.muted],
  "call.confirmControl": (engine, event) => [
    event.callId,
    event.control,
    event.ok ?? true,
    event.v ?? null,
  ],
  "call.sendDtmf": (engine, event) => [event.callId, event.digits],
  "call.reconcileCall": (engine, event) => [event.callId, event.reason],
  "call.setAgentStatus": (engine, event) => [event.agentId, event.status],
  "call.setAgentEndpoint": (engine, event) => [
    event.agentId,
    event.endpointType,
    event.endpointValue,
  ],
  "call.clearAgentEndpoint": (engine, event) => [event.agentId],
  "call.updateSettings": (engine, event) => [event.patch],
  "call.getAgent": (engine, event) => [event.agentId],
};

function menuGatherCommand(
  sessionId,
  callControlId,
  attempt = 0,
  prompt = null,
  validDigits = undefined,
  timeoutMillis = IVR_MENU_TIMEOUT_MS,
) {
  return ivrGatherCommand({
    sessionId,
    callControlId,
    attempt,
    payload: prompt || undefined,
    timeoutMillis,
    ...(validDigits !== undefined ? { validDigits } : {}),
  });
}

// One inbound call.initiated webhook creates the inbound menu call and answers
// it. The menu gather waits for Telnyx call.answered: sending gather_using_speak
// before the call is answered is refused with 422 code 90034.
function inboundInitiatedPlan(state, event, now) {
  const callControlId = String(event.callControlId ?? "").trim();
  if (!callControlId) {
    throw Object.assign(new Error("callControlId is required"), {
      code: "CENTER_BAD_EVENT",
      status: 400,
    });
  }
  const existing = engineFromCallRecords(state).findCallByControlId(callControlId);
  if (existing?.ivr_answered) {
    return { keys: [], commands: [], result: { ok: true, duplicate: true } };
  }
  const live = liveMenuFor(state, event.to);
  return runEnginePlan(state, now, "call.inboundInitiated", event, (engine) => {
    let call = engine.findCallByControlId(callControlId);
    if (!call) {
      const started = engine.startInboundIvr({
        caller_label: "Inbound caller",
        caller_number: event.from ?? null,
        destination_number: event.to ?? null,
        call_control_id: callControlId,
        menu: live.content,
        menuVersion: live.version,
        ...(event.now !== undefined ? { now: event.now } : {}),
      });
      call = engine.callById(started.call.id);
      if (call && copyOfLive(defaultEnv())) {
        call.copy_version = copyLimits(defaultEnv()).version;
      }
    }
    const callId = call.id;
    const commands = [];
    if (!call.ivr_answered) {
      call.ivr_answered = true;
      commands.push({ type: "answer", sessionId: callId, callControlId });
    }
    // The menu deadline starts when the gather is actually sent on call.answered.
    call.ivr_stuck_at = null;
    return { ok: true, sessionId: callId, duplicate: false, commands };
  });
}

// Telnyx call.answered for the inbound caller leg: start the menu prompt once,
// after the call is answered.
function inboundAnsweredPlan(state, event, now) {
  const callControlId = String(event.callControlId ?? "").trim();
  return runEnginePlan(state, now, "call.inboundAnswered", event, (engine) => {
    const call =
      (event.callId ? engine.callById(event.callId) : null) ||
      (callControlId ? engine.findCallByControlId(callControlId) : null);
    if (!call || call.direction !== "inbound" || call.state !== "ivr") {
      return { ok: true, ignored: true, commands: [] };
    }
    if (call.ivr_prompted) {
      return { ok: true, sessionId: call.id, duplicate: true, commands: [] };
    }
    const customer = (engine.legsForCall?.(call.id) ?? []).find((leg) => leg.leg_role === "customer");
    const cc = callControlId || customer?.call_control_id || "";
    if (!cc) return { ok: true, sessionId: call.id, ignored: true, commands: [] };
    engine.noteCallerSpeechStarted(call.id, "gather", { attempt: 0 });
    const gather = menuGatherCommand(call.id, cc, 0, call.ivr_prompt, call.ivr_valid_digits);
    const at = event.now !== undefined ? Number(event.now) : now;
    call.ivr_stuck_at = menuStuckDeadline(gather, at);
    call.ivr_prompted = true;
    return { ok: true, sessionId: call.id, duplicate: false, commands: [gather] };
  });
}

function answerQueuedPlan(state, event, now) {
  return runEnginePlan(state, now, "call.answerQueued", event, (engine) => {
    const result = engine.answerQueued(event.agentId, event.callId);
    const liveCall = event.callId ? engine.callById(event.callId) : null;
    if (
      liveCall &&
      event.agentId &&
      Array.isArray(liveCall.parts) &&
      liveCall.parts.length > 0 &&
      !liveCall.parts.some(
        (part) =>
          part.agent_id === event.agentId &&
          part.role !== "joined_out_loud" &&
          part.ended_at == null,
      )
    ) {
      const agent = engine.getAgent?.(event.agentId);
      const opened = openOwnerPart(liveCall, {
        agentId: event.agentId,
        name: agent?.display_name ?? agent?.name ?? event.agentId,
        now,
      });
      engine.replaceRecords({ calls: [opened] });
      if (result && typeof result === "object" && result.call) {
        result.call = clone(opened);
      }
    }
    const commands = [...extractCommands(result)];
    noteLinesAnswered(engine, event.callId, now);
    return { ...result, commands };
  }, (engine) => offerWaitingCalls(engine, now));
}

// A browser Answer that could not be saved as answered (Center restarted and
// re-decided from the saved offer, or the offer moved on): tell that person's
// page to correct itself. No call is ended or changed by this notice.
function answerNotSavedPlan(state, event, now) {
  return runEnginePlan(state, now, "call.answerNotSaved", event, (engine) => {
    const agentId = String(event.agentId ?? "").trim();
    const agent = agentId ? engine.getAgent(agentId) : null;
    if (!agent) return { ok: true, ignored: true, commands: [] };
    engine.upsertAgent({
      ...agent,
      softphone_notice: {
        code: "answer_not_saved",
        message: "This call was not saved as answered. Answer it again.",
        at: new Date(now).toISOString(),
      },
    });
    return { ok: true, notice: true, commands: [] };
  });
}

function acceptAgentLegPlan(state, event, now) {
  return runEnginePlan(state, now, "call.acceptAgentLeg", event, (engine) => {
    const result = engine.acceptAgentLeg(event.callId);
    const commands = [...extractCommands(result)];
    noteLinesAnswered(engine, event.callId, now);
    // Outbound calls dial the customer next and bridge only when the customer
    // answers; inbound acceptance bridges the queued caller now.
    const bridged =
      result.call?.direction === "outbound" ? null : engine.onBridged(event.callId);
    return { ...result, ...(bridged?.call ? { call: bridged.call } : {}), commands };
  }, (engine) => offerWaitingCalls(engine, now));
}

// An agent answer that still needs acceptance is followed by one spoken prompt
// on the agent leg in the same saved turn, so a retry never doubles the prompt.
function agentAnsweredPlan(state, event, now) {
  return runEnginePlan(state, now, "call.onAgentAnswered", event, (engine) => {
    const result = engine.onAgentAnswered(
      event.sessionId,
      event.callControlId,
      event.options ?? {},
    );
    const commands = [...extractCommands(result)];
    if (result.awaitingAcceptance && event.callControlId) {
      commands.push({
        type: "speak",
        sessionId: event.sessionId,
        callControlId: event.callControlId,
        payload: AGENT_ACCEPT_PROMPT,
      });
    }
    if (result?.call) noteLinesAnswered(engine, event.sessionId, now);
    return { ...result, commands };
  }, (engine) => offerWaitingCalls(engine, now));
}

// A finished caller prompt (gather/speak) notes speech ended. If the phone is
// ringing, the ring-time stream starts in the same saved turn so Answer only
// opens the relay's talk permission.
function speakEndedPlan(state, event, now) {
  return runEnginePlan(state, now, "call.speakEnded", event, (engine) => {
    const callId = event.callId ?? null;
    const ended = engine.noteCallerSpeechEnded(callId, event.speechId ?? null);
    const notice = callId
      ? engine.noteRecordingNoticeEnded?.(callId, event.speechId ?? null) ?? { changed: false, commands: [] }
      : { changed: false, commands: [] };
    const line = ringStreamAfterSpeech(engine, callId, ended, now);
    return {
      ...ended,
      noticeEnded: notice.changed,
      commands: [...(notice.commands ?? []), ...line.commands],
      ringStream: line.ringStream,
    };
  }, (engine) => offerWaitingCalls(engine, now));
}

// The IVR gather ended (digit, timeout or invalid). Speech ended is noted for
// the gather attempt and the digit is routed in one saved turn.
function gatherEndedPlan(state, event, now) {
  const callKey = event.callId ? `call:${event.callId}` : null;
  const call = callKey ? state[callKey] : null;
  if (!call || call.state !== "ivr") {
    return { keys: [], commands: [], result: { ok: true, ignored: true } };
  }
  const attempt = Number.isInteger(event.attempt) ? event.attempt : undefined;
  return runEnginePlan(state, now, "call.gatherEnded", event, (engine) => {
    engine.noteCallerSpeechEnded(call.id, `${call.id}:gather:${attempt ?? 0}`);
    return routeMenuChoice(
      engine,
      call.id,
      event.digits ?? "",
      {
        ...(attempt === undefined ? {} : { attempt }),
        ...(event.reason === undefined ? {} : { reason: event.reason }),
      },
      now,
      "menu",
    );
  });
}

// An inbound DTMF webhook: press 1 on the agent leg accepts a held answer, and
// digits on an IVR leg route the menu. Anything else is ignored without saving.
function dtmfReceivedPlan(state, event, now) {
  const callControlId = String(event.callControlId ?? "").trim();
  const clientState =
    event.clientState && typeof event.clientState === "object" ? event.clientState : null;
  const digits = String(event.digits ?? "").trim();
  return runEnginePlan(state, now, "call.dtmfReceived", event, (engine) => {
    const leg = callControlId ? engine.legForControlId(callControlId) : null;
    const call =
      (callControlId ? engine.findCallByControlId(callControlId) : null) ||
      (clientState?.sessionId ? engine.callById(clientState.sessionId) : null);
    const fromAgentLeg = leg ? leg.leg_role === "agent" : clientState?.role === "agent";
    if (!call) return { ok: true, ignored: true, commands: [] };
    if (
      fromAgentLeg &&
      call.state === "agent_answered" &&
      call.acceptance_required &&
      digits === "1"
    ) {
      const accepted = engine.acceptAgentLeg(call.id);
      noteLinesAnswered(engine, call.id, now);
      return { ...accepted, ok: true, accepted: true };
    }
    if (call.state === "ivr" && call.line_id && digits) {
      const commands = applyLineKey(engine, call.id, digits, "webhook", now);
      return { ok: true, commands };
    }
    if (call.state === "queued" && digits) {
      const commands = applyLineKey(engine, call.id, digits, "webhook", now);
      return { ok: true, commands };
    }
    if (call.state === "ivr" && digits) {
      const attempt =
        clientState?.role === "ivr" && Number.isInteger(Number(clientState.attempt))
          ? Number(clientState.attempt)
          : undefined;
      const routed = routeMenuChoice(
        engine,
        call.id,
        digits,
        { ...(attempt === undefined ? {} : { attempt }) },
        now,
      );
      return { ...routed, ok: true };
    }
    return { ok: true, ignored: true, commands: [] };
  });
}

// Staff hang up ends every open part: a call that went through a transfer or
// has per-person parts (for example after a supervisor listened or coached an
// ordinary browser call) uses the transfer rules so wrap-up and history close
// cleanly.
function hangupPlan(state, event, now) {
  return runEnginePlan(
    state,
    now,
    "call.hangup",
    event,
    (engine) => {
      const call = event.callId ? engine.callById(event.callId) : null;
      const parts = Array.isArray(call?.parts) ? call.parts : [];
      if (call && (isTransferCall(call) || parts.length > 0)) {
        const turn = withTransfer(
          engine,
          "transfer.hangUp",
          { ...event, type: "transfer.hangUp", agentId: event.agentId ?? call.agent_id ?? null },
          now,
        );
        if (!turn.ok) return { ok: false, error: turn.error };
        if (turn.ignored) return { ok: true, ignored: true };
        return {
          ok: true,
          callId: turn.callId,
          commands: turn.commands,
          events: turn.events,
          notices: turn.notices,
        };
      }
      return engine.hangup(event.callId, event.options ?? {});
    },
    (engine) => offerWaitingCalls(engine, now),
  );
}

// A call.hangup webhook: mark the
// leg ended, ignore stale legs, clean up transferred legs, and decide whether
// the caller hung up, the agent declined mid-answer, or an outbound call failed.
function hangupReceivedPlan(state, event, now) {
  const callControlId = String(event.callControlId ?? "").trim();
  const clientState =
    event.clientState && typeof event.clientState === "object" ? event.clientState : null;
  const hangupCause = String(event.hangupCause || "normal_clearing").slice(0, 80);
  const tombstoneKeys = [];
  const outcome = runEnginePlan(state, now, "call.hangupReceived", event, (engine) => {
    const leg = callControlId ? engine.legForControlId(callControlId) : null;
    const call =
      (leg ? engine.callById(leg.work_item_id) : null) ||
      (callControlId ? engine.findCallByControlId(callControlId) : null) ||
      (clientState?.sessionId ? engine.callById(clientState.sessionId) : null);
    const possiblyOpen = call?.hangup_possibly_open === true;
    const staleLeg = Boolean(leg && leg.state === "ended") && !possiblyOpen;
    // A hang-up webhook is Telnyx confirming this leg ended. Recording rules
    // need that confirmation to close the caller leg without waiting for a
    // separate hang-up confirmation event.
    if (leg && !staleLeg) {
      engine.markLegControl(callControlId, { state: "ended", hangup_confirmed: true });
    }
    if (staleLeg) return { ok: true, staleLeg: true, commands: [] };
    if (!call) {
      // A late copy for a call already disposed into history is simply stale:
      // it must not change state or add a tombstone.
      if (callControlId && historyHasControlId(state, callControlId)) {
        return { ok: true, ignored: true, commands: [] };
      }
      // A hangup can be delivered before call.initiated for the same control id.
      // Remember it long enough that the later initiated cannot start a live
      // call for an already-ended leg.
      const key = callControlId ? recordHangupTombstone(state, callControlId, now) : null;
      if (key) tombstoneKeys.push(key);
      return { ok: true, ignored: true, commands: [], ...(key ? { tombstoned: true } : {}) };
    }
    if (call.state === "ended" && possiblyOpen) {
      const result = engine.confirmHangup(
        call.id,
        { callControlId },
        event.at ?? event.now ?? now,
      );
      return { ...result, ok: true, hangupConfirmed: true, commands: [] };
    }
    const role = leg?.leg_role ?? clientState?.role;
    if (role === "customer" && call.state !== "ended" && isTransferCall(call)) {
      const turn = transferCallerEndedTurn(engine, call.id, now);
      if (turn) return turn;
    }
    if (call.state === "transferred" || call.state === "ended") {
      return { ok: true, ignored: true, commands: [] };
    }
    if (call.staff_audio === "browser" && role === "customer") {
      const result = engine.hangup(call.id, { actor: "caller", reason: hangupCause });
      const commands = [...(result.commands ?? [])];
      if (!call.connected_at) {
        commands.push(...callbackAttemptOnEnd(engine, call, hangupCause, now));
      }
      return { ...result, ok: true, commands };
    }
    const connected = Boolean(call.connected_at) || ["bridged", "held"].includes(call.state);
    if (role === "agent" && call.state === "queued") {
      return { ok: true, ignored: true, commands: [] };
    }
    if (
      role === "agent" &&
      !connected &&
      call.direction === "inbound" &&
      ["initiating", "agent_ringing", "agent_answered", "customer_dialing"].includes(call.state)
    ) {
      const result = engine.rejectQueued(call.agent_id, call.id);
      const offerCommands = offerWaitingCalls(engine, now);
      return { ...result, ok: true, commands: [...(result.commands ?? []), ...offerCommands] };
    }
    if (!connected && call.direction === "outbound") {
      const result = engine.failCall(call.id, hangupCause || "call_ended_before_answer");
      const commands = [...(result.commands ?? [])];
      commands.push(...callbackAttemptOnEnd(engine, call, hangupCause || "no_answer", now));
      return { ...result, ok: true, commands };
    }
    const result = engine.hangup(
      call.id,
      hangupCause && !connected && role !== "agent" ? { reason: hangupCause } : {},
    );
    const commands = [...(result.commands ?? [])];
    if (!connected && call.callback_id) {
      const attemptResult = role === "customer" ? "caller_hung_up" : (hangupCause || "caller_hung_up");
      commands.push(...callbackAttemptOnEnd(engine, call, attemptResult, now));
    }
    return { ...result, ok: true, commands };
  }, (engine) => offerWaitingCalls(engine, now));
  if (tombstoneKeys.length === 0) return outcome;
  return {
    ...outcome,
    keys: [...(outcome.keys ?? []), ...tombstoneKeys],
  };
}

// Staff wrap-up on a connected callback call completes it with the outcome.
function disposePlan(state, event, now) {
  return runEnginePlan(state, now, "call.dispose", event, (engine) => {
    const existing = event.callId ? engine.callById(event.callId) : null;
    const parts = Array.isArray(existing?.parts) ? existing.parts : [];
    const actorId = event.agentId ?? existing?.agent_id ?? null;
    if (parts.length > 0 && actorId) {
      const mine = [...parts]
        .filter(
          (part) => part.agent_id === actorId && part.ended_at != null && part.outcome == null,
        )
        .sort((a, b) => (Number(b.seq) || 0) - (Number(a.seq) || 0))[0];
      if (mine) {
        const turn = withTransfer(
          engine,
          "transfer.saveOutcome",
          {
            ...event,
            type: "transfer.saveOutcome",
            agentId: actorId,
            partId: mine.id,
            outcome: event.outcome ?? event.disposition,
            notes: event.notes,
          },
          now,
        );
        if (!turn.ok) return { ok: false, error: turn.error };
        if (turn.ignored) return { ok: true, ignored: true };
        return {
          ok: true,
          callId: turn.callId,
          call: turn.call,
          commands: turn.commands,
          events: turn.events,
          notices: turn.notices,
        };
      }
    }
    const result = engine.dispose(event.callId, event.disposition, event.notes);
    const call = engine.callById(event.callId);
    const commands = [...(result.commands ?? [])];
    commands.push(
      ...callbackOutcomeCommands(
        engine,
        call,
        result.call?.disposition ?? event.disposition,
        now,
      ),
    );
    return { ...result, commands };
  }, (engine) => offerWaitingCalls(engine, now));
}

// Telnyx refused a ring-time stream because the caller's announcement was
// still playing. Clear the attempt without stopping the message; retry once
// right away when nothing is speaking, otherwise when speech ends or on tick.
function ringStreamRefusedPlan(state, event, now) {
  return runEnginePlan(state, now, "call.ringStreamRefused", event, (engine) => {
    const result = engine.noteRingStreamRefused(event.callId, event.commandId ?? null);
    const commands = [...extractCommands(result)];
    const call = event.callId ? engine.callById(event.callId) : null;
    const retryReady =
      result?.changed === true &&
      call?.ring_stream_retry_pending === true &&
      call.caller_speech?.state === "none" &&
      call.say_active !== true;
    if (retryReady && call.state === "agent_ringing") {
      const ring = engine.startRingStream(
        call.id,
        call.offered_agent_id ?? call.agent_id ?? null,
      );
      commands.push(...(ring.commands ?? []));
    } else if (retryReady && call.state === "queued") {
      const waiting = engine.startWaitingStream(call.id);
      commands.push(...(waiting.commands ?? []));
    }
    return { ...result, commands };
  }, (engine) => offerWaitingCalls(engine, now));
}

// A failed dial command (clear refusal, unknown outcome or expiry) ends the
// attempt in the engine and hands the callback back to lines as dial_failed.
function dialFailedPlan(state, event, now) {
  return runEnginePlan(
    state,
    now,
    "call.dialFailed",
    event,
    (engine) => {
      const call = event.callId ? engine.callById(event.callId) : null;
      if (!call || call.state === "ended") return { ok: true, ignored: true, commands: [] };
      const result = engine.failCall(event.callId, "dial_failed", {
        error: event.error ?? null,
        detail: event.detail ?? null,
      });
      return { ...result, ok: true, dialFailed: true };
    },
    (engine) => offerWaitingCalls(engine, now),
    { result: "dial_failed" },
  );
}

function relayEventPlan(state, event, now) {
  const at = event.at ?? event.now ?? now;
  const callId = event.callId ?? event.room ?? null;
  const name = event.event;
  if (!callId || !name) return { keys: [], commands: [], result: { ok: true, ignored: true } };
  let supervisionLog = [];
  const out = runEnginePlan(state, now, "relay.event", event, (engine) => {
    const supervisionTurn = relaySupervisionTurn(engine, event, now);
    if (supervisionTurn) {
      supervisionLog = supervisionTurn.log ?? [];
      const { log: _log, ...rest } = supervisionTurn;
      return rest;
    }
    const transferTurn = relayTransferTurn(engine, event, now);
    if (transferTurn) return transferTurn;
    if (name === "telnyx_connected") {
      const result = engine.onRelayTelnyxConnected(callId, at);
      noteSoftphoneTiming(callId, "telnyxMs", engine.callById(callId));
      return result;
    }
    if (name === "telnyx_lost") return engine.onRelayTelnyxLost(callId);
    if (name === "first_staff_frame") {
      return engine.onFirstStaffFrame(callId, at);
    }
    if (name === "staff_lost") {
      return engine.onStaffLost(callId, event.user ?? event.userId ?? null, at);
    }
    if (name === "staff_connected") {
      return engine.onStaffConnected(callId, event.user ?? event.userId ?? null, at);
    }
    const lineEvent = lineRelayEvent(engine, event, now);
    if (lineEvent) return lineEvent;
    return { ok: true, ignored: true, commands: [] };
  }, (engine) => offerWaitingCalls(engine, now));
  if (supervisionLog.length) return appendSupervisionRows(state, out, supervisionLog, now);
  return out;
}

// A refused or expired hang-up always marks the call possibly open. If the
// call already left live state into history, put it back so staff see the
// banner and Hang up button and Center can recheck it.
function hangupPossiblyOpenPlan(state, event, now) {
  const callId = event.callId ?? null;
  if (!callId) return { keys: [], commands: [], result: { ok: true, ignored: true } };
  const callKey = `call:${callId}`;
  const historyKey = `history:${callId}`;
  const extraKeys = [];
  if (!state[callKey]) {
    const history = state[historyKey];
    if (!history?.call) return { keys: [], commands: [], result: { ok: true, ignored: true } };
    // Mark it live before the engine is built so the finished call is hydrated
    // and noteHangupPossiblyOpen can flag it instead of leaving it in history.
    state[callKey] = { ...clone(history.call), hangup_possibly_open: true };
    extraKeys.push(callKey);
    for (const leg of history.legs ?? []) {
      if (!leg?.id) continue;
      const legKey = `leg:${leg.id}`;
      state[legKey] = clone(leg);
      extraKeys.push(legKey);
    }
    delete state[historyKey];
    extraKeys.push(historyKey);
  }
  const at = event.at ?? event.now ?? now;
  const out = runEnginePlan(
    state,
    now,
    "call.hangupPossiblyOpen",
    event,
    (engine) =>
      engine.noteHangupPossiblyOpen(
        callId,
        {
          callControlId: event.callControlId ?? null,
          callState: event.callState ?? null,
          reason: event.reason ?? null,
        },
        at,
      ),
  );
  return { ...out, keys: [...new Set([...(out.keys ?? []), ...extraKeys])] };
}

function hangupConfirmedPlan(state, event, now) {
  const callId = event.callId ?? null;
  if (!callId) return { keys: [], commands: [], result: { ok: true, ignored: true } };
  const callKey = `call:${callId}`;
  const historyKey = `history:${callId}`;
  const at = event.at ?? event.now ?? now;
  if (state[callKey]) {
    return runEnginePlan(
      state,
      now,
      "call.hangupConfirmed",
      event,
      (engine) =>
        engine.confirmHangup(callId, { callControlId: event.callControlId ?? null }, at),
    );
  }
  const history = state[historyKey];
  if (!history?.call) return { keys: [], commands: [], result: { ok: true, ignored: true } };
  const flagged =
    history.call.hangup_possibly_open === true ||
    (history.legs ?? []).some((leg) => leg?.possibly_open === true);
  if (!flagged) return { keys: [], commands: [], result: { ok: true, ignored: true } };
  const ms = Number.isFinite(Number(at)) ? Number(at) : Date.now();
  const iso = new Date(ms).toISOString();
  state[historyKey] = {
    ...history,
    call: {
      ...history.call,
      hangup_possibly_open: false,
      hangup_possibly_open_since: null,
      hangup_possibly_open_reason: null,
      hangup_retrying: false,
      hangup_recheck_at: null,
      hangup_recheck_attempts: 0,
      hangup_confirmed_at: iso,
    },
    legs: (history.legs ?? []).map((leg) =>
      leg && leg.possibly_open === true
        ? {
            ...leg,
            possibly_open: false,
            possibly_open_state: null,
            possibly_open_reason: null,
            updated_at: iso,
          }
        : leg,
    ),
  };
  return { keys: [historyKey], commands: [], result: { ok: true, hangupConfirmed: true } };
}

// A failed dial or bridge ends the call and releases everyone, matching the
// old inline command loop. Control failures never end a call.
function commandFailedPlan(state, event, now) {
  const callId = event.callId ?? null;
  if (!callId || !["dial", "bridge"].includes(event.command)) {
    return { keys: [], commands: [], result: { ok: true, ignored: true } };
  }
  return runEnginePlan(state, now, "call.commandFailed", event, (engine) => {
    const call = engine.callById(callId);
    if (!call || call.state === "ended" || call.state === "transferring") {
      return { ok: true, ignored: true, commands: [] };
    }
    return engine.failCall(callId, `${event.command}_failed`);
  });
}

// A failed relay control returns a browser caller to the queue and stops the
// stream. Relay cleanup never sends another relay control.
function relayFailedPlan(state, event, now) {
  const callId = event.callId ?? null;
  if (!callId) return { keys: [], commands: [], result: { ok: true, ignored: true } };
  return runEnginePlan(state, now, "call.relayFailed", event, (engine) => {
    const result = engine.browserStreamFailed(callId, event.reason || "relay_failed", {
      ...(event.meta ?? {}),
      stopStream: true,
    });
    const commands = extractCommands(result).filter((command) => command.type !== "relay_control");
    return { ...result, commands };
  });
}

function recordingControlPlan(paused) {
  const type = paused ? "recording.pause" : "recording.resume";
  return (state, event, now) => {
    const callId = event?.callId ?? null;
    if (!callId) {
      return { keys: [], commands: [], result: { ok: false, error: "call_required" } };
    }
    const live = state[`call:${callId}`];
    const history = state[`history:${callId}`]?.call ?? null;
    const call = live ?? history;
    if (!call || typeof call !== "object") {
      return { keys: [], commands: [], result: { ok: false, error: "unknown_call" } };
    }
    if (!live) {
      return { keys: [], commands: [], result: { ok: false, error: "call_not_active" } };
    }
    const actorId = event?.actorId ?? event?.agentId ?? event?.userId ?? null;
    const role = event?.role ?? null;
    const staffActor = role === "agent" || (role == null && actorId != null);
    if (staffActor) {
      if (!actorId) {
        return { keys: [], commands: [], result: { ok: false, error: "actor_required" } };
      }
      const owns =
        call.agent_id === actorId || call.offered_agent_id === actorId;
      if (!owns) {
        return { keys: [], commands: [], result: { ok: false, error: "not_owner" } };
      }
    }
    const outcome = runEnginePlan(state, now, type, event, (engine) => {
      const result = engine.setRecordingStaffPaused(callId, paused);
      return { ...result, ok: result.ok !== false, paused: Boolean(paused) };
    });
    const recording = state[`call:${callId}`]?.recording ?? null;
    return {
      ...outcome,
      result: {
        ...(outcome.result && typeof outcome.result === "object" ? outcome.result : {}),
        ok: true,
        paused: Boolean(paused),
        ...(recording ? { recording } : {}),
      },
    };
  };
}

const COMPOSITE_PLANS = {
  "recording.pause": recordingControlPlan(true),
  "recording.resume": recordingControlPlan(false),
  ...LINE_UI_PLANS,
  "relay.event": relayEventPlan,
  "call.routeIvr": (state, event, now) =>
    runEnginePlan(state, now, "call.routeIvr", event, (engine) =>
      routeMenuChoice(engine, event.callId, event.digits ?? "", event.options ?? {}, now),
    ),
  "call.tick": tickPlan,
  "call.commandFailed": commandFailedPlan,
  "call.relayFailed": relayFailedPlan,
  "call.inboundInitiated": inboundInitiatedPlan,
  "call.inboundAnswered": inboundAnsweredPlan,
  "call.answerQueued": answerQueuedPlan,
  "call.answerNotSaved": answerNotSavedPlan,
  "call.acceptAgentLeg": acceptAgentLegPlan,
  "call.onAgentAnswered": agentAnsweredPlan,
  "call.speakEnded": speakEndedPlan,
  "call.gatherEnded": gatherEndedPlan,
  "call.dtmfReceived": dtmfReceivedPlan,
  "call.ringStreamRefused": ringStreamRefusedPlan,
  "call.hangup": hangupPlan,
  "call.hangupReceived": hangupReceivedPlan,
  "call.hangupPossiblyOpen": hangupPossiblyOpenPlan,
  "call.hangupConfirmed": hangupConfirmedPlan,
  "call.dispose": disposePlan,
  "call.dialFailed": dialFailedPlan,
  // Documented AMD webhooks (call.machine.detection.ended /
  // call.machine.premium.detection.ended) map to a no-op when the leg is not
  // waiting for acceptance. https://developers.telnyx.com/api-reference/callbacks/call-machine-detection-ended
  "call.machineDetection": (state, event) => ({
    keys: [],
    commands: [],
    result: {
      accepted: false,
      machineDetected: Boolean(event.machineDetected),
      result: event.result ?? "",
    },
  }),
};

export function callPlans() {
  const plans = { ...COMPOSITE_PLANS };
  for (const [type, args] of Object.entries(EVENT_ARGS)) {
    const method = type.slice("call.".length);
    plans[type] = enginePlan(type, (engine, event, now) => {
      const fn = engine[method];
      if (typeof fn !== "function") {
        throw Object.assign(new Error(`engine method not found: ${method}`), {
          code: "CENTER_CALL_PLAN_MISSING_METHOD",
          status: 500,
        });
      }
      return fn.apply(engine, args(engine, event, now));
    });
  }
  Object.assign(plans, transferPlans());
  Object.assign(plans, recordingPlans());
  return plans;
}

// Seeds the Center record shape from the same seed createCallEngine takes.
export function seedCallRecords(seed = {}) {
  const engine = createCallEngine(seed);
  engine.hydrate(seed);
  const records = captureEngineRecords(engine);
  return clone(records);
}

export const CALL_EVENT_TYPES = Object.freeze([
  ...Object.keys(COMPOSITE_PLANS),
  ...Object.keys(EVENT_ARGS),
]);
