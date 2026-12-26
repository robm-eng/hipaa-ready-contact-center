import { callPlans, engineFromCallRecords } from "./calls.mjs";
import { hasActiveHangupTombstone } from "./webhook-order.mjs";
import { decodeClientState } from "../client-state.mjs";
import { defaultEnv } from "../env-default.mjs";
import { logger } from "../logger.mjs";
import { telnyxConfig } from "../mode.mjs";
import { copyInboundRefusal, copyUsageFromRecords } from "../copy-guard.mjs";
import { recordingSettingsRecord } from "../recording/due-hook.mjs";
import { handleRecordingWebhook, isRecordingWebhookEvent } from "../recording/files.mjs";
import { getRecordingSettings } from "../recording/settings.mjs";
import {
  parseRelayEventBody,
  softphoneConfig,
  verifyRelayRequestSignature,
} from "../softphone.mjs";
import { BROWSER_CALLING_NOT_SETUP_MESSAGE } from "../refusal-messages.mjs";

const HANDLED_VOICE_EVENTS = new Set([
  "call.initiated",
  "call.answered",
  "call.machine.detection.ended",
  "call.machine.premium.detection.ended",
  "call.bridged",
  "call.speak.ended",
  "call.hangup",
  "call.dtmf.received",
  "call.gather.ended",
  "streaming.started",
  "streaming.failed",
  "call.recording.error",
]);

// Recording files belong to the recording tables, not to a call turn. They
// are handled directly here so no call waits behind a file save and no
// webhook_events noise row is kept. Only a foreign-bucket switch-off submits
// the small Center settings record so calls stop at once.
async function handleRecordingVoiceWebhook(center, eventType, payload, options = {}, eventId = undefined) {
  const env = options.env ?? defaultEnv();
  const now = options.now ?? Date.now();
  try {
    const result = await handleRecordingWebhook(eventType, payload, {
      env,
      now,
      client: options.client ?? null,
      center,
    });
    let callTurn = null;
    if (eventType === "call.recording.error" && center && typeof center.submit === "function") {
      const clientState = decodeClientState(payload?.client_state);
      const callId = clientState?.role === "recording" ? clientState.sessionId ?? null : null;
      if (callId) {
        const turn = await center.submit({
          id: eventId,
          type: "call.recordingError",
          internal: true,
          callId,
          reason: String(payload?.reason ?? "").slice(0, 120),
        });
        callTurn = { result: turn?.result ?? {}, duplicate: turn?.duplicate === true };
      }
    }
    if (result?.recordingDisabled && center && typeof center.submit === "function") {
      try {
        const settings = await getRecordingSettings(env);
        const record = recordingSettingsRecord(settings);
        await center.submit({
          type: "recording.settings",
          internal: true,
          recordCalls: record.recordCalls,
          noticeText: record.noticeText,
        });
      } catch (error) {
        logger.warn("recording_notice_save_failed", {
          code: error?.code ?? null,
          status: error?.status ?? 0,
        });
      }
    }
    const out = { ok: true, ...result };
    if (callTurn) {
      if (callTurn.duplicate) out.duplicate = true;
      if (callTurn.result?.recording) {
        delete out.ignored;
        out.recording = callTurn.result.recording;
      }
    }
    return out;
  } catch (error) {
    logger.error("voice_webhook_failed", {
      code: error?.code ?? null,
      eventType,
    });
    return { ok: false, status: 500, error: "webhook_processing_failed" };
  }
}

function httpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  error.code = code;
  return error;
}

function ivrAttemptFrom(clientState) {
  if (clientState?.role !== "ivr") return undefined;
  const attempt = Number(clientState.attempt);
  return Number.isInteger(attempt) ? attempt : undefined;
}

function liveMode(settings) {
  return settings.mode ? settings.mode === "live" : Boolean(telnyxConfig().live);
}

// Transfers hook outside-leg events (call.answered / call.hangup on the
// outside leg) in here; return a Center event or null.
function mapOutsideLegEvent(type, payload, clientState) {
  if (clientState?.role !== "outside") return null;
  const event = type === "call.answered" ? "answered" : type === "call.hangup" ? "ended" : null;
  return event ? { type: "transfer.outsideEvent", callId: clientState.sessionId, legId: clientState.legId ?? null, event } : null;
}

// The one place that turns a Telnyx voice message into a Center event.
function mapWebhookFromRecords(event, records, now = Date.now()) {
  const type = event?.data?.event_type;
  const payload = event?.data?.payload ?? {};
  const id = event?.data?.id;
  if (!type || !id) return null;
  const clientState = decodeClientState(payload.client_state);
  const cc = payload.call_control_id ?? null;
  // A hangup that arrived before any call existed left a short-lived tombstone
  // for this control id. Ignore later events for that dead leg so it cannot
  // start a live call or attach itself to one.
  if (cc && hasActiveHangupTombstone(records, cc, now)) return null;
  const engine = engineFromCallRecords(records);
  const settings = records.settings ?? {};
  const callFor = () =>
    (cc ? engine.findCallByControlId(cc) : null) ||
    (clientState?.sessionId ? engine.callById(clientState.sessionId) : null);

  if (type === "call.initiated") {
    if (payload.direction === "incoming" && !clientState) {
      return {
        id,
        type: "call.inboundInitiated",
        callControlId: cc,
        from: payload.from ?? null,
        to: payload.to ?? null,
      };
    }
    if (clientState?.sessionId) {
      if (cc && engine.findCallByControlId(cc)) {
        return {
          id,
          type: "call.attachControlId",
          sessionId: clientState.sessionId,
          role: clientState.role,
          callControlId: cc,
          duplicate: true,
        };
      }
      return {
        id,
        type: "call.attachControlId",
        sessionId: clientState.sessionId,
        role: clientState.role,
        callControlId: cc,
      };
    }
    return null;
  }

  if (type === "call.answered") {
    if (!clientState) {
      const call = cc ? engine.findCallByControlId(cc) : null;
      if (call && call.direction === "inbound") {
        return {
          id,
          type: "call.inboundAnswered",
          sessionId: call.id,
          callControlId: cc,
        };
      }
      return null;
    }
    if (clientState.role === "agent") {
      // call.answered has no machine-detection field in the docs; AMD arrives
      // separately as call.machine.detection.ended or
      // call.machine.premium.detection.ended.
      // https://developers.telnyx.com/api-reference/callbacks/call-answered
      const requireAcceptance = liveMode(settings) && settings.requireAcceptance !== false;
      return {
        id,
        type: "call.onAgentAnswered",
        sessionId: clientState.sessionId,
        callControlId: cc,
        options: { machine: false, requireAcceptance },
      };
    }
    if (clientState.role === "customer") {
      return {
        id,
        type: "call.onCustomerAnswered",
        sessionId: clientState.sessionId,
        callControlId: cc,
        agentCallControlId: clientState.agentCallControlId ?? null,
      };
    }
    return mapOutsideLegEvent(type, payload, clientState);
  }

  if (type === "call.bridged") {
    const call = cc ? engine.findCallByControlId(cc) : null;
    return call ? { id, type: "call.onBridged", sessionId: call.id } : null;
  }

  if (type === "call.dtmf.received") {
    // https://developers.telnyx.com/api-reference/callbacks/call-dtmf-received: only digit is documented, so the undocumented digits fallback is dropped.
    return {
      id,
      type: "call.dtmfReceived",
      callControlId: cc,
      digits: String(payload.digit ?? "").trim(),
      clientState,
    };
  }

  if (type === "call.gather.ended") {
    const call = callFor();
    if (!call || call.state !== "ivr") return null;
    const status = String(payload.status || "").toLowerCase();
    if (["call_hangup", "cancelled", "cancelled_amd"].includes(status)) return null;
    // https://developers.telnyx.com/api-reference/callbacks/call-gather-ended: only digits is documented, so the singular digit fallback is dropped.
    const digits = String(payload.digits ?? "").trim();
    const attempt = ivrAttemptFrom(clientState);
    const reason =
      status === "timeout" ? "timeout" : status === "invalid" ? "invalid" : undefined;
    return {
      id,
      type: "call.gatherEnded",
      callId: call.id,
      digits,
      ...(attempt === undefined ? {} : { attempt }),
      ...(reason ? { reason } : {}),
    };
  }

  if (type === "call.speak.ended") {
    const call = callFor();
    if (!call) return null;
    let speechId = null;
    if (clientState?.role === "speak" && clientState.speechId) {
      speechId = String(clientState.speechId);
    }
    // https://developers.telnyx.com/api-reference/callbacks/call-speak-ended has no command_id, so that undocumented fallback is dropped.
    if (!speechId) return null;
    return { id, type: "call.speakEnded", callId: call.id, speechId };
  }

  if (type === "call.hangup") {
    const mapped = mapOutsideLegEvent(type, payload, clientState);
    if (mapped) return mapped;
    // https://developers.telnyx.com/api-reference/callbacks/call-hangup
    const hangupCause = String(payload.hangup_cause || "normal_clearing").slice(0, 80);
    return {
      id,
      type: "call.hangupReceived",
      callControlId: cc,
      hangupCause,
      clientState,
    };
  }

  if (type === "streaming.started") {
    const call = callFor();
    return call ? { id, type: "call.onStreamStarted", callId: call.id } : null;
  }

  if (type === "call.recording.error") {
    const callId = clientState?.role === "recording" ? clientState.sessionId ?? null : null;
    const call = callId ? engine.callById(callId) : null;
    return {
      id,
      type: "call.recordingError",
      callId: call?.id ?? null,
      reason: String(payload.reason ?? "").slice(0, 120),
    };
  }

  if (type === "streaming.failed") {
    const call = callFor();
    if (!call) return null;
    // https://developers.telnyx.com/api-reference/callbacks/call-streaming-failed documents failure_reason only, so reason/error fallbacks are dropped.
    const reason = String(payload.failure_reason ?? "stream_failed").slice(0, 80);
    return {
      id,
      type: "call.browserStreamFailed",
      callId: call.id,
      reason,
      meta: {
        streamId: typeof payload.stream_id === "string" ? payload.stream_id : null,
        occurredAt:
          typeof event.data.occurred_at === "string" ? event.data.occurred_at : null,
      },
    };
  }

  if (
    type === "call.machine.detection.ended" ||
    type === "call.machine.premium.detection.ended"
  ) {
    const call = callFor();
    const leg = cc ? engine.legForControlId(cc) : null;
    const fromAgent = leg ? leg.leg_role === "agent" : clientState?.role === "agent";
    // Documented result values: human, machine, not_sure (standard) and
    // human_residence, human_business, machine, silence, fax_detected,
    // not_sure (premium).
    const amdResult = String(payload.result ?? "").toLowerCase();
    const human = ["human", "human_residence", "human_business"].includes(amdResult);
    const machine = ["machine", "voicemail", "silence", "fax_detected"].includes(amdResult);
    if (
      !call ||
      !fromAgent ||
      call.state !== "agent_answered" ||
      !call.acceptance_required ||
      !human
    ) {
      return {
        id,
        type: "call.machineDetection",
        machineDetected: machine,
        result: amdResult,
      };
    }
    return { id, type: "call.acceptAgentLeg", callId: call.id, amdResult };
  }

  return null;
}

export function mapWebhook(event, center, now = Date.now()) {
  const records = typeof center?.records === "function" ? center.records() : center.read();
  return mapWebhookFromRecords(event, records, now);
}

const CALL_PLANS = callPlans();

// Maps inside the saved turn so the decision sees the same state the call
// plan writes to, and delegates to the matching call plan.
function voiceWebhookPlan(state, event, now) {
  const mapped = mapWebhookFromRecords(event.webhook, state, now);
  if (!mapped) return { keys: [], commands: [], result: { ok: true } };
  if (mapped.duplicate === true) {
    return { keys: [], commands: [], result: { ok: true, duplicate: true } };
  }
  if (mapped.type === "call.machineDetection") {
    return {
      keys: [],
      commands: [],
      result: {
        accepted: false,
        machineDetected: Boolean(mapped.machineDetected),
        result: mapped.result ?? "",
      },
    };
  }
  if (mapped.type === "call.inboundInitiated") {
    const copyEnv = defaultEnv();
    const copyDecision = copyInboundRefusal({
      env: copyEnv,
      from: mapped.from,
      to: mapped.to,
      usage: copyUsageFromRecords(state, { env: copyEnv, now }),
    });
    if (copyDecision) {
      logger.warn("copy_inbound_refused", { code: copyDecision.code });
      return { keys: [], commands: [], result: { ok: true, refused: copyDecision.code } };
    }
  }
  const plan = CALL_PLANS[mapped.type];
  if (typeof plan !== "function") {
    throw Object.assign(new Error(`no plan for webhook event ${mapped.type}`), {
      code: "CENTER_WEBHOOK_PLAN_MISSING",
      status: 500,
    });
  }
  const outcome = plan(state, mapped, now);
  if (mapped.type === "call.acceptAgentLeg") {
    return {
      ...outcome,
      result: {
        ...outcome.result,
        ok: true,
        accepted: true,
        ...(mapped.amdResult !== undefined ? { result: mapped.amdResult } : {}),
      },
    };
  }
  // The old webhook response used camelCase route fields. Keep them alongside
  // the engine plan result so callers see the same body.
  if (mapped.type === "call.gatherEnded" || mapped.type === "call.dtmfReceived") {
    const raw = outcome.result ?? {};
    if (raw.call) {
      return {
        ...outcome,
        result: {
          ...raw,
          ok: true,
          routedBy: raw.routed_by ?? null,
          queueId: raw.queue?.id ?? null,
          retry: Boolean(raw.retry),
          ignored: Boolean(raw.ignored),
        },
      };
    }
    if (mapped.type === "call.dtmfReceived") {
      return {
        ...outcome,
        result: {
          ...raw,
          ok: true,
          ignored: raw.ignored ? "call.dtmf.received" : raw.ignored,
        },
      };
    }
  }
  return outcome;
}

export function webhookPlans() {
  return { "webhook.voice": voiceWebhookPlan };
}

export async function handleVoiceWebhook(center, event, options = {}) {
  const eventId = event?.data?.id;
  const eventType = event?.data?.event_type;
  if (!eventId || !eventType) {
    return { ok: false, status: 400, error: "invalid_event" };
  }
  if (isRecordingWebhookEvent(eventType)) {
    return handleRecordingVoiceWebhook(center, eventType, event?.data?.payload ?? {}, options, eventId);
  }
  if (!HANDLED_VOICE_EVENTS.has(eventType)) {
    // streaming.stopped is dropped because https://developers.telnyx.com/docs/voice/programmable-voice/media-streaming says the stop frame or WebSocket close ends the stream, which relay already handles first.
    return { ok: true, ignored: eventType };
  }
  try {
    if (typeof options?.hooks?.afterStore === "function") {
      await options.hooks.afterStore(event);
    }
    const turn = await center.submit({
      id: eventId,
      type: "webhook.voice",
      internal: true,
      webhook: event,
    });
    const result = turn.result && typeof turn.result === "object" ? turn.result : {};
    return {
      ok: true,
      ...result,
      duplicate: result.duplicate === true || turn.duplicate === true,
    };
  } catch (error) {
    logger.error("voice_webhook_failed", {
      code: error?.code ?? null,
      eventType,
      callId: event?.data?.payload?.call_control_id ?? null,
    });
    return { ok: false, status: 500, error: "webhook_processing_failed" };
  }
}

// Every valid relay event goes through one Center event; the call plan hands
// transfer-owned events to the transfers rules and the rest to the engine.
export function relayEventPlan(event) {
  const callId = typeof event.room === "string" ? event.room : null;
  if (!callId) return null;
  const at = typeof event.at === "number" && Number.isFinite(event.at) ? event.at : undefined;
  const userId = typeof event.user === "string" ? event.user : null;

  const sayId = event.say_id == null ? undefined : String(event.say_id);
  const clips = Array.isArray(event.clips) ? event.clips.map((id) => String(id)) : undefined;
  const missing = Array.isArray(event.missing) ? event.missing.map((id) => String(id)) : undefined;
  return {
    type: "relay.event",
    callId,
    room: event.room,
    event: event.event,
    user: userId,
    userId,
    ...(at === undefined ? {} : { at }),
    ...(typeof event.transferId === "string" ? { transferId: event.transferId } : {}),
    ...(typeof event.v === "number" && Number.isFinite(event.v) ? { v: event.v } : {}),
    ...(event.reason === undefined ? {} : { reason: String(event.reason) }),
    ...(event.digit === undefined ? {} : { digit: String(event.digit) }),
    ...(sayId === undefined ? {} : { say_id: sayId }),
    ...(clips === undefined ? {} : { clips }),
    ...(missing === undefined ? {} : { missing }),
  };
}

export async function handleSoftphoneRelayEvent(
  center,
  { rawBody, timestamp, signature } = {},
) {
  const config = softphoneConfig();
  if (!config.configured) {
    throw httpError(503, "SOFTPHONE_NOT_CONFIGURED", BROWSER_CALLING_NOT_SETUP_MESSAGE);
  }
  const parsed = parseRelayEventBody(rawBody);
  if (!parsed.ok) {
    throw httpError(400, "INVALID_RELAY_EVENT", "Invalid relay event.");
  }
  const verdict = verifyRelayRequestSignature({
    secret: config.secret,
    timestamp,
    signature,
    rawBody,
  });
  if (!verdict.ok) {
    throw httpError(401, "INVALID_SIGNATURE", "Invalid relay signature.");
  }
  const { id, room, event, user, ...fields } = parsed.event;
  if (typeof room !== "string" || !room) return { ok: true, duplicate: true };
  let turn;
  try {
    turn = await center.submit({
      ...fields,
      type: "relay.event",
      id: `relay:${id}`,
      callId: room,
      event,
      user,
      dedupeOnNoop: true,
      internal: true,
    });
  } catch (error) {
    logger.error("softphone_relay_event_failed", {
      code: typeof error?.code === "string" ? error.code : null,
    });
    throw error;
  }
  return { ok: true, duplicate: Boolean(turn.duplicate) };
}
