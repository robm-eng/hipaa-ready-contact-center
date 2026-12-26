// Adapter between the call engine and the pure lines/callbacks module.
// lines.mjs works on { agents, lines, calls, callbacks, presence } records with
// the same field names as the engine records. This file builds that state from
// the engine, runs one lines function on a copy per turn, puts changed records
// back into the engine by id, and turns lines commands into outbox commands.
import { ivrPromptWindowMs, IVR_STUCK_GRACE_MS } from "../ivr.mjs";
import { defaultEnv } from "../env-default.mjs";
import { copyLimits, copyOfLive } from "../copy-guard.mjs";
import * as lineRules from "../lines.mjs";
import { runEnginePlan as runEngineTurn } from "./engine-turn.mjs";

const CALLBACK_ANSWER_MS = 25000;

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

const RECORDING_COMMANDS = new Set([
  "record_start",
  "record_pause",
  "record_resume",
  "record_stop",
]);

function recordingCommandSpec(command) {
  const params = {
    ...(command.params && typeof command.params === "object" ? clone(command.params) : {}),
    type: command.type,
    sessionId: command.callId ?? null,
    callId: command.callId ?? null,
    leg: command.leg ?? null,
    callControlId: command.leg ?? null,
    call_control_id: command.leg ?? null,
  };
  if (command.commandId) params.commandId = command.commandId;
  if (command.clientState !== undefined) params.clientState = clone(command.clientState);
  if (command.recordingId !== undefined) params.recordingId = command.recordingId;
  if (command.attempt !== undefined) params.attempt = command.attempt;
  const spec = {
    kind: "command",
    command: command.type,
    callId: command.callId ?? null,
    params,
  };
  if (command.commandId) spec.commandId = command.commandId;
  if (Number.isFinite(Number(command.delayMs)) && command.delayMs > 0) {
    spec.delayMs = Number(command.delayMs);
    params.delayMs = Number(command.delayMs);
  }
  return spec;
}

export function toCommandSpec(command) {
  if (!command || typeof command !== "object") {
    throw new TypeError("commands must be objects");
  }
  if (RECORDING_COMMANDS.has(command.type)) return recordingCommandSpec(command);
  if (command.kind === "relay_control" || command.kind === "relay_warm" || command.kind === "command") {
    return clone(command);
  }
  if (command.type === "relay_control" || command.type === "relay_warm") {
    return {
      kind: command.type,
      callId: command.sessionId ?? command.room ?? null,
      body: clone(command.body ?? {}),
      ...(command.control ? { control: command.control } : {}),
    };
  }
  return {
    kind: "command",
    command: command.type,
    callId: command.sessionId ?? null,
    params: clone(command),
  };
}

function linesStateFromEngine(engine) {
  const snap = engine.snapshot({ view: false });
  const softphone = snap.settings?.softphone === true;
  const sourceAgents = snap.agents ?? [];
  const agents = lineRules.withOfferPresence(sourceAgents, softphone);
  const injected = new Set(
    sourceAgents.filter((agent, index) => agents[index] !== agent).map((agent) => agent.id),
  );
  const presence = {};
  for (const agent of snap.agents) {
    const entry = engine.getBrowserPresence?.(agent.id);
    if (!entry) continue;
    presence[agent.id] = {
      present: entry.ready === true && entry.mic === "granted",
      ready: entry.ready === true,
      mic: entry.mic ?? "none",
      last_seen_ms: entry.last_seen_ms,
    };
  }
  const queues = snap.queues;
  const failedByCall = new Map();
  const callsById = new Map(snap.calls.map((call) => [call.id, call]));
  for (const leg of snap.legs ?? []) {
    if (leg.leg_role !== "agent" || leg.state !== "ended") continue;
    const value = String(leg.endpoint_value ?? "").trim();
    if (!value) continue;
    const call = callsById.get(leg.work_item_id);
    if (!call || call.connected_at) continue;
    const list = failedByCall.get(call.id) ?? [];
    if (!list.includes(value)) list.push(value);
    failedByCall.set(call.id, list);
  }
  const calls = snap.calls;
  for (const call of calls) {
    const failed = failedByCall.get(call.id);
    if (failed?.length) call.failed_endpoints = failed;
  }
  return {
    state: {
      agents,
      lines: queues,
      queues,
      calls,
      callbacks: snap.callbacks,
      presence,
      settings: snap.settings ?? {},
    },
    injected,
  };
}

function applyLinesChanges(engine, result, nextState, injected) {
  const changed = Array.isArray(result?.changes) ? result.changes : [];
  const seen = new Set();
  const patch = { agents: [], queues: [], calls: [], callbacks: [] };
  for (const change of changed) {
    const kind = change?.kind;
    const id = change?.id;
    if (!kind || !id) continue;
    const key = `${kind}:${id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    let list;
    let listName;
    if (kind === "agent") { list = nextState.agents; listName = "agents"; }
    else if (kind === "call") { list = nextState.calls; listName = "calls"; }
    else if (kind === "callback") { list = nextState.callbacks; listName = "callbacks"; }
    else if (kind === "line" || kind === "queue") {
      list = nextState.lines ?? nextState.queues;
      listName = "queues";
    } else continue;
    const record = list?.find((item) => item?.id === id);
    if (!record) continue;
    const copy = clone(record);
    if (listName === "agents" && injected.has(copy.id)) delete copy.browser_present;
    if (listName === "calls") delete copy.failed_endpoints;
    patch[listName].push(copy);
  }
  if (
    patch.agents.length || patch.queues.length || patch.calls.length || patch.callbacks.length
  ) {
    engine.replaceRecords(patch);
  }
}

function dialCallback(engine, callbackId, agentId, now) {
  const snap = engine.snapshot({ view: false });
  const callback = snap.callbacks.find((item) => item.id === callbackId);
  if (!callback) return [];
  // The callback belongs to one line, so its own call carries that line and
  // skill into live views, History and reports.
  const lineId = callback.queue_id ?? callback.line_id ?? null;
  const line = lineId ? snap.queues.find((item) => item.id === lineId) ?? null : null;
  const started = engine.startOutbound({
    agentId,
    destination: callback.phone,
    callerLabel: callback.name,
    reason: callback.reason || "Callback",
    callbackId: callback.id,
    contact: null,
    queueId: line?.id ?? lineId,
    skill: callback.skill ?? line?.skill ?? null,
  });
  const call = started?.call ?? null;
  if (call) {
    const callbackCopy = { ...callback };
    callbackCopy.call_id = call.id;
    callbackCopy.started_at = callbackCopy.started_at ?? new Date(now).toISOString();
    callbackCopy.updated_at = new Date(now).toISOString();
    const callCopy = {
      ...call,
      answer_deadline: new Date(now + CALLBACK_ANSWER_MS).toISOString(),
      ...(copyOfLive(defaultEnv()) ? { copy_version: copyLimits(defaultEnv()).version } : {}),
    };
    engine.replaceRecords({ callbacks: [callbackCopy], calls: [callCopy] });
  }
  return started?.commands ?? [];
}

function convertLineCommands(engine, commands, now) {
  const specs = [];
  const pendingStream = [];
  const flushStream = () => {
    while (pendingStream.length) specs.push(pendingStream.shift());
  };
  for (const command of commands ?? []) {
    if (!command || typeof command !== "object") continue;
    const type = command.type;
    const callId = command.callId ?? command.sessionId ?? null;
    if (type === "say") {
      flushStream();
      const call = callId ? engine.callById(callId) : null;
      if (!call) continue;
      const saySeq = (Number(call.say_seq) || 0) + 1;
      const say_id = `${callId}:say:${saySeq}`;
      const clips = Array.isArray(command.clips) ? [...command.clips] : [];
      // Relay clips are caller speech too: mark them active with the say id so
      // say_done clears the speech state and the waiting tune may resume.
      // Written in the same patch so the Center clock stays the timestamp.
      engine.replaceRecords({
        calls: [{
          ...call,
          say_seq: saySeq,
          say_clips: clips,
          say_id,
          say_active: true,
          caller_speech: {
            state: "active",
            id: say_id,
            kind: "say",
            seq: (Number(call.caller_speech?.seq) || 0) + 1,
          },
        }],
      });
      const relay = engine.relayControlForCall?.(callId) ?? null;
      if (relay) {
        specs.push(toCommandSpec(relay));
      } else {
        specs.push({
          kind: "relay_control",
          callId,
          body: {
            talk: [],
            consult: [],
            listen: [],
            hold: true,
            waiting: false,
            speaking: false,
            end: false,
            say: clips,
            say_id,
          },
        });
      }
      continue;
    }
    if (type === "speak_line") {
      flushStream();
      const call = callId ? engine.callById(callId) : null;
      const leg = callId
        ? (engine.legsForCall?.(callId) ?? []).find(
            (item) => item.leg_role === "customer" && item.call_control_id,
          )
        : null;
      if (!call || !leg || !command.text) continue;
      const speechId = `${callId}:say:${Number(call.say_seq) || 0}:speak`;
      engine.replaceRecords({
        calls: [{
          ...call,
          caller_speech: {
            state: "active",
            id: speechId,
            kind: "speak",
            seq: (Number(call.caller_speech?.seq) || 0) + 1,
          },
        }],
      });
      const paused = engine.pauseWaitingStreamForSpeech?.(callId);
      for (const item of paused?.commands ?? []) specs.push(toCommandSpec(item));
      specs.push({
        type: "speak",
        sessionId: callId,
        callControlId: leg.call_control_id,
        payload: String(command.text),
        speechId,
        clientState: { role: "speak", sessionId: callId, speechId },
      });
      continue;
    }
    if (type === "hold") {
      const relay = engine.relayControlForCall?.(callId) ?? null;
      if (relay) specs.push(toCommandSpec(relay));
      flushStream();
      continue;
    }
    if (type === "openStream") {
      const started = engine.startLineStream?.(callId) ?? { commands: [] };
      for (const item of started.commands ?? []) pendingStream.push(toCommandSpec(item));
      continue;
    }
    flushStream();
    if (type === "dialCallback") {
      const dialed = dialCallback(engine, command.callbackId, command.agentId, now);
      for (const item of dialed) specs.push(toCommandSpec(item));
      continue;
    }
    if (type === "hangup") {
      const ended = engine.hangup(callId, { reason: command.reason ?? "clips_done" });
      for (const item of ended?.commands ?? []) specs.push(toCommandSpec(item));
      continue;
    }
  }
  flushStream();
  return specs;
}

// Runs one pure lines function over the engine's current records.
export function withLines(engine, fn, args = {}) {
  const { state, injected } = linesStateFromEngine(engine);
  const result = fn(state, args) ?? state;
  const nextState = result.state ?? state;
  applyLinesChanges(engine, result, nextState, injected);
  const now = Number.isFinite(Number(args?.now)) ? Number(args.now) : Date.now();
  const commands = convertLineCommands(engine, result.commands ?? [], now);
  return { ...result, commands };
}

// Line offers come from here while the line rules live in lib/lines.mjs.
export function runEnginePlan(state, now, type, event, invoke, afterInvoke = null, settle = null) {
  return runEngineTurn(state, now, type, event, invoke, afterInvoke, settle, applyLineOffers);
}

export function lineOffers(engine, now) {
  if (lineRules.lineRule("engineRoutesLines")) return [];
  return withLines(
    engine,
    (state, args) => ({
      state,
      changed: false,
      changes: [],
      commands: [],
      events: [],
      offers: lineRules.chooseOffers(state, args.now),
    }),
    { now },
  ).offers ?? [];
}

export function applyLineOffers(engine, offers, now) {
  if (lineRules.lineRule("engineRoutesLines")) return [];
  const commands = [];
  for (const offer of offers ?? []) {
    if (offer.kind === "call") {
      const result = engine.offerLineCall?.(offer.id, offer.agentId);
      commands.push(...(result?.commands ?? []));
    } else if (offer.kind === "callback") {
      const result = withLines(
        engine,
        (state, args) => lineRules.offerCallback(state, args.callbackId, args.agentId, args.now),
        { callbackId: offer.id, agentId: offer.agentId, now },
      );
      commands.push(...(result.commands ?? []));
    }
  }
  // A live queued stream stays open so the waiting music keeps playing; only
  // dead ring flags are cleared.
  const settled = engine.settleRingStreams?.();
  commands.push(...(settled?.commands ?? []));
  return commands;
}

function preparedNoticeCommands(engine, now) {
  const prepared = engine.prepareRecordingNotices?.(now) ?? null;
  return prepared?.commands ?? [];
}

export function offerLines(engine, now) {
  const noticeCommands = preparedNoticeCommands(engine, now);
  const offers = lineOffers(engine, now);
  return [...noticeCommands, ...applyLineOffers(engine, offers, now)];
}

// Offers waiting calls regardless of whether busy-line rules or engine rules own
// queue routing, so line transfers, releases and status changes ring available
// staff in the same turn under both modes.
export function offerWaitingCalls(engine, now) {
  if (lineRules.lineRule("engineRoutesLines")) {
    return offerReleasedCalls(engine, now);
  }
  return offerLines(engine, now);
}

function lineTurn(engine, fn, args) {
  const noticeCommands = preparedNoticeCommands(engine, args.now);
  const result = withLines(engine, fn, args);
  const commands = [...noticeCommands, ...(result.commands ?? [])];
  const offers = lineOffers(engine, args.now);
  commands.push(...applyLineOffers(engine, offers, args.now));
  return { result, commands, offers };
}

export function applyLineKey(engine, callId, digit, source, now) {
  if (lineRules.lineRule("engineRoutesLines")) return [];
  const call = engine.callById(callId);
  if (!call || call.state === "ended") return [];
  const clean = String(digit ?? "").trim();
  if (!clean) return [];
  if (!call.line_id && !call.typed_mode) return [];
  if (!["queued", "ivr"].includes(call.state)) return [];
  if (call.connected_at) return [];
  const last = call.last_caller_dtmf;
  if (
    last &&
    last.digit === clean &&
    last.source !== source &&
    Math.abs(now - Number(last.at)) <= 1200
  ) {
    return [];
  }
  engine.replaceRecords({
    calls: [{ ...call, last_caller_dtmf: { digit: clean, at: now, source } }],
  });
  const turn = lineTurn(engine, (state, args) => lineRules.onCallerKey(state, args), {
    callId,
    digit: clean,
    now,
    source: source ?? null,
  });
  return turn.commands;
}

export function menuStuckDeadline(gather, at) {
  return new Date(at + ivrPromptWindowMs(gather.payload, gather.timeout_millis)).toISOString();
}

export function routeMenuChoice(engine, callId, digits, options, now, source = null) {
  if (lineRules.lineRule("engineRoutesLines")) {
    const liveRouted = engine.routeIvr(callId, digits, options);
    return { ...liveRouted, ok: true, commands: [...(liveRouted.commands ?? [])] };
  }
  const routed = engine.routeIvr(callId, digits, options);
  const commands = [...(routed.commands ?? [])];
  if (routed.retry) {
    // Same-turn deadline for the re-offered menu prompt: the engine used the
    // wall clock, but Center turns use the stored turn time.
    const gather = commands.find((command) => command?.type === "gather") ?? null;
    const retryCall = engine.callById(callId);
    if (gather && retryCall) {
      engine.replaceRecords({
        calls: [
          {
            ...retryCall,
            ivr_stuck_at: menuStuckDeadline(gather, now),
          },
        ],
      });
    }
  }
  if (!routed.queueId) return { ...routed, ok: true, commands };
  const callIdUsed = callId;
  const routedCall = engine.callById(callId);
  const announce = !(
    routed.callbackMenu && lineRules.menuCallbackKeySpeaks(routedCall)
  );
  const noticeCommands = preparedNoticeCommands(engine, now);
  const routeTurn = withLines(
    engine,
    (state, args) => lineRules.onRouteToLine(state, args),
    { callId: callIdUsed, lineId: routed.queueId, now, announce },
  );
  commands.push(...noticeCommands, ...routeTurn.commands);
  if (routed.callbackMenu && lineRules.lineRule("menuCallbackKey")) {
    commands.push(...applyLineKey(engine, callId, "4", "menu", now));
    return { ...routed, ok: true, commands };
  }
  const clean = String(digits ?? "").trim();
  if (source && clean) {
    const queued = engine.callById(callId);
    if (queued) {
      engine.replaceRecords({
        calls: [{ ...queued, last_caller_dtmf: { digit: clean, at: now, source } }],
      });
      routed.call = engine.callById(callId);
    }
  }
  const offers = lineOffers(engine, now);
  commands.push(...applyLineOffers(engine, offers, now));
  return { ...routed, ok: true, commands };
}

// Staff Answer cancels hidden-number typing, any line clip, and the callback
// answer deadline in the same saved turn as the engine answer.
export function noteLinesAnswered(engine, callId, now) {
  if (!callId || !engine.callById(callId)) return;
  withLines(
    engine,
    (linesState, args) => lineRules.onCallAnswered(linesState, args),
    { callId, now },
  );
}

// A callback attempt that ends before anyone connects goes back through lines
// onAttempt (pending with retry, or failed after three tries), never completed.
export function callbackAttemptOnEnd(engine, call, result, now) {
  if (!call?.callback_id) return [];
  const callback = engine.callbackById?.(call.callback_id);
  if (!callback || callback.status !== "calling") return [];
  const turn = withLines(
    engine,
    (state, args) => lineRules.onAttempt(state, args),
    { callbackId: callback.id, result: result || "no_answer", callId: call.id, now },
  );
  return turn.commands ?? [];
}

// Staff wrap-up on a connected callback call completes it with the outcome.
export function callbackOutcomeCommands(engine, call, disposition, now) {
  const callback = call?.callback_id ? engine.callbackById?.(call.callback_id) : null;
  if (!callback || callback.status !== "calling" || !call.connected_at) return [];
  const turn = withLines(
    engine,
    (linesState, args) => lineRules.onAnsweredOutcome(linesState, args),
    {
      callbackId: callback.id,
      disposition,
      now,
    },
  );
  return turn.commands ?? [];
}

// If the call is still waiting in line after caller speech ends, the relay is
// told the tune may play again and the stream is reopened: the waiting stream
// while queued, the ring stream while the phone rings. Answer then only opens
// the relay's talk permission.
export function ringStreamAfterSpeech(engine, callId, ended, now = Date.now()) {
  if (ended?.changed !== true) return { commands: [], ringStream: false };
  let current = callId ? engine.callById(callId) : null;
  const commands = [];
  if (current && (current.say_active === true || current.close_after_clips === true)) {
    const turn = withLines(
      engine,
      (linesState, args) => lineRules.onSpokenDone(linesState, args),
      { callId, now },
    );
    commands.push(...(turn.commands ?? []));
    current = callId ? engine.callById(callId) : null;
  }
  const resumed = engine.waitingMusicAfterSpeech?.(callId) ?? { commands: [] };
  const resumedCommands = resumed.commands ?? [];
  commands.push(...resumedCommands);
  return {
    commands,
    ringStream: resumedCommands.some((command) => command?.type === "stream_start"),
  };
}

// In release mode (busy lines off) the engine owns queue offers, so the tick
// and imported calls need one explicit offer pass here.
export function offerReleasedCalls(engine, now) {
  if (!lineRules.lineRule("engineRoutesLines")) return [];
  return engine.offerQueuedCalls
    ? (now === undefined ? engine.offerQueuedCalls() : engine.offerQueuedCalls(now))
    : [];
}

export function tickLineTurn(engine, at) {
  if (lineRules.lineRule("engineRoutesLines")) {
    const ticked = engine.tickQueues ? engine.tickQueues(at) : { moved: [], commands: [] };
    return {
      changed: (ticked.moved ?? []).length > 0,
      changes: [],
      commands: ticked.commands ?? [],
      events: (ticked.moved ?? []).map((item) => ({
        type: "overflowed",
        callId: item.call_id,
        fromLineId: item.from,
        toLineId: item.to,
      })),
      moved: ticked.moved ?? [],
    };
  }
  return withLines(
    engine,
    (linesState, args) => lineRules.tick(linesState, args.now),
    { now: at },
  );
}

export function expireStuckMenu(engine, at) {
  const stuck = engine.expireStuckIvr ? engine.expireStuckIvr(at) : { routed: [], commands: [] };
  const commands = [...(stuck.commands ?? [])];
  if (lineRules.lineRule("engineRoutesLines")) {
    return { routed: stuck.routed ?? [], commands };
  }
  for (const callId of stuck.routed ?? []) {
    const routed = engine.callById(callId);
    if (!routed?.queue_id) continue;
    const turn = withLines(
      engine,
      (linesState, args) => lineRules.onRouteToLine(linesState, args),
      { callId, lineId: routed.queue_id, now: at },
    );
    commands.push(...(turn.commands ?? []));
  }
  return { routed: stuck.routed ?? [], commands };
}

// A menu call saved before the deadline existed was stamped with a fresh
// window by hydrate, which the before/after diff cannot see. Stamp it so the
// deadline is durable after the tick.
export function stampMissingStuckIvrDeadlines(state) {
  const keys = [];
  for (const [key, call] of Object.entries(state)) {
    if (!key.startsWith("call:") || !call || call.state !== "ivr") continue;
    if (call.ivr_prompted !== true) continue;
    if (Number.isFinite(Date.parse(call.ivr_stuck_at ?? ""))) continue;
    state[key] = {
      ...call,
      ivr_stuck_at: new Date(Date.now() + IVR_STUCK_GRACE_MS).toISOString(),
    };
    keys.push(key);
  }
  return keys;
}

export function lineRelayEvent(engine, event, now) {
  const callId = event.callId ?? event.room ?? null;
  if (event.event === "say_done") {
    const reason = event.reason ?? "ended";
    const sayId = event.say_id ?? event.sayId ?? null;
    const speechCall = callId ? engine.callById(callId) : null;
    if (speechCall?.caller_speech?.state === "active") {
      const endedId = sayId ?? speechCall.caller_speech.id;
      if (speechCall.caller_speech.id === endedId) {
        engine.noteCallerSpeechEnded(callId, endedId);
      }
    }
    const turn = withLines(
      engine,
      (linesState, args) => lineRules.onSayDone(linesState, args),
      {
        callId,
        reason,
        sayId: event.say_id ?? event.sayId ?? null,
        clips: Array.isArray(event.clips) ? event.clips : null,
        missing: Array.isArray(event.missing) ? event.missing : null,
        now,
      },
    );
    const commands = [...(turn.commands ?? [])];
    const resumed = engine.waitingMusicAfterSpeech?.(callId) ?? null;
    for (const item of resumed?.commands ?? []) commands.push(toCommandSpec(item));
    return { ok: true, commands };
  }
  if (event.event === "dtmf") {
    const commands = applyLineKey(engine, callId, event.digit, "relay", now);
    return { ok: true, commands };
  }
  return null;
}

function lineUiPlan(type, fn, argsFor, options = {}) {
  return (state, event, now) =>
    runEnginePlan(state, now, type, event, (engine) => {
      const args = argsFor(engine, event, now);
      const turn = lineTurn(engine, fn, args);
      if (options.refuse && turn.result.ok === false) {
        throw Object.assign(new Error(turn.result.error ?? "refused"), {
          code: "CENTER_REFUSED",
          status: Number(turn.result.status) || 409,
        });
      }
      return { ...turn.result, commands: turn.commands };
    }, (engine) => offerWaitingCalls(engine, now));
}

export const LINE_UI_PLANS = {
  "callbacks:claim": lineUiPlan(
    "callbacks:claim",
    (linesState, args) => lineRules.claimCallback(linesState, args),
    (engine, event, now) => ({ callbackId: event.callbackId, agentId: event.agentId, now }),
    { refuse: true },
  ),
  "callbacks:decline": lineUiPlan(
    "callbacks:decline",
    (linesState, args) => lineRules.declineCallbackOffer(linesState, args),
    (engine, event, now) => ({ callbackId: event.callbackId, agentId: event.agentId, now }),
  ),
  "callbacks:reopen": lineUiPlan(
    "callbacks:reopen",
    (linesState, args) => lineRules.reopenFailed(linesState, args),
    (engine, event, now) => ({ callbackId: event.callbackId, now }),
  ),
  "callbacks:retry": lineUiPlan(
    "callbacks:retry",
    (linesState, args) => {
      const reopened = lineRules.reopenFailed(linesState, {
        callbackId: args.callbackId,
        now: args.now,
      });
      const claimed = lineRules.claimCallback(reopened.state ?? linesState, {
        callbackId: args.callbackId,
        agentId: args.agentId,
        now: args.now,
      });
      if (claimed.ok === false) return claimed;
      const changes = [];
      const seen = new Set();
      for (const change of [...(reopened.changes ?? []), ...(claimed.changes ?? [])]) {
        const key = `${change.kind}:${change.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        changes.push(change);
      }
      return {
        ...claimed,
        changes,
        commands: [...(reopened.commands ?? []), ...(claimed.commands ?? [])],
        events: [...(reopened.events ?? []), ...(claimed.events ?? [])],
      };
    },
    (engine, event, now) => ({ callbackId: event.callbackId, agentId: event.agentId, now }),
    { refuse: true },
  ),
  "callbacks:close": lineUiPlan(
    "callbacks:close",
    (linesState, args) => lineRules.closeCallback(linesState, args),
    (engine, event, now) => ({
      callbackId: event.callbackId,
      reason: event.reason ?? "closed",
      now,
    }),
    { refuse: true },
  ),
  "callbacks:create": lineUiPlan(
    "callbacks:create",
    (linesState, args) => lineRules.requestCallback(linesState, args),
    (engine, event, now) => ({
      phone: event.phone,
      name: event.name,
      reason: event.reason,
      lineId: event.lineId,
      source: "staff",
      callId: null,
      scheduledAt: event.scheduledAt ?? null,
      now,
    }),
  ),
  "lines:save_settings": (state, event, now) =>
    runEnginePlan(
      state,
      now,
      "lines:save_settings",
      event,
      (engine) => {
        if (!event.lineId) throw new Error("lineId is required");
        const settings = event.settings ?? {};
        const patch = { id: event.lineId };
        for (const key of [
          "business_hours",
          "after_hours_message",
          "max_wait_seconds",
          "max_waiting",
          "overflow_queue_id",
        ]) {
          if (Object.prototype.hasOwnProperty.call(settings, key)) patch[key] = settings[key];
        }
        const saved = engine.upsertQueue(patch);
        const ticked = tickLineTurn(engine, now);
        return {
          ...saved,
          commands: [...(saved?.commands ?? []), ...(ticked?.commands ?? [])],
          events: [...(saved?.events ?? []), ...(ticked?.events ?? [])],
        };
      },
      (engine) => offerWaitingCalls(engine, now),
    ),
};
