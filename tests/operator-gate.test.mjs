import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  OPERATOR_COOKIE,
  createSessionToken,
  isLocalDirectRequest,
  isSecureRequest,
  isWebhookPath,
  operatorGateDecision,
  parseCookieHeader,
  passwordMatches,
  sessionCookie,
  verifySessionToken,
} from "../lib/operator-gate.mjs";

function headers(values = {}) {
  const normalized = new Map(Object.entries(values).map(([key, value]) => [key.toLowerCase(), value]));
  return {
    get(name) {
      return normalized.get(String(name).toLowerCase()) ?? null;
    },
  };
}

test("operator sessions are signed, expire, and reject tampering", () => {
  const password = "test-operator-password";
  const now = 1_800_000_000_000;
  const token = createSessionToken(password, now);
  assert.equal(verifySessionToken(token, password, now), true);
  assert.equal(verifySessionToken(token, "wrong-password", now), false);
  assert.equal(verifySessionToken(token, password, now + 13 * 60 * 60 * 1000), false);
  assert.equal(verifySessionToken(`${token}x`, password, now), false);
  assert.equal(passwordMatches("test-operator-password", password), true);
  assert.equal(passwordMatches("wrong", password), false);
  assert.equal(passwordMatches("", password), false);
});

test("operator cookie is HttpOnly and Secure on HTTPS", () => {
  const cookie = sessionCookie("token", { secure: true });
  assert.match(cookie, new RegExp(`^${OPERATOR_COOKIE}=token;`));
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Lax/);
  assert.match(cookie, /Secure/);
  assert.equal(parseCookieHeader(cookie)["cc_operator_session"], "token");
  assert.doesNotMatch(sessionCookie("token", { secure: false }), /Secure/);
});

test("operator gate fails closed on a hosted host when the password is missing", () => {
  const hosted = headers({ host: "desk.example.com" });
  assert.equal(isLocalDirectRequest(hosted), false);
  const decision = operatorGateDecision({
    method: "GET",
    pathname: "/",
    headers: hosted,
    env: {},
  });
  assert.equal(decision.action, "deny");
  assert.equal(decision.reason, "unconfigured");
  const api = operatorGateDecision({
    method: "GET",
    pathname: "/api/state",
    headers: hosted,
    env: {},
  });
  assert.equal(api.action, "deny");
});

test("operator gate allows direct localhost development without a password", () => {
  const local = headers({ host: "127.0.0.1:3013" });
  assert.equal(isLocalDirectRequest(local, {}), true);
  const decision = operatorGateDecision({
    method: "GET",
    pathname: "/",
    headers: local,
    env: {},
  });
  assert.equal(decision.action, "allow");
  assert.equal(decision.reason, "local-dev");

  // Next sets x-forwarded-host to the local Host itself; that still counts as local.
  assert.equal(
    isLocalDirectRequest(headers({ host: "127.0.0.1:3013", "x-forwarded-host": "127.0.0.1:3013" }), {}),
    true,
  );

  const proxied = headers({ host: "127.0.0.1:3013", "x-forwarded-host": "desk.example.com" });
  assert.equal(isLocalDirectRequest(proxied, {}), false);
  assert.equal(
    isLocalDirectRequest(headers({ host: "127.0.0.1:3013", "x-forwarded-for": "203.0.113.5" }), {}),
    false,
  );

  // Production builds/start never take the local-dev bypass without a password.
  const production = { NODE_ENV: "production" };
  assert.equal(isLocalDirectRequest(local, production), false);
  const productionDecision = operatorGateDecision({ method: "GET", pathname: "/", headers: local, env: production });
  assert.equal(productionDecision.action, "deny");
  assert.equal(productionDecision.reason, "unconfigured");

  // An Edge Compute runtime can never take the local-dev bypass, even if a
  // request claims a localhost Host header.
  const edge = { TELNYX_RUNTIME_BINDINGS: "[]" };
  assert.equal(isLocalDirectRequest(local, edge), false);
  const edgeDecision = operatorGateDecision({ method: "GET", pathname: "/", headers: local, env: edge });
  assert.equal(edgeDecision.action, "deny");
  assert.equal(edgeDecision.reason, "unconfigured");
});

test("hosted cookies are Secure even when the proxy strips the proto header", () => {
  const hosted = headers({ host: "desk.example.com" });
  assert.equal(isSecureRequest(hosted, "http://internal", {}), true);
  assert.equal(isSecureRequest(headers({ host: "127.0.0.1:3013" }), "http://127.0.0.1:3013/", {}), false);
  assert.equal(isSecureRequest(headers({ host: "127.0.0.1:3013" }), "http://127.0.0.1:3013/", { TELNYX_RUNTIME_BINDINGS: "[]" }), true);
});

test("operator gate requires login on hosted hosts and admits a valid session", () => {
  const password = "test-operator-password";
  const hosted = headers({ host: "desk.example.com", accept: "text/html" });
  const env = { CC_OPERATOR_PASSWORD: password };

  const page = operatorGateDecision({ method: "GET", pathname: "/", headers: hosted, env });
  assert.equal(page.action, "login");

  const api = operatorGateDecision({ method: "GET", pathname: "/api/state", headers: hosted, env });
  assert.equal(api.action, "deny");
  assert.equal(api.reason, "api-unauthorized");

  const token = createSessionToken(password);
  const authed = headers({
    host: "desk.example.com",
    cookie: `${OPERATOR_COOKIE}=${encodeURIComponent(token)}`,
  });
  const allowed = operatorGateDecision({ method: "GET", pathname: "/api/state", headers: authed, env });
  assert.equal(allowed.action, "allow");
  assert.equal(allowed.reason, "session");
});

test("operator gate keeps only health and Telnyx webhook POSTs reachable without login", () => {
  assert.equal(isWebhookPath("/api/telnyx/voice/webhook"), true);
  assert.equal(isWebhookPath("/api/telnyx/fax/webhook"), false);
  assert.equal(isWebhookPath("/api/telnyx/messaging/webhook"), true);
  assert.equal(isWebhookPath("/api/telnyx/setup"), false);
  assert.equal(isWebhookPath("/api/softphone/relay-events"), true);

  const hosted = headers({ host: "desk.example.com" });
  const env = { CC_OPERATOR_PASSWORD: "test-operator-password" };
  for (const pathname of ["/health", "/health/liveness", "/health/readiness", "/api/health"]) {
    const decision = operatorGateDecision({ method: "GET", pathname, headers: hosted, env });
    assert.equal(decision.action, "allow");
    assert.equal(decision.reason, "health");
  }
  const webhook = operatorGateDecision({
    method: "POST",
    pathname: "/api/telnyx/voice/webhook",
    headers: hosted,
    env,
  });
  assert.equal(webhook.action, "allow");
  assert.equal(webhook.reason, "webhook");

  const getWebhook = operatorGateDecision({
    method: "GET",
    pathname: "/api/telnyx/voice/webhook",
    headers: hosted,
    env,
  });
  assert.equal(getWebhook.action, "deny");
  const relayPost = operatorGateDecision({
    method: "POST",
    pathname: "/api/softphone/relay-events",
    headers: hosted,
    env,
  });
  assert.equal(relayPost.action, "allow");
  assert.equal(relayPost.reason, "webhook");
  const relayGet = operatorGateDecision({
    method: "GET",
    pathname: "/api/softphone/relay-events",
    headers: hosted,
    env,
  });
  assert.equal(relayGet.action, "deny");
});

test("proxy and health route are wired into the app", async () => {
  const proxy = await readFile("proxy.js", "utf8");
  const health = await readFile("app/health/route.js", "utf8");
  const readiness = await readFile("app/health/readiness/route.js", "utf8");
  const liveness = await readFile("app/health/liveness/route.js", "utf8");
  assert.match(proxy, /operatorGateDecision/);
  assert.match(proxy, /sessionCookie/);
  assert.match(proxy, /Permissions-Policy/);
  assert.match(health, /ok: true/);
  assert.match(readiness, /ok: true/);
  assert.match(liveness, /ok: true/);
});
