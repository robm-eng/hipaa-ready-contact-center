import { requireViewer, requireAction, auditRequest, json, errorResponse } from "../../../lib/viewer.mjs";
import { startTestRun, stopTestRun } from "../../../lib/test-runs.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "settings:write");
  if (denied) return denied;
  try {
    const body = await request.json();
    if (body.action === "start") {
      const state = await startTestRun({ minutes: body.minutes, maxCalls: body.maxCalls });
      const run = state.testRun;
      await auditRequest(viewer, request, "test_run.started", run.id, `until ${run.expiresAt}, ${run.maxCalls} calls`);
      return json(state);
    }
    if (body.action === "stop") {
      const { state, runId } = await stopTestRun("stopped");
      await auditRequest(viewer, request, "test_run.stopped", runId, "stopped by an administrator");
      return json(state);
    }
    throw Object.assign(new Error("Choose start or stop."), { status: 400 });
  } catch (error) {
    return errorResponse(error);
  }
}
