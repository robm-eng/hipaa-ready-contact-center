import {
  errorJson,
  jsonResponse,
  lockedNow,
  mePayload,
  resolveRequestAccess,
} from "../../../../lib/access-http.mjs";
import { ensurePeopleReady, touchSessionFor } from "../../../../lib/people.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(request) {
  await ensurePeopleReady();
  const now = Date.now();
  let auth = await resolveRequestAccess(request, now, { allowFinishing: true });
  if (!auth.ok) return errorJson(auth.status, auth.code, auth.message);
  const url = new URL(request.url);
  const touch = ["1", "true", "yes"].includes(
    String(url.searchParams.get("touch") ?? "").toLowerCase(),
  );
  if (touch && !auth.finishing && !lockedNow(auth.person, auth.session, now, auth.staff)) {
    const turn = await touchSessionFor(auth.session.id, false);
    if (turn?.result?.ok && turn.result.changed && turn.result.session) {
      auth = { ...auth, session: turn.result.session };
    }
  }
  return jsonResponse(
    mePayload(auth.person, auth.session, now, auth.finishing === true, auth.staff, {
      permissions: auth.permissions,
      role_name: auth.role_name,
    }),
  );
}
