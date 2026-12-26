import { NextResponse } from "next/server";
import {
  OPERATOR_LOGIN_PATH,
  createSessionToken,
  isSecureRequest,
  operatorGateDecision,
  operatorPassword,
  passwordMatches,
  sessionCookie,
} from "./lib/operator-gate.mjs";
import { loginPage } from "./lib/operator-gate-html.mjs";
import { PAGE_VERSION_HEADER, pageVersion } from "./lib/page-version.mjs";

function baseHeaders() {
  return {
    "Cache-Control": "no-store",
    "Permissions-Policy": "microphone=(self), camera=()",
    "Referrer-Policy": "no-referrer",
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
  };
}

function respond(status, headers, body) {
  return new NextResponse(body, {
    status,
    headers: { ...baseHeaders(), [PAGE_VERSION_HEADER]: pageVersion(), ...headers },
  });
}

function jsonError(status, message) {
  return respond(status, { "Content-Type": "application/json; charset=utf-8" }, JSON.stringify({ error: message }));
}

function loginResponse(error = "", status = 200) {
  return respond(status, { "Content-Type": "text/html; charset=utf-8" }, loginPage(error));
}

function redirectTarget(request) {
  const url = new URL(request.url);
  const host = request.headers.get("host") || url.host;
  const secure = isSecureRequest(request.headers, request.url, process.env);
  return `${secure ? "https" : "http"}://${host}/`;
}

export async function proxy(request) {
  const url = new URL(request.url);
  const pathname = url.pathname;
  const password = operatorPassword(process.env);
  const decision = operatorGateDecision({
    method: request.method,
    pathname,
    headers: request.headers,
    env: process.env,
  });

  if (decision.action === "logout") {
    const response = respond(303, {
      Location: redirectTarget(request),
      "Set-Cookie": sessionCookie("", { secure: isSecureRequest(request.headers, request.url, process.env), maxAge: 0 }),
    }, "");
    return response;
  }

  if (decision.action === "deny") {
    if (decision.reason === "legacy-disabled") {
      if (pathname.startsWith("/api/")) return jsonError(404, "Not found.");
      return respond(404, { "Content-Type": "text/plain; charset=utf-8" }, "Not found.");
    }
    if (decision.reason === "person-login-secret-missing" || decision.reason === "unconfigured") {
      const message = "Sign-in is not set up yet. Ask whoever runs this server to finish setup.";
      if (pathname.startsWith("/api/")) return jsonError(503, message);
      return respond(503, { "Content-Type": "text/plain; charset=utf-8" }, message);
    }
    if (decision.reason === "api-unauthorized") return jsonError(401, "Sign in to continue.");
    return respond(401, { "Content-Type": "text/plain; charset=utf-8" }, "Sign in to continue.");
  }

  if (decision.action === "login") {
    if (pathname === OPERATOR_LOGIN_PATH && request.method === "POST") {
      const contentType = String(request.headers.get("content-type") ?? "");
      let submitted = "";
      try {
        if (contentType.includes("application/json")) {
          const body = await request.json();
          submitted = String(body?.password ?? "");
        } else {
          const raw = await request.text();
          submitted = new URLSearchParams(raw).get("password") ?? "";
        }
      } catch {
        submitted = "";
      }
      if (!passwordMatches(submitted, password)) {
        return loginResponse("Wrong password. Try again.", 401);
      }
      const token = createSessionToken(password);
      const secure = isSecureRequest(request.headers, request.url, process.env);
      return respond(303, {
        Location: redirectTarget(request),
        "Set-Cookie": sessionCookie(token, { secure }),
      }, "");
    }
    if (pathname === OPERATOR_LOGIN_PATH && request.method !== "GET") {
      return respond(405, { Allow: "GET, POST", "Content-Type": "text/plain; charset=utf-8" }, "Method not allowed");
    }
    return loginResponse();
  }

  const response = NextResponse.next();
  const headers = baseHeaders();
  for (const [name, value] of Object.entries(headers)) response.headers.set(name, value);
  return response;
}
