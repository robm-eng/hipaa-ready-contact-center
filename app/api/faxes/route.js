import { requireViewer, requireAction, json, errorResponse } from "../../../lib/viewer.mjs";
import { injectDemoFax } from "../../../lib/faxes.mjs";
import { listFaxes } from "../../../lib/fax-store.mjs";
import { ensureStarted } from "../../../lib/startup.mjs";
import { readScope } from "../../../lib/read-scope.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "texting:read");
  if (denied) return denied;
  try {
    await ensureStarted();
    const scope = readScope(viewer);
    const faxes = (await listFaxes()).filter((fax) => scope.faxVisible(fax));
    return json({ faxes });
  } catch (error) {
    return errorResponse(error);
  }
}

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "texting:send");
  if (denied) return denied;
  try {
    const body = await request.json().catch(() => ({}));
    if (body.action === "simulate") {
      const scope = readScope(viewer);
      const faxes = (await injectDemoFax()).filter((fax) => scope.faxVisible(fax));
      return json({ faxes });
    }
    return json({ error: "Unknown fax action" }, 400);
  } catch (error) {
    return errorResponse(error);
  }
}
