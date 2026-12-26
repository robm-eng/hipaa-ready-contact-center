import {
  accessDeniedResponse,
  applySlowdown,
  crossOriginError,
  errorJson,
  jsonResponse,
  readJsonBodyOrError,
  requestIp,
  resolveRequestAccess,
  throttledResponse,
} from "../../../../lib/access-http.mjs";
import { hashNewPassword, verifyCredential } from "../../../../lib/auth.mjs";
import {
  changePasswordFor,
  ensurePeopleReady,
  getLoginRecord,
} from "../../../../lib/people.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const FAILURES = {
  forbidden: [403, "FORBIDDEN", "You can only change your own password."],
  not_found: [404, "NOT_FOUND", "That person was not found."],
  signed_out: [401, "ACCESS_ENDED", "Access ended. Your access was removed."],
  invalid_credential: [500, "INVALID_CREDENTIAL", "Could not save the password. Try again."],
  login_stale: [409, "LOGIN_STALE", "Sign in again."],
};

export async function POST(request) {
  const cross = crossOriginError(request);
  if (cross) return cross;
  const parsed = await readJsonBodyOrError(request);
  if (parsed.response) return parsed.response;
  const body = parsed.body;
  const now = Date.now();
  await ensurePeopleReady();
  const auth = await resolveRequestAccess(request, now);
  if (!auth.ok) return errorJson(auth.status, auth.code, auth.message);
  const denied = accessDeniedResponse(
    auth.person,
    auth.session,
    "auth:change_password",
    now,
    auth.staff,
    auth.permissions,
  );
  if (denied) return denied;
  let cred;
  try {
    cred = hashNewPassword(body.new_password);
  } catch (error) {
    return errorJson(400, "INVALID_PASSWORD", error?.message || "Password must be at least 8 characters.");
  }
  const ip = requestIp(request);
  let verified = true;
  if (!auth.person.must_change_password) {
    const record = await getLoginRecord(auth.person.username);
    verified = verifyCredential(record, String(body.current_password ?? ""));
  }
  const turn = await changePasswordFor({
    sessionId: auth.session.id,
    version: auth.person.version,
    ip,
    verified,
    credential: { password_hash: cred.hash, password_salt: cred.salt },
  });
  const result = turn?.result ?? { ok: false, error: "change_failed" };
  if (result.error === "login_throttled") return throttledResponse(result);
  await applySlowdown(result);
  if (result.error === "invalid_credentials") {
    return errorJson(401, "INVALID_CREDENTIALS", "Wrong current password.");
  }
  if (!result.ok) {
    const key = result.error ?? (result.denied ? result.reason : "change_failed");
    if (key === "locked" || key === "revoked" || key === "expired" || key === "must_change_password") {
      const accessDenied = accessDeniedResponse(
        auth.person,
        auth.session,
        "auth:change_password",
        now,
        auth.staff,
        auth.permissions,
      );
      if (accessDenied) return accessDenied;
    }
    const [status, code, message] = FAILURES[key] || [
      400,
      "CHANGE_FAILED",
      "Could not save the password. Try again.",
    ];
    return errorJson(status, code, message);
  }
  return jsonResponse({
    ok: true,
    next: "workspace",
    person: result.person,
    expires_at: result.expires_at,
    permissions: result.permissions ?? auth.permissions,
    role_name: result.role_name ?? auth.role_name,
  });
}
