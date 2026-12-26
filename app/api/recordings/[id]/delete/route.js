import { requireViewer, requireAction, auditRequest, json, errorResponse } from "../../../../../lib/viewer.mjs";
import { deleteRecordingForAdmin } from "../../../../../lib/recording/files.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Only admins delete. The delete proves the file is gone before answering.
export async function POST(request, { params }) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "recording:manage");
  if (denied) return denied;
  try {
    const { id } = await params;
    const recording = await deleteRecordingForAdmin(id, {
      actor: viewer,
      reason: "deleted_by_admin",
      env: process.env,
    });
    await auditRequest(viewer, request, "recording.delete", id, "file_deleted=true telnyx_deleted=true");
    return json({ recording });
  } catch (error) {
    const status = Number.isInteger(error?.status) ? error.status : 500;
    await auditRequest(viewer, request, "recording.delete_failed", null, `status=${status}${error?.code ? ` code=${error.code}` : ""}`).catch(() => {});
    return errorResponse(error);
  }
}
