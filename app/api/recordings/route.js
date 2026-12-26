import { requireViewer, requireAction, json, errorResponse } from "../../../lib/viewer.mjs";
import { listRecordings } from "../../../lib/recording/calls.mjs";
import { viewerPermissions, ownOnlyPermissions, readVisibility } from "../../../lib/access.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Supervisors and admins listen; agents do not list recordings.
export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "recording:listen");
  if (denied) return denied;
  try {
    const url = new URL(request.url);
    const callId = url.searchParams.get("callId");
    const recordings = await listRecordings({ callId: callId || null });
    if (!ownOnlyPermissions(viewerPermissions(viewer))) return json({ recordings });
    const app = await ensureApp();
    const reads = readVisibility(viewer);
    const callIds = [...new Set(recordings.map((recording) => recording.call_id).filter(Boolean))];
    const found = await Promise.all(
      callIds.map((callId) => app.ask("callWithLegs", { callId })),
    );
    const ownCallIds = new Set(
      found
        .filter((entry) => entry?.call && reads.call(entry.call))
        .map((entry) => entry.call.id),
    );
    return json({
      recordings: recordings.filter((recording) => ownCallIds.has(recording.call_id)),
    });
  } catch (error) {
    return errorResponse(error);
  }
}
