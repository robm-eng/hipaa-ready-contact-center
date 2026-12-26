import { requireViewer, requireAction, effectiveAgentId, json, errorResponse, withViewer } from "../../../../lib/viewer.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "agent:own");
  if (denied) return denied;
  try {
    const body = await request.json();
    const agentId = effectiveAgentId(viewer, body?.agentId);
    if (!agentId) {
      throw Object.assign(new Error("Choose the staff member you are working as."), {
        status: 400,
        code: "AGENT_REQUIRED",
      });
    }
    const app = await ensureApp();
    const result = await app.submit(withViewer(viewer, {
      type: "app.presence",
      agentId,
      tab: body?.tab,
      ready: body?.ready,
      mic: body?.mic,
      takeover: body?.takeover === true,
      release: body?.release === true,
      epoch: body?.epoch,
      seq: body?.seq,
    }));
    return json(result.result);
  } catch (error) {
    return errorResponse(error);
  }
}
