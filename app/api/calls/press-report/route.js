import { requireViewer, requireAction, json } from "../../../../lib/viewer.mjs";
import {
  cleanPressReport,
  recordCallPressUnanswered,
  takePressReportSlot,
} from "../../../../lib/call-press.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "call:own");
  if (denied) return denied;
  let body = null;
  try {
    body = await request.json();
  } catch {
    body = null;
  }
  const report = cleanPressReport(body);
  if (!report) return json({ ok: true, ignored: true });
  const key = viewer.id || viewer.agentId || viewer.name || "unknown";
  if (!takePressReportSlot(key)) {
    return json(
      { ok: false, error: "Too many press reports. Try again later.", code: "PRESS_REPORT_THROTTLED" },
      429,
    );
  }
  recordCallPressUnanswered({ viewer, request, report });
  return json({ ok: true });
}
