import { createHash } from "node:crypto";
import { encodeClientState } from "../client-state.mjs";
import { logger } from "../logger.mjs";
import { IVR_MENU } from "../ivr.mjs";
import { DEFAULT_ORGANIZATION_NAME, brandHoldMessage } from "../branding.mjs";
import { softphoneConfig, telnyxStreamAddress } from "../softphone.mjs";
import { defaultEnv } from "../env-default.mjs";
import { httpError } from "./command-errors.mjs";
import { BROWSER_CALLING_NOT_SETUP_MESSAGE } from "../refusal-messages.mjs";
import { assertCommandType } from "./command-types.mjs";
import { checkDialDestination } from "./dial-checks.mjs";
import { copyLimits, copyOfLive } from "../copy-guard.mjs";
import { classifyTelnyxError, isCallAlreadyEnded } from "../telnyx-errors.mjs";
import { checkLegWatch } from "./watch.mjs";

// send_dtmf calls for one call go out in the order the keys were pressed.
const dtmfQueues = new Map();
const RECORDING_COMMAND_TYPES = new Set([
  "record_start",
  "record_pause",
  "record_resume",
  "record_stop",
]);

function joinCommandId(base, callControlId) {
  // Telnyx ignores commands whose command_id repeated within 60 seconds.
  // Include a stable per-leg suffix so a re-consult (new leg) is not treated
  // as a duplicate of an earlier join for the same call.
  const digest = createHash("sha256").update(String(callControlId)).digest("hex").slice(0, 12);
  return `${base}:${digest}`;
}

async function joinConferenceLeg(client, call, callControlId, commandId) {
  if (!call?.conference_id || !callControlId) return;
  call.conference_participants ??= [];
  if (call.conference_participants.includes(callControlId)) return;
  await client.joinConference(call.conference_id, {
    call_control_id: callControlId,
    command_id: joinCommandId(commandId, callControlId),
  });
  call.conference_participants.push(callControlId);
}

async function connectConferenceLegs(client, call, firstCallControlId, secondCallControlId, ids = {}) {
  if (!call) return null;
  if (!call.conference_id) {
    if (!firstCallControlId) return null;
    const created = await client.createConference({
      call_control_id: firstCallControlId,
      name: `aicc-${call.id}`,
      command_id: ids.createId ?? `${call.id}:conference`,
    });
    const conferenceId =
      created?.data?.id || created?.data?.conference_id || created?.data?.name || `aicc-${call.id}`;
    call.conference_id = conferenceId;
    call.conference_participants = [firstCallControlId];
  } else if (firstCallControlId) {
    await joinConferenceLeg(
      client,
      call,
      firstCallControlId,
      ids.joinFirstBase ?? `${call.id}:conference-join-first`,
    );
  }
  if (secondCallControlId) {
    await joinConferenceLeg(
      client,
      call,
      secondCallControlId,
      ids.joinBase ?? `${call.id}:conference-join`,
    );
  }
  return call.conference_id;
}

async function ensureConference(call, ctx) {
  if (!call || call.conference_id) return call?.conference_id ?? null;
  if (ctx.deps.liveReady === false) return null;
  const legs = Array.isArray(ctx.deps.legs) ? ctx.deps.legs : [];
  const agent =
    legs.find((leg) => leg.leg_role === "agent" && leg.state !== "ended") ??
    legs.find((leg) => leg.leg_role === "agent");
  const customer = legs.find((leg) => leg.leg_role === "customer");
  if (!agent?.call_control_id || !customer?.call_control_id) return null;
  return connectConferenceLegs(
    ctx.client,
    call,
    agent.call_control_id,
    customer.call_control_id,
    {
      createId: ctx.row.commandId,
      joinFirstBase: `${ctx.row.commandId}:join-first`,
      joinBase: `${ctx.row.commandId}:join`,
    },
  );
}

export async function dispatchTelnyxCommand(command, ctx) {
  const { client, call, settings, mode, commandId, hook, row, deps } = ctx;
  const type = command.type;
  assertCommandType(type, { source: "dispatch", kind: "telnyx" });

  if (type === "playback_stop") {
    if (!command.callControlId) return { playbackStopped: false, ignored: true };
    try {
      // playback_stop accepts an optional command_id.
      // https://developers.telnyx.com/api-reference/call-commands/playback-stop
      await client.playbackStop(
        command.callControlId,
        commandId ? { command_id: commandId } : {},
      );
      return { playbackStopped: true };
    } catch (error) {
      // A clear 4xx means there is nothing left to stop, which is harmless;
      // a timeout or 5xx is unknown and retries with the same command_id.
      const decision = classifyTelnyxError(error, { command: "playback_stop" });
      if (decision.action !== "never") throw error;
      logger.info("playback_stop_ignored", {
        sessionId: command.sessionId ?? null,
        status: error?.status ?? 0,
      });
      return { playbackStopped: false, ignored: true };
    }
  }

  if (type === "gather_stop") {
    if (!command.callControlId) return { gatherStopped: false, ignored: true };
    try {
      // gather_stop accepts an optional command_id.
      // https://developers.telnyx.com/api-reference/call-commands/gather-stop
      await client.stopGather(
        command.callControlId,
        commandId ? { command_id: commandId } : {},
      );
      return { gatherStopped: true };
    } catch (error) {
      // A clear 4xx means the gather already ended, which is harmless; a
      // timeout or 5xx is unknown and retries with the same command_id. A
      // refused gather_stop must never block the hold message or an offer.
      const decision = classifyTelnyxError(error, { command: "gather_stop" });
      if (decision.action !== "never") throw error;
      logger.info("gather_stop_ignored", {
        sessionId: command.sessionId ?? null,
        status: error?.status ?? 0,
      });
      return { gatherStopped: false, ignored: true };
    }
  }

  if (type === "stream_stop") {
    if (!command.callControlId) return { streamStopped: false, ignored: true };
    try {
      // streaming_stop accepts an optional command_id.
      // https://developers.telnyx.com/api-reference/call-commands/stop-streaming
      await client.stopStreaming(
        command.callControlId,
        commandId ? { command_id: commandId } : {},
      );
      return { streamStopped: true };
    } catch (error) {
      // Telnyx saying the call already ended (90018/404) is done; every other
      // refusal is a real failure and timeouts/5xx retry the same command_id.
      if (isCallAlreadyEnded(error, { command: "get_call" })) {
        logger.info("stream_stop_ignored", {
          sessionId: command.sessionId ?? null,
          status: error?.status ?? 0,
        });
        return { streamStopped: false, ignored: true, alreadyEnded: true };
      }
      throw error;
    }
  }

  if (type === "stream_start") {
    const config = softphoneConfig(deps?.env ?? defaultEnv());
    if (!config.configured) {
      throw httpError(503, "SOFTPHONE_NOT_CONFIGURED", BROWSER_CALLING_NOT_SETUP_MESSAGE);
    }
    const streamUrl = telnyxStreamAddress({
      relayUrl: config.relayUrl,
      secret: config.secret,
      room: command.room ?? command.sessionId,
    });
    const started = await client.startStreaming(command.callControlId, {
      stream_url: streamUrl,
      stream_track: "inbound_track",
      stream_bidirectional_mode: "rtp",
      stream_bidirectional_codec: "PCMU",
      // Not in the local ../telnyx-docs snapshot, but the live site sends
      // stream_bidirectional_target_legs today and it works. Keep it.
      stream_bidirectional_target_legs: "self",
      command_id: commandId,
    });
    const streamId =
      typeof started?.data?.stream_id === "string" && started.data.stream_id
        ? started.data.stream_id
        : null;
    return {
      streamStarted: true,
      commandId: commandId ?? null,
      streamId,
    };
  }

  if (RECORDING_COMMAND_TYPES.has(type)) {
    const leg = command.callControlId ?? command.leg ?? null;
    if (!leg) return { skipped: true, recorded: false, reason: "missing_leg" };
    const rawState = command.client_state ?? command.clientState ?? null;
    const clientState =
      rawState === null || rawState === undefined || rawState === ""
        ? null
        : typeof rawState === "string"
          ? rawState
          : encodeClientState(rawState);
    const id = commandId ?? command.commandId ?? null;
    const body = {};
    if (clientState) body.client_state = clientState;
    if (id) body.command_id = id;
    if (type === "record_start") {
      // docs/recording-start.md and commit 91da83e: format wav, dual channels
      // (caller first on channel A), no beep, base64 client_state and a stable
      // command_id (one per wish). Custom storage is a connection-level
      // credential read with GET /custom_storage_credentials/{connection_id}.
      body.format = command.format ?? "wav";
      body.channels = command.channels ?? "dual";
      body.play_beep = command.play_beep === true;
      await client.startRecording(leg, body);
      return { recorded: true, action: type, leg, commandId: id };
    }
    if (type === "record_stop") {
      try {
        await client.stopRecording(leg, body);
        return { recorded: true, action: type, leg, commandId: id };
      } catch (error) {
        // Telnyx 90018 says the call has already ended, so the leg is closed
        // and the recording is stopped just as surely as an accepted stop.
        if (isCallAlreadyEnded(error, { command: "record_stop" })) {
          logger.info("record_stop_already_ended", {
            sessionId: command.sessionId ?? null,
            status: error?.status ?? 0,
          });
          return { recorded: true, action: type, leg, commandId: id, alreadyEnded: true };
        }
        throw error;
      }
    }
    if (type === "record_pause") {
      await client.pauseRecording(leg, body);
      return { recorded: true, action: type, leg, commandId: id };
    }
    await client.resumeRecording(leg, body);
    return { recorded: true, action: type, leg, commandId: id };
  }

  if (type === "dial") {
    const destination = await checkDialDestination(command, {
      client,
      mode,
      call,
      knownNumbers: deps.knownNumbers ?? [],
      admitTestDestination:
        typeof deps.admitTestDestination === "function"
          ? deps.admitTestDestination
          : () => Promise.resolve([]),
    });
    const body = {
      connection_id: settings.connectionId,
      to: destination,
      from: settings.fromNumber,
      client_state: encodeClientState(command.clientState),
      command_id: commandId,
    };
    // Dial timeout fields from https://developers.telnyx.com/api-reference/call-commands/dial-call
    // (timeout_secs 5-600 default 30, time_limit_secs 30-43200 default 14400).
    if (command.timeoutSecs != null && Number.isFinite(Number(command.timeoutSecs))) {
      body.timeout_secs = Number(command.timeoutSecs);
    }
    if (command.timeLimitSecs != null && Number.isFinite(Number(command.timeLimitSecs))) {
      body.time_limit_secs = Number(command.timeLimitSecs);
    }
    const copyEnv = ctx.env ?? deps?.env ?? defaultEnv();
    if (copyOfLive(copyEnv)) {
      // Copy calls are capped at maxCallMinutes (default and hard max 5).
      const cap = Math.max(30, Math.floor(copyLimits(copyEnv).maxCallMinutes * 60));
      body.time_limit_secs =
        body.time_limit_secs == null ? cap : Math.min(Number(body.time_limit_secs), cap);
    }
    if (command.streamInDial || command.stream === "@outside") {
      const config = softphoneConfig(deps?.env ?? defaultEnv());
      if (!config.configured) {
        throw httpError(503, "SOFTPHONE_NOT_CONFIGURED", BROWSER_CALLING_NOT_SETUP_MESSAGE);
      }
      const streamUrl = telnyxStreamAddress({
        relayUrl: config.relayUrl,
        secret: config.secret,
        room: command.room ?? command.sessionId,
        stream: command.stream === "@outside" ? "@outside" : null,
      });
      body.stream_url = streamUrl;
      body.stream_track = "inbound_track";
      body.stream_bidirectional_mode = "rtp";
      body.stream_bidirectional_codec = "PCMU";
      // Undocumented in the local ../telnyx-docs snapshot; the live site sends
      // stream_bidirectional_target_legs today and it works. Keep it.
      body.stream_bidirectional_target_legs = "self";
    }
    // D6: request answering machine detection on live PSTN agent legs. A
    // verified human result can bridge automatically; a machine or missing
    // result waits for the agent to press 1.
    if (mode === "live" && command.role === "agent" && !destination.toLowerCase().startsWith("sip:")) {
      body.answering_machine_detection = "detect";
    }
    if (hook) {
      body.webhook_url = hook;
      body.webhook_url_method = "POST";
    }
    const response = await client.dial(body);
    const callControlId = response?.data?.call_control_id;
    logger.info("live_dial", { sessionId: command.sessionId, role: command.role });
    return { callControlId };
  }

  if (type === "bridge") {
    // Live calls are connected through a Telnyx conference so hold and mute
    // stay available on both legs. Creating a conference directly on a leg
    // that is already bridged unbridges it and can drop the other party, so
    // connect both active legs here before any hold or mute command runs.
    const conferenceId = await connectConferenceLegs(
      client,
      call,
      command.agentCallControlId,
      command.customerCallControlId,
      {
        createId: row.commandId,
        joinFirstBase: `${row.commandId}:join-first`,
        joinBase: `${row.commandId}:join`,
      },
    );
    return {
      bridged: true,
      conferenceId,
      ...(call ? { conferenceParticipants: [...(call.conference_participants ?? [])] } : {}),
    };
  }

  if (type === "answer") {
    await client.answer(command.callControlId, {
      command_id: commandId,
    });
    return { answered: true };
  }

  if (type === "speak") {
    const speakOptions = {};
    if (command.clientState) speakOptions.client_state = encodeClientState(command.clientState);
    if (commandId) speakOptions.command_id = commandId;
    await client.speak(
      command.callControlId,
      command.payload ||
        brandHoldMessage({ organizationName: settings.organizationName || DEFAULT_ORGANIZATION_NAME }),
      speakOptions,
    );
    return { spoke: true };
  }

  if (type === "gather") {
    const attempt = Number.isInteger(command.attempt) ? command.attempt : 0;
    await client.gatherUsingSpeak(command.callControlId, {
      payload: command.payload || IVR_MENU,
      payload_type: command.payload_type,
      voice: command.voice || "female",
      language: command.language || "en-US",
      valid_digits: command.valid_digits,
      invalid_payload: command.invalid_payload,
      timeout_millis: command.timeout_millis,
      maximum_tries: command.maximum_tries,
      minimum_digits: command.minimum_digits,
      maximum_digits: command.maximum_digits,
      inter_digit_timeout_millis: command.inter_digit_timeout_millis,
      client_state: encodeClientState({
        role: "ivr",
        sessionId: command.sessionId,
        attempt,
      }),
      command_id: commandId,
    });
    return { gathered: true };
  }

  if (type === "join_conference") {
    const conferenceId = command.conferenceId ?? call?.conference_id ?? null;
    if (!conferenceId || !command.callControlId) {
      return { joined: true, ignored: true };
    }
    if (call && !call.conference_id) call.conference_id = conferenceId;
    await joinConferenceLeg(client, call, command.callControlId, row.commandId);
    return {
      joined: true,
      conferenceId,
      participants: [...(call?.conference_participants ?? [])],
    };
  }

  if (type === "hangup" && command.callControlId) {
    // Hangup accepts client_state, command_id, custom_headers and reason.
    // https://developers.telnyx.com/api-reference/call-commands/hangup-call
    // 90018 is "Call has already ended" (api-errors) and counts as done.
    // 404 and 90015 do not say the call ended in the Telnyx error list, so
    // they ask Telnyx for the call status before deciding.
    try {
      await client.hangup(
        command.callControlId,
        commandId ? { command_id: commandId } : {},
      );
      return { hungup: true };
    } catch (error) {
      if (isCallAlreadyEnded(error, { command: "hangup" })) {
        logger.info("live_hangup_already_ended", {
          sessionId: command.sessionId ?? null,
          status: error?.status ?? 0,
        });
        return { hungup: true, alreadyEnded: true };
      }
      const decision = classifyTelnyxError(error, { command: "hangup" });
      // Timeout or 5xx: the sender repeats the same command_id inside the
      // 60 s Telnyx remembers it (command-retries).
      if (decision.action !== "never") throw error;
      // 400/401/403/404/422: never repeat unchanged. Ask Telnyx the shared leg
      // question; ended is done, alive/unknown/error is possibly open.
      const reason = decision.error ?? (error?.code != null ? String(error.code) : null);
      const checked = await checkLegWatch(
        client,
        { callControlId: command.callControlId },
        { now: ctx?.now ?? Date.now() },
      );
      if (checked.outcome === "ended") {
        return { hungup: true, alreadyEnded: true, callState: checked.callState ?? null };
      }
      return {
        hungup: false,
        possiblyOpen: true,
        callState: checked.callState ?? null,
        reason,
      };
    }
  }

  if (type === "dtmf") {
    if (!command.customerCallControlId) return { skipped: true, dtmf: false };
    const key = String(command.sessionId ?? command.customerCallControlId);
    const previous = dtmfQueues.get(key) ?? Promise.resolve();
    const run = previous.catch(() => {}).then(async () => {
      // send_dtmf accepts digits, duration_millis, client_state, command_id.
      // https://developers.telnyx.com/api-reference/call-commands/send-dtmf
      await client.sendDtmf(
        command.customerCallControlId,
        command.digits,
        commandId ? { command_id: commandId } : {},
      );
      return { dtmf: true };
    });
    const tail = run.catch(() => {});
    dtmfQueues.set(key, tail);
    tail.finally(() => {
      if (dtmfQueues.get(key) === tail) dtmfQueues.delete(key);
    });
    return run;
  }

  if (["hold", "unhold", "mute", "unmute"].includes(type)) {
    await ensureConference(call, ctx);
    const conferenceId = call?.conference_id;
    const target =
      type === "mute" || type === "unmute"
        ? command.agentCallControlId
        : command.customerCallControlId;
    if (!conferenceId || !target) return { skipped: true };
    if (type === "hold") await client.holdConference(conferenceId, [target]);
    if (type === "unhold") await client.unholdConference(conferenceId, [target]);
    if (type === "mute") await client.muteConference(conferenceId, [target]);
    if (type === "unmute") await client.unmuteConference(conferenceId, [target]);
    return {
      conference: type,
      conferenceId,
      conferenceParticipants: [...(call.conference_participants ?? [])],
    };
  }

  logger.error("telnyx_command_not_handled", { type: String(type) });
  const error = new Error(`telnyx command not handled: ${String(type)}`);
  error.code = "CENTER_COMMAND_NOT_HANDLED";
  error.status = 500;
  error.terminal = true;
  error.command = type;
  throw error;
}
