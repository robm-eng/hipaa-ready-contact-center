import { requireViewer, json } from "../../../../../lib/viewer.mjs";
import { readFaxMedia } from "../../../../../lib/faxes.mjs";
import { requireAction } from "../../../../../lib/viewer.mjs";
import { readScope } from "../../../../../lib/read-scope.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request, { params }) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "texting:read");
  if (denied) return denied;
  const { id } = await params;
  const media = await readFaxMedia(id);
  if (!media?.bytes || !readScope(viewer).faxVisible(media.row)) {
    return json({ error: "Fax media not found" }, 404);
  }
  return new Response(media.bytes, {
    headers: {
      "Content-Type": media.row.media_content_type || "text/plain",
      "Cache-Control": "private, no-store",
      "Content-Disposition": "inline",
    },
  });
}
