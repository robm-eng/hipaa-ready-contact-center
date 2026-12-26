import {
  requireViewer,
  requireAction,
  auditRequest,
  json,
  errorResponse,
} from "../../../../lib/viewer.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";
import { SqliteHistoryStore } from "../../../../lib/history/store.mjs";
import { parseCallsQuery } from "../../../../lib/reports/working.mjs";
import {
  buildCallsReport,
  reportPeriod,
  reportRange,
} from "../../../../lib/reports/api.mjs";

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
    const query = parseCallsQuery({
      measure: url.searchParams.get("measure"),
      scope: url.searchParams.get("scope") ?? undefined,
      page: url.searchParams.get("page"),
    });
    const app = await ensureApp();
    const store = new SqliteHistoryStore();
    const report = await buildCallsReport({
      app,
      store,
      range,
      now,
      measure: query.measure,
      scope: query.scope,
      page: query.page,
    });
    await auditRequest(viewer, request, "reports.viewed", `${range.from}..${range.to}`);
    return json(report);
  } catch (error) {
    return errorResponse(error);
  }
}
