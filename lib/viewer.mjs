import { requireIdentity } from "../cursor/identity.js";
import {
  isLocalDirectRequest,
  operatorPassword,
  verifySessionToken,
  verifyUserSessionToken,
} from "./operator-gate.mjs";
import {
  cookieToken,
  isUserSessionToken,
  resolveUserSessionCached,
  writeAudit,
  auditStatement,
  requestIp,
} from "./auth.mjs";
import { redactText } from "./redact.mjs";
import { logger } from "./logger.mjs";
import { personLoginEnabled } from "./access.mjs";
import {
  accessTokenFromRequest,
  errorJson,
  resolveRequestAccess,
} from "./access-http.mjs";
import { staffStateFor, ensurePeopleReady } from "./people.mjs";
import { checkPersonViewer, personViewer } from "./viewer-rules.mjs";

export {
  actionDenial,
  canViewAll,
  checkPersonViewer,
  effectiveAgentId,
  personViewer,
  requireAction,
  requireAnyAction,
  withViewer,
} from "./viewer-rules.mjs";

// D14: per-route viewer checks fail closed. The old fallback accepted a
// simulated Cursor viewer whenever Cursor/Vercel env vars were absent, even in
// production. Accept only:
//   - a DB-backed user session (roles: agent, supervisor, admin)
//   - the legacy shared-password operator session (maps to admin)
//   - direct loopback local development with no password configured
//   - Cursor app identity only when CURSOR_APP_ID is configured
async function requirePersonViewer(request) {
  await ensurePeopleReady();
  const now = Date.now();
  const auth = await resolveRequestAccess(request, now, { allowFinishing: true });
  if (!auth.ok) return errorJson(auth.status, auth.code, auth.message);
  const staff = auth.staff ?? staffStateFor(auth.person);
  const check = checkPersonViewer({ person: auth.person, session: auth.session, staff, now });
  if (!check.ok) return errorJson(check.status, check.code, check.message);
  return personViewer(auth.person, auth.session, check.staff ?? staff, {
    permissions: auth.permissions,
    role_name: auth.role_name,
  });
}

export async function requireViewer(request) {
  if (personLoginEnabled()) return await requirePersonViewer(request);
  const headers = request?.headers;
  const password = operatorPassword();
  const token = cookieToken(headers);

  if (token) {
    if (isUserSessionToken(token)) {
      const resolved = await resolveUserSessionCached(token);
      if (resolved.ok) return resolved.identity;
      return unauthorized();
    }
    if (password && verifySessionToken(token, password)) {
      return { id: "operator", name: "Operator", kind: "operator", role: "admin", agentId: null };
    }
    // A cookie that does not verify is never treated as a local viewer.
    return unauthorized();
  }

  if (password) return unauthorized();

  if (isLocalDirectRequest(headers, process.env)) {
    return { id: "local", name: "Local operator", kind: "local", role: "admin", agentId: null, simulated: true, localDev: true };
  }
  // Synthetic Node Requests in tests/local dev sometimes omit the Host header.
  // Accept only loopback URLs and never in production or hosted runtimes.
  if (
    !headers?.get?.("host") &&
    process.env.NODE_ENV !== "production" &&
    !process.env.TELNYX_RUNTIME_BINDINGS &&
    !process.env.EC_SQLDB_ROUTER_URL
  ) {
    try {
      const hostname = new URL(request.url).hostname;
      if (["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname)) {
        return { id: "local", name: "Local operator", kind: "local", role: "admin", agentId: null, simulated: true, localDev: true };
      }
    } catch {
      // fall through to unauthorized
    }
  }
  // On hosted runtimes without a password configured, fail closed.
  // If Cursor identity headers are present and valid, accept those instead.
  if (process.env.CURSOR_APP_ID) {
    const identity = await requireIdentity(request);
    if (identity instanceof Response) return identity;
    return { ...identity, role: "admin", agentId: null };
  }
  return unauthorized();
}

// One question carries the session check and the page data: with person
// sign-in on the site verifies the token signature and passes only the
// session id into the Center question, which checks the live person and
// session and answers 401 itself. Legacy sign-in still uses requireViewer.
export async function pageAccess(request) {
  if (personLoginEnabled()) {
    const token = accessTokenFromRequest(request);
    if (!token) return errorJson(401, "SIGNED_OUT", "Sign in to continue.");
    const verified = verifyUserSessionToken(token, process.env, Date.now());
    if (!verified.ok) return errorJson(401, "SIGNED_OUT", "Sign in to continue.");
    return { sessionId: verified.sessionId };
  }
  const viewer = await requireViewer(request);
  if (viewer instanceof Response) return viewer;
  return { viewer };
}

export function unauthorized() {
  return Response.json(
    { error: "unauthorized" },
    { status: 401, headers: { "Cache-Control": "private, no-store" } },
  );
}

export function forbidden(message = "forbidden") {
  return Response.json(
    { error: message, code: "FORBIDDEN" },
    { status: 403, headers: { "Cache-Control": "private, no-store" } },
  );
}

export function auditStatementForRequest(viewer, request, action, resource = null, detail = null) {
  return auditStatement({
    userId: viewer?.id ?? null,
    role: viewer?.role ?? null,
    action,
    resource,
    detail,
    ip: requestIp(request),
  });
}

export async function auditRequest(viewer, request, action, resource = null, detail = null) {
  try {
    await writeAudit({
      userId: viewer?.id ?? null,
      role: viewer?.role ?? null,
      action,
      resource,
      detail,
      ip: requestIp(request),
    });
  } catch (error) {
    // Audit failures must not break the user's action, but they must not be
    // invisible either. Log only a non-sensitive code, never the entry data.
    logger.warn("audit_write_failed", { code: error?.code || "AUDIT_WRITE_FAILED" });
  }
}

export function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

export function errorResponse(error) {
  const status = error?.status && Number.isInteger(error.status) ? error.status : 500;
  const message = error?.message || "Request failed";
  const detail = typeof error?.details === "string" ? redactText(error.details) : "";
  const text = detail && !message.includes(detail) ? `${message}: ${detail}` : message;
  const payload = { error: text };
  if (typeof error?.code === "string" && error.code) payload.code = error.code;
  return json(payload, status >= 400 && status < 600 ? status : 500);
}
