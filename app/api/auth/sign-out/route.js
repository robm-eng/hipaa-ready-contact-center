import {
  accessTokenFromRequest,
  clearAccessCookieHeader,
  crossOriginError,
  jsonResponse,
} from "../../../../lib/access-http.mjs";
import { verifyUserSessionToken } from "../../../../lib/operator-gate.mjs";
import { signOutSession } from "../../../../lib/people.mjs";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function POST(request) {
  const cross = crossOriginError(request);
  if (cross) return cross;
  const now = Date.now();
  const token = accessTokenFromRequest(request);
  if (token) {
    const verified = verifyUserSessionToken(token, process.env, now);
    if (verified.ok) await signOutSession(verified.sessionId);
  }
  return jsonResponse(
    { ok: true },
    200,
    { "Set-Cookie": clearAccessCookieHeader(request) },
  );
}
