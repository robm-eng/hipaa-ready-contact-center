// Browser softphone relay helpers: room addresses, tokens, signatures, the
// control sender, and relay event checks. Secrets are read from the environment
// only and are never logged or returned.
import crypto from "node:crypto";
import { verifyTelnyxSignature } from "./signature.mjs";
import { BROWSER_CALLING_NOT_SETUP_MESSAGE } from "./refusal-messages.mjs";
import { defaultEnv } from "./env-default.mjs";
import { copyOfLive, isLiveAddress, relayUrlFromEnv } from "./copy-guard.mjs";
import { timeoutSignal } from "./idle-timer.mjs";

export const BROWSER_TOKEN_TTL_SECONDS = 60;
export const TELNYX_STREAM_TTL_SECONDS = 5 * 60 * 60;
export const RELAY_SIGNATURE_TOLERANCE_SECONDS = 60;
export const TELNYX_SIGNATURE_TOLERANCE_SECONDS = 300;
export const RELAY_EVENT_TYPES = new Set([
  "first_staff_frame",
  "telnyx_connected",
  "telnyx_lost",
  "staff_connected",
  "staff_lost",
  "user_live",
  "confirm_timeout",
  "outside_sound",
  "say_done",
  "dtmf",
]);

export function softphoneConfig(env = defaultEnv()) {
  const relayUrl = relayUrlFromEnv(env);
  const secret = String(env.SOFTPHONE_RELAY_SECRET ?? "");
  const forcedOff = String(env.SOFTPHONE ?? "").trim() === "0";
  // A test copy must never stream audio to the live relay. Prefer the copy's
  // CENTER_RELAY_URL and fail closed if the resolved address is live.
  const refused = copyOfLive(env) && relayUrl && isLiveAddress(relayUrl);
  return {
    relayUrl,
    relayUrlSource: String(env.CENTER_RELAY_URL ?? "").trim()
      ? "CENTER_RELAY_URL"
      : relayUrl
        ? "SOFTPHONE_RELAY_URL"
        : null,
    secret,
    refused,
    configured: Boolean(relayUrl && secret && !refused),
    enabled: Boolean(relayUrl && secret && !forcedOff && !refused),
  };
}

export function softphoneEnabled(env = defaultEnv()) {
  return softphoneConfig(env).enabled;
}

// Browser calling is a Center setting derived from plain deployment settings,
// never from the relay secret and never stored on the Center settings record.
export function softphoneSetting(env = defaultEnv()) {
  const relayUrl = relayUrlFromEnv(env);
  const forcedOff = String(env.SOFTPHONE ?? "").trim() === "0";
  const refused = copyOfLive(env) && relayUrl && isLiveAddress(relayUrl);
  return Boolean(relayUrl && !forcedOff && !refused);
}

function parseRelayUrl(relayUrl) {
  const raw = String(relayUrl ?? "").trim().replace(/\/+$/, "");
  if (!raw) {
    throw Object.assign(new Error(BROWSER_CALLING_NOT_SETUP_MESSAGE), {
      code: "SOFTPHONE_NOT_CONFIGURED",
      status: 503,
    });
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw Object.assign(new Error(BROWSER_CALLING_NOT_SETUP_MESSAGE), {
      code: "SOFTPHONE_NOT_CONFIGURED",
      status: 503,
    });
  }
  return url;
}

function relayHttpBase(relayUrl) {
  const url = parseRelayUrl(relayUrl);
  if (url.protocol === "wss:") url.protocol = "https:";
  else if (url.protocol === "ws:") url.protocol = "http:";
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function relayWsBase(relayUrl) {
  const url = parseRelayUrl(relayUrl);
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function hmacHex(secret, text) {
  return crypto.createHmac("sha256", secret).update(String(text)).digest("hex");
}

function hmacBase64Url(secret, text) {
  return crypto.createHmac("sha256", secret).update(String(text)).digest("base64url");
}

function safeEqualText(left, right) {
  const a = Buffer.from(String(left));
  const b = Buffer.from(String(right));
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// ---- Room addresses ---------------------------------------------------------

export function telnyxStreamAddress({ relayUrl, secret, room, stream = null, nowMs = Date.now() } = {}) {
  if (!secret) {
    throw Object.assign(new Error(BROWSER_CALLING_NOT_SETUP_MESSAGE), {
      code: "SOFTPHONE_NOT_CONFIGURED",
      status: 503,
    });
  }
  const id = String(room ?? "").trim();
  if (!id) throw Object.assign(new Error("room is required"), { status: 400 });
  const exp = Math.floor(nowMs / 1000) + TELNYX_STREAM_TTL_SECONDS;
  const key = hmacHex(secret, `telnyx|${id}|${exp}`);
  const marker = stream ? `&stream=${encodeURIComponent(stream)}` : "";
  return `${relayWsBase(relayUrl)}/v1/telnyx/${encodeURIComponent(id)}?exp=${exp}&k=${key}${marker}`;
}

// Telnyx signs "{telnyx-timestamp}|{full stream_url}" with Ed25519. The stream
// URL must be exactly the address we handed to Telnyx.
export function verifyTelnyxStreamSignature({
  publicKey,
  signature,
  timestamp,
  streamUrl,
  nowSeconds = Math.floor(Date.now() / 1000),
  toleranceSeconds = TELNYX_SIGNATURE_TOLERANCE_SECONDS,
} = {}) {
  return verifyTelnyxSignature({
    rawBody: String(streamUrl ?? ""),
    signature,
    timestamp,
    publicKey,
    nowSeconds,
    toleranceSeconds,
  });
}

// The persistent staff notice room: each staff page keeps one small browser
// socket here so Center changes made without a press can reach the page at
// once. It carries no audio and no caller data; notices are only "changed".
export function staffRoomId(agentId) {
  const id = String(agentId ?? "").trim();
  if (!id) throw Object.assign(new Error("agentId is required"), { status: 400 });
  // Actor room ids must be addressable ([A-Za-z0-9._-] or :hex: escapes).
  const part =
    /^[A-Za-z0-9._-]+$/.test(id) && id !== "." && id !== ".."
      ? id
      : `:${Buffer.from(id, "utf8").toString("hex")}:`;
  return `staff.${part}`;
}

export function isStaffRoom(room) {
  return typeof room === "string" && room.startsWith("staff.");
}

export function browserRoomUrl({ relayUrl, room } = {}) {
  const id = String(room ?? "").trim();
  if (!id) throw Object.assign(new Error("room is required"), { status: 400 });
  return `${relayWsBase(relayUrl)}/v1/browser/${encodeURIComponent(id)}`;
}

export function controlRoomUrl({ relayUrl, room } = {}) {
  const id = String(room ?? "").trim();
  if (!id) throw Object.assign(new Error("room is required"), { status: 400 });
  return `${relayHttpBase(relayUrl)}/v1/rooms/${encodeURIComponent(id)}/control`;
}

// ---- Browser token ----------------------------------------------------------

export function mintBrowserToken({
  secret,
  room,
  user,
  name,
  tab,
  nowMs = Date.now(),
  ttlSeconds = BROWSER_TOKEN_TTL_SECONDS,
  jti,
  renew = false,
  listenOnly = false,
} = {}) {
  if (!secret) {
    throw Object.assign(new Error(BROWSER_CALLING_NOT_SETUP_MESSAGE), {
      code: "SOFTPHONE_NOT_CONFIGURED",
      status: 503,
    });
  }
  const payload = {
    room: String(room ?? ""),
    user: String(user ?? ""),
    name: String(name ?? user ?? ""),
    tab: String(tab ?? ""),
    exp: Math.floor(nowMs / 1000) + ttlSeconds,
    jti: String(jti ?? crypto.randomBytes(12).toString("hex")),
  };
  if (renew === true) payload.renew = true;
  if (listenOnly === true) payload.listenOnly = true;
  if (!payload.room || !payload.user) throw Object.assign(new Error("room and user are required"), { status: 400 });
  const first = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signature = hmacBase64Url(secret, `browser|${first}`);
  return `${first}.${signature}`;
}

export function verifyBrowserToken(token, { secret, room = null, nowMs = Date.now() } = {}) {
  if (!secret) return { ok: false, reason: "not_configured" };
  if (typeof token !== "string" || !token) return { ok: false, reason: "missing_token" };
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return { ok: false, reason: "invalid_token" };
  const expected = hmacBase64Url(secret, `browser|${parts[0]}`);
  if (!safeEqualText(parts[1], expected)) return { ok: false, reason: "invalid_signature" };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "invalid_token" };
  }
  if (!payload || typeof payload !== "object") return { ok: false, reason: "invalid_token" };
  if (typeof payload.room !== "string" || !payload.room) return { ok: false, reason: "invalid_token" };
  if (typeof payload.user !== "string" || !payload.user) return { ok: false, reason: "invalid_token" };
  if (typeof payload.jti !== "string" || !payload.jti) return { ok: false, reason: "invalid_token" };
  if (payload.renew !== undefined && typeof payload.renew !== "boolean") {
    return { ok: false, reason: "invalid_token" };
  }
  if (payload.listenOnly !== undefined && typeof payload.listenOnly !== "boolean") {
    return { ok: false, reason: "invalid_token" };
  }
  if (!Number.isFinite(payload.exp)) return { ok: false, reason: "invalid_token" };
  if (payload.exp * 1000 <= nowMs) return { ok: false, reason: "expired" };
  if (room && payload.room !== String(room)) return { ok: false, reason: "room_mismatch" };
  return { ok: true, payload };
}

// ---- Control and relay-event request signing --------------------------------

export function signRelayRequest({ secret, timestamp, rawBody } = {}) {
  if (!secret) {
    throw Object.assign(new Error(BROWSER_CALLING_NOT_SETUP_MESSAGE), {
      code: "SOFTPHONE_NOT_CONFIGURED",
      status: 503,
    });
  }
  const ts = String(timestamp);
  return {
    "x-cc-ts": ts,
    "x-cc-sig": hmacHex(secret, `${ts}.${rawBody}`),
  };
}

export function verifyRelayRequestSignature({
  secret,
  timestamp,
  signature,
  rawBody,
  nowMs = Date.now(),
  toleranceSeconds = RELAY_SIGNATURE_TOLERANCE_SECONDS,
} = {}) {
  if (!secret) return { ok: false, reason: "not_configured" };
  if (!timestamp || !signature) return { ok: false, reason: "missing_signature" };
  const ts = Number(timestamp);
  if (!Number.isFinite(ts)) return { ok: false, reason: "bad_timestamp" };
  const nowSeconds = Math.floor(nowMs / 1000);
  if (Math.abs(nowSeconds - ts) > toleranceSeconds) return { ok: false, reason: "stale_timestamp" };
  const expected = hmacHex(secret, `${String(timestamp)}.${String(rawBody ?? "")}`);
  if (!safeEqualText(signature, expected)) return { ok: false, reason: "invalid_signature" };
  return { ok: true };
}

export function parseRelayEventBody(rawBody) {
  let body;
  try {
    body = JSON.parse(String(rawBody ?? ""));
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, reason: "invalid_body" };
  const id = typeof body.id === "string" ? body.id.trim() : "";
  const room = typeof body.room === "string" ? body.room.trim() : "";
  const event = typeof body.event === "string" ? body.event.trim() : "";
  const user = body.user === null || body.user === undefined ? null : String(body.user);
  const at = body.at === undefined ? null : body.at;
  if (!id || id.length > 160) return { ok: false, reason: "invalid_id" };
  if (!room || room.length > 160) return { ok: false, reason: "invalid_room" };
  if (!RELAY_EVENT_TYPES.has(event)) return { ok: false, reason: "invalid_event" };
  return { ok: true, event: { ...body, id, room, event, user, at } };
}

// ---- Control sender ---------------------------------------------------------
// Sends the whole wanted state for a room. Calls for the same room are queued
// in process so the relay always sees rising version numbers in order. The
// version itself lives on the call record so it keeps rising across processes.

const controlQueues = new Map();

export async function sendRelayControl({
  room,
  body,
  env = defaultEnv(),
  fetchImpl = fetch,
  timeoutMs = 8000,
} = {}) {
  const { relayUrl, secret } = softphoneConfig(env);
  const url = controlRoomUrl({ relayUrl, room });
  const rawBody = typeof body === "string" ? body : JSON.stringify(body ?? {});
  const attempt = async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const headers = {
      "content-type": "application/json",
      ...signRelayRequest({ secret, timestamp, rawBody }),
    };
    const response = await fetchImpl(url, {
      method: "POST",
      headers,
      body: rawBody,
      signal: timeoutSignal(timeoutMs),
    });
    if (!response.ok) {
      throw Object.assign(new Error("The phone system did not respond. Try again."), {
        status: 502,
        code: "RELAY_CONTROL_FAILED",
      });
    }
    let reply = null;
    try {
      if (typeof response.json === "function") reply = await response.json();
    } catch {
      reply = null;
    }
    return {
      ...(reply && typeof reply === "object" && !Array.isArray(reply) ? reply : {}),
      ok: true,
      status: response.status,
    };
  };
  const key = String(room);
  const previous = controlQueues.get(key) ?? Promise.resolve();
  const run = previous.catch(() => {}).then(async () => {
    try {
      return await attempt();
    } catch (first) {
      // One immediate retry is enough for a dropped connection; the relay
      // ignores an older or equal v, so a repeat is harmless.
      return attempt().catch(() => {
        throw first;
      });
    }
  });
  const tail = run.catch(() => {});
  controlQueues.set(key, tail);
  tail.finally(() => {
    if (controlQueues.get(key) === tail) controlQueues.delete(key);
  });
  return run;
}

// Signed room stats read (2 s limit by default). Used only as a slow-path
// check when the media stream has taken too long to report connected.
export async function relayRoomStats({
  room,
  env = defaultEnv(),
  fetchImpl = fetch,
  timeoutMs = 2000,
} = {}) {
  const { relayUrl, secret } = softphoneConfig(env);
  const url = `${relayHttpBase(relayUrl)}/v1/rooms/${encodeURIComponent(String(room))}/stats`;
  const timestamp = Math.floor(Date.now() / 1000);
  const headers = signRelayRequest({ secret, timestamp, rawBody: "" });
  const response = await fetchImpl(url, {
    method: "GET",
    headers,
    signal: timeoutSignal(timeoutMs),
  });
  if (!response.ok) {
    throw Object.assign(new Error(`Relay stats failed (${response.status})`), {
      status: 502,
      code: "RELAY_STATS_FAILED",
    });
  }
  const text = await response.text();
  const parsed = text ? JSON.parse(text) : null;
  return parsed && typeof parsed === "object" ? parsed : {};
}

export async function relayHealth({ env = defaultEnv(), fetchImpl = fetch, timeoutMs = 5000 } = {}) {
  const { relayUrl } = softphoneConfig(env);
  const url = `${relayHttpBase(relayUrl)}/health`;
  const response = await fetchImpl(url, {
    method: "GET",
    signal: timeoutSignal(timeoutMs),
  });
  if (!response.ok) {
    throw Object.assign(new Error(`Relay health failed (${response.status})`), { status: 502 });
  }
  let version = null;
  try {
    const text = await response.text();
    const parsed = text ? JSON.parse(text) : null;
    version = parsed?.version ?? null;
  } catch {
    version = null;
  }
  return { ok: true, status: response.status, version };
}
