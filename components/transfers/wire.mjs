// The one wire from a saved Center snapshot to the transfer screens. It turns
// the viewer's calls into the plain input buildRecord expects and turns a
// screen press into the route action that saves it. Relay-only facts never
// appear here.
import { transferInvolved, wrapUpFor } from "../../lib/transfers.mjs";

export function needsTransferScreen(call) {
  if (!call || typeof call !== "object") return false;
  if (call.transfer || call.joining || call.owner_lost_at != null) return true;
  if (Array.isArray(call.gate_staff) && call.gate_staff.length) return true;
  const parts = Array.isArray(call.parts) ? call.parts : [];
  if (parts.some((part) => part.ended_at != null && part.outcome == null)) return true;
  const people = new Set(parts.map((part) => part.agent_id).filter(Boolean));
  return people.size > 1;
}

const hasOpenPart = (call, agentId) =>
  (Array.isArray(call.parts) ? call.parts : []).some(
    (part) => part.agent_id === agentId && part.ended_at == null,
  );

const hasOpenTransferPart = (call, agentId) =>
  (Array.isArray(call.parts) ? call.parts : []).some(
    (part) =>
      part.agent_id === agentId &&
      part.ended_at == null &&
      part.role !== "joined_out_loud",
  );

function awaitingTransfer(call, agentId) {
  const tr = call.transfer;
  if (tr) {
    if (tr.from === agentId) {
      return (
        ["offering", "accepting", "dialing", "consulting", "owner_lost"].includes(tr.state) ||
        (tr.state === "outside_live" && tr.handed_off_at == null)
      );
    }
    if (tr.target?.kind === "agent" && tr.target.id === agentId) {
      return ["offering", "accepting", "consulting", "owner_lost"].includes(tr.state);
    }
  }
  if (call.joining && call.joining.agentId === agentId) return true;
  if (call.owner_lost_at != null && transferInvolved(call, agentId)) return true;
  return false;
}

export function transferWork(call, viewerId) {
  if (!call || !viewerId) return false;
  if (!needsTransferScreen(call)) return false;
  if (!transferInvolved(call, viewerId)) return false;
  return (
    hasOpenPart(call, viewerId) ||
    Boolean(wrapUpFor(call, viewerId)) ||
    awaitingTransfer(call, viewerId)
  );
}

const whenMs = (call) => {
  const raw = call?.connected_at ?? call?.created_at ?? call?.queue_entered_at ?? 0;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) ? ms : 0;
};

// The one transfer call this person works on right now. Live calls come
// before ended calls; then newest first, then id, so the choice never depends
// on snapshot order.
export function pickTransferCall(snapshot, viewerId) {
  const rows = (snapshot?.calls ?? []).filter(
    (call) => needsTransferScreen(call) && transferWork(call, viewerId),
  );
  rows.sort((a, b) => {
    const liveA = a.state === "ended" ? 1 : 0;
    const liveB = b.state === "ended" ? 1 : 0;
    return (
      liveA - liveB ||
      whenMs(b) - whenMs(a) ||
      String(a.id).localeCompare(String(b.id))
    );
  });
  return rows[0] ?? null;
}

// The call id this person's browser phone must join because of a transfer.
// Only after they answered (or while they are being brought in); never just
// because an offer is ringing.
export function transferPhoneCall(call, viewerId) {
  if (!call || !viewerId) return "";
  const tr = call.transfer;
  if (
    tr?.target?.kind === "agent" &&
    tr.target.id === viewerId &&
    ["accepting", "consulting"].includes(tr.state)
  ) {
    return call.id ?? "";
  }
  if (
    call.joining &&
    call.joining.agentId === viewerId &&
    call.agent_id !== viewerId
  )
    return call.id ?? "";
  if (call.state !== "ended" && call.owner_lost_at != null) {
    const takeTarget =
      tr?.state === "owner_lost" &&
      tr.target?.kind === "agent" &&
      tr.target.id === viewerId;
    const candidates = Array.isArray(call.owner_lost_candidates)
      ? call.owner_lost_candidates
      : [];
    const ownerLost =
      !takeTarget &&
      (tr?.from === viewerId ||
        candidates.some((entry) => (entry?.agentId ?? entry?.id) === viewerId));
    if (ownerLost) return call.id ?? "";
  }
  if (call.state !== "ended" && hasOpenTransferPart(call, viewerId))
    return call.id ?? "";
  return "";
}

// Everything buildRecord needs, straight from the viewer's saved snapshot.
export function transferRecordInput({
  snapshot,
  viewerId,
  now,
  panel = null,
  call = null,
  gateV,
} = {}) {
  const target = call ?? pickTransferCall(snapshot, viewerId);
  if (!target) return null;
  return {
    call: target,
    staff: snapshot?.staff ?? [],
    lines: snapshot?.lines ?? [],
    presence: snapshot?.presence ?? {},
    viewerId,
    now: now ?? Date.now(),
    panel,
    ...(gateV !== undefined ? { gateV } : {}),
  };
}

// Screen presses that become saved route actions. Relay-only events
// (targetConnected, userLive, confirmTimeout, participantLost/Back,
// outsideEvent/Timer, lineAnswer, offerExpired, tick, reap, callerEnded) and
// the preview-only confirmLive action are deliberately absent.
export function transferRouteAction(action, call = null) {
  const type = action?.type;
  const transferId = call?.transfer?.id ?? call?.joining?.transferId ?? null;
  const withTransferId = (name) => ({ action: name, ...(transferId ? { transferId } : {}) });
  switch (type) {
    case "start_transfer": {
      const target = action.target ?? {};
      if ((target.kind === "agent" || target.kind === "line") && target.id) {
        return {
          action: "start",
          kind: action.kind,
          target: { kind: target.kind, id: target.id },
        };
      }
      if (target.kind === "outside") {
        const number = target.number ?? target.id;
        if (!number) return null;
        return { action: "start", kind: action.kind, target: { kind: "outside", number } };
      }
      return null;
    }
    case "bring_in": {
      const targetId =
        action.agentId ?? (typeof action.target === "string" ? action.target : action.target?.id);
      return targetId ? { action: "bringIn", targetId } : null;
    }
    case "answer":
      return withTransferId("answer");
    case "decline":
      return withTransferId("decline");
    case "cancel":
      return withTransferId("cancel");
    case "bring_everyone_in":
      return withTransferId("bringEveryoneIn");
    case "send":
      return withTransferId("sendNow");
    case "go_back":
      return withTransferId("goBack");
    case "back":
      return withTransferId("back");
    case "take":
      return withTransferId("take");
    case "leave":
      return { action: "leave" };
    case "hang_up":
      return { action: "hangUp" };
    case "dtmf": {
      const digits = typeof action.digits === "string" ? action.digits : "";
      return digits ? { action: "dtmf", digits } : null;
    }
    case "save_outcome":
      if (!action.partId || !action.outcome) return null;
      return {
        action: "saveOutcome",
        partId: action.partId,
        outcome: action.outcome,
        ...(typeof action.notes === "string" ? { notes: action.notes } : {}),
      };
    default:
      return null;
  }
}
