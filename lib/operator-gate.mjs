import crypto from "node:crypto";
import { personLoginEnabled } from "./access.mjs";
import { copyOfLive } from "./copy-guard.mjs";

export const OPERATOR_COOKIE = "cc_operator_session";
export const OPERATOR_SESSION_TTL_SECONDS = 12 * 60 * 60;
export const OPERATOR_WEBHOOK_PATHS = [
  "/api/telnyx/voice/webhook",
  "/api/telnyx/fax/webhook",
  "/api/telnyx/messaging/webhook",
  "/api/softphone/relay-events",
];
export const OPERATOR_PUBLIC_PATHS = [
  "/health",
  "/health/liveness",
  "/health/readiness",
  "/api/health",
];
export const OPERATOR_LOGIN_PATH = "/__login";
export const OPERATOR_LOGOUT_PATH = "/__logout";
// User-account login/logout API routes (D13). Login must be reachable before a
// session exists; the route itself enforces throttling and password checks.
export const OPERATOR_AUTH_PATHS = ["/api/auth/login"];

function sha256(value) {
  return crypto.createHash("sha256").update(String(value ?? "")).digest();
}

export function operatorPassword(env = process.env) {
  return String(env.CC_OPERATOR_PASSWORD ?? "").trim();
}

// First-admin setup password. On a test copy (COPY_OF_LIVE=1) it is the copy's
// own COPY_SETUP_PASSWORD, never the shared site password. Live is unchanged.
export function firstAdminSetupPassword(env = process.env) {
  if (copyOfLive(env)) return String(env.COPY_SETUP_PASSWORD ?? "").trim();
  return operatorPassword(env);
}

// Compare shared passwords with a slow scrypt derivation so online guessing
// costs CPU even before the login slow-down. The salt is fixed because the
// expected password lives in an environment variable, not a password table.
function sharedPasswordKey(value) {
  return crypto.scryptSync(String(value ?? ""), "aie-operator-password-v1", 32);
}

export function passwordMatches(candidate, expected) {
  if (!expected) return false;
  return crypto.timingSafeEqual(sharedPasswordKey(candidate), sharedPasswordKey(expected));
}

function sessionKey(password) {
  return crypto.createHash("sha256").update(`aie-operator-session-v1:${password}`).digest();
}

export function createSessionToken(password, now = Date.now()) {
  const expires = Math.floor(now / 1000) + OPERATOR_SESSION_TTL_SECONDS;
  const payload = String(expires);
  const signature = crypto.createHmac("sha256", sessionKey(password)).update(payload).digest("base64url");
  return `${payload}.${signature}`;
}

export function verifySessionToken(token, password, now = Date.now()) {
  if (!password || typeof token !== "string") return false;
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) return false;
  if (!/^\d+$/.test(payload)) return false;
  const expires = Number(payload);
  if (!Number.isSafeInteger(expires) || expires * 1000 <= now) return false;
  const expected = crypto.createHmac("sha256", sessionKey(password)).update(payload).digest("base64url");
  const got = Buffer.from(signature);
  const want = Buffer.from(expected);
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

export function parseCookieHeader(header) {
  const cookies = {};
  for (const part of String(header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    if (!name) continue;
    try {
      cookies[name] = decodeURIComponent(value);
    } catch {
      cookies[name] = value;
    }
  }
  return cookies;
}

// ---- User session tokens (D13) -------------------------------------------
// Stateless signed token: u1.<sessionId>.<expiresEpochSeconds>.<hmac>.
// The signature lets the proxy admit or reject a session without a database
// call; requireViewer then checks auth_sessions for expiry and revocation.
export const PUBLIC_SESSION_FALLBACK = "aie-user-session-dev-fallback";
const warnedSecretSources = new Set();

function warnSecretFallback(source, message) {
  if (warnedSecretSources.has(source)) return;
  warnedSecretSources.add(source);
  console.warn(
    JSON.stringify({
      ts: new Date().toISOString(),
      level: "warn",
      msg: "session_secret_fallback",
      source,
      message,
    }),
  );
}

export function configuredSessionSecret(env = process.env) {
  const raw = String(env.CC_SESSION_SECRET ?? "").trim();
  if (!raw) return { secret: "", source: "missing" };
  if (raw === PUBLIC_SESSION_FALLBACK) return { secret: "", source: "public_fallback" };
  return { secret: raw, source: "explicit" };
}

export function sessionSecretProblem(env = process.env) {
  if (!personLoginEnabled(env)) return null;
  const configured = configuredSessionSecret(env);
  if (configured.source === "public_fallback") return "public_fallback";
  if (configured.source !== "explicit") return "missing";
  return null;
}

// Called before any server instance listens. Person sign-in must not start
// without a private session secret; legacy shared-password mode may still
// start without one, but never falls back to a public constant.
export function assertStartupSecrets(env = process.env) {
  const problem = sessionSecretProblem(env);
  if (!problem) return;
  const error = new Error(
    "Person login needs a private CC_SESSION_SECRET (missing or public fallback). Refusing to start.",
  );
  error.code = "SESSION_SECRET_MISSING";
  error.reason = problem;
  throw error;
}

let ephemeralSessionSecret = null;
export function userSessionSecret(env = process.env) {
  const configured = configuredSessionSecret(env);
  if (configured.source === "explicit") {
    return crypto.createHash("sha256").update(`aie-user-session-v1:${configured.secret}`).digest();
  }
  if (personLoginEnabled(env)) {
    const error = new Error(
      "Person login needs a private CC_SESSION_SECRET (missing or public fallback).",
    );
    error.code = "SESSION_SECRET_MISSING";
    error.reason = configured.source;
    throw error;
  }
  if (configured.source === "public_fallback") {
    warnSecretFallback(
      "public_fallback_ignored",
      "CC_SESSION_SECRET equals the retired public dev fallback; ignoring it.",
    );
  }
  const password = operatorPassword(env);
  if (password) {
    warnSecretFallback(
      "operator_password",
      "CC_SESSION_SECRET is missing; deriving the session secret from CC_OPERATOR_PASSWORD. Set CC_SESSION_SECRET.",
    );
    return crypto.createHash("sha256").update(`aie-user-session-v1:${password}`).digest();
  }
  if (!ephemeralSessionSecret) {
    ephemeralSessionSecret = crypto.randomBytes(32).toString("base64url");
  }
  warnSecretFallback(
    "ephemeral",
    "CC_SESSION_SECRET is missing; using a per-process random session secret. Set CC_SESSION_SECRET.",
  );
  return crypto.createHash("sha256").update(`aie-user-session-v1:${ephemeralSessionSecret}`).digest();
}

function userTokenSignature(payload, env) {
  return crypto.createHmac("sha256", userSessionSecret(env)).update(payload).digest("base64url");
}

export function createUserSessionToken({ sessionId, expiresAtMs } = {}, env = process.env) {
  if (!sessionId) throw new Error("sessionId required");
  const expires = Math.floor(Number(expiresAtMs) / 1000);
  const payload = `u1.${sessionId}.${expires}`;
  return `${payload}.${userTokenSignature(payload, env)}`;
}

export function verifyUserSessionToken(token, env = process.env, now = Date.now()) {
  if (typeof token !== "string" || !token.startsWith("u1.")) return { ok: false, reason: "not_user_token" };
  const parts = token.split(".");
  if (parts.length !== 4) return { ok: false, reason: "invalid_token" };
  const [prefix, sessionId, expiresRaw, signature] = parts;
  if (prefix !== "u1" || !sessionId || !/^\d+$/.test(expiresRaw)) return { ok: false, reason: "invalid_token" };
  const expires = Number(expiresRaw);
  if (!Number.isSafeInteger(expires)) return { ok: false, reason: "invalid_token" };
  const payload = `u1.${sessionId}.${expiresRaw}`;
  let expected;
  try {
    expected = userTokenSignature(payload, env);
  } catch (error) {
    return { ok: false, reason: error?.code === "SESSION_SECRET_MISSING" ? "secret_missing" : "invalid_token" };
  }
  const got = Buffer.from(signature);
  const want = Buffer.from(expected);
  if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) {
    return { ok: false, reason: "invalid_signature" };
  }
  // Signature first; the stored session record decides expiry and revocation.
  return {
    ok: true,
    sessionId,
    expiresAtMs: expires * 1000,
    expired: expires * 1000 <= now,
  };
}

export function sessionFromHeaders(headers, password, now = Date.now(), env = process.env) {
  const cookies = parseCookieHeader(headers.get("cookie"));
  const token = cookies[OPERATOR_COOKIE];
  if (!token) return false;
  if (password && verifySessionToken(token, password, now)) return true;
  return verifyUserSessionToken(token, env, now).ok;
}

function hostnameFromValue(value) {
  const host = String(value ?? "").split(",")[0].trim().toLowerCase();
  if (!host) return "";
  if (host.startsWith("[")) {
    const end = host.indexOf("]");
    return end === -1 ? host : host.slice(0, end + 1);
  }
  return host.split(":")[0];
}

function isLocalHostname(headers) {
  return ["localhost", "127.0.0.1", "[::1]"].includes(hostnameFromValue(headers.get("host")));
}

function isLoopbackForwardedFor(value) {
  const first = String(value ?? "").split(",")[0].trim().toLowerCase().replace(/^\[|\]$/g, "");
  return ["127.0.0.1", "::1", "localhost"].includes(first);
}

export function isLocalDirectRequest(headers, env = process.env) {
  if (env.TELNYX_RUNTIME_BINDINGS || env.EC_SQLDB_ROUTER_URL) return false;
  // Production always requires the operator password. Local `next dev` runs
  // with NODE_ENV=development; npm start sets production in Next's server.
  if (env.NODE_ENV === "production") return false;
  if (!isLocalHostname(headers)) return false;
  if (["cf-ray", "cf-connecting-ip", "forwarded"].some((name) => headers.get(name))) return false;
  // Next itself sets x-forwarded-host to the Host header, so accept it only
  // when it still points at loopback; a proxy forwarding a public host is denied.
  const forwardedHost = headers.get("x-forwarded-host");
  if (forwardedHost && !["localhost", "127.0.0.1", "[::1]"].includes(hostnameFromValue(forwardedHost))) {
    return false;
  }
  const forwardedFor = headers.get("x-forwarded-for");
  if (forwardedFor && !isLoopbackForwardedFor(forwardedFor)) return false;
  return true;
}

export function isWebhookPath(pathname) {
  return OPERATOR_WEBHOOK_PATHS.includes(pathname);
}

export function isPublicPath(pathname) {
  return OPERATOR_PUBLIC_PATHS.includes(pathname);
}

const PERSON_LEGACY_PATHS = [OPERATOR_LOGIN_PATH, OPERATOR_LOGOUT_PATH, "/api/auth/login", "/api/auth/logout"];

function accessSessionFromHeaders(headers, env, now) {
  const cookies = parseCookieHeader(headers?.get?.("cookie"));
  const token = cookies.cc_access_session;
  if (!token) return false;
  return verifyUserSessionToken(token, env, now).ok;
}

export function operatorGateDecision({ method, pathname, headers, env = process.env, now = Date.now() }) {
  if (personLoginEnabled(env)) {
    if (sessionSecretProblem(env)) {
      return { action: "deny", reason: "person-login-secret-missing" };
    }
    if (isWebhookPath(pathname) && method === "POST") return { action: "allow", reason: "webhook" };
    if (isPublicPath(pathname)) return { action: "allow", reason: "health" };
    if (PERSON_LEGACY_PATHS.includes(pathname)) return { action: "deny", reason: "legacy-disabled" };
    if (pathname.startsWith("/api/auth/") || pathname === "/api/people") {
      return { action: "allow", reason: "person-auth-api" };
    }
    if (accessSessionFromHeaders(headers, env, now)) return { action: "allow", reason: "access-session" };
    if (pathname.startsWith("/api/")) return { action: "deny", reason: "api-unauthorized" };
    if (method === "GET" || method === "HEAD") return { action: "allow", reason: "person-login-page" };
    return { action: "deny", reason: "unauthorized" };
  }

  if (isWebhookPath(pathname) && method === "POST") return { action: "allow", reason: "webhook" };
  if (isPublicPath(pathname)) return { action: "allow", reason: "health" };
  if (pathname === OPERATOR_LOGOUT_PATH) return { action: "logout", reason: "logout" };

  if (OPERATOR_AUTH_PATHS.includes(pathname) && method === "POST") {
    return { action: "allow", reason: "auth-api" };
  }

  const password = operatorPassword(env);
  if (sessionFromHeaders(headers, password, now, env)) return { action: "allow", reason: "session" };
  if (!password && isLocalDirectRequest(headers, env)) return { action: "allow", reason: "local-dev" };
  if (!password) return { action: "deny", reason: "unconfigured" };

  if (pathname === OPERATOR_LOGIN_PATH) return { action: "login", reason: "login-page" };

  if (pathname.startsWith("/api/")) return { action: "deny", reason: "api-unauthorized" };
  if (method === "GET" && (pathname === "/" || String(headers.get("accept") ?? "").includes("text/html"))) {
    return { action: "login", reason: "login-page" };
  }
  return { action: "deny", reason: "unauthorized" };
}

export function isSecureRequest(headers, url = "", env = process.env) {
  const proto = String(headers.get("x-forwarded-proto") ?? "").split(",")[0].trim().toLowerCase();
  if (proto) return proto === "https";
  if (String(url).startsWith("https://")) return true;
  // Hosted/proxied requests always get a Secure cookie even if the proxy strips
  // the forwarded-proto header. Only a direct localhost request may omit it.
  return !isLocalDirectRequest(headers, env);
}

export function sessionCookie(token, { secure = false, maxAge = OPERATOR_SESSION_TTL_SECONDS } = {}) {
  const parts = [
    `${OPERATOR_COOKIE}=${encodeURIComponent(token)}`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${maxAge}`,
  ];
  if (secure) parts.push("Secure");
  return parts.join("; ");
}
