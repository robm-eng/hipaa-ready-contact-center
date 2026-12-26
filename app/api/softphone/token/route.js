import { requireViewer, requireAction, forbidden, effectiveAgentId, json, errorResponse } from "../../../../lib/viewer.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";
import { softphoneConfig, browserRoomUrl, mintBrowserToken } from "../../../../lib/softphone.mjs";
import { BROWSER_CALLING_NOT_SETUP_MESSAGE } from "../../../../lib/refusal-messages.mjs";
import { supervisionEnabled } from "../../../../lib/access.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function transferInvolved(call, agentId) {
  if (call.agent_id === agentId || call.offered_agent_id === agentId) return true;
  const tr = call.transfer;
  if (tr && (tr.from === agentId || tr.to === agentId || tr.target?.id === agentId)) return true;
  if (call.joining && call.joining.agentId === agentId) return true;
  if (Array.isArray(call.parts) && call.parts.some((part) => part.agent_id === agentId)) return true;
  if (
    Array.isArray(call.owner_lost_candidates) &&
    call.owner_lost_candidates.some((entry) => (entry?.agentId ?? entry?.id) === agentId)
  ) {
    return true;
  }
  return Array.isArray(call.gate_staff) && call.gate_staff.includes(agentId);
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  try {
    const body = await request.json();
    const listenOnly = body?.listenOnly === true;
    const renew = body?.renew === true;
    const denied = listenOnly
      ? requireAction(viewer, "call:listen")
      : requireAction(viewer, "call:own");
    if (denied) return denied;
    if (listenOnly && !supervisionEnabled()) {
      return forbidden("Supervision is switched off.");
    }
    const agentId = effectiveAgentId(viewer, body?.agentId);
    if (!agentId) {
      throw Object.assign(new Error("Choose the staff member you are working as."), {
        status: 400,
        code: "AGENT_REQUIRED",
      });
    }
    const callId = String(body?.callId ?? "").trim();
    if (!callId) throw Object.assign(new Error("callId is required"), { status: 400 });
    const tab = String(body?.tab ?? "").trim();
    const app = await ensureApp();
    const call = (await app.ask("callWithLegs", { callId }))?.call ?? null;
    if (!call) throw Object.assign(new Error("Unknown call"), { status: 404 });
    if (call.state === "ended" || call.state === "transferred") {
      throw Object.assign(new Error("This call has ended."), {
        status: 409,
        code: "CALL_ENDED",
      });
    }
    const listening =
      listenOnly &&
      Array.isArray(call.supervision) &&
      call.supervision.some((entry) => entry?.supervisor_id === agentId);
    if (listenOnly && !listening) {
      return forbidden("You are not listening to this call.");
    }
    if (!listenOnly && !transferInvolved(call, agentId)) {
      return forbidden("This call is not yours.");
    }
    const config = softphoneConfig();
    if (!config.configured) {
      throw Object.assign(new Error(BROWSER_CALLING_NOT_SETUP_MESSAGE), {
        status: 503,
        code: "SOFTPHONE_NOT_CONFIGURED",
      });
    }
    const url = browserRoomUrl({ relayUrl: config.relayUrl, room: call.id });
    const agent = await app.ask("agent", { agentId });
    const name = agent?.display_name || agentId;
    const token = mintBrowserToken({
      secret: config.secret,
      room: call.id,
      user: agentId,
      name,
      tab,
      renew,
      listenOnly,
    });
    return json({ url, token, room: call.id, ...(listenOnly ? { listenOnly: true } : {}) });
  } catch (error) {
    return errorResponse(error);
  }
}
