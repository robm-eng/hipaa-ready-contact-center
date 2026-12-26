// Live copy rules kept only while a feature switch can be off; delete this file and its wiring in one stroke when it can go.
import { engagedIds } from "./supervision.mjs";

export function createLiveLineRules(deps) {
  const {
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
  } = deps;

  function callSkipIds(call, nowMs = Date.now()) {
    const skip = new Set(call?.declined_agent_ids ?? []);
    const untilMs = Date.parse(call?.avoid_until ?? "");
    if (!Number.isFinite(untilMs) || untilMs > nowMs) {
      for (const id of call?.avoid_agent_ids ?? []) {
        if (id) skip.add(id);
      }
    }
    return [...skip];
  }

  function pickAgent(skill, preferredId, excludeIds = [], excludeEndpoints = [], nowMs = Date.now()) {
    const exclude = new Set(excludeIds.filter(Boolean));
    const blockedEndpoints = new Set(
      excludeEndpoints.map((value) => String(value ?? "").trim()).filter(Boolean),
    );
    const softphone = Boolean(state.settings.softphone);
    const engaged = new Set(engagedIds(state.calls ?? []));
    function eligible(agent) {
      if (!agent || agent.active === false || agent.signed_in === false) return false;
      if (engaged.has(agent.id)) return false;
      if (softphone) {
        return Boolean(
          agent.status === "Available" &&
            skillMatch(agent, skill) &&
            !exclude.has(agent.id) &&
            !agentHasPendingWrap(agent.id) &&
            !agentHasActiveCall(agent.id) &&
            browserPresenceEligible(agent.id, nowMs),
        );
      }
      const endpoint = String(agent.endpoint_value ?? "").trim();
      return Boolean(
        agent.status === "Available" &&
          skillMatch(agent, skill) &&
          endpoint &&
          !exclude.has(agent.id) &&
          !blockedEndpoints.has(endpoint) &&
          !endpointBusy(agent),
      );
    }
    if (preferredId && !exclude.has(preferredId)) {
      const preferred = agentById(preferredId);
      if (eligible(preferred)) return preferred;
    }
    // D23: proficiency first, then longest-idle (unassigned agents first).
    return (
      state.agents
        .filter(eligible)
        .sort(
          (a, b) =>
            proficiency(b, skill) - proficiency(a, skill) ||
            String(a.last_assigned_at ?? "").localeCompare(String(b.last_assigned_at ?? "")),
        )[0] ?? null
    );
  }

  function tickQueues(now = Date.now()) {
    const moved = [];
    const commands = [];
    for (const call of state.calls) {
      if (call.state !== "queued" || !call.queue_id) continue;
      const queue = state.queues.find((item) => item.id === call.queue_id);
      if (!queue || !queue.max_wait_seconds || !queue.overflow_queue_id) continue;
      const info = queueWaitState(call.id, now);
      if (info.wait_seconds < queue.max_wait_seconds) continue;
      const overflow = state.queues.find((item) => item.id === queue.overflow_queue_id);
      if (!overflow || overflow.id === call.queue_id) continue;
      call.queue_id = overflow.id;
      call.skill = overflow.skill;
      call.priority = overflow.priority ?? call.priority ?? 0;
      call.queue_entered_at = nowIso();
      call.offered_agent_id = null;
      call.transfer_note = `Overflowed from ${queue.name} after ${info.wait_seconds}s`;
      touch(call);
      const gate = recordingNoticeGate(call);
      const offered = pickAgent(
        overflow.skill,
        null,
        callSkipIds(call, now),
        failedAgentEndpoints(call.id),
        now,
      );
      call.offered_agent_id = gate.pending ? null : offered?.id ?? null;
      const message =
        queue.overflow_message ||
        overflow.hold_message ||
        `Please hold while we connect you with ${overflow.name}.`;
      const customer = legRole(call.id, "customer");
      if (customer?.call_control_id) {
        const speak = callerSpeakCommand(call, customer, message);
        const paused = pauseWaitingStreamForSpeech(call.id);
        if (paused?.commands?.length) commands.push(...paused.commands);
        commands.push(speak);
      }
      if (gate.speak) commands.push(gate.speak);
      if (!gate.pending && (state.settings.autoRing || browserCall(call)) && offered) {
        commands.push(...beginAgentDial(call, offered).commands);
      }
      moved.push({ call_id: call.id, from: queue.id, to: overflow.id });
    }
    if (moved.length > 0) refreshQueuePositions();
    return { moved, commands };
  }

  function offerQueuedCalls(now = Date.now()) {
    const commands = [];
    // D23: higher-priority queue calls are offered first; oldest wins ties.
    const queued = state.calls
      .filter((item) => item.state === "queued")
      .sort(
        (a, b) =>
          (b.priority ?? 0) - (a.priority ?? 0) ||
          String(a.created_at).localeCompare(String(b.created_at)),
      );
    for (const call of queued) {
      if (call.agent_id) continue;
      const gate = recordingNoticeGate(call);
      if (gate.speak) commands.push(gate.speak);
      if (gate.pending) continue;
      const exclude = callSkipIds(call, now);
      const offered = pickAgent(call.skill, null, exclude, failedAgentEndpoints(call.id), now);
      call.offered_agent_id = offered?.id ?? null;
      if ((state.settings.autoRing || browserCall(call)) && offered) {
        commands.push(...beginAgentDial(call, offered).commands);
      }
    }
    refreshQueuePositions();
    return commands;
  }

  function routeIvrLive(callId, digits, options = {}) {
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
    // A late valid key on an older message must stop the newer gather still
    // playing (or about to play) before we speak the hold message.
    const eventAttempt = Number.isInteger(options.attempt) ? options.attempt : null;
    const stopOldGather = decision.validKey && (call.ivr_attempt ?? 0) > (eventAttempt ?? 0);
    const gatherStopCommands = () =>
      stopOldGather && customer?.call_control_id
        ? [{ type: "gather_stop", sessionId: call.id,
            callControlId: customer.call_control_id, role: "customer" }]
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

    if (ending?.kind === "callback") {
      call.ivr_choice = raw;
      clearCallMenu(call);
      const callbackQueueId =
        ending.lineId || (route?.default_queue ?? state.queues[0]?.id ?? "q_intake");
      const created = createCallbackInternal({
        phone: call.caller_number,
        name: call.caller_label,
        reason: "Callback requested from phone menu",
        queueId: callbackQueueId,
        source: "ivr",
        callId: call.id,
      });
      call.callback_id = created.callback.id;
      call.disposition = "Callback requested";
      call.ivr_stage = "callback";
      const commands = [...gatherStopCommands()];
      if (customer?.call_control_id) {
        commands.push(callerSpeakCommand(call, customer, CALLBACK_CONFIRMATION));
        commands.push({
          type: "hangup",
          sessionId: call.id,
          callControlId: customer.call_control_id,
          role: "customer",
        });
      }
      for (const leg of legsFor(call.id)) {
        leg.state = "ended";
        leg.updated_at = nowIso();
      }
      setCallState(call, "ended");
      call.ended_at = nowIso();
      call.held = false;
      return {
        call: clone(call),
        callback: clone(created.callback),
        commands,
        routed_by: raw,
      };
    }

    clearCallMenu(call);
    const timeoutQueueId = route?.default_queue ?? state.queues[0]?.id ?? "q_intake";
    const queueId =
      ending?.kind === "line" ? ending.lineId || timeoutQueueId : timeoutQueueId;
    const queue = state.queues.find((item) => item.id === queueId) ?? state.queues[0];
    call.queue_id = queue.id;
    call.skill = queue.skill;
    call.priority = queue.priority ?? 0;
    call.queue_entered_at = nowIso();
    call.ivr_choice = raw || "timeout";
    call.ivr_stage = "routed";
    if (!call.contact_id) call.reason = queue.description;
    setCallState(call, "queued");
    refreshQueuePositions();
    const gate = recordingNoticeGate(call);
    const offered = pickAgent(queue.skill, null, [], failedAgentEndpoints(call.id));
    call.offered_agent_id = gate.pending ? null : offered?.id ?? null;
    const commands = [...gatherStopCommands()];
    if (customer?.call_control_id) {
      const speak = callerSpeakCommand(call, customer, queue.hold_message || ROUTE_HOLD_MESSAGE);
      const paused = pauseWaitingStreamForSpeech(call.id);
      if (paused?.commands?.length) commands.push(...paused.commands);
      commands.push(speak);
    }
    if (gate.speak) commands.push(gate.speak);
    if (!gate.pending && (state.settings.autoRing || browserCall(call)) && offered) {
      commands.push(...beginAgentDial(call, offered).commands);
    }
    return {
      call: clone(call),
      queue: clone(queue),
      commands,
      routed_by: raw || "timeout",
    };
  }

  return { pickAgent, tickQueues, offerQueuedCalls, routeIvrLive };
}
