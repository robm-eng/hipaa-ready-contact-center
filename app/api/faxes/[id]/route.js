import { requireViewer, requireAction, json, errorResponse } from "../../../../lib/viewer.mjs";
import { reviewFax } from "../../../../lib/faxes.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request, { params }) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "texting:send");
  if (denied) return denied;
  try {
    const { id } = await params;
    const body = await request.json();
    const faxes = await reviewFax(id, body);
    return json({ faxes });
  } catch (error) {
    return errorResponse(error);
  }
}
