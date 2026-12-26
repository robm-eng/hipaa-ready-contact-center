import { requireViewer, requireAction, effectiveAgentId, json, errorResponse } from "../../../../lib/viewer.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";
import {
  softphoneConfig,
  browserRoomUrl,
  mintBrowserToken,
  staffRoomId,
} from "../../../../lib/softphone.mjs";
import { BROWSER_CALLING_NOT_SETUP_MESSAGE } from "../../../../lib/refusal-messages.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// A small persistent staff notice socket on the sound program. It carries no
// audio and no caller data: Center sends only {"t":"changed"} so the page can
// re-read its own /api/state at once. The Call socket itself only exists once
// a call is known, so it cannot deliver the first offer or idle callbacks.
export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  try {
    const body = await request.json();
    const denied = requireAction(viewer, "call:own");
    if (denied) return denied;
    const agentId = effectiveAgentId(viewer, body?.agentId);
    if (!agentId) {
      throw Object.assign(new Error("Choose the staff member you are working as."), {
        status: 400,
        code: "AGENT_REQUIRED",
      });
    }
    const tab = String(body?.tab ?? "").trim();
    const app = await ensureApp();
    const agent = await app.ask("agent", { agentId });
    if (!agent) throw Object.assign(new Error("Unknown staff member"), { status: 404 });
    const config = softphoneConfig();
    if (!config.configured) {
      throw Object.assign(new Error(BROWSER_CALLING_NOT_SETUP_MESSAGE), {
        status: 503,
        code: "SOFTPHONE_NOT_CONFIGURED",
      });
    }
    const room = staffRoomId(agentId);
    const url = browserRoomUrl({ relayUrl: config.relayUrl, room });
    const name = agent?.display_name || agentId;
    const token = mintBrowserToken({
      secret: config.secret,
      room,
      user: agentId,
      name,
      tab,
    });
    return json({ url, token, room });
  } catch (error) {
    return errorResponse(error);
  }
}
