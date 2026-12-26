// Wire format and connection rules for the browser softphone relay.
// Media frame (binary, big endian):
//   byte 0      = 1 (media)
//   byte 1      = flags (0)
//   bytes 2-3   = sequence (uint16)
//   bytes 4-7   = sender clock in ms, low 32 bits (uint32)
//   bytes 8-167 = 160 bytes PCMU (20 ms at 8 kHz)

export const SAMPLE_RATE = 8000;
export const FRAME_SAMPLES = 160;
export const FRAME_MS = 20;
export const PAYLOAD_BYTES = 160;
export const HEADER_BYTES = 8;
export const MEDIA_FRAME_BYTES = HEADER_BYTES + PAYLOAD_BYTES; // 168
export const MEDIA_TYPE = 1;

export const SUBPROTOCOL = "ccv1";

export const CLOSE_CALL_ENDED = 4000;
export const CLOSE_TAKEN_OVER = 4001;
export const CLOSE_RENEW_FAILED = 4002;
export const CLOSE_NOT_ALLOWED = 4003;

export const PING_INTERVAL_MS = 5000;
export const RENEW_AFTER_MS = 50 * 60 * 1000;
export const RENEW_RETRY_MS = 10000;
export const PONG_TIMEOUT_MS = 12000;
export const BACKOFF_START_MS = 250;
export const BACKOFF_MAX_MS = 4000;
export const MAX_BUFFERED_BYTES = 2000; // about 200 ms of framed sound

export function encodeMediaFrame(seq, clockMs, payload) {
  if (!payload || payload.length !== PAYLOAD_BYTES) {
    throw new Error("media payload must be 160 bytes");
  }
  const out = new Uint8Array(MEDIA_FRAME_BYTES);
  out[0] = MEDIA_TYPE;
  out[1] = 0;
  out[2] = (seq >> 8) & 0xff;
  out[3] = seq & 0xff;
  const clock = clockMs >>> 0;
  out[4] = (clock >>> 24) & 0xff;
  out[5] = (clock >>> 16) & 0xff;
  out[6] = (clock >>> 8) & 0xff;
  out[7] = clock & 0xff;
  out.set(payload, HEADER_BYTES);
  return out;
}

export function decodeMediaFrame(data) {
  const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (bytes.length !== MEDIA_FRAME_BYTES) return null;
  if (bytes[0] !== MEDIA_TYPE) return null;
  const seq = (bytes[2] << 8) | bytes[3];
  const clockMs =
    ((bytes[4] << 24) | (bytes[5] << 16) | (bytes[6] << 8) | bytes[7]) >>> 0;
  return {
    seq,
    clockMs,
    flags: bytes[1],
    payload: bytes.slice(HEADER_BYTES, MEDIA_FRAME_BYTES),
  };
}

export function encodeMute(on) {
  return JSON.stringify({ t: "mute", on: Boolean(on) });
}

export function encodePing(at) {
  return JSON.stringify({ t: "ping", at });
}

export function encodeLive(v) {
  return JSON.stringify({ t: "live", v });
}

export function encodeRenewed() {
  return JSON.stringify({ t: "renewed" });
}

export function parseRelayMessage(text) {
  if (typeof text !== "string" || text.length === 0 || text.length > 8192) {
    return null;
  }
  let msg;
  try {
    msg = JSON.parse(text);
  } catch {
    return null;
  }
  if (!msg || typeof msg !== "object") return null;
  if (msg.t === "state") {
    const caller = ["connected", "waiting", "gone"].includes(msg.caller)
      ? msg.caller
      : "waiting";
    const mode = ["talk", "hold", "consult", "listen", "coach", "none"].includes(msg.mode)
      ? msg.mode
      : "none";
    const peers = Array.isArray(msg.peers)
      ? msg.peers
          .filter((p) => p && typeof p === "object")
          .map((p) => ({
            user: typeof p.user === "string" ? p.user : "",
            name: typeof p.name === "string" ? p.name : "",
          }))
      : [];
    const state = { t: "state", caller, mode, peers };
    if (Number.isFinite(msg.v)) state.v = msg.v;
    if (typeof msg.gate === "boolean") state.gate = msg.gate;
    return state;
  }
  if (msg.t === "changed") {
    return { t: "changed" };
  }
  if (msg.t === "pong") {
    return { t: "pong", at: Number.isFinite(msg.at) ? msg.at : null };
  }
  if (msg.t === "bye") {
    const reason = ["ended", "taken_over", "removed", "left", "not_live", "replaced"].includes(msg.reason)
      ? msg.reason
      : "ended";
    return { t: "bye", reason };
  }
  return null;
}

export function isTerminalClose(code) {
  return Number.isInteger(code) && code >= 4000 && code <= 4999;
}

// 4000 call ended, 4001 taken over, 4003 not allowed: never reconnect.
// Everything else (network drop, going away, restart, timeout) reconnects.
export function shouldReconnect(code) {
  return !isTerminalClose(code);
}

// 250, 500, 1000, 2000, 4000, 4000 ...
export function backoffDelay(attempt) {
  const n = Math.max(0, Math.min(20, attempt | 0));
  return Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** n);
}

// A socket whose send buffer holds more than MAX_BUFFERED_BYTES of old sound
// would only add delay, so new capture frames are dropped instead.
export function shouldDropForBackpressure(bufferedAmount, limit = MAX_BUFFERED_BYTES) {
  return !(bufferedAmount <= limit);
}
