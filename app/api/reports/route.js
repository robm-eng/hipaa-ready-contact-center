import {
  requireViewer,
  requireAction,
  auditRequest,
  json,
  errorResponse,
} from "../../../lib/viewer.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";
import { SqliteHistoryStore } from "../../../lib/history/store.mjs";
import {
  buildSummaryReport,
  reportPeriod,
  reportRange,
} from "../../../lib/reports/api.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  const denied = requireAction(viewer, "reports:view");
  if (denied) return denied;
  try {
    const url = new URL(request.url);
    const now = Date.now();
    const range = reportRange(reportPeriod(url), now);
    const app = await ensureApp();
    const store = new SqliteHistoryStore();
    const report = await buildSummaryReport({ app, store, range, now });
    await auditRequest(viewer, request, "reports.viewed", `${range.from}..${range.to}`);
    return json(report);
  } catch (error) {
    return errorResponse(error);
  }
}
