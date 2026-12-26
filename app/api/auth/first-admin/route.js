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
import { hashNewPassword } from "../../../../lib/auth.mjs";
import { firstAdminSetupPassword, passwordMatches } from "../../../../lib/operator-gate.mjs";
import {
  createFirstAdmin,
  ensurePeopleReady,
  hasActiveAdmin,
  setupAttempt,
} from "../../../../lib/people.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const FAILURES = {
  admin_exists: [409, "ADMIN_EXISTS", "An admin already exists. Sign in instead."],
  invalid_username: [
    400,
    "INVALID_USERNAME",
    "Username must be 2 to 40 characters: lowercase letters, numbers, dots, dashes, or underscores.",
  ],
  username_taken: [409, "USERNAME_TAKEN", "That username is already in use."],
  id_taken: [409, "ID_TAKEN", "That person id is already in use."],
  invalid_credential: [500, "INVALID_CREDENTIAL", "Could not save. Try again."],
  login_stale: [409, "LOGIN_STALE", "Sign in again."],
  signed_out: [403, "SIGNED_OUT", "Sign in again."],
  lines_required: [400, "LINES_REQUIRED", "Choose at least one line."],
  line_not_found: [400, "LINE_NOT_FOUND", "That line was not found."],
  profile_taken: [409, "PROFILE_TAKEN", "That staff profile already has a login."],
  profile_not_found: [400, "PROFILE_NOT_FOUND", "That staff profile was not found."],
};

export async function POST(request) {
  const cross = crossOriginError(request);
  if (cross) return cross;
  const now = Date.now();
  await ensurePeopleReady();
  if (await hasActiveAdmin()) {
    return errorJson(409, "ADMIN_EXISTS", "An admin already exists. Sign in instead.");
  }
  const expected = firstAdminSetupPassword(process.env);
  if (!expected) {
    return errorJson(503, "SETUP_PASSWORD_REQUIRED", "Shared password is not configured.");
  }
  const parsed = await readJsonBodyOrError(request);
  if (parsed.response) return parsed.response;
  const body = parsed.body;
  const ip = requestIp(request);
  const verified = passwordMatches(String(body.setup_password ?? ""), expected);
  const attempt = await setupAttempt({ ip, verified });
  const check = attempt?.result ?? { ok: false, error: "check_failed" };
  if (check.error === "login_throttled") return throttledResponse(check);
  await applySlowdown(check);
  if (!verified) {
    return errorJson(401, "INVALID_SETUP_PASSWORD", "Wrong shared password.");
  }
  let cred;
  try {
    cred = hashNewPassword(body.password);
  } catch (error) {
    return errorJson(400, "INVALID_PASSWORD", error?.message || "Password must be at least 8 characters.");
  }
  const turn = await createFirstAdmin({
    username: String(body.username ?? ""),
    display_name: String(body.display_name ?? ""),
    takes_calls: body.takes_calls === true,
    ...(body.line_ids !== undefined
      ? {
          line_ids: Array.isArray(body.line_ids)
            ? body.line_ids.map((id) => String(id ?? ""))
            : body.line_ids,
        }
      : {}),
    password_hash: cred.hash,
    password_salt: cred.salt,
  });
  const result = turn?.result ?? { ok: false, error: "change_failed" };
  if (!result.ok) {
    const key = result.error ?? (result.denied ? result.reason : "change_failed");
    const [status, code, message] = FAILURES[key] || [
      400,
      "CHANGE_FAILED",
      "Could not save. Try again.",
    ];
    return errorJson(status, code, message);
  }
  const token = makeAccessToken({
    id: result.session_id,
    expires_at: result.expires_at,
  });
  return jsonResponse(
    {
      ok: true,
      next: "workspace",
      person: result.person,
      expires_at: result.expires_at,
      permissions: result.permissions ?? [],
      role_name: result.role_name ?? "",
    },
    200,
    { "Set-Cookie": accessCookieHeader(request, token, result.expires_at, now) },
  );
}
