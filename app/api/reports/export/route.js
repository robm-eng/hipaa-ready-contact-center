import {
  requireViewer,
  requireAction,
  auditRequest,
  errorResponse,
} from "../../../../lib/viewer.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";
import { SqliteHistoryStore } from "../../../../lib/history/store.mjs";
import {
  buildExportReport,
  reportPeriod,
  reportRange,
} from "../../../../lib/reports/api.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "reports:export");
  if (denied) return denied;
  try {
    const url = new URL(request.url);
    const now = Date.now();
    const range = reportRange(reportPeriod(url), now);
    const app = await ensureApp();
    const store = new SqliteHistoryStore();
    const csv = await buildExportReport({ app, store, range, now });
    await auditRequest(viewer, request, "reports.exported", "calls.csv");
    return new Response(csv, {
      status: 200,
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": 'attachment; filename="contact-center-report.csv"',
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  } catch (error) {
    return errorResponse(error);
  }
}
