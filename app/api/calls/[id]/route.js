import { pressRoute } from "../../../../lib/press-route.mjs";
import { redactText } from "../../../../lib/redact.mjs";
import { readVisibility } from "../../../../lib/access.mjs";
import {
  requireViewer,
  requireAction,
  json,
  errorResponse,
} from "../../../../lib/viewer.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const CALL_ACTIONS = {
  accept: (id) => ({ type: "call.acceptAgentLeg", callId: id }),
  hold: (id) => ({ type: "call.hold", callId: id }),
  unhold: (id) => ({ type: "call.unhold", callId: id }),
  mute: (id) => ({ type: "call.mute", callId: id, muted: true }),
  unmute: (id) => ({ type: "call.mute", callId: id, muted: false }),
  dtmf: (id, body) => ({ type: "call.sendDtmf", callId: id, digits: body.digits }),
  hangup: (id) => ({ type: "call.hangup", callId: id }),
  dispose: (id, body) => ({
    type: "call.dispose",
    callId: id,
    disposition: body.disposition,
    notes: body.notes,
  }),
};

// One route action per transfer event a person can press. Relay and Telnyx
// facts (target connected, live voice, timeouts, losses) never come from here.
const TRANSFER_ACTIONS = new Set([
  "start",
  "bringIn",
  "answer",
  "decline",
  "cancel",
  "bringEveryoneIn",
  "sendNow",
  "goBack",
  "back",
  "take",
  "leave",
  "hangUp",
  "saveOutcome",
]);

function safeActionName(raw) {
  if (typeof raw !== "string" || !raw.trim()) return "control";
  return redactText(raw.trim()).replace(/[^a-z0-9_]/gi, "_").slice(0, 40) || "control";
}

function transferEvent(action, id, body) {
  switch (action) {
    case "start":
      return { type: "transfer.start", callId: id, kind: body.kind, target: body.target };
    case "bringIn": {
      const targetId =
        typeof body.targetId === "string" && body.targetId.trim()
          ? body.targetId.trim()
          : typeof body.agentId === "string" && body.agentId.trim()
            ? body.agentId.trim()
            : null;
      return { type: "transfer.bringIn", callId: id, targetId };
    }
    case "answer":
      return {
        type: "transfer.answer",
        callId: id,
        transferId: body.transferId,
        socketConnected: false,
      };
    case "decline":
      return { type: "transfer.decline", callId: id, transferId: body.transferId };
    case "cancel":
      return { type: "transfer.cancel", callId: id, transferId: body.transferId };
    case "bringEveryoneIn":
      return { type: "transfer.bringEveryoneIn", callId: id, transferId: body.transferId };
    case "sendNow":
      return { type: "transfer.sendNow", callId: id, transferId: body.transferId };
    case "goBack":
      return { type: "transfer.goBack", callId: id, transferId: body.transferId };
    case "back":
      return { type: "transfer.back", callId: id, transferId: body.transferId };
    case "take":
      return { type: "transfer.take", callId: id, transferId: body.transferId };
    case "leave":
      return { type: "transfer.leave", callId: id };
    case "hangUp":
      return { type: "transfer.hangUp", callId: id };
    case "saveOutcome":
      return {
        type: "transfer.saveOutcome",
        callId: id,
        partId: body.partId,
        outcome: body.outcome,
        ...(typeof body.notes === "string" ? { notes: body.notes } : {}),
      };
    default:
      return null;
  }
}

function failureAudit(id, attemptedAction, result) {
  const status = Number.isInteger(result?.status) ? result.status : 500;
  const code = typeof result?.code === "string" ? result.code : "";
  if (status === 403 || code === "ACCESS_ENDED") {
    const message = String(result?.message ?? "");
    let reason = "role";
    if (/not linked to a staff member/i.test(message)) reason = "person";
    else if (/own calls/i.test(message)) reason = "ownership";
    return {
      action: `call.${attemptedAction}_refused`,
      resource: id,
      detail: `status=403 ${reason}`,
    };
  }
  return {
    action: `call.${attemptedAction}_failed`,
    resource: id,
    detail: `status=${status}${code ? ` code=${code}` : ""}`,
  };
}

export async function GET(request, { params }) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "call:own");
  if (denied) return denied;
  try {
    const { id } = await params;
    const app = await ensureApp();
    const found = await app.ask("callWithLegs", { callId: id });
    if (!found?.call || !readVisibility(viewer).call(found.call)) {
      return json({ error: "Call not found", code: "CALL_NOT_FOUND" }, 404);
    }
    return json(found);
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request, { params }) {
  const { id } = await params;
  return pressRoute(request, ({ body }) => {
    const action = body?.action;
    const attemptedAction = safeActionName(action);
    const buildCall = Object.hasOwn(CALL_ACTIONS, action) ? CALL_ACTIONS[action] : null;
    const event = buildCall
      ? buildCall(id, body)
      : TRANSFER_ACTIONS.has(action)
        ? transferEvent(action, id, body)
        : { type: "call.unknown", callId: id };
    return {
      permission: "call:own",
      agentId: body?.agentId ?? null,
      event,
      audit: {
        action: `call.${attemptedAction}`,
        resource: id,
        detail: action === "dtmf" ? "DTMF sent" : null,
      },
      auditFailure: (result) => failureAudit(id, attemptedAction, result),
    };
  });
}
