import { parseCookieHeader, isSecureRequest, sessionCookie } from "../../../../lib/operator-gate.mjs";
import {
  authenticateUser,
  checkLoginThrottle,
  clearFailedLogins,
  cookieToken,
  createUserSession,
  recordLoginAttempt,
  requestIp,
  USER_SESSION_TTL_SECONDS,
  writeAudit,
} from "../../../../lib/auth.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const ip = requestIp(request);
  let body = {};
  try {
    const contentType = String(request.headers.get("content-type") ?? "");
    if (contentType.includes("application/json")) body = await request.json();
    else body = Object.fromEntries(new URLSearchParams(await request.text()));
  } catch {
    body = {};
  }
  const username = String(body.username ?? "").trim();
  const password = String(body.password ?? "");
  const now = Date.now();
  const throttle = await checkLoginThrottle(username, ip, now);
  if (throttle.locked) {
    return Response.json(
      { error: "Too many sign-in attempts. Try again later.", code: "LOGIN_THROTTLED", retryAfterSeconds: throttle.retryAfterSeconds },
      { status: 429, headers: { "Cache-Control": "private, no-store", "Retry-After": String(throttle.retryAfterSeconds) } },
    );
  }
  const user = await authenticateUser(username, password);
  if (!user) {
    await recordLoginAttempt({ username, ip, success: false }, now);
    await writeAudit({ userId: null, role: null, action: "auth.login_failed", resource: null, detail: "Wrong username or password", ip });
    const afterFailure = await checkLoginThrottle(username, ip, now);
    if (afterFailure.locked) {
      await writeAudit({ userId: null, role: null, action: "auth.locked", resource: null, detail: "Locked out after too many wrong passwords", ip });
    }
    return Response.json(
      { error: "Wrong username or password.", code: "INVALID_CREDENTIALS" },
      { status: 401, headers: { "Cache-Control": "private, no-store" } },
    );
  }
  await recordLoginAttempt({ username, ip, success: true }, now);
  await clearFailedLogins(username, ip);
  const session = await createUserSession(user, { now });
  await writeAudit({ userId: user.id, role: user.role, action: "auth.login", resource: user.id, detail: `Signed in as ${user.username}`, ip });
  const secure = isSecureRequest(request.headers, request.url, process.env);
  const cookie = sessionCookie(session.token, { secure, maxAge: USER_SESSION_TTL_SECONDS });
  return Response.json(
    {
      ok: true,
      viewer: { id: user.id, name: user.displayName, username: user.username, kind: "user", role: user.role, agentId: user.agentId },
      expiresAt: session.expiresAt,
    },
    { status: 200, headers: { "Cache-Control": "private, no-store", "Set-Cookie": cookie } },
  );
}
