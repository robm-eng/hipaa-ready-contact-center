import { requireViewer, requireAction, auditRequest, json, errorResponse } from "../../../../../lib/viewer.mjs";
import { getTranscriptForRecording } from "../../../../../lib/recording/files.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request, { params }) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "recording:listen");
  if (denied) return denied;
  try {
    const { id } = await params;
    const transcript = await getTranscriptForRecording(id, { env: process.env });
    await auditRequest(viewer, request, "recording.transcript", id);
    return json({ transcript });
  } catch (error) {
    return errorResponse(error);
  }
}
