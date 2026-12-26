// One place decides what a Telnyx refusal or timeout means. Every sender and
// command path asks this module instead of reading status codes itself.
// Sources:
// - errors envelope/codes: https://developers.telnyx.com/docs/development/api-fundamentals/api-errors
//   90018 "Call has already ended. This call is no longer active and can't receive commands."
//   90045/90046/90048 media streaming errors; 90103 dials-per-second limit; 10011 too many requests.
// - reliability/retries: https://developers.telnyx.com/docs/development/api-fundamentals/reliability/command-retries
//   400/401/403/404/422 correct the request and do not retry unchanged; 429 delay per
//   response and retry within a bounded policy; 5xx retry only when safe; no response = unknown.
// - voice command retries: https://developers.telnyx.com/docs/voice/programmable-voice/command-retries
//   500 retry immediately; no reply within 500 ms resend the same command_id; repeated
//   command_id is ignored by Telnyx for 60 s.

export const TELNYX_ALREADY_ENDED_CODE = "90018";
export const TELNYX_DIAL_RATE_CODE = "90103";
export const TELNYX_RATE_CODE = "10011";
// Call states Telnyx reports for a leg that is no longer active.
export const ENDED_CALL_STATES = new Set([
  "ended",
  "hangup",
  "hangup_completed",
  "completed",
  "failed",
]);
export const MEDIA_STREAMING_CODES = new Set(["90045", "90046", "90048"]);
export const MAX_RATE_LIMIT_WAIT_MS = 30_000;
export const DEFAULT_TIMEOUT_WAIT_MS = 250;
export const DEFAULT_RATE_WAIT_MS = 1000;

// Header values may arrive as a Headers object or a plain object.
export function headerValue(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === "function") {
    const value = headers.get(name);
    if (value !== null && value !== undefined) return String(value).trim();
  }
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower && value !== null && value !== undefined) {
      return String(value).trim();
    }
  }
  return null;
}

export function readRateLimitHeaders(headers) {
  const out = {};
  for (const name of [
    "retry-after",
    "x-ratelimit-limit",
    "x-ratelimit-remaining",
    "x-ratelimit-reset",
  ]) {
    const value = headerValue(headers, name);
    if (value !== null && value !== "") out[name] = value;
  }
  return out;
}

// Seconds or HTTP-date from Retry-After, or the reset header. Bounded so a
// long answer cannot park a row past its expiry forever.
export function parseRetryAfterMs(headers, now = Date.now()) {
  const retryAfter = headerValue(headers, "retry-after");
  if (retryAfter !== null && retryAfter !== "") {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.ceil(seconds * 1000));
    }
    const at = Date.parse(retryAfter);
    if (Number.isFinite(at)) {
      return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.max(0, at - now));
    }
  }
  const reset = headerValue(headers, "x-ratelimit-reset");
  if (reset !== null && reset !== "") {
    const value = Number(reset);
    if (Number.isFinite(value) && value >= 0) {
      // Some proxies send a Unix timestamp in seconds, others a delta.
      const ms = value > 1_000_000_000 ? Math.max(0, value * 1000 - now) : value * 1000;
      return Math.min(MAX_RATE_LIMIT_WAIT_MS, Math.ceil(ms));
    }
  }
  return null;
}

export function errorCodeOf(error) {
  if (error === null || error === undefined) return null;
  if (typeof error === "object" && error.code !== null && error.code !== undefined) {
    return String(error.code);
  }
  return null;
}

export function isCallAlreadyEnded(error, { command = null } = {}) {
  if (!error || typeof error !== "object") return false;
  const code = errorCodeOf(error);
  if (code === TELNYX_ALREADY_ENDED_CODE) return true;
  // GET /calls/{id} 404 means the call resource is gone. The Telnyx error
  // list does not say that a 404 on a hang-up means the call already ended,
  // so a refused hang-up asks Telnyx for the call status first instead.
  if (Number(error.status) === 404 && command === "get_call") {
    return true;
  }
  return false;
}

// Returns:
//   action "done"  - Telnyx says the work is already finished (hangup 90018).
//   action "retry" - send the same command_id again now (5xx, per command-retries).
//   action "wait"  - wait waitMs, then send the same command_id (timeout, 408, 429, 90103).
//   action "never" - clear refusal; do not repeat unchanged (400/401/403/404/422, streaming codes).
export function classifyTelnyxError(error, options = {}) {
  const { command = null, timedOut = false, now = Date.now() } = options;
  const status = Number(error?.status);
  const hasStatus = Number.isFinite(status) && status > 0;
  const code = errorCodeOf(error);
  const headers = error?.headers ?? null;
  const retryHeader = parseRetryAfterMs(headers, now);
  const isTimeout =
    timedOut ||
    error?.timeout === true ||
    code === "TELNYX_TIMEOUT" ||
    (error?.name === "TimeoutError" || error?.name === "AbortError");
  const base = { code, status: hasStatus ? status : 0, unknown: false, waitMs: null };

  if (isCallAlreadyEnded(error, { command })) {
    return {
      ...base,
      action: command === "hangup" || command === "get_call" ? "done" : "never",
      alreadyEnded: true,
      error: code || (hasStatus ? `http_${status}` : error?.message || "call_ended"),
    };
  }
  const isClearRefusal =
    hasStatus && (status === 400 || status === 401 || status === 403 || status === 404 || status === 422);
  if (!isClearRefusal && (code === TELNYX_DIAL_RATE_CODE || code === TELNYX_RATE_CODE)) {
    return {
      ...base,
      action: "wait",
      rateLimited: true,
      waitMs: retryHeader ?? DEFAULT_RATE_WAIT_MS,
      error: code,
    };
  }
  if (isTimeout || !hasStatus) {
    return {
      ...base,
      action: "wait",
      unknown: true,
      waitMs: retryHeader ?? null,
      error: code || error?.message || "network_error",
    };
  }
  const failureCode = code || error?.message || `http_${status}`;
  if (status === 429) {
    return {
      ...base,
      action: "wait",
      rateLimited: true,
      waitMs: retryHeader ?? DEFAULT_RATE_WAIT_MS,
      error: code || `http_${status}`,
    };
  }
  if (status === 408) {
    return {
      ...base,
      action: "wait",
      waitMs: retryHeader ?? DEFAULT_TIMEOUT_WAIT_MS,
      error: failureCode,
    };
  }
  if (status >= 500) {
    // Telnyx command retries: retry on 5XX immediately (same command_id).
    return {
      ...base,
      action: retryHeader !== null && retryHeader > 0 ? "wait" : "retry",
      waitMs: retryHeader ?? 0,
      error: failureCode,
    };
  }
  if (isClearRefusal) {
    return { ...base, action: "never", error: failureCode };
  }
  if (code && MEDIA_STREAMING_CODES.has(code)) {
    return { ...base, action: "never", error: failureCode };
  }
  // 409 and other statuses: reconcile state before repeating; the sender
  // treats this as a wait/retry with the same command_id.
  return {
    ...base,
    action: "wait",
    waitMs: retryHeader ?? null,
    error: failureCode,
  };
}

export function isRetryableDecision(decision) {
  return decision?.action === "retry" || decision?.action === "wait";
}

// Retrieve Call Status (GET /v2/calls/{call_control_id}) returns a Call with
// is_alive. The response has no state schema field; Dial reports is_alive:false
// while a call is still dialing asynchronously.
// https://developers.telnyx.com/api-reference/call-information/retrieve-a-call-status
export function callStateOf(response) {
  const data =
    response && typeof response === "object" && !Array.isArray(response)
      ? response.data
      : null;
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  const state = typeof data.state === "string" ? data.state.trim() : "";
  return state || null;
}

export function classifyCallStatus(response) {
  const data =
    response && typeof response === "object" && !Array.isArray(response)
      ? response.data
      : null;
  if (!data || typeof data !== "object" || Array.isArray(data)) return "unknown";
  const state = typeof data.state === "string" ? data.state.trim().toLowerCase() : "";
  if (state && ENDED_CALL_STATES.has(state)) return "ended";
  if (data.is_alive === true) return "alive";
  if (data.is_alive === false) {
    // Dial is asynchronous and reports is_alive:false while the call is live;
    // a non-ended state keeps that call alive instead of ending it.
    return state ? "alive" : "ended";
  }
  if (state) return "alive";
  return "unknown";
}

export function classifyWatchError(error) {
  if (!error || typeof error !== "object") return "error";
  if (isCallAlreadyEnded(error, { command: "get_call" })) return "ended";
  const detail = `${error.details ?? ""} ${error.detail ?? ""} ${error.message ?? ""}`;
  if (/already ended/i.test(detail)) return "ended";
  return "error";
}
