import {
  accessDeniedResponse,
  applySlowdown,
  crossOriginError,
  errorJson,
  jsonResponse,
  mePayload,
  readJsonBodyOrError,
  requestIp,
  resolveRequestAccess,
  throttledResponse,
} from "../../../../lib/access-http.mjs";
import { verifyCredential } from "../../../../lib/auth.mjs";
import { ensurePeopleReady, getLoginRecord, unlockSession } from "../../../../lib/people.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const cross = crossOriginError(request);
  if (cross) return cross;
  const parsed = await readJsonBodyOrError(request);
  if (parsed.response) return parsed.response;
  const body = parsed.body;
  await ensurePeopleReady();
  const now = Date.now();
  const auth = await resolveRequestAccess(request, now);
  if (!auth.ok) return errorJson(auth.status, auth.code, auth.message);
  const ip = requestIp(request);
  const password = String(body.password ?? "");
  const record = await getLoginRecord(auth.person.username);
  const verified = verifyCredential(record, password);
  const turn = await unlockSession({
    sessionId: auth.session.id,
    ip,
    verified,
  });
  const result = turn?.result ?? { ok: false, error: "unlock_failed" };
  if (result.error === "login_throttled") return throttledResponse(result);
  await applySlowdown(result);
  if (result.error === "invalid_credentials") {
    return errorJson(401, "INVALID_CREDENTIALS", "Wrong password.");
  }
  if (!result.ok) {
    if (result.denied) {
      const denied = accessDeniedResponse(
        auth.person,
        auth.session,
        "auth:change_password",
        now,
        auth.staff,
        auth.permissions,
      );
      if (denied) return denied;
    }
    if (result.error === "signed_out") {
      return errorJson(401, "SIGNED_OUT", "Sign in to continue.");
    }
    return errorJson(403, "FORBIDDEN", "Could not unlock.");
  }
  return jsonResponse(
    mePayload(auth.person, result.session ?? auth.session, now, false, auth.staff, {
      permissions: result.permissions ?? auth.permissions,
      role_name: result.role_name ?? auth.role_name,
    }),
  );
}
