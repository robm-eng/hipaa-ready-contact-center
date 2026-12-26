import {
  accessCookieHeader,
  applySlowdown,
  crossOriginError,
  errorJson,
  jsonResponse,
  makeAccessToken,
  readJsonBodyOrError,
  requestIp,
  throttledResponse,
} from "../../../../lib/access-http.mjs";
import { verifyCredential } from "../../../../lib/auth.mjs";
import { ensurePeopleReady, getLoginRecord, signInPerson } from "../../../../lib/people.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const cross = crossOriginError(request);
  if (cross) return cross;
  const parsed = await readJsonBodyOrError(request);
  if (parsed.response) return parsed.response;
  const body = parsed.body;
  const now = Date.now();
  await ensurePeopleReady();
  const ip = requestIp(request);
  const username = String(body.username ?? "").trim();
  const password = String(body.password ?? "");
  const record = await getLoginRecord(username);
  const verified = verifyCredential(record, password);
  const turn = await signInPerson({
    username,
    ip,
    verified,
    ...(verified && record ? { version: record.version } : {}),
  });
  const result = turn?.result ?? { ok: false, error: "login_failed" };
  if (result.error === "login_throttled") return throttledResponse(result);
  await applySlowdown(result);
  if (result.error === "invalid_credentials") {
    return errorJson(401, "INVALID_CREDENTIALS", "Wrong username or password.");
  }
  if (result.error === "login_stale") return errorJson(409, "LOGIN_STALE", "Sign in again.");
  if (result.error === "signed_out") return errorJson(403, "SIGNED_OUT", "Sign in again.");
  if (result.denied) return errorJson(403, "SIGNED_OUT", "Sign in again.");
  if (!result.ok) return errorJson(500, "SIGN_IN_FAILED", "Could not sign in. Try again.");
  const token = makeAccessToken({
    id: result.session_id,
    expires_at: result.expires_at,
  });
  return jsonResponse(
    {
      ok: true,
      next: result.next,
      person: result.person,
      expires_at: result.expires_at,
      permissions: result.permissions ?? [],
      role_name: result.role_name ?? "",
    },
    200,
    { "Set-Cookie": accessCookieHeader(request, token, result.expires_at, now) },
  );
}
