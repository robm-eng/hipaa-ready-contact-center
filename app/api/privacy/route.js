import { requireViewer, json, errorResponse } from "../../../lib/viewer.mjs";
import { privacySummary } from "../../../lib/privacy.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  try {
    return json(await privacySummary());
  } catch (error) {
    return errorResponse(error);
  }
}
