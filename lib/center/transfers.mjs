// Adapter between the Center's saved call records and lib/transfers.mjs.
// A turn builds a fresh engine from the saved records, runs one transfers
// function on a copy of the call, puts the changed records back in the engine
// and converts the module's commands into outbox commands.
import * as T from "../transfers.mjs";
import { returnToLine, enqueueTransferred } from "../lines.mjs";
import { withinBusinessHours } from "../routing.mjs";
import { transfersEnabled } from "../access.mjs";
import { offerWaitingCalls, runEnginePlan, toCommandSpec, withLines } from "./lines.mjs";
import { hasActiveHangupTombstone } from "./webhook-order.mjs";

const clone = (value) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const iso = (now) => new Date(now).toISOString();

export function staffRows(engine, snapshot = null) {
  return (snapshot ?? engine.snapshot()).agents.map((agent) => ({
    agentId: agent.id,
    name: agent.display_name ?? agent.name ?? agent.id,
    role: agent.role_label ?? agent.role ?? "",
  }));
}

export function presenceRows(engine, snapshot = null) {
  const out = {};
  for (const agent of (snapshot ?? engine.snapshot()).agents) {
    const entry = engine.getBrowserPresence?.(agent.id);
    if (!entry) continue;
    out[agent.id] = {
      state: agent.status,
      ready: entry.ready === true,
      mic_granted: entry.mic === "granted",
      seen_at: entry.last_seen_ms,
    };
  }
  return out;
}

export function lineRows(engine, now = Date.now(), snapshot = null) {
  return (snapshot ?? engine.snapshot()).queues.map((queue) => ({
    id: queue.id,
    name: queue.name ?? queue.id,
    open: withinBusinessHours(queue.business_hours ?? null, now),
  }));
}

function staffName(engine, agentId) {
  const agent = engine.getAgent?.(agentId) ?? engine.snapshot().agents.find((a) => a.id === agentId);
  return agent?.display_name ?? agent?.name ?? agentId;
}

function canReturnFromOwnerLost(call, agentId) {
  if (!call || !agentId) return false;
  if (call.agent_id === agentId) return true;
  if (call.owner_lost_at == null) return false;
  if (call.transfer?.from === agentId) return true;
  const candidates = Array.isArray(call.owner_lost_candidates)
    ? call.owner_lost_candidates
    : [];
  return candidates.some((entry) => (entry?.agentId ?? entry?.id) === agentId);
}

// One row per event: what transfers function runs, with what arguments.
const STEPS = {
  "transfer.start": (c, x, e, now) =>
    T.startTransfer(c, x.staff, {
      actorId: e.agentId,
      kind: e.kind,
      target: e.target,
      presence: x.presence,
      liveCalls: x.calls,
      now,
    }),
  "transfer.bringIn": (c, x, e, now) =>
    T.startBringIn(c, x.staff, {
      actorId: e.agentId,
      agentId: e.targetId,
      presence: x.presence,
      liveCalls: x.calls,
      now,
    }),
  "transfer.answer": (c, x, e, now) =>
    T.onOfferAnswer(c, {
      agentId: e.agentId,
      transferId: e.transferId,
      socketConnected: e.socketConnected === true,
      now,
    }),
  "transfer.targetConnected": (c, x, e, now) =>
    T.onTargetConnected(c, { agentId: e.agentId, transferId: e.transferId, now }),
  "transfer.decline": (c, x, e, now) =>
    T.onOfferDecline(c, { agentId: e.agentId, transferId: e.transferId, now }),
  "transfer.offerExpired": (c, x, e, now) =>
    T.onOfferExpired(c, { transferId: e.transferId ?? c.transfer?.id, now }),
  "transfer.cancel": (c, x, e, now) =>
    T.cancelTransfer(c, { actorId: e.agentId, transferId: e.transferId, now }),
  "transfer.bringEveryoneIn": (c, x, e, now) =>
    T.bringEveryoneIn(c, { actorId: e.agentId, transferId: e.transferId, now }),
  "transfer.sendNow": (c, x, e, now) =>
    T.sendNow(c, { actorId: e.agentId, transferId: e.transferId, now }),
  "transfer.goBack": (c, x, e, now) =>
    T.goBack(c, { actorId: e.agentId, transferId: e.transferId, now }),
  "transfer.take": (c, x, e, now) =>
    T.takeCaller(c, { actorId: e.agentId, transferId: e.transferId, now }),
  "transfer.leave": (c, x, e, now) =>
    T.leaveCall(c, { actorId: e.agentId, now }),
  "transfer.hangUp": (c, x, e, now) =>
    T.hangUp(c, { actorId: e.agentId, now }),
  "transfer.saveOutcome": (c, x, e, now) =>
    T.savePartOutcome(c, {
      actorId: e.agentId,
      partId: e.partId,
      outcome: e.outcome,
      notes: e.notes,
      now,
    }),
  "transfer.outsideEvent": (c, x, e, now) =>
    T.onOutsideEvent(c, {
      legId: e.legId ?? c.transfer?.outside_leg_id ?? null,
      event: e.event,
      now,
    }),
  "transfer.outsideTimer": (c, x, e, now) =>
    T.onOutsideTimer(c, { transferId: e.transferId ?? c.transfer?.id, now }),
  "transfer.lineAnswer": (c, x, e, now) =>
    T.onLineAnswer(c, {
      transferId: e.transferId ?? c.transfer?.id,
      accepted: e.accepted === true,
      reason: e.reason,
      now,
    }),
  "transfer.userLive": (c, x, e, now) =>
    T.onRelayUserLive(c, {
      userId: e.agentId,
      transferId: e.transferId ?? null,
      v: e.v,
      now,
    }),
  "transfer.confirmTimeout": (c, x, e, now) =>
    T.onRelayConfirmTimeout(c, {
      userId: e.agentId,
      transferId: e.transferId ?? null,
      v: e.v,
      now,
    }),
  "transfer.participantLost": (c, x, e, now) =>
    T.onParticipantLost(c, { agentId: e.agentId, now }),
  "transfer.participantBack": (c, x, e, now) =>
    T.onParticipantBack(c, { agentId: e.agentId, now }),
  "transfer.back": (c, x, e, now) =>
    canReturnFromOwnerLost(c, e.agentId)
      ? T.onParticipantBack(c, { agentId: e.agentId, now })
      : { ok: false, error: "not_owner" },
  "transfer.callerEnded": (c, x, e, now) => T.onCallerEnded(c, { now }),
  "transfer.tick": (c, x, e, now) =>
    T.tick(c, { now, legMissing: e.legMissing === true }),
  "transfer.reap": (c, x, e, now) =>
    T.reapOutside(c, { legId: e.legId, now, legMissing: e.legMissing === true }),
};

function setAgentStatus(engine, agentId, status) {
  const agent = engine.getAgent?.(agentId);
  if (!agent) return;
  if (agent.status === status) return;
  engine.replaceRecords({ agents: [{ ...agent, status }] });
}

function releaseStaff(engine, agentId) {
  if (typeof engine.releaseAgent === "function") {
    engine.releaseAgent(agentId, "Available");
    return;
  }
  const agent = engine.getAgent?.(agentId);
  if (!agent) return;
  if (agent.status !== "Busy" && !agent.pending_status) return;
  const next = agent.pending_status || "Available";
  engine.replaceRecords({
    agents: [{ ...agent, status: next, pending_status: null }],
  });
}

function legsOf(engine, callId) {
  return engine.snapshot().legs.filter((leg) => leg.work_item_id === callId);
}

function hangupLeg(ctx, leg) {
  if (!leg) return [];
  const before = leg.state;
  if (before !== "ended") {
    ctx.engine.replaceRecords({
      legs: [{ ...leg, state: "ended", updated_at: iso(ctx.now) }],
    });
  }
  if (!leg.call_control_id || before === "ended") return [];
  return [
    toCommandSpec({
      type: "hangup",
      sessionId: ctx.callId,
      callControlId: leg.call_control_id,
      role: leg.leg_role,
    }),
  ];
}

// One row per command of lib/transfers.mjs: change records on the engine copy,
// return outbox commands.
const DO = {
  body(ctx, cmd) {
    const body = { ...cmd.body };
    const call = ctx.engine.callById(ctx.callId);
    const pending = Array.isArray(call?.pending_byes) ? call.pending_byes.slice() : [];
    if (pending.length) {
      const { pending_byes: _gone, ...rest } = call;
      ctx.engine.replaceRecords({ calls: [rest] });
      body.bye = pending;
    }
    return [{ kind: "relay_control", callId: ctx.callId, body }];
  },
  offerAgent(ctx, cmd) {
    setAgentStatus(ctx.engine, cmd.agentId, "Busy");
    return [];
  },
  cancelOffer(ctx, cmd) {
    releaseStaff(ctx.engine, cmd.agentId);
    return [];
  },
  releaseAgent(ctx, cmd) {
    releaseStaff(ctx.engine, cmd.agentId);
    if (cmd.offerQueued) {
      return offerWaitingCalls(ctx.engine, ctx.now).map(toCommandSpec);
    }
    return [];
  },
  startWrapUp(ctx, cmd) {
    setAgentStatus(ctx.engine, cmd.agentId, "Busy");
    return [];
  },
  closeBrowser(ctx, cmd) {
    const call = ctx.engine.callById(ctx.callId);
    if (!call) return [];
    const list = Array.isArray(call.pending_byes) ? call.pending_byes.slice() : [];
    const entry = { user: cmd.agentId, reason: cmd.reason ?? "not_live" };
    if (!list.some((item) => item.user === entry.user && item.reason === entry.reason)) {
      list.push(entry);
    }
    ctx.engine.replaceRecords({ calls: [{ ...call, pending_byes: list }] });
    const parts = Array.isArray(call.parts) ? call.parts : [];
    const stillMine = parts.some(
      (p) => p.agent_id === cmd.agentId && (p.ended_at == null || p.outcome == null),
    );
    if (call.agent_id !== cmd.agentId && !stillMine) releaseStaff(ctx.engine, cmd.agentId);
    return [];
  },
  dialOutside(ctx, cmd) {
    const call = ctx.engine.callById(ctx.callId);
    const transfer = call?.transfer;
    const legId = transfer?.outside_leg_id;
    if (!legId) return [];
    const leg = {
      id: legId,
      work_item_id: call.id,
      leg_role: "outside",
      endpoint_type: "phone",
      endpoint_value: cmd.to,
      state: "dialing",
      call_control_id: null,
      created_at: iso(ctx.now),
      updated_at: iso(ctx.now),
    };
    ctx.engine.replaceRecords({ legs: [leg] });
    return [
      toCommandSpec({
        type: "dial",
        sessionId: call.id,
        role: "outside",
        to: cmd.to,
        stream: cmd.stream ?? "@outside",
        timeoutSecs: cmd.timeoutSecs ?? 30,
        timeLimitSecs: cmd.timeLimitSecs ?? T.OUTSIDE_LIMIT_SECS,
        dialId: legId,
        clientState: { sessionId: call.id, role: "outside", legId },
      }),
    ];
  },
  hangupOutside(ctx, cmd) {
    const leg = legsOf(ctx.engine, ctx.callId).find(
      (item) => item.id === cmd.legId && item.leg_role === "outside",
    );
    return hangupLeg(ctx, leg);
  },
  hangupAgentLegs(ctx) {
    return legsOf(ctx.engine, ctx.callId)
      .filter((leg) => leg.leg_role !== "customer")
      .flatMap((leg) => hangupLeg(ctx, leg));
  },
  hangupCallerLeg(ctx) {
    return legsOf(ctx.engine, ctx.callId).flatMap((leg) => hangupLeg(ctx, leg));
  },
  speak(ctx, cmd) {
    const call = ctx.engine.callById(ctx.callId);
    const leg = legsOf(ctx.engine, ctx.callId).find((item) => item.leg_role === "customer");
    if (
      !call ||
      !leg?.call_control_id ||
      !(call.connected_at != null || ["answered", "bridged"].includes(leg.state))
    ) {
      return [];
    }
    return [
      toCommandSpec({
        type: "speak",
        sessionId: call.id,
        callControlId: leg.call_control_id,
        payload: cmd.payload,
      }),
    ];
  },
  lineCheck(ctx, cmd) {
    const appendOffers = (specs) => {
      const hasControlForCall = specs.some(
        (spec) => spec?.kind === "relay_control" && spec.callId === ctx.callId,
      );
      const offered = offerWaitingCalls(ctx.engine, ctx.now).map(toCommandSpec);
      for (const spec of offered) {
        // An authoritative relay_control for this call in the same turn already
        // sets hold/waiting/bye; skip a redundant relay_warm (hold: false) that
        // would overwrite room.hold on the live relay.
        if (hasControlForCall && spec?.kind === "relay_warm" && spec.callId === ctx.callId) {
          continue;
        }
        specs.push(spec);
      }
      return specs;
    };
    if (cmd.return) {
      const routed = withLines(ctx.engine, returnToLine, {
        callId: ctx.callId,
        lineId: cmd.lineId,
        now: ctx.now,
      });
      ctx.events.push(...(routed.events ?? []));
      return [...(routed.commands ?? [])];
    }
    const before = ctx.engine.callById(ctx.callId);
    const transferId = before?.transfer?.id ?? null;
    const ownerId = before?.agent_id ?? before?.transfer?.from ?? null;
    const enqueued = withLines(ctx.engine, enqueueTransferred, {
      callId: ctx.callId,
      lineId: cmd.lineId,
      now: ctx.now,
    });
    ctx.events.push(...(enqueued.events ?? []));
    const specs = [...(enqueued.commands ?? [])];
    let call = ctx.engine.callById(ctx.callId);
    if (call && enqueued.ok && ownerId != null && call.agent_id == null) {
      call = { ...call, agent_id: ownerId };
    }
    const answer = T.onLineAnswer(call, {
      transferId: cmd.transferId ?? transferId,
      accepted: enqueued.ok === true,
      reason: enqueued.reason,
      now: ctx.now,
    });
    if (answer.ok) {
      ctx.engine.replaceRecords({ calls: [answer.call] });
      ctx.events.push(...(answer.events ?? []));
      ctx.notices.push(...(answer.notices ?? []));
      specs.push(...runTransferCommands(ctx, answer.commands ?? [], { ignoreUnknown: true }));
      if (enqueued.ok === true) appendOffers(specs);
    }
    return specs;
  },
};

// One executor for every transfers command, shared with access removal.
export function runTransferCommands(ctx, commands, { ignoreUnknown = false } = {}) {
  const out = [];
  for (const cmd of commands ?? []) {
    const run = DO[cmd?.t];
    if (typeof run !== "function") {
      if (ignoreUnknown) continue;
      throw new Error(`transfer command not handled: ${cmd?.t}`);
    }
    out.push(...(run(ctx, cmd) ?? []));
  }
  return out;
}

function stepFor(type, engine, event, now, callId) {
  let call = engine.callById(callId);
  if (!call) return null;
  call = clone(call);
  const hasOwnerPart =
    Array.isArray(call.parts) &&
    call.parts.some(
      (part) => part.agent_id === call.agent_id && part.role !== "joined_out_loud" && part.ended_at == null,
    );
  const opensPart = type === "transfer.start" || type === "transfer.bringIn";
  if (opensPart && !hasOwnerPart && call.state === "bridged" && call.agent_id) {
    call = T.openOwnerPart(call, {
      agentId: call.agent_id,
      name: staffName(engine, call.agent_id),
      now: call.connected_at ?? now,
    });
  }
  const x = { staff: staffRows(engine), presence: presenceRows(engine), calls: engine.snapshot().calls };
  const step = STEPS[type];
  if (typeof step !== "function") {
    throw Object.assign(new Error(`unknown transfer event: ${type}`), {
      code: "CENTER_UNKNOWN_EVENT",
      status: 400,
    });
  }
  return { call, result: step(call, x, event, now) };
}

// Runs one transfers event over the engine's current records and returns the
// outbox commands. Refusals leave the engine untouched.
export function withTransfer(engine, type, event, now) {
  const callId = event?.callId ?? null;
  const existing = callId ? engine.callById(callId) : null;
  if (!existing) {
    return { ok: true, ignored: true, commands: [], events: [], notices: [] };
  }
  const prepared = stepFor(type, engine, event, now, existing.id);
  if (!prepared) {
    return { ok: true, ignored: true, commands: [], events: [], notices: [] };
  }
  const result = prepared.result;
  if (!result || result.ok === false) {
    return {
      ok: false,
      error: result?.error ?? "stale",
      commands: [],
      events: [],
      notices: [],
    };
  }
  engine.replaceRecords({ calls: [result.call] });
  const ctx = {
    engine,
    callId: result.call.id,
    now,
    events: [...(result.events ?? [])],
    notices: [...(result.notices ?? [])],
  };
  const commands = [];
  const fresh = result.commands ?? [];
  const ordered = [
    ...fresh.filter((cmd) => cmd.t === "closeBrowser"),
    ...fresh.filter((cmd) => cmd.t !== "closeBrowser"),
  ];
  commands.push(...runTransferCommands(ctx, ordered));
  for (const notice of ctx.notices) {
    if (notice?.code !== "join_timeout" || !notice.to) continue;
    const agent =
      ctx.engine.getAgent?.(notice.to) ??
      ctx.engine.snapshot().agents.find((item) => item.id === notice.to);
    if (!agent) continue;
    ctx.engine.replaceRecords({
      agents: [{ ...agent, status_notice: { message: notice.text, at: iso(ctx.now) } }],
    });
  }
  const finalCall = engine.callById(result.call.id) ?? result.call;
  return {
    ok: true,
    ignored: false,
    callId: finalCall.id,
    call: finalCall,
    commands,
    events: ctx.events,
    notices: ctx.notices,
  };
}

// True when this call's relay events belong to the transfers rules.
export function ownsRelayEvent(call, event) {
  if (!call) return false;
  const name = event?.event ?? event?.type ?? null;
  if (!["user_live", "confirm_timeout", "staff_lost", "staff_connected", "outside_sound"].includes(name)) {
    return false;
  }
  if (call.transfer || call.joining || call.owner_lost_at) return true;
  if (Array.isArray(call.gate_staff) && call.gate_staff.length) return true;
  const people = new Set(
    (Array.isArray(call.parts) ? call.parts : [])
      .filter((part) => part?.role !== "joined_out_loud")
      .map((part) => part.agent_id),
  );
  return people.size > 1;
}

// Maps a relay event the transfers rules own to the transfers event type.
export function relayTransferEvent(event, call) {
  const name = event?.event ?? event?.type;
  if (name === "user_live" || name === "confirm_timeout") {
    return {
      type: name === "user_live" ? "transfer.userLive" : "transfer.confirmTimeout",
      agentId: event.user ?? null,
      transferId: event.transferId ?? null,
      v: event.v,
      callId: event.callId ?? event.room ?? null,
    };
  }
  if (name === "staff_lost") {
    return {
      type: "transfer.participantLost",
      agentId: event.user ?? null,
      callId: event.callId ?? event.room ?? null,
    };
  }
  if (name === "staff_connected") {
    const agentId = event.user ?? null;
    const tr = call?.transfer;
    const target =
      tr?.target?.kind === "agent" &&
      tr.target.id === agentId &&
      ["offering", "accepting", "consulting"].includes(tr.state);
    return {
      type: target ? "transfer.targetConnected" : "transfer.participantBack",
      agentId,
      callId: event.callId ?? event.room ?? null,
    };
  }
  if (name === "outside_sound") {
    return {
      type: "transfer.outsideEvent",
      event: "first_sound",
      legId: call?.transfer?.outside_leg_id ?? null,
      callId: event.callId ?? event.room ?? null,
    };
  }
  return null;
}

// Runs one relay event through the transfers rules when this call owns it.
export function relayTransferTurn(engine, event, now) {
  const callId = event?.callId ?? event?.room ?? null;
  const call = callId ? engine.callById(callId) : null;
  if (!ownsRelayEvent(call, event)) return null;
  const mapped = relayTransferEvent(event, call);
  if (!mapped) return null;
  const turn = withTransfer(engine, mapped.type, mapped, now);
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

// True when a transfer is still active or somebody still has the caller open.
export function isTransferCall(call) {
  if (!call) return false;
  return Boolean(call.transfer || call.joining || call.owner_lost_at != null ||
    (Array.isArray(call.parts) && call.parts.some((part) => part.ended_at == null)));
}

// Caller hung up on a transfer-aware call.
export function transferCallerEndedTurn(engine, callId, now) {
  const call = engine.callById(callId);
  if (!isTransferCall(call)) return null;
  const turn = withTransfer(engine, "transfer.callerEnded", { callId, now }, now);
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

// Ticks every call with a transfer or a lost owner.
export function tickTransfers(engine, now) {
  const ids = engine
    .snapshot()
    .calls.filter(
      (call) => call.state !== "ended" && (call.transfer || call.joining || call.owner_lost_at != null),
    )
    .map((call) => call.id);
  const commands = [];
  const events = [];
  const notices = [];
  for (const callId of ids) {
    const turn = withTransfer(engine, "transfer.tick", { callId, now }, now);
    if (!turn.ok) continue;
    commands.push(...(turn.commands ?? []));
    events.push(...(turn.events ?? []));
    notices.push(...(turn.notices ?? []));
  }
  return { commands, events, notices };
}

// Stored transfer deadlines for the Center ticker, from the state machine's one list.
export function transferDeadlines(call) {
  return T.deadlinesFor(call).map(({ kind, at }) => ({ kind, at, callId: call.id }));
}

function planFor(type) {
  const start =
    type === "transfer.start" ||
    type === "transfer.bringIn" ||
    type === "transfer.bringEveryoneIn";
  return (state, event, now) => {
    if (start && !transfersEnabled()) {
      return {
        changes: {},
        keys: [],
        commands: [],
        result: { ok: false, error: "transfers_off" },
      };
    }
    return runEnginePlan(state, now, type, event, (engine) => {
      const turn = withTransfer(engine, type, event, now);
      if (!turn.ok) return { ok: false, error: turn.error };
      if (turn.ignored) return { ok: true, ignored: true };
      return {
        ok: true,
        callId: turn.callId,
        commands: turn.commands,
        events: turn.events,
        notices: turn.notices,
      };
    });
  };
}

// Attaching a control id to a leg that was already hung up (its answer came
// back after the hang-up) orders the hang-up that could not be sent yet.
// A control id already tombstoned by an earlier unknown call.hangup is dead:
// attach nothing for it and release/end the call instead of waiting on it.
function attachControlPlan(state, event, now) {
  const tombstoned =
    ["customer", "agent"].includes(event.role) &&
    hasActiveHangupTombstone(state, event.callControlId, now);
  return runEnginePlan(state, now, "call.attachControlId", event, (engine) => {
    if (tombstoned) {
      const call = event.sessionId ? engine.callById(event.sessionId) : null;
      if (!call || call.state === "ended" || call.state === "transferred") {
        return { ok: true, ignored: true, tombstoned: true, callId: event.sessionId ?? null };
      }
      const connected = Boolean(call.connected_at) || ["bridged", "held"].includes(call.state);
      if (
        event.role === "agent" &&
        !connected &&
        call.direction === "inbound" &&
        ["initiating", "agent_ringing", "agent_answered", "customer_dialing"].includes(call.state)
      ) {
        const result = engine.rejectQueued(call.agent_id, call.id);
        return {
          ...result,
          ok: true,
          tombstoned: true,
          commands: [...(result.commands ?? []), ...offerWaitingCalls(engine, now)],
        };
      }
      const result = engine.hangup(call.id, { reason: "reconciled_call_ended_at_telnyx" });
      return { ...result, ok: true, tombstoned: true, callId: call.id };
    }
    const leg = engine.attachControlId(event.sessionId, event.role, event.callControlId);
    if (!leg || leg.state !== "ended" || !leg.call_control_id || leg.hangup_ordered) {
      return { ok: true, callId: event.sessionId ?? null };
    }
    engine.replaceRecords({ legs: [{ ...leg, hangup_ordered: true }] });
    return {
      ok: true,
      callId: event.sessionId ?? null,
      commands: [
        toCommandSpec({
          type: "hangup",
          sessionId: event.sessionId,
          callControlId: leg.call_control_id,
          role: leg.leg_role,
        }),
      ],
    };
  });
}

// Falls back to enqueueing an unowned caller into a line without a transfer.
function enqueueLinePlan(state, event, now) {
  return runEnginePlan(state, now, "transfer.enqueueLine", event, (engine) => {
    const call = engine.callById(event.callId);
    if (!call || call.state === "ended" || call.state === "transferred") {
      return { ok: true, ignored: true };
    }
    const turn = withLines(engine, enqueueTransferred, {
      callId: event.callId,
      lineId: event.lineId,
      now,
    });
    if (turn.ok === false) return { ok: false, error: turn.reason ?? "not_ready" };
    return {
      ok: true,
      callId: event.callId,
      commands: offerWaitingCalls(engine, now),
      events: turn.events ?? [],
    };
  });
}

export function transferPlans() {
  const plans = {};
  for (const type of Object.keys(STEPS)) plans[type] = planFor(type);
  plans["call.attachControlId"] = attachControlPlan;
  plans["transfer.enqueueLine"] = enqueueLinePlan;
  return plans;
}

export const TRANSFER_EVENT_TYPES = Object.freeze(Object.keys(STEPS));
