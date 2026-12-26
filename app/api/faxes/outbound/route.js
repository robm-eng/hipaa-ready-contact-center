import { requireViewer, requireAction, json, errorResponse } from "../../../../lib/viewer.mjs";
import { sendOutboundFax } from "../../../../lib/faxes.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "texting:send");
  if (denied) return denied;
  try {
    const body = await request.json().catch(() => ({}));
    const result = await sendOutboundFax({
      to: body.to ?? body.destination,
      documentLabel: body.documentLabel ?? body.document_label ?? body.label,
      fromNumber: body.fromNumber ?? body.from ?? "",
      mediaUrl: body.mediaUrl ?? body.media_url ?? "",
      simulateOutcome: body.simulateOutcome ?? body.simulate_outcome ?? "delivered",
    });
    return json(result);
  } catch (error) {
    return errorResponse(error);
  }
}
