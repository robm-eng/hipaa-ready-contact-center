import {
  requireViewer,
  requireAction,
  auditRequest,
  json,
  errorResponse,
  withViewer,
} from "../../../lib/viewer.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  try {
    const body = await request.json().catch(() => ({}));
    const denied = requireAction(viewer, "lines:manage");
    if (denied) return denied;
    const app = await ensureApp();
    const lineId = String(body.lineId ?? "").trim();
    if (!lineId) throw Object.assign(new Error("lineId is required"), { status: 400 });
    const snapshot = (await app.ask("state", { viewer })).snapshot;
    if (!(snapshot.queues ?? []).some((line) => line.id === lineId)) {
      throw Object.assign(new Error("Unknown line"), { status: 404 });
    }
    const settings =
      body.settings && typeof body.settings === "object" && !Array.isArray(body.settings)
        ? body.settings
        : {};
    await app.submit(
      withViewer(viewer, {
        type: "lines:save_settings",
        lineId,
        settings,
      }),
    );
    await auditRequest(viewer, request, "lines.save_settings", lineId, "line settings");
    return json(await app.ask("state", { viewer }));
  } catch (error) {
    return errorResponse(error);
  }
}
