// HTTP edge helpers for the new person sign-in and People routes.
// Screens talk to these routes with the separate cc_access_session cookie.
// The old shared-password / cc_operator_session flow is left untouched.
import {
  SESSION_WARN_MS,
  checkAccess,
  isLocked,
  permissionsForRole,
  publicPerson,
  roleRecord,
} from "./access.mjs";
import {
  createUserSessionToken,
  isSecureRequest,
  parseCookieHeader,
  verifyUserSessionToken,
} from "./operator-gate.mjs";
import { requestIp } from "./auth.mjs";
import { ensurePeopleReady, staffStateFor } from "./people.mjs";

export const ACCESS_COOKIE = "cc_access_session";

export { requestIp };

export function jsonResponse(data, status = 200, headers = {}) {
  return Response.json(data, {
    status,
    headers: { "Cache-Control": "private, no-store", ...headers },
  });
}

export function errorJson(status, code, message, extra = {}) {
  return jsonResponse({ ok: false, error: message, code, ...extra }, status);
}

export async function readJsonBody(request) {
  const type = String(request.headers.get("content-type") ?? "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (type !== "application/json") {
    throw Object.assign(new Error("That request could not be sent. Try again."), {
      status: 415,
      code: "JSON_REQUIRED",
    });
  }
  const text = await request.text();
  if (!text) return {};
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw Object.assign(new Error("That request could not be read. Try again."), {
      status: 400,
      code: "INVALID_JSON",
    });
  }
  return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
}

// Person API routes read JSON only and return a ready error response when the
// body is missing, not JSON, or malformed. Legacy /api/auth/login keeps its
// own form parser and does not use this helper.
export async function readJsonBodyOrError(request) {
  try {
    return { body: await readJsonBody(request), response: null };
  } catch (error) {
    return {
      body: null,
      response: errorJson(
        Number.isInteger(error?.status) ? error.status : 400,
        error?.code || "INVALID_JSON",
        error?.message || "That request could not be read. Try again.",
      ),
    };
  }
}

// Cookie-mutating person routes refuse requests a browser marks as coming
// from another site. Cross-site HTML forms carry the poster's Origin and
// cross-site fetch carries Sec-Fetch-Site, so login CSRF and form bodies are
// stopped before a cookie can be set. Non-browser clients that send neither
// header still have to send JSON (see readJsonBody).
function firstHeaderValue(value) {
  return String(value ?? "").split(",")[0].trim();
}

function expectedOrigin(request) {
  const url = new URL(request.url);
  const forwardedProto = firstHeaderValue(request.headers.get("x-forwarded-proto")).toLowerCase();
  const host = firstHeaderValue(request.headers.get("host")) || url.host;
  const proto = forwardedProto || url.protocol.replace(/:$/, "");
  return `${proto}://${host}`;
}

export function crossOriginError(request) {
  const fetchSite = firstHeaderValue(request.headers.get("sec-fetch-site")).toLowerCase();
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return errorJson(403, "CROSS_ORIGIN", "Cross-site requests are not allowed.");
  }
  const origin = firstHeaderValue(request.headers.get("origin"));
  if (origin) {
    let originValue = "null";
    try {
      originValue = new URL(origin).origin;
    } catch {
      originValue = "null";
    }
    if (originValue !== expectedOrigin(request)) {
      return errorJson(403, "CROSS_ORIGIN", "Cross-site requests are not allowed.");
    }
  }
  return null;
}

// Global sign-in slow-down: wait before replying to non-locked attempts once
// recent failures across all usernames reach LOGIN_MAX_GLOBAL.
export async function applySlowdown(result) {
  const ms = Number(result?.slowdownMs);
  if (Number.isFinite(ms) && ms > 0) {
    await new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export function accessTokenFromRequest(request) {
  const cookies = parseCookieHeader(request?.headers?.get?.("cookie"));
  return cookies[ACCESS_COOKIE] || null;
}

export function makeAccessToken(session) {
  return createUserSessionToken(
    { sessionId: session.id, expiresAtMs: Date.parse(session.expires_at) },
    process.env,
  );
}

export function accessCookieHeader(request, token, expiresAt, now) {
  const secure = isSecureRequest(request.headers, request.url, process.env);
  const seconds = Math.floor((Date.parse(expiresAt) - now) / 1000);
  const parts = [
    `${ACCESS_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${Math.max(1, Number.isFinite(seconds) ? seconds : 1)}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

export function clearAccessCookieHeader(request) {
  const secure = isSecureRequest(request.headers, request.url, process.env);
  const parts = [
    `${ACCESS_COOKIE}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}

function denied(status, code, message) {
  return { ok: false, status, code, message };
}

// Resolves the new access cookie to the live person and session. Removed people
// are reported as ACCESS_ENDED before their revoked session is inspected so a
// removal always shows the "Access ended" screen. One Center question reads the
// session, person and staff state together; nothing is written here.
export async function resolveRequestAccess(request, now, options = {}) {
  const token = accessTokenFromRequest(request);
  if (!token) return denied(401, "SIGNED_OUT", "Sign in to continue.");
  const verified = verifyUserSessionToken(token, process.env, now);
  if (!verified.ok) {
    return denied(401, "SIGNED_OUT", "Sign in to continue.");
  }
  const app = await ensurePeopleReady();
  const found = await app.ask("session", { sessionId: verified.sessionId });
  if (!found) return denied(401, "SIGNED_OUT", "Sign in again.");
  const { person, session } = found;
  const permissions = Array.isArray(found.permissions) ? found.permissions : [];
  const roleName = typeof found.role_name === "string" ? found.role_name : "";
  if (!person || !person.active) {
    return denied(401, "ACCESS_ENDED", "Access ended. Your access was removed.");
  }
  const staff = found.staff ?? staffStateFor(person);
  const expires = Date.parse(session.expires_at);
  const expired = !Number.isFinite(expires) || expires <= now;
  if (session.revoked_at || expired) {
    // A person reset or expired while live or in wrap-up may still finish that
    // call. Only the workspace viewer asks for this; auth and People routes do not.
    if (options.allowFinishing && staff.finishingCall) {
      return {
        ok: true,
        person,
        session,
        staff,
        permissions,
        role_name: roleName,
        revoked: Boolean(session.revoked_at),
        expired,
        finishing: true,
      };
    }
    if (session.revoked_at) {
      return denied(401, "SESSION_REVOKED", "Access reset. Sign in again.");
    }
    return denied(401, "SESSION_EXPIRED", "Your session ended. Sign in again.");
  }
  return { ok: true, person, session, staff, permissions, role_name: roleName };
}

export function lockedNow(person, session, now, staff = null) {
  if (!person || !session) return false;
  if (person.must_change_password) return false;
  return isLocked(session, staff ?? staffStateFor(person), now);
}

function roleAccessFields(person, access = null) {
  const roleId = person?.role ?? "";
  const record = roleRecord([], roleId);
  return {
    permissions: Array.isArray(access?.permissions)
      ? access.permissions
      : permissionsForRole([], roleId),
    role_name:
      typeof access?.role_name === "string" && access.role_name
        ? access.role_name
        : record?.name ?? "",
  };
}

export function mePayload(person, session, now, finishing = false, staff = null, access = null) {
  const fields = roleAccessFields(person, access);
  if (finishing) {
    return {
      ok: true,
      signed_in: true,
      finishing: true,
      locked: false,
      must_change_password: false,
      person: publicPerson(person),
      expires_at: session.expires_at,
      idle_at: session.idle_at,
      ending_soon: false,
      ...fields,
    };
  }
  if (lockedNow(person, session, now, staff)) {
    return {
      ok: true,
      signed_in: true,
      locked: true,
      expires_at: session.expires_at,
      ...fields,
    };
  }
  const expires = Date.parse(session.expires_at);
  return {
    ok: true,
    signed_in: true,
    locked: false,
    must_change_password: Boolean(person.must_change_password),
    person: publicPerson(person),
    expires_at: session.expires_at,
    idle_at: session.idle_at,
    ending_soon: Number.isFinite(expires) && expires - now > 0 && expires - now <= SESSION_WARN_MS,
    ...fields,
  };
}

const ACCESS_REASON = {
  signed_out: [401, "ACCESS_ENDED", "Access ended. Your access was removed."],
  revoked: [401, "SESSION_REVOKED", "Access reset. Sign in again."],
  expired: [401, "SESSION_EXPIRED", "Your session ended. Sign in again."],
  must_change_password: [403, "PASSWORD_CHANGE_REQUIRED", "Choose a new password first."],
  locked: [401, "SESSION_LOCKED", "Screen is locked. Enter your password to unlock."],
  role: [403, "FORBIDDEN", "You do not have permission to do that."],
};

export function throttledResponse(verdict) {
  const seconds = Math.max(1, Number(verdict?.retryAfterSeconds) || 1);
  const minutes = Math.max(1, Math.ceil(seconds / 60));
  const message = `Too many wrong passwords. Try again in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
  return jsonResponse(
    {
      ok: false,
      error: message,
      code: "LOGIN_THROTTLED",
      retry_after_seconds: seconds,
    },
    429,
    { "Retry-After": String(seconds) },
  );
}

export function accessDenied(person, session, action, now, staff = null, permissions = null) {
  if (!person || !person.active) {
    return { status: 401, code: "ACCESS_ENDED", message: "Access ended. Your access was removed." };
  }
  if (!session) return { status: 401, code: "SIGNED_OUT", message: "Sign in to continue." };
  const access = checkAccess(person, session, action, now, staff ?? staffStateFor(person), permissions);
  if (access.allow) return null;
  const [status, code, message] = ACCESS_REASON[access.reason] || [
    403,
    "FORBIDDEN",
    "You do not have permission to do that.",
  ];
  return { status, code, message };
}

export function accessDeniedResponse(person, session, action, now, staff = null, permissions = null) {
  const denied = accessDenied(person, session, action, now, staff, permissions);
  if (!denied) return null;
  return errorJson(denied.status, denied.code, denied.message);
}

export function publicPeople(rows) {
  return (rows || []).map(publicPerson);
}
