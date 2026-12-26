import { pageAccess, json, errorResponse } from "../../../lib/viewer.mjs";
import { ensureApp } from "../../../lib/center/app.mjs";
import {
  PAGE_VERSION_HEADER,
  pageVersion,
  pageVersionAnswer,
  pageVersionFromHeaders,
} from "../../../lib/page-version.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

async function answer(request) {
  const access = await pageAccess(request);
  if (access instanceof Response) return access;
  const reload = pageVersionAnswer({
    header: pageVersionFromHeaders(request.headers),
    version: pageVersion(),
  });
  if (reload) return json(reload);
  try {
    const url = new URL(request.url);
    const light = ["1", "true", "yes"].includes(String(url.searchParams.get("light") ?? "").toLowerCase());
    const since = url.searchParams.get("since") ?? request.headers.get("x-cc-since");
    const app = await ensureApp();
    const state = await app.ask("state", {
      ...access,
      light,
      ...(since !== null && since !== undefined && since !== "" ? { since } : {}),
    });
    return json(state);
  } catch (error) {
    return errorResponse(error);
  }
}

export async function GET(request) {
  const response = await answer(request);
  // The release checks read the version /api/state answers with even when
  // sign-in refuses the request, so it travels on every reply.
  const headers = new Headers(response.headers);
  headers.set(PAGE_VERSION_HEADER, pageVersion());
  return new Response(response.body, { status: response.status, headers });
}
