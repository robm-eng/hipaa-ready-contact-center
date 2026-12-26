import { isSecureRequest, sessionCookie } from "../../../../lib/operator-gate.mjs";
import { cookieToken, isUserSessionToken, resolveUserSession, revokeSession, writeAudit } from "../../../../lib/auth.mjs";
import { OPERATOR_COOKIE } from "../../../../lib/operator-gate.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const token = cookieToken(request.headers);
  if (token && isUserSessionToken(token)) {
    const resolved = await resolveUserSession(token);
    if (resolved.ok) {
      await revokeSession(resolved.identity.sessionId);
      await writeAudit({
        userId: resolved.identity.id,
        role: resolved.identity.role,
        action: "auth.logout",
        resource: resolved.identity.id,
        detail: "Signed out and revoked session",
      });
    }
  }
  const secure = isSecureRequest(request.headers, request.url, process.env);
  return Response.json(
    { ok: true },
    {
      status: 200,
      headers: {
        "Cache-Control": "private, no-store",
        "Set-Cookie": sessionCookie("", { secure, maxAge: 0 }),
      },
    },
  );
}
