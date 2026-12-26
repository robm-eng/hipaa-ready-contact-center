// Softphone contract protocol helpers shared by the relay and proof harness.
// No secret values embedded; secret comes from SOFTPHONE_RELAY_SECRET at runtime.
import crypto from "node:crypto";

export const PROTOCOL_VERSION = "ccv1";
export const SOUND_FRAME_BYTES = 160;
export const BROWSER_HEADER_BYTES = 8;
export const BROWSER_FRAME_BYTES = 168;
export const TOKEN_TTL_SEC = 60;
export const TELNYX_URL_TTL_SEC = 5 * 3600;
export const MAX_QUEUED_MS = 200;
export const MAX_QUEUED_FRAMES = 10;

export function hmacHex(secret, message) {
  return crypto.createHmac("sha256", secret).update(message).digest("hex");
}

export function hmacB64url(secret, message) {
  return crypto.createHmac("sha256", secret).update(message).digest("base64url");
}

export function safeEqualStr(a, b) {
  const ab = Buffer.from(String(a ?? ""));
  const bb = Buffer.from(String(b ?? ""));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

export function b64urlEncode(obj) {
  return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

export function b64urlDecode(str) {
  return JSON.parse(Buffer.from(str, "base64url").toString("utf8"));
}

export function makeBrowserToken(secret, payload) {
  const first = b64urlEncode(payload);
  const sig = hmacB64url(secret, "browser|" + first);
  return `${first}.${sig}`;
}

export function verifyBrowserToken(secret, token, nowSec = Math.floor(Date.now() / 1000)) {
  if (!token || typeof token !== "string") return { ok: false, reason: "missing_token" };
  const parts = token.split(".");
  if (parts.length !== 2) return { ok: false, reason: "malformed_token" };
  const [first, sig] = parts;
  const expected = hmacB64url(secret, "browser|" + first);
  if (!safeEqualStr(sig, expected)) return { ok: false, reason: "bad_signature" };
  let payload;
  try { payload = b64urlDecode(first); } catch { return { ok: false, reason: "bad_payload" }; }
  if (!payload || typeof payload.room !== "string" || typeof payload.user !== "string" || typeof payload.exp !== "number" || typeof payload.jti !== "string") {
    return { ok: false, reason: "bad_payload" };
  }
  if (payload.exp <= nowSec) return { ok: false, reason: "expired_token", payload };
  return { ok: true, payload };
}

export function makeTelnyxAddress(secret, publicBaseWs, room, expSec = Math.floor(Date.now() / 1000) + TELNYX_URL_TTL_SEC) {
  const k = hmacHex(secret, `telnyx|${room}|${expSec}`);
  return `${publicBaseWs}/v1/telnyx/${encodeURIComponent(room)}?exp=${expSec}&k=${k}`;
}

export function verifyTelnyxAddress(secret, room, exp, k, nowSec = Math.floor(Date.now() / 1000)) {
  const expNum = Number(exp);
  if (!Number.isFinite(expNum) || expNum <= nowSec) return { ok: false, reason: "expired_or_bad_exp" };
  if (expNum > nowSec + TELNYX_URL_TTL_SEC + 300) return { ok: false, reason: "exp_too_far" };
  const expected = hmacHex(secret, `telnyx|${room}|${expNum}`);
  if (!safeEqualStr(String(k || "").toLowerCase(), expected)) return { ok: false, reason: "bad_k" };
  return { ok: true };
}

export function signControlHeaders(secret, rawBody, ts = Math.floor(Date.now() / 1000)) {
  return { "x-cc-ts": String(ts), "x-cc-sig": hmacHex(secret, `${ts}.${rawBody}`) };
}

export function verifyControlHeaders(secret, ts, sig, rawBody, nowSec = Math.floor(Date.now() / 1000)) {
  if (ts === null || ts === undefined || ts === "") return { ok: false, reason: "bad_ts" };
  const tsNum = Number(ts);
  if (!Number.isFinite(tsNum)) return { ok: false, reason: "bad_ts" };
  if (Math.abs(nowSec - tsNum) > 60) return { ok: false, reason: "stale_ts" };
  const expected = hmacHex(secret, `${tsNum}.${rawBody}`);
  if (!safeEqualStr(String(sig || "").toLowerCase(), expected)) return { ok: false, reason: "bad_sig" };
  return { ok: true };
}

export function makeBrowserFrame({ seq, clockMs, payload }) {
  if (!payload || payload.length !== SOUND_FRAME_BYTES) throw new Error("payload must be 160 bytes");
  const out = Buffer.alloc(BROWSER_FRAME_BYTES);
  out[0] = 1;
  out[1] = 0;
  out.writeUInt16BE(seq & 0xffff, 2);
  out.writeUInt32BE(clockMs >>> 0, 4);
  Buffer.from(payload).copy(out, 8);
  return out;
}

export function parseBrowserFrame(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (b.length < BROWSER_FRAME_BYTES) return null;
  if (b[0] !== 1) return null;
  return {
    flags: b[1],
    seq: b.readUInt16BE(2),
    clockMs: b.readUInt32BE(4),
    payload: b.subarray(8, 8 + SOUND_FRAME_BYTES),
  };
}

export function decodeUlawTable() {
  const t = new Int16Array(256);
  for (let u = 0; u < 256; u++) {
    const b = ~u & 0xff;
    const sign = b & 0x80;
    const exp = (b >> 4) & 0x07;
    const mant = b & 0x0f;
    let s = ((mant << 3) + 0x84) << exp;
    s -= 0x84;
    t[u] = sign ? -s : s;
  }
  return t;
}

const DECODE = decodeUlawTable();

export function encodeUlawInt16(sample) {
  let sign = (sample >> 8) & 0x80;
  let s = sign ? -sample : sample;
  if (s > 32635) s = 32635;
  s += 0x84;
  let exp = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exp > 0; exp--, mask >>= 1) { /* find exponent */ }
  const mant = (s >> (exp + 3)) & 0x0f;
  return (~(sign | (exp << 4) | mant)) & 0xff;
}

export function ulawFrameToPcm(frame) {
  const pcm = new Int16Array(frame.length);
  for (let i = 0; i < frame.length; i++) pcm[i] = DECODE[frame[i] & 0xff];
  return pcm;
}

export function mixUlawFrames(frames) {
  const valid = frames.filter((f) => f && f.length === SOUND_FRAME_BYTES);
  if (valid.length === 0) return null;
  if (valid.length === 1) return Buffer.from(valid[0]);
  const pcm = valid.map((f) => ulawFrameToPcm(f));
  const sums = new Int32Array(SOUND_FRAME_BYTES);
  let peak = 0;
  for (let i = 0; i < SOUND_FRAME_BYTES; i++) {
    let sum = 0;
    for (const p of pcm) sum += p[i];
    sums[i] = sum;
    const a = sum < 0 ? -sum : sum;
    if (a > peak) peak = a;
  }
  const scale = peak > 32767 ? 32767 / peak : 1;
  const out = Buffer.alloc(SOUND_FRAME_BYTES);
  for (let i = 0; i < SOUND_FRAME_BYTES; i++) {
    const v = Math.round(sums[i] * scale);
    out[i] = encodeUlawInt16(Math.max(-32768, Math.min(32767, v)));
  }
  return out;
}

// ---- v4 control body: strict checks fail the whole body; lenient entries drop with warnings ----
export const COACH_MAX_TO = 5;
export const MAX_TALK_STAFF = 2;
export const MAX_LISTENER_VOICES = 5;

export function validateAndNormalizeControl(body, { knownStaff = new Set(), isTicketStaff = null } = {}) {
  if (!body || typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "bad_body" };
  if (typeof body.v !== "number" || !Number.isFinite(body.v)) return { ok: false, error: "bad_v" };
  if (body.hold !== undefined && typeof body.hold !== "boolean") return { ok: false, error: "bad_hold" };
  if (body.waiting !== undefined && typeof body.waiting !== "boolean") return { ok: false, error: "bad_waiting" };
  if (body.speaking !== undefined && typeof body.speaking !== "boolean") return { ok: false, error: "bad_speaking" };
  if (body.end !== undefined && typeof body.end !== "boolean") return { ok: false, error: "bad_end" };
  for (const k of ["talk", "consult", "listen"]) {
    if (body[k] !== undefined && (!Array.isArray(body[k]) || body[k].some((x) => typeof x !== "string"))) {
      return { ok: false, error: "bad_" + k };
    }
  }
  if (body.gate !== undefined && (!Array.isArray(body.gate) || body.gate.some((x) => typeof x !== "string"))) {
    return { ok: false, error: "bad_gate" };
  }
  if (body.say !== undefined && (!Array.isArray(body.say) || body.say.some((x) => typeof x !== "string"))) {
    return { ok: false, error: "bad_say" };
  }
  if (body.say_id !== undefined && body.say_id !== null && typeof body.say_id !== "string") {
    return { ok: false, error: "bad_say_id" };
  }
  if (body.bye !== undefined) {
    if (!Array.isArray(body.bye)) return { ok: false, error: "bad_bye" };
    for (const entry of body.bye) {
      if (!entry || typeof entry !== "object" || Array.isArray(entry) ||
          typeof entry.user !== "string" ||
          (entry.reason !== "left" && entry.reason !== "not_live" && entry.reason !== "removed")) {
        return { ok: false, error: "bad_bye" };
      }
    }
  }
  if (body.rec !== undefined && body.rec !== null && typeof body.rec !== "string") {
    return { ok: false, error: "bad_rec" };
  }
  if (body.coach !== undefined) {
    if (!Array.isArray(body.coach)) return { ok: false, error: "bad_coach" };
    for (const entry of body.coach) {
      if (!entry || typeof entry !== "object" || typeof entry.by !== "string" || !Array.isArray(entry.to) || entry.to.some((x) => typeof x !== "string")) {
        return { ok: false, error: "bad_coach" };
      }
    }
  }
  const known = (id) => {
    if (id === "@outside") return true;
    if (id === "@caller") return false;
    if (knownStaff.has(id)) return true;
    if (typeof isTicketStaff === "function" && isTicketStaff(id)) return true;
    return false;
  };
  const talk = [...new Set(body.talk || [])];
  const consult = [...new Set(body.consult || [])];
  for (const id of talk) {
    if (!known(id)) return { ok: false, error: "unknown_talk_id" };
  }
  for (const id of consult) {
    if (!known(id)) return { ok: false, error: "unknown_consult_id" };
    if (talk.includes(id)) return { ok: false, error: "id_in_talk_and_consult" };
  }
  const hold = body.hold === true;
  if (hold && talk.length > 0) return { ok: false, error: "hold_with_talk" };
  const talkStaff = talk.filter((id) => id !== "@outside").length;
  if (talkStaff > MAX_TALK_STAFF) return { ok: false, error: "too_many_talk" };

  const gate = [...new Set(body.gate || [])];
  const talkStaffSet = new Set(talk.filter((id) => id !== "@outside"));
  for (const id of gate) {
    if (id === "@outside" || id === "@caller") return { ok: false, error: "gate_not_staff" };
    if (!talkStaffSet.has(id) || !known(id)) return { ok: false, error: "gate_not_in_talk" };
  }

  const warnings = [];
  const staffIds = new Set(knownStaff);
  for (const id of talk.concat(consult)) if (id !== "@outside" && !staffIds.has(id)) staffIds.add(id);
  const staffInTalk = new Set(talk.filter((id) => id !== "@outside"));
  const staffInConsult = new Set(consult.filter((id) => id !== "@outside"));
  const listen = [];
  for (const raw of body.listen || []) {
    if (!staffIds.has(raw)) { warnings.push("listen_unknown:" + raw); continue; }
    if (staffInTalk.has(raw) || staffInConsult.has(raw)) { warnings.push("self_hear:" + raw); continue; }
    if (listen.includes(raw)) continue;
    listen.push(raw);
  }
  const coachMap = new Map();
  const seenBy = new Set();
  for (const raw of body.coach || []) {
    const by = raw.by;
    if (!staffIds.has(by)) { warnings.push("coach_unknown:" + by); continue; }
    if (staffInTalk.has(by) || staffInConsult.has(by)) { warnings.push("coach_in_talk_or_consult:" + by); continue; }
    if (seenBy.has(by)) { warnings.push("duplicate_coach:" + by); continue; }
    const to = [];
    for (const t of raw.to) {
      if (t === by) { warnings.push("self_hear:" + by); continue; }
      if (!staffInTalk.has(t) && !staffInConsult.has(t)) { warnings.push("coach_to_not_staff:" + t); continue; }
      if (!to.includes(t)) to.push(t);
    }
    if (!to.length) { warnings.push("coach_no_target:" + by); continue; }
    seenBy.add(by);
    coachMap.set(by, new Set(to));
  }
  // Drop listen entries that would hear more than 5 voices.
  for (let i = listen.length - 1; i >= 0; i--) {
    const id = listen[i];
    if (voiceCountForListener(id, talk, consult, coachMap) > MAX_LISTENER_VOICES) {
      warnings.push("listener_over_limit:" + id);
      listen.splice(i, 1);
    }
  }
  // A coach is also a listener; drop any coach over the limit (last one added first).
  for (const by of [...coachMap.keys()].reverse()) {
    if (voiceCountForListener(by, talk, consult, coachMap) > MAX_LISTENER_VOICES) {
      coachMap.delete(by);
      warnings.push("listener_over_limit:" + by);
    }
  }
  const say = [...(body.say || [])];
  const say_id = body.say_id ?? null;
  const rec = body.rec === undefined ? null : body.rec;
  if (rec !== null) warnings.push("rec_unsupported");
  const bye = [];
  const seenBye = new Set();
  for (const entry of body.bye || []) {
    if (entry.user === "@outside" || !known(entry.user)) {
      warnings.push("bye_unknown:" + entry.user);
      continue;
    }
    if (seenBye.has(entry.user)) continue;
    seenBye.add(entry.user);
    bye.push({ user: entry.user, reason: entry.reason });
  }
  return {
    ok: true,
    value: {
      v: body.v,
      hold,
      ...(body.waiting !== undefined ? { waiting: body.waiting } : {}),
      ...(body.speaking !== undefined ? { speaking: body.speaking } : {}),
      end: body.end === true,
      talk,
      consult,
      listen,
      gate,
      coach: coachMap,
      say,
      say_id,
      rec,
      bye,
      proofMarks: body.proofMarks,
      dropTelnyx: body.dropTelnyx,
    },
    warnings,
  };
}

function voiceCountForListener(listener, talk, consult, coachMap) {
  const voices = new Set();
  if (listener !== "@caller") voices.add("@caller");
  for (const id of talk) if (id !== listener) voices.add(id);
  for (const id of consult) if (id !== listener) voices.add(id);
  for (const by of coachMap.keys()) if (by !== listener) voices.add(by);
  return voices.size;
}

export function summarizeMs(list) {
  if (!list || !list.length) return { count: 0, medianMs: null, p95Ms: null, worstMs: null, minMs: null };
  const s = list.slice().sort((a, b) => a - b);
  const pick = (p) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))];
  return {
    count: s.length,
    minMs: Number(s[0].toFixed(2)),
    medianMs: Number(s[Math.floor(s.length / 2)].toFixed(2)),
    p95Ms: Number(pick(0.95).toFixed(2)),
    worstMs: Number(s[s.length - 1].toFixed(2)),
  };
}
