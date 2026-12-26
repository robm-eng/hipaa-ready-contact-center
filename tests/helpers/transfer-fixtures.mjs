// Test-only transfer fixtures. They run the pure transfer module directly so
// record and screen tests see the same call snapshots the product builds.
import {
  bringEveryoneIn,
  cancelTransfer,
  goBack,
  hangUp,
  leaveCall,
  onCallerEnded,
  onLineAnswer,
  onOfferAnswer,
  onOfferDecline,
  onOfferExpired,
  onOutsideEvent,
  onOutsideTimer,
  onParticipantBack,
  onParticipantLost,
  onRelayConfirmTimeout,
  onRelayUserLive,
  onTargetConnected,
  openOwnerPart,
  reapOutside,
  savePartOutcome,
  sendNow,
  startBringIn,
  startTransfer,
  takeCaller,
  tick,
} from "../../lib/transfers.mjs";
import { normalizePhoneInput } from "../../lib/phone.mjs";

const iso = (ms) => new Date(ms).toISOString();
const normalizeOutsideNumber = (value) => {
  const normalized = normalizePhoneInput(value);
  return /^\+[1-9]\d{7,14}$/.test(normalized) ? normalized : "";
};

export function runAction(call, staff, ctx, action) {
  const list = Array.isArray(staff) ? staff : [];
  const viewerId = ctx?.viewerId ?? null;
  const now = action?.now ?? ctx?.now;
  const actorId = action?.actorId ?? viewerId;
  const presence = ctx?.presence ?? {};
  const lines = Array.isArray(ctx?.lines) ? ctx.lines : [];
  const transferId = action?.transferId ?? call?.transfer?.id ?? null;
  const type = action?.type;
  switch (type) {
    case "start_transfer": {
      const target = action.target ?? {};
      let resolved;
      if (target.kind === "agent") {
        const row = list.find((s) => s.agentId === target.id);
        resolved = { kind: "agent", id: target.id, label: row?.name ?? target.label ?? target.id };
      } else if (target.kind === "line") {
        const line = lines.find((l) => l.id === target.id);
        resolved = { kind: "line", id: target.id, label: line?.name ?? target.label ?? target.id };
      } else if (target.kind === "outside") {
        const number = normalizeOutsideNumber(target.number ?? target.id);
        if (!number) return { ok: false, error: "invalid_number" };
        resolved = { kind: "outside", id: number, label: "outside" };
      } else {
        return { ok: false, error: "not_ready" };
      }
      return startTransfer(call, list, {
        actorId, kind: action.kind, target: resolved, now, presence,
      });
    }
    case "bring_in": {
      const agentId = action.agentId ?? (typeof action.target === "string" ? action.target : action.target?.id);
      return startBringIn(call, list, { actorId, agentId, now, presence });
    }
    case "answer":
      return onOfferAnswer(call, {
        agentId: action.agentId ?? viewerId, transferId, now,
        socketConnected: action.socketConnected !== false,
      });
    case "target_connected":
      return onTargetConnected(call, { agentId: action.agentId ?? viewerId, transferId, now });
    case "decline":
      return onOfferDecline(call, { agentId: action.agentId ?? viewerId, transferId, now });
    case "cancel":
      return cancelTransfer(call, { actorId, transferId, now });
    case "bring_everyone_in":
      return bringEveryoneIn(call, { actorId, transferId, now });
    case "send":
      return sendNow(call, { actorId, transferId, now });
    case "go_back":
      return goBack(call, { actorId, transferId, now });
    case "confirm_live":
      return onRelayUserLive(call, {
        userId: action.userId ?? viewerId,
        transferId: action.transferId ?? call?.transfer?.id ?? call?.joining?.transferId ?? null,
        v: action.v ?? ctx?.gateV ?? 1,
        now,
      });
    case "take":
      return takeCaller(call, { actorId, transferId, now });
    case "leave":
      return leaveCall(call, { actorId, now });
    case "hang_up":
      return hangUp(call, { actorId, now });
    case "back":
    case "staff_back":
      return onParticipantBack(call, { agentId: action.agentId ?? viewerId, now });
    case "save_outcome":
      return savePartOutcome(call, {
        actorId, partId: action.partId, outcome: action.outcome, now,
      });
    case "outside":
      return onOutsideEvent(call, {
        legId: action.legId ?? call?.transfer?.outside_leg_id ?? null,
        event: action.event, now,
      });
    case "outside_timer":
      return onOutsideTimer(call, { transferId, now });
    case "line":
      return onLineAnswer(call, {
        transferId, accepted: action.accepted, reason: action.reason, now,
      });
    case "confirm_timeout":
      return onRelayConfirmTimeout(call, {
        userId: action.userId ?? viewerId, transferId, v: action.v ?? ctx?.gateV ?? 1, now,
      });
    case "staff_lost":
      return onParticipantLost(call, { agentId: action.agentId ?? viewerId, now });
    case "caller_hung_up":
      return onCallerEnded(call, { now });
    case "tick":
      return tick(call, { now, legMissing: Boolean(action.legMissing) });
    case "offer_expired":
      return onOfferExpired(call, { transferId, now });
    case "reap":
      return reapOutside(call, { now, legMissing: Boolean(action.legMissing) });
    default:
      return { ok: false, error: "unknown_action" };
  }
}

export const STAFF = [
  { agentId: "agt_maya", name: "Maya Chen", role: "Intake Coordinator" },
  { agentId: "agt_luis", name: "Luis Ortega", role: "Referral Coordinator" },
  { agentId: "agt_priya", name: "Priya Shah", role: "Triage Nurse" },
  { agentId: "agt_owen", name: "Owen Blake", role: "Intake Coordinator" },
];

export const LINES = [
  { id: "line_nurse", name: "Tier 2 Triage", open: true },
  { id: "line_intake", name: "General Support", open: true },
];

export function presenceAt(now) {
  const seen_at = iso(now);
  return {
    agt_maya: { state: "Available", ready: true, mic_granted: true, seen_at },
    agt_luis: { state: "Available", ready: true, mic_granted: true, seen_at },
    agt_priya: { state: "Available", ready: true, mic_granted: true, seen_at },
    agt_owen: { state: "Away", ready: true, mic_granted: true, seen_at },
  };
}

function baseCall(now, { connectedAt = now - 133_000, waitingSince = now - 41_000 } = {}) {
  const call = {
    id: "call_jordan",
    state: "bridged",
    direction: "inbound",
    agent_id: "agt_maya",
    queue_id: "line_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    reason: "New home-health intake after hospital discharge",
    notes: "Prefers morning visits. Referral packet from Riverside Medical Center.",
    notes_saved_at: iso(now - 60_000),
    previous_calls: 4,
    queue_entered_at: iso(waitingSince),
    connected_at: iso(connectedAt),
    created_at: iso(connectedAt),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [],
  };
  return openOwnerPart(call, { agentId: "agt_maya", name: "Maya Chen", now: connectedAt });
}

function apply(call, viewerId, action, now) {
  const r = runAction(
    call,
    STAFF,
    { viewerId, now, presence: presenceAt(now), lines: LINES },
    { ...action, now },
  );
  if (!r.ok) throw new Error(`scene step failed: ${action.type} ${r.error}`);
  return r.call;
}

const OUTSIDE = "+1 (415) 555-0142";

function consultAt(now, at) {
  let call = baseCall(now);
  call = apply(call, "agt_maya", { type: "start_transfer", kind: "talk_first", target: { kind: "agent", id: "agt_luis" } }, at);
  return apply(call, "agt_luis", { type: "answer" }, at + 1000);
}

function outsideStarted(now, at) {
  return apply(baseCall(now), "agt_maya", {
    type: "start_transfer", kind: "talk_first", target: { kind: "outside", number: OUTSIDE },
  }, at);
}

function outsideAnswered(now, at) {
  const call = outsideStarted(now, at);
  return apply(call, "agt_maya", { type: "outside", event: "answered", legId: call.transfer.outside_leg_id }, at + 3000);
}

function outsideConsult(now, at) {
  const call = outsideAnswered(now, at);
  return apply(call, "agt_maya", { type: "outside", event: "first_sound", legId: call.transfer.outside_leg_id }, at + 6000);
}

function handover(now, at) {
  let call = consultAt(now, at - 2000);
  const sendAt = at - 1000;
  call = apply(call, "agt_maya", { type: "send" }, sendAt);
  const trId = call.transfer.id;
  return apply(call, "agt_luis", { type: "confirm_live", userId: "agt_luis", transferId: trId, v: 1 }, at);
}

function bringIn(now, startAt, answerAt, confirmAt) {
  let call = baseCall(now, { connectedAt: now - 220_000 });
  call = apply(call, "agt_maya", { type: "bring_in", agentId: "agt_luis" }, startAt);
  const trId = call.transfer.id;
  call = apply(call, "agt_luis", { type: "answer" }, answerAt);
  if (confirmAt != null) {
    call = apply(call, "agt_luis", { type: "confirm_live", userId: "agt_luis", transferId: trId, v: 1 }, confirmAt);
  }
  return call;
}

export const SCENES = [
  { id: "picker", viewer: "agt_maya", make: (now) => ({ call: baseCall(now), viewerId: "agt_maya", panel: "transfer" }) },
  { id: "offer", viewer: "agt_luis", make: (now) => {
    const call = apply(baseCall(now), "agt_maya", { type: "start_transfer", kind: "talk_first", target: { kind: "agent", id: "agt_luis" } }, now - 4000);
    return { call, viewerId: "agt_luis", panel: null };
  } },
  { id: "private-talk", viewer: "agt_maya", make: (now) => ({ call: consultAt(now, now - 12_000), viewerId: "agt_maya", panel: null }) },
  { id: "gate", viewer: "agt_luis", make: (now) => {
    let call = consultAt(now, now - 12_000);
    call = apply(call, "agt_maya", { type: "send" }, now - 500);
    return { call, viewerId: "agt_luis", panel: null };
  } },
  { id: "live", viewer: "agt_luis", make: (now) => ({ call: handover(now, now - 9000), viewerId: "agt_luis", panel: null }) },
  { id: "three-way", viewer: "agt_maya", make: (now) => ({
    call: bringIn(now, now - 190_000, now - 178_000, now - 175_000), viewerId: "agt_maya", panel: null,
  }) },
  { id: "joining", viewer: "agt_luis", make: (now) => ({
    call: bringIn(now, now - 8000, now - 5000, null), viewerId: "agt_luis", panel: null,
  }) },
  { id: "wrap-up", viewer: "agt_maya", make: (now) => ({ call: handover(now, now - 9000), viewerId: "agt_maya", panel: null }) },
  { id: "wrap-not-recorded", viewer: "agt_maya", make: (now) => {
    const call = apply(baseCall(now), "agt_maya", { type: "caller_hung_up" }, now - 3000);
    return { call, viewerId: "agt_maya", panel: null };
  } },
  { id: "done", viewer: "agt_maya", make: (now) => {
    let call = handover(now, now - 9000);
    const part = call.parts.find((p) => p.agent_id === "agt_maya" && p.ended_at != null);
    call = apply(call, "agt_maya", { type: "save_outcome", partId: part.id, outcome: "Passed to Luis Ortega" }, now - 4000);
    return { call, viewerId: "agt_maya", panel: null };
  } },
  { id: "outside", viewer: "agt_maya", make: (now) => ({
    call: baseCall(now), viewerId: "agt_maya", panel: "outside", initialOutside: OUTSIDE,
  }) },
  { id: "outside-dialing", viewer: "agt_maya", make: (now) => ({
    call: outsideStarted(now, now - 5000), viewerId: "agt_maya", panel: null,
  }) },
  { id: "outside-waiting", viewer: "agt_maya", make: (now) => ({
    call: outsideAnswered(now, now - 4000), viewerId: "agt_maya", panel: null,
  }) },
  { id: "outside-consult", viewer: "agt_maya", make: (now) => ({
    call: outsideConsult(now, now - 7000), viewerId: "agt_maya", panel: null,
  }) },
  { id: "line-dialing", viewer: "agt_maya", make: (now) => {
    const call = apply(baseCall(now), "agt_maya", {
      type: "start_transfer", kind: "send_straight", target: { kind: "line", id: "line_nurse" },
    }, now - 3000);
    return { call, viewerId: "agt_maya", panel: null };
  } },
  { id: "take-caller", viewer: "agt_luis", make: (now) => {
    let call = consultAt(now, now - 12_000);
    call = apply(call, "agt_maya", { type: "staff_lost", agentId: "agt_maya" }, now - 2000);
    return { call, viewerId: "agt_luis", panel: null };
  } },
  { id: "owner-lost", viewer: "agt_maya", make: (now) => {
    let call = consultAt(now, now - 12_000);
    call = apply(call, "agt_maya", { type: "staff_lost", agentId: "agt_maya" }, now - 2000);
    return { call, viewerId: "agt_maya", panel: null };
  } },
];

export function buildScene(sceneId, now) {
  const scene = SCENES.find((s) => s.id === sceneId) ?? SCENES[0];
  const built = scene.make(now);
  return {
    ...built,
    initialOutside: built.initialOutside ?? "",
    panel: built.panel ?? null,
  };
}
