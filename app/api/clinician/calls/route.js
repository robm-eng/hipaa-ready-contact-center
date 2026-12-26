import { requireViewer, requireAction, json, errorResponse, withViewer } from "../../../../lib/viewer.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "call:own");
  if (denied) return denied;
  try {
    const body = await request.json().catch(() => ({}));
    const action = body.action || (body.patientNumber || body.destination ? "start-call" : "");
    const app = await ensureApp();

    if (action === "start-call") {
      const destination = body.patientNumber ?? body.destination ?? body.to;
      const result = await app.submit(withViewer(viewer, {
        type: "call.startOutbound",
        input: {
          agentId: body.clinicianId,
          destination,
          callerLabel: body.patientLabel || body.callerLabel || "Patient callback",
          reason: "Clinician callback bridge",
        },
      }));
      const state = await app.ask("state", { viewer: { role: "admin" } });
      const call =
        state.snapshot.calls.find((item) => item.id === result.result?.call?.id) ??
        result.result?.call;
      return json({ ...state, call });
    }

    if (action === "call-status") {
      const found = await app.ask("callWithLegs", { callId: body.callId || body.sessionId });
      if (!found) return json({ error: "Unknown call" }, 404);
      return json({ call: found.call, legs: found.legs });
    }

    return json({ error: "Unknown clinician call action" }, 400);
  } catch (error) {
    return errorResponse(error);
  }
}
