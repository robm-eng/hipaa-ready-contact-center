// Stateful Actors WebSocket platform rules.
// Sources: docs WebSockets, Connection Lifecycle & Limits, Actor Context
// (`webSocket(ws, req)`, `ctx.count()`, `ctx.broadcast(data)`), and the
// SDK's `stateful-actor.js` special-method list (`webSocket` is opt-in, never
// auto-RPC).
//
// A socket is opened at the function front door, then the actor owns it: each
// inbound frame is one serialized turn under the 30 s method budget, and the
// socket belongs to exactly one actor id.

export const WS_MAX_FRAME_BYTES = 1024 * 1024;
export const WS_MAX_QUEUE_EVENTS = 256;
export const WS_MAX_QUEUE_BYTES = 1024 * 1024;
export const WS_MESSAGE_BUDGET_MS = 30_000;
export const WS_CONNECTION_MAX_MS = 3_600_000;

export const WS_CLOSE_NORMAL = 1000;
export const WS_CLOSE_GOING_AWAY = 1001;
export const WS_CLOSE_NO_CODE = 1005;
export const WS_CLOSE_ABNORMAL = 1006;
export const WS_CLOSE_TOO_BIG = 1009;
export const WS_CLOSE_HANDLER_ERROR = 1011;
export const WS_CLOSE_OVERFLOW = 1013;
export const WS_NO_HANDLER_REASON = "actor has no webSocket handler";

// Transport and handshake headers the actor's forwarded request never carries.
const HANDSHAKE_HEADERS = new Set([
  "upgrade",
  "connection",
  "sec-websocket-key",
  "sec-websocket-version",
  "sec-websocket-extensions",
  "sec-websocket-protocol",
  "sec-websocket-accept",
]);

// Actor names used with sockets must be printable ASCII with no leading or
// trailing whitespace today. (Our relay room ids are addressable actor ids,
// which are an even narrower subset: [A-Za-z0-9._-] plus :hex:.)
export function isSocketActorName(name) {
  if (typeof name !== "string" || name.length === 0) return false;
  for (let i = 0; i < name.length; i += 1) {
    const code = name.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return name[0] !== " " && name[name.length - 1] !== " ";
}

// Any header value the function forwards must be printable ASCII today.
export function isPrintableAsciiHeaderValue(value) {
  const text = String(value);
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) return false;
  }
  return true;
}

// The platform echoes the first client-offered subprotocol; the actor cannot
// select among offers.
export function pickWebSocketProtocol(headerValue) {
  const offered = String(headerValue ?? "")
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
  return offered.length > 0 ? offered[0] : null;
}

// Handshake checks the function/runtime must satisfy before a socket opens:
// GET only otherwise HTTP 400, printable ASCII header values, first offered
// subprotocol echoed, and compression never negotiated (extensions empty).
export function checkWebSocketHandshake(req) {
  const upgrade = String(req.headers.get("upgrade") || "").toLowerCase();
  if (upgrade !== "websocket") {
    return { ok: false, status: 426, error: "upgrade_required" };
  }
  if (req.method !== "GET") {
    return { ok: false, status: 400, error: "upgrade_requires_get" };
  }
  for (const [name, value] of req.headers) {
    if (!isPrintableAsciiHeaderValue(value)) {
      return { ok: false, status: 400, error: "malformed_header", header: name };
    }
  }
  return {
    ok: true,
    protocol: pickWebSocketProtocol(req.headers.get("sec-websocket-protocol")),
  };
}

// The request the actor sees carries only application headers: transport and
// handshake headers (Upgrade, Connection, Sec-WebSocket-*) are stripped.
export function socketRequestHeaders(headers) {
  const out = new Headers();
  for (const [name, value] of headers) {
    if (HANDSHAKE_HEADERS.has(String(name).toLowerCase())) continue;
    out.set(name, value);
  }
  return out;
}

export function isAppCloseCode(code) {
  return Number.isInteger(code) && code >= 4000 && code <= 4999;
}

// Close codes a Node `ws` socket may send in a close frame (RFC 6455):
// 1000-1014 except the reserved/no-code codes, or 3000-4999.
export function isValidServerCloseCode(code) {
  if (!Number.isInteger(code)) return false;
  if (code === 1004 || code === 1005 || code === 1006) return false;
  return (code >= 1000 && code <= 1014) || (code >= 3000 && code <= 4999);
}

// What the peer sees when the actor calls ws.close(code, reason). A bare
// ws.close() surfaces as 1005 ("no close code received"); 1000 and the
// 4000-4999 application range arrive exactly as sent.
export function serverCloseToPeer(code, reason) {
  if (code === undefined || code === null) {
    return { code: WS_CLOSE_NO_CODE, reason: "" };
  }
  const value = Number(code);
  if (!isValidServerCloseCode(value)) {
    throw new RangeError(`Invalid WebSocket close code: ${code}`);
  }
  return {
    code: value,
    reason: reason === undefined || reason === null ? "" : String(reason),
  };
}
