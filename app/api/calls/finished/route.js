import { pageAccess, json, errorResponse } from "../../../../lib/viewer.mjs";
import { ensureApp } from "../../../../lib/center/app.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// The one read-only endpoint for finished calls. Scope:
//   ?since=<ISO>  today's finished calls plus the newest 6 (main screen)
//   ?contact=<id> one contact's finished calls (Previous calls)
//   (neither)     every finished call visible to this viewer (History/Supervisor)
// Results come by page; the default page is 100 calls.
export async function GET(request) {
  const access = await pageAccess(request);
  if (access instanceof Response) return access;
  try {
    const url = new URL(request.url);
    const app = await ensureApp();
    const rawLimit = url.searchParams.get("limit");
    const rawOffset = url.searchParams.get("offset");
    const limit = rawLimit === null ? 100 : Math.max(1, Math.min(500, Number(rawLimit) || 100));
    const offset = rawOffset === null ? 0 : Math.max(0, Number(rawOffset) || 0);
    const state = await app.ask("finishedState", {
      ...access,
      since: url.searchParams.get("since"),
      contact: url.searchParams.get("contact"),
      limit,
      offset,
    });
    return json(state);
  } catch (error) {
    return errorResponse(error);
  }
}
