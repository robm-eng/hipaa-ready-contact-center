// Site side of every press: one cookie signature check, one body, one
// app.press trip, the answer with its status and words, then audit and press
// report lines. No question is asked from here.
import { personLoginEnabled } from "./access.mjs";
import {
  accessTokenFromRequest,
  errorJson,
} from "./access-http.mjs";
import { verifyUserSessionToken } from "./operator-gate.mjs";
import { auditRequest, json, requireViewer, errorResponse } from "./viewer.mjs";
import {
  REQUEST_NOT_CONFIRMED_MESSAGE,
  REQUEST_NOT_SENT_MESSAGE,
} from "./refusal-messages.mjs";
import { ensureApp } from "./center/app.mjs";
import {
  recordCallPressReceived,
  recordCallPressRefusal,
} from "./call-press.mjs";
import {
  msNumber,
  msSince,
  nowMs,
  pressTiming,
  serverTimingHeader,
} from "./timing.mjs";

function auditEntries(spec, result) {
  const source = spec?.audit;
  if (!source) return [];
  const value = typeof source === "function" ? source(result) : source;
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function failureEntries(spec, result) {
  const source = spec?.auditFailure;
  if (!source) return [];
  const value = typeof source === "function" ? source(result) : source;
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

function runAudit(viewer, request, entries) {
  for (const entry of entries) {
    if (!entry?.action) continue;
    queueMicrotask(() => {
      void auditRequest(
        viewer,
        request,
        entry.action,
        entry.resource ?? null,
        entry.detail ?? null,
      ).catch(() => {});
    });
  }
}

export async function pressRoute(request, build) {
  const routeStartedAt = nowMs();
  const metrics = {
    "site-total": 0,
    "session-check": 0,
    "center-trip": 0,
    "center-reused": 0,
    "front-total": 0,
    "center": 0,
    "center-method": 0,
    "storage-count": 0,
    "storage-ms": 0,
    "sql-count": 0,
    "sql-ms": 0,
    "write-count": 0,
    "write-ms": 0,
    "sound-delivery": 0,
    "page-build": 0,
  };
  const finish = (response) => {
    metrics["site-total"] = msSince(routeStartedAt);
    try {
      response.headers.set("Server-Timing", serverTimingHeader(metrics));
    } catch {
      /* timing never blocks the answer */
    }
    return response;
  };
  let sessionId = null;
  let viewer = null;
  if (personLoginEnabled()) {
    const token = accessTokenFromRequest(request);
    if (!token) return finish(errorJson(401, "SIGNED_OUT", "Sign in to continue."));
    const verified = verifyUserSessionToken(token, process.env, Date.now());
    if (!verified.ok) return finish(errorJson(401, "SIGNED_OUT", "Sign in to continue."));
    sessionId = verified.sessionId;
  } else {
    const resolved = await requireViewer(request);
    if (resolved instanceof Response) return finish(resolved);
    viewer = resolved;
  }
  metrics["session-check"] = msSince(routeStartedAt);
  let spec = null;
  let pressAction = null;
  let initialAgent = null;
  try {
    const body = await request.json().catch(() => ({}));
    spec = await build({ request, body, viewer, sessionId });
    if (spec instanceof Response) return finish(spec);
    if (!spec || typeof spec !== "object") {
      throw Object.assign(new Error("Request failed"), { status: 400 });
    }
    pressAction = spec.pressAction ?? null;
    initialAgent = spec.pressAgentId ?? body.agentId ?? viewer?.agentId ?? null;
    if (pressAction) {
      recordCallPressReceived({
        viewer,
        action: pressAction,
        agentId: initialAgent,
        pressId: body.pressId,
      });
    }
    const app = await ensureApp();
    const pressStartedAt = nowMs();
    const result = await app.press({
      sessionId,
      viewer,
      action: spec.permission ?? spec.action ?? null,
      agentId: spec.agentId ?? null,
      pressId: body.pressId ?? null,
      event: spec.event,
    });
    const pressMs = msSince(pressStartedAt);
    const timing = pressTiming(result);
    if (timing) {
      metrics["center-trip"] = msNumber(timing.centerTrip);
      metrics["center-reused"] = timing.reused ? 1 : 0;
      metrics["front-total"] = msNumber(timing.front);
      metrics["center"] = msNumber(timing["center"]);
      metrics["center-method"] = msNumber(timing.method);
      metrics["storage-count"] = msNumber(timing.storageCalls);
      metrics["storage-ms"] = msNumber(timing.storageMs);
      metrics["sql-count"] = msNumber(timing.sqlCalls);
      metrics["sql-ms"] = msNumber(timing.sqlMs);
      metrics["write-count"] = msNumber(timing.writes);
      metrics["write-ms"] = msNumber(timing.writeMs);
      metrics["sound-delivery"] = msNumber(timing.sound);
      metrics["page-build"] = msNumber(timing.page);
    } else {
      metrics["center"] = msNumber(pressMs);
      metrics["center-method"] = msNumber(pressMs);
    }
    const actor = viewer ?? result?.actor ?? null;
    if (!result?.ok) {
      const status = Number.isInteger(result?.status) && result.status >= 400 ? result.status : 500;
      if (pressAction) {
        recordCallPressRefusal({
          viewer: actor,
          request,
          action: pressAction,
          agentId: result?.agentId ?? initialAgent,
          status,
          code: typeof result?.code === "string" ? result.code : "",
          refused: status === 403,
          errorMessage: typeof result?.message === "string" ? result.message : "",
        });
      }
      runAudit(actor, request, failureEntries(spec, result));
      const payload = { error: result?.message || "Request failed" };
      if (typeof result?.code === "string" && result.code) payload.code = result.code;
      if (result?.state && typeof result.state === "object") payload.state = result.state;
      return finish(json(payload, status));
    }
    let response;
    if (typeof spec.respond === "function") {
      const out = spec.respond(result);
      const status = Number.isInteger(out?.status) ? out.status : 200;
      const body = out?.body ?? out;
      response = json(body === null || body === undefined ? { ok: true } : body, status);
    } else {
      response = json(result.state ?? { ok: true });
    }
    runAudit(actor, request, auditEntries(spec, result));
    return finish(response);
  } catch (error) {
    const rawStatus = Number.isInteger(error?.status) ? error.status : 500;
    const code = typeof error?.code === "string" ? error.code : "";
    const notSent = code === "CENTER_TIMEOUT" || code === "CENTER_UNAVAILABLE";
    // A 5xx (or unreadable 2xx) answer from the Center may still have saved
    // the change. Never tell staff it did not go through.
    const unconfirmed =
      code === "CENTER_BAD_RESPONSE" || code.startsWith("CENTER_HTTP_5");
    const status = rawStatus;
    if (pressAction) {
      recordCallPressRefusal({
        viewer,
        request,
        action: pressAction,
        agentId: initialAgent,
        status,
        code,
        refused: status === 403,
        errorMessage: typeof error?.message === "string" ? error.message : "",
      });
    }
    runAudit(viewer, request, failureEntries(spec, error));
    if (notSent || unconfirmed) {
      const payload = {
        error: notSent ? REQUEST_NOT_SENT_MESSAGE : REQUEST_NOT_CONFIRMED_MESSAGE,
      };
      if (code) payload.code = code;
      return finish(json(payload, status));
    }
    return finish(errorResponse(error));
  }
}
