import { logger } from "./logger.mjs";
import { auditRequest } from "./viewer.mjs";

const PRESS_ACTIONS = new Set(["outbound", "answer"]);
const PRESS_KINDS = new Set(["no_answer", "timeout", "blocked", "gateway"]);
const PRESS_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
export const PRESS_REPORT_LIMIT = 20;
export const PRESS_REPORT_WINDOW_MS = 60000;
const reportHits = new Map();

export function validPressId(value) {
  return typeof value === "string" && PRESS_ID_RE.test(value) ? value : null;
}

function safeAgent(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  return value.trim().replace(/[^A-Za-z0-9_.:-]/g, "_").slice(0, 80);
}

// Validate every field of a browser press report. Anything missing or out of
// range is ignored (returns null), including an unknown/malformed press id.
export function cleanPressReport(body) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const pressId = validPressId(body.pressId);
  const action = PRESS_ACTIONS.has(body.action) ? body.action : null;
  const kind = PRESS_KINDS.has(body.kind) ? body.kind : null;
  const agentId = safeAgent(body.agentId);
  if (!pressId || !action || !kind || !agentId) return null;
  const startedAt = body.startedAt;
  const ms = body.ms;
  if (typeof startedAt !== "number" || !Number.isInteger(startedAt) || startedAt <= 0)
    return null;
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0 || ms > 3600000)
    return null;
  const clean = { pressId, action, agentId, kind, startedAt, ms: Math.round(ms) };
  if (kind === "gateway") {
    const status = body.status;
    if (typeof status !== "number" || !Number.isInteger(status) || status < 100 || status > 599)
      return null;
    clean.status = status;
  }
  return clean;
}

// Rolling one-minute limit per viewer key (20 accepted reports/minute).
export function takePressReportSlot(key, now = Date.now()) {
  const cutoff = now - PRESS_REPORT_WINDOW_MS;
  const hits = (reportHits.get(key) || []).filter((t) => t > cutoff);
  if (hits.length >= PRESS_REPORT_LIMIT) {
    reportHits.set(key, hits);
    return false;
  }
  hits.push(now);
  reportHits.set(key, hits);
  return true;
}

export function resetPressReportLimitsForTests() {
  reportHits.clear();
}

// First thing after sign-in on POST /api/calls: one line so a press can be
// matched to a browser-side report (received) or its absence (never arrived).
export function recordCallPressReceived({
  viewer = null,
  action = null,
  agentId = null,
  pressId = null,
} = {}) {
  if (!PRESS_ACTIONS.has(action)) return false;
  const cleanId = validPressId(pressId);
  if (!cleanId) return false;
  try {
    logger.info("call_press_received", {
      action,
      agentId: safeAgent(agentId),
      pressId: cleanId,
    });
  } catch {
    // Logging must never break the call request.
  }
  return true;
}

// One log line and one audit row for a Call/Answer press whose request got no
// HTTP answer (or never started). Background only; no phone numbers.
export function recordCallPressUnanswered({ viewer, request, report } = {}) {
  const clean = cleanPressReport(report);
  if (!clean) return false;
  const detail =
    `agent=${clean.agentId} press=${clean.pressId} kind=${clean.kind} ms=${clean.ms}` +
    (clean.status ? ` status=${clean.status}` : "");
  void Promise.resolve()
    .then(() => {
      try {
        logger.warn("call_press_unanswered", clean);
      } catch {
        // Logging must never break the reply.
      }
      return auditRequest(viewer, request, "call.press_unanswered", null, detail);
    })
    .catch(() => {});
  return true;
}

function safeCode(status, code) {
  if (typeof code === "string" && code.trim()) {
    return code.trim().replace(/[^A-Za-z0-9_]/g, "_").slice(0, 60);
  }
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 400) return "BAD_REQUEST";
  return status >= 500 ? "FAILED" : "REFUSED";
}

// One log line and one audit row for a refused or failed Call (outbound) or
// Answer press. Runs after the reply is built so the answer never waits on
// the database. No phone numbers, destination, or secret values are recorded.
export function recordCallPressRefusal({
  viewer,
  request,
  action,
  agentId = null,
  status = 500,
  code = "",
  refused = false,
  errorMessage = "",
} = {}) {
  if (!PRESS_ACTIONS.has(action)) return;
  const safeStatus = Number.isInteger(status) && status >= 400 ? status : 500;
  const finalCode = safeCode(safeStatus, code);
  const safeAgent = typeof agentId === "string" && agentId ? agentId.slice(0, 80) : null;
  const safeMessage =
    typeof errorMessage === "string" && errorMessage.trim()
      ? errorMessage.trim().slice(0, 300)
      : "";
  const auditAction = `call.${action}_${refused ? "refused" : "failed"}`;
  const detail = `agent=${safeAgent ?? "unknown"} status=${safeStatus} code=${finalCode}`;
  void Promise.resolve()
    .then(() => {
      try {
        logger.warn("call_press_refused", {
          action,
          agentId: safeAgent,
          code: finalCode,
          status: safeStatus,
          ...(safeMessage ? { errorMessage: safeMessage } : {}),
        });
      } catch {
        // Logging must never break the reply.
      }
      return auditRequest(viewer, request, auditAction, null, detail);
    })
    .catch(() => {});
}
