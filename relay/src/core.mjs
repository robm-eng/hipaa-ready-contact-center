// Softphone relay core (contract ccv1, MIX.md v4). Shared by the local proof
// server and the Edge actor. Per-listener routing/mixing lives in mix.mjs.
import crypto from "node:crypto";
import {
  PROTOCOL_VERSION, SOUND_FRAME_BYTES, MAX_QUEUED_FRAMES, TOKEN_TTL_SEC,
  makeBrowserFrame, summarizeMs,
  verifyBrowserToken, verifyControlHeaders, verifyTelnyxAddress, signControlHeaders,
  validateAndNormalizeControl,
} from "./contract.mjs";
import { makeHoldFrame } from "./hold-sound.mjs";
import {
  FRAME_MS, GATE_RETRY_MS,
  createMixState, sourcesFor, reconcile, pushFrame, tick,
  isOutsideGuardMove, guardToneFrame, isCallerHeld, outsideHoldActive,
  callerLegOpen,
} from "./mix.mjs";
import {
  isOpen, sendText, sendBinary, closeWs, header, rawToBuffer, textOfMessage,
} from "./socket.mjs";
import { clearGateTimers, confirmGate, updateGates } from "./gates.mjs";
import {
  isOutsideStreamUrl, clearOutsideGuard, startOutsideGuard, attachOutsideLeg,
} from "./outside.mjs";
import { attachBrowser as attachBrowserSocket } from "./browsers.mjs";
import { ClipPlayer } from "./clips.mjs";
import { loadClip as defaultLoadClip } from "./clip-files.mjs";
import { createFrameOrder } from "./frame-order.mjs";

const APP_EVENT_RETRIES = 3;
const EVENT_CONFIG_MAX_TRIES = 5;
const EVENT_CONFIG_TOTAL_MS = 15000;
const EVENT_CONFIG_ATTEMPT_TIMEOUT_MS = 3000;
const EVENT_CONFIG_RETRY_DELAY_MS = 100;
const LOW_WATER = 2048;
const MAX_PENDING_STATS = 4000;
const RENEW_WINDOW_MS = 5000;
const DTMF_DIGITS = new Set(["0", "1", "2", "3", "4", "5", "6", "7", "8", "9", "*", "#"]);
const DTMF_NAMES = {
  star: "*", asterisk: "*",
  pound: "#", hash: "#", number_sign: "#",
  zero: "0", one: "1", two: "2", three: "3", four: "4",
  five: "5", six: "6", seven: "7", eight: "8", nine: "9",
};

function delay(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms); });
}
function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve({ timedOut: true });
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ value });
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ failed: true });
      },
    );
  });
}
function usableEventConfig(cfg) {
  if (!cfg || typeof cfg !== "object") return null;
  const secret = typeof cfg.secret === "string" ? cfg.secret : "";
  const rawAppUrl = typeof cfg.appUrl === "string" ? cfg.appUrl : "";
  const appUrl = rawAppUrl.trim().replace(/\/+$/, "");
  if (!secret || !appUrl) return null;
  return { secret, appUrl };
}

function normalizeDtmfDigit(raw) {
  if (typeof raw === "number" && Number.isInteger(raw)) raw = String(raw);
  if (typeof raw !== "string") return null;
  const text = raw.trim().toLowerCase();
  if (DTMF_DIGITS.has(text)) return text;
  if (Object.prototype.hasOwnProperty.call(DTMF_NAMES, text)) return DTMF_NAMES[text];
  return null;
}

function parseBrowserFrameSafe(buf) {
  if (!buf || buf.length < 168 || buf[0] !== 1) return null;
  return { flags: buf[1], seq: buf.readUInt16BE(2), clockMs: buf.readUInt32BE(4), payload: buf.subarray(8, 168) };
}
function concatFrame(seq, clockMs, payload) {
  const out = Buffer.alloc(8 + payload.length);
  out[0] = 1; out[1] = 0;
  out.writeUInt16BE(seq & 0xffff, 2);
  out.writeUInt32BE(clockMs >>> 0, 4);
  payload.copy(out, 8);
  return out;
}
function mediaTrackOf(msg) {
  const media = msg.media && typeof msg.media === "object" ? msg.media : {};
  return typeof media.track === "string" && media.track ? media.track : "default";
}
function mediaNumber(msg) {
  const media = msg.media && typeof msg.media === "object" ? msg.media : {};
  if (media.chunk !== undefined && media.chunk !== null && media.chunk !== "") return media.chunk;
  return msg.sequence_number;
}
export class RelayCore {
  constructor({ secret = "", publicKeyB64 = "", publicKeyObj = null, appUrl = "", getConfig = null, eventConfig = null, log = () => {}, fetchImpl = globalThis.fetch, now = Date.now, gateRetryMs = GATE_RETRY_MS, renewWindowMs = RENEW_WINDOW_MS, loadClip = defaultLoadClip, clipSetInterval = null, clipClearInterval = null, loadState = null, saveState = null } = {}) {
    // A room may start without secrets: fetch() authenticates before calling
    // it. The local proof host still passes them for its own auth checks.
    this.secret = typeof secret === "string" ? secret : "";
    this.publicKeyB64 = publicKeyB64 || "";
    this.publicKeyObj = publicKeyObj || null;
    this.appUrl = String(appUrl || "").replace(/\/+$/, "");
    this.getConfig = typeof getConfig === "function" ? getConfig : null;
    const ec = eventConfig && typeof eventConfig === "object" ? eventConfig : {};
    this.eventConfigMaxTries = Number.isFinite(ec.maxTries) && ec.maxTries > 0 ? Math.floor(ec.maxTries) : EVENT_CONFIG_MAX_TRIES;
    this.eventConfigTotalMs = Number.isFinite(ec.totalMs) && ec.totalMs > 0 ? ec.totalMs : EVENT_CONFIG_TOTAL_MS;
    this.eventConfigAttemptTimeoutMs = Number.isFinite(ec.attemptTimeoutMs) && ec.attemptTimeoutMs > 0 ? ec.attemptTimeoutMs : EVENT_CONFIG_ATTEMPT_TIMEOUT_MS;
    this.eventConfigRetryDelayMs = Number.isFinite(ec.retryDelayMs) && ec.retryDelayMs >= 0 ? ec.retryDelayMs : EVENT_CONFIG_RETRY_DELAY_MS;
    this.log = log;
    this.fetchImpl = fetchImpl;
    this.now = now;
    this.gateRetryMs = gateRetryMs;
    this.renewWindowMs = renewWindowMs;
    this.loadClip = loadClip;
    this.clipSetInterval = clipSetInterval;
    this.clipClearInterval = clipClearInterval;
    this.loadState = typeof loadState === "function" ? loadState : null;
    this.saveState = typeof saveState === "function" ? saveState : null;
    this.rooms = new Map();
    this.rejects = {};
    this.startedAt = Date.now();
  }

  bumpReject(reason) {
    this.rejects[reason] = (this.rejects[reason] || 0) + 1;
  }

  verifyEd25519(message, signatureB64) {
    if (!this.publicKeyObj) return false;
    try {
      const sig = Buffer.from(String(signatureB64 || ""), "base64");
      if (sig.length !== 64) return false;
      return crypto.verify(null, Buffer.from(message), this.publicKeyObj, sig);
    } catch { return false; }
  }

  // ---- auth checks (call before accepting upgrades / control) ----
  // With no secret configured every check fails closed.
  checkTelnyx({ roomId, url, headers, nowSec = Math.floor(this.now() / 1000) }) {
    if (!this.secret) { this.bumpReject("telnyx_no_secret"); return { ok: false, reason: "not_configured" }; }
    const u = new URL(url, "http://placeholder.local");
    const exp = u.searchParams.get("exp");
    const k = u.searchParams.get("k");
    const addr = verifyTelnyxAddress(this.secret, roomId, exp, k, nowSec);
    if (!addr.ok) { this.bumpReject("telnyx_" + addr.reason); return addr; }
    const ts = header(headers, "telnyx-timestamp");
    const sig = header(headers, "telnyx-signature-ed25519");
    if (!ts || !sig) { this.bumpReject("telnyx_missing_sig"); return { ok: false, reason: "missing_sig" }; }
    const tsNum = Number(ts);
    if (!Number.isFinite(tsNum) || Math.abs(nowSec - tsNum) > 300) { this.bumpReject("telnyx_stale_ts"); return { ok: false, reason: "stale_ts" }; }
    if (!this.publicKeyObj) { this.bumpReject("telnyx_no_public_key"); return { ok: false, reason: "no_public_key" }; }
    if (!this.verifyEd25519(`${ts}|${url}`, sig)) { this.bumpReject("telnyx_bad_sig"); return { ok: false, reason: "bad_sig" }; }
    return { ok: true };
  }

  checkBrowser({ roomId, token, nowSec = Math.floor(this.now() / 1000) }) {
    if (!this.secret) { this.bumpReject("browser_no_secret"); return { ok: false, reason: "not_configured" }; }
    const v = verifyBrowserToken(this.secret, token, nowSec);
    if (!v.ok) { this.bumpReject("browser_" + v.reason); return v; }
    if (v.payload.room !== roomId) { this.bumpReject("browser_room_mismatch"); return { ok: false, reason: "room_mismatch" }; }
    const room = this.rooms.get(roomId);
    if (room) {
      this.pruneUsedJtis(room, nowSec);
      if (room.usedJtis.has(v.payload.jti)) { this.bumpReject("browser_reused_token"); return { ok: false, reason: "reused_token" }; }
      room.knownStaff.add(v.payload.user);
    }
    return { ok: true, payload: v.payload };
  }

  checkControl({ rawBody, headers, nowSec = Math.floor(this.now() / 1000) }) {
    if (!this.secret) { this.bumpReject("control_no_secret"); return { ok: false, reason: "not_configured" }; }
    const ts = header(headers, "x-cc-ts");
    const sig = header(headers, "x-cc-sig");
    const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString("utf8") : String(rawBody || "");
    const v = verifyControlHeaders(this.secret, ts, sig, bodyStr, nowSec);
    if (!v.ok) { this.bumpReject("control_" + v.reason); return v; }
    return { ok: true };
  }

  // ---- rooms ----
  getRoom(id) {
    let room = this.rooms.get(id);
    if (room) return room;
    room = {
      id, createdAt: Date.now(), v: 0, ended: false,
      noticeOnly: String(id).startsWith("staff."), changedPending: false, changedTimer: null,
      talk: new Set(), consult: new Set(), listen: new Set(), coach: new Map(), hold: false,
      waiting: false, speaking: false,
      gate: new Map(), gateTimers: new Map(), gateConfirmed: new Set(), say: [], rec: null,
      sayId: null, sayKey: null, sayRequest: null, sayPending: false, clipPlayer: null,
      browsers: new Map(), pendingRenews: new Map(), knownStaff: new Set(), userSockets: new Map(),
      usedJtis: new Map(), liveVoices: new Set(),
      telnyx: null, telnyxEverConnected: false, telnyxReady: false, outside: null,
      liveTelnyx: false,
      marks: new Map(), markSeq: 0, proofMarks: false, markEvery: 5,
      holdTimer: null, holdIndex: 0,
      mix: createMixState(), mixTimer: null, mixNextAt: null,
      frameOrder: { caller: createFrameOrder(), outside: createFrameOrder() },
      syncing: false, syncAgain: false,
      outQueues: new Map(),
      stats: {
        rxMediaFrames: 0, rxMediaBytes: 0, rxChunkSizes: {}, rxWrongLen: 0,
        txMediaFrames: 0, txMediaBytes: 0, txFramesToBrowsers: 0,
        droppedOldest: 0, droppedMuted: 0, droppedNotTalk: 0, droppedHeld: 0,
        purgedOnClear: 0, purgedOnRoute: 0,
        droppedNoTelnyx: 0, browserFramesWhileMuted: 0, invalidBrowserFrames: 0,
        droppedOutOfOrder: 0,
        marksSent: 0, markRttsMs: [], clearSent: 0, holdFramesSent: 0, waitingFramesSent: 0,
        muteCount: 0, unmuteCount: 0, pings: 0,
        telnyxConnections: 0, telnyxCloseCodes: [],
        telnyxEvents: { connected: 0, start: 0, stop: 0, error: 0, dtmf: 0, mark: 0 },
        browserConnections: 0, browserCloses: [],
        appEvents: [], appEventsFailed: 0, appEventsRejected: 0, appEventsSkipped: 0,
        controlCount: 0, controlIgnored: 0,
        changedNotices: 0, changedNoticesCoalesced: 0,
        confirmTimeouts: 0, lateTicks: 0,
        legSockets: 0,
        lastRxMediaAt: null, lastCallerMediaAt: null, callerAttachedAt: null,
        firstStaffFrameToCallerAt: null,
        lastBrowserAudioAt: null, mutedAt: null,
        lastBrowserAudioBeforeMuteAt: null, browserFramesAfterMuteArrived: 0,
      },
    };
    this.rooms.set(id, room);
    let snapshot = null;
    if (this.loadState) {
      try { snapshot = this.loadState(id); } catch { snapshot = null; }
    }
    if (snapshot && typeof snapshot === "object" && this.applyRoomSnapshot(room, snapshot)) {
      this.pruneUsedJtis(room);
      if (room.ended) {
        this.log(`room_restored_ended room=${id} v=${room.v}`);
        return room;
      }
      if (room.liveTelnyx) {
        // The previous process's Telnyx socket is gone and its close handler
        // never ran. Post one lost event, then persist the cleared flag so a
        // second restart cannot post it again.
        room.liveTelnyx = false;
        this.persistRoom(room);
        this.postAppEvent(room, "telnyx_lost", null);
      } else {
        this.persistRoom(room);
      }
      this.log(`room_restored room=${id} v=${room.v}`);
      return room;
    }
    this.log(`room_created room=${id}`);
    return room;
  }

  // ---- persisted room state (actor storage / local proof host) ----
  roomSnapshot(room) {
    return {
      version: 1,
      roomId: room.id,
      createdAt: room.createdAt,
      updatedAt: Date.now(),
      v: room.v,
      ended: Boolean(room.ended),
      talk: [...room.talk],
      consult: [...room.consult],
      listen: [...room.listen],
      coach: [...room.coach.entries()].map(([by, to]) => [by, [...to]]),
      hold: Boolean(room.hold),
      waiting: Boolean(room.waiting),
      speaking: Boolean(room.speaking),
      say: [...(room.say || [])],
      sayId: room.sayId ?? null,
      rec: room.rec ?? null,
      proofMarks: Boolean(room.proofMarks),
      knownStaff: [...room.knownStaff],
      usedJtis: [...room.usedJtis.entries()],
      telnyxEverConnected: Boolean(room.telnyxEverConnected),
      liveTelnyx: Boolean(room.liveTelnyx),
      firstStaffFrameToCallerAt: Number.isFinite(room.stats.firstStaffFrameToCallerAt)
        ? room.stats.firstStaffFrameToCallerAt
        : null,
    };
  }

  applyRoomSnapshot(room, snapshot) {
    if (!snapshot || typeof snapshot !== "object" || snapshot.version !== 1) return false;
    if (typeof snapshot.createdAt === "number" && Number.isFinite(snapshot.createdAt)) room.createdAt = snapshot.createdAt;
    if (typeof snapshot.v === "number" && Number.isFinite(snapshot.v)) room.v = snapshot.v;
    room.ended = Boolean(snapshot.ended);
    room.talk = new Set(Array.isArray(snapshot.talk) ? snapshot.talk.filter((x) => typeof x === "string") : []);
    room.consult = new Set(Array.isArray(snapshot.consult) ? snapshot.consult.filter((x) => typeof x === "string") : []);
    room.listen = new Set(Array.isArray(snapshot.listen) ? snapshot.listen.filter((x) => typeof x === "string") : []);
    room.coach = new Map();
    if (Array.isArray(snapshot.coach)) {
      for (const entry of snapshot.coach) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
        const to = Array.isArray(entry[1]) ? entry[1].filter((x) => typeof x === "string") : [];
        room.coach.set(entry[0], new Set(to));
      }
    }
    room.hold = Boolean(snapshot.hold);
    // Waiting-in-line state survives a relay restart so the room resumes the
    // tune as soon as Telnyx media is ready, without waiting for Center.
    room.waiting = Boolean(snapshot.waiting);
    room.speaking = Boolean(snapshot.speaking);
    room.say = Array.isArray(snapshot.say) ? snapshot.say.filter((x) => typeof x === "string") : [];
    room.sayId = typeof snapshot.sayId === "string" ? snapshot.sayId : null;
    room.rec = snapshot.rec ?? null;
    room.proofMarks = Boolean(snapshot.proofMarks);
    room.knownStaff = new Set(Array.isArray(snapshot.knownStaff) ? snapshot.knownStaff.filter((x) => typeof x === "string") : []);
    room.usedJtis = new Map();
    if (Array.isArray(snapshot.usedJtis)) {
      for (const entry of snapshot.usedJtis) {
        if (!Array.isArray(entry) || typeof entry[0] !== "string") continue;
        const exp = Number(entry[1]);
        room.usedJtis.set(entry[0], Number.isFinite(exp) ? exp : 0);
      }
    }
    room.telnyxEverConnected = Boolean(snapshot.telnyxEverConnected);
    room.liveTelnyx = Boolean(snapshot.liveTelnyx);
    const firstStaffFrame = Number(snapshot.firstStaffFrameToCallerAt);
    if (Number.isFinite(firstStaffFrame)) room.stats.firstStaffFrameToCallerAt = firstStaffFrame;
    // Restored room has no sockets or browser/Telnyx legs; the Center ring
    // replay and browser/Telnyx reconnects rebuild those. Say playback is not
    // re-armed by a restore so a restart cannot replay a finished prompt.
    room.sayKey = JSON.stringify([room.sayId, room.say]);
    room.sayRequest = { sayId: room.sayId, clips: [...room.say] };
    room.sayPending = false;
    room.liveVoices = new Set();
    return true;
  }

  persistRoom(room) {
    if (room.noticeOnly) return;
    if (!this.saveState) return;
    try {
      this.saveState(room.id, this.roomSnapshot(room));
    } catch {
      this.log(`state_save_error room=${room.id}`);
    }
  }

  pruneUsedJtis(room, nowSec = Math.floor(this.now() / 1000)) {
    if (!room || !room.usedJtis) return;
    for (const [jti, exp] of room.usedJtis) {
      if (!(Number(exp) > nowSec)) room.usedJtis.delete(jti);
    }
  }

  markJtiUsed(room, jti, exp) {
    if (!jti) return;
    const nowSec = Math.floor(this.now() / 1000);
    this.pruneUsedJtis(room, nowSec);
    const expNum = Number(exp);
    room.usedJtis.set(jti, Number.isFinite(expNum) ? expNum : nowSec + TOKEN_TTL_SEC);
  }

  reserveJti(roomId, jti, exp) {
    const room = this.getRoom(roomId);
    this.pruneUsedJtis(room);
    if (room.usedJtis.has(jti)) return { ok: false, reason: "reused_token" };
    this.markJtiUsed(room, jti, exp);
    this.persistRoom(room);
    return { ok: true };
  }

  roomStats(room) {
    const s = room.stats;
    const openLegs = (room.telnyx && isOpen(room.telnyx.ws) ? 1 : 0)
      + (room.outside && isOpen(room.outside.ws) ? 1 : 0);
    return {
      version: PROTOCOL_VERSION, room: room.id, ended: room.ended, v: room.v,
      now: Date.now(),
      hold: room.hold, waiting: Boolean(room.waiting), speaking: Boolean(room.speaking),
      rec: room.rec, say: [...(room.say || [])],
      talk: [...room.talk], consult: [...room.consult], listen: [...room.listen],
      coach: [...room.coach.entries()].map(([by, to]) => ({ by, to: [...to] })),
      browsers: [...room.browsers.values()].map((b) => ({
        user: b.user, name: b.name, tab: b.tab, muted: b.muted, socket: b.socket,
        gate: room.gate.has(b.user),
      })),
      telnyxConnected: Boolean(room.telnyx && isOpen(room.telnyx.ws)),
      callerSoundSilentSeconds: (() => {
        if (!room.telnyx || !isOpen(room.telnyx.ws)) return null;
        const last = s.lastCallerMediaAt ?? s.callerAttachedAt;
        if (!Number.isFinite(last)) return null;
        const now = this.now();
        if (!Number.isFinite(now)) return null;
        return Math.max(0, Math.floor((now - last) / 1000));
      })(),
      telnyxReady: room.telnyxReady,
      outsideConnected: Boolean(room.outside && isOpen(room.outside.ws)),
      outsideReady: Boolean(room.outside && room.outside.ready),
      stats: {
        ...s,
        mixCount: room.mix.mixCount,
        mixedListeners: room.mix.mixedListeners,
        droppedStale: room.mix.droppedStale,
        legSockets: openLegs,
        markRtt: summarizeMs(s.markRttsMs),
        markRttsMs: s.markRttsMs.slice(-200),
        rxChunkSizes: { ...s.rxChunkSizes },
        appEvents: s.appEvents.slice(-100),
      },
      rejects: { ...this.rejects },
    };
  }

  // ---- app events (signed POST, at-least-once) ----
  async resolveEventConfig() {
    if (!this.getConfig) return usableEventConfig({ secret: this.secret, appUrl: this.appUrl });
    const startedAt = this.now();
    const deadline = startedAt + this.eventConfigTotalMs;
    for (let attempt = 1; attempt <= this.eventConfigMaxTries; attempt++) {
      const left = deadline - this.now();
      if (attempt > 1 && left <= 0) break;
      const timeoutMs = Math.max(1, Math.min(this.eventConfigAttemptTimeoutMs, Math.max(1, left)));
      let pending;
      try { pending = Promise.resolve().then(() => this.getConfig()); } catch { pending = Promise.resolve(null); }
      const result = await withTimeout(pending, timeoutMs);
      const usable = usableEventConfig(result ? result.value : null);
      if (usable) return usable;
      if (attempt === this.eventConfigMaxTries) break;
      const after = deadline - this.now();
      if (after <= 0) break;
      await delay(Math.min(this.eventConfigRetryDelayMs, after));
      if (this.now() >= deadline) break;
    }
    return null;
  }

  async deliverAppEvent(room, rec, event, body) {
    const s = room.stats;
    try {
      const config = this.getConfig
        ? await this.resolveEventConfig()
        : usableEventConfig({ secret: this.secret, appUrl: this.appUrl });
      if (!config) {
        s.appEventsFailed += 1;
        this.log(`app_event_failed room=${room.id} event=${event}`);
        return;
      }
      const url = `${config.appUrl}/api/softphone/relay-events`;
      for (let attempt = 1; attempt <= APP_EVENT_RETRIES; attempt++) {
        try {
          const ts = Math.floor(this.now() / 1000);
          const headers = { "content-type": "application/json", ...signControlHeaders(config.secret, body, ts) };
          const res = await this.fetchImpl(url, { method: "POST", headers, body });
          if (res && res.ok) {
            const e = s.appEvents.find((x) => x.id === rec.id);
            if (e) e.delivered = true;
            return;
          }
          const status = Number(res && res.status) || 0;
          if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
            const e = s.appEvents.find((x) => x.id === rec.id);
            if (e) e.rejected = true;
            s.appEventsRejected += 1;
            this.log(`app_event_rejected room=${room.id} event=${event} status=${status}`);
            return;
          }
        } catch { /* retry */ }
        if (attempt < APP_EVENT_RETRIES) await delay(150 * attempt);
      }
      s.appEventsFailed += 1;
      this.log(`app_event_failed room=${room.id} event=${event}`);
    } catch {
      s.appEventsFailed += 1;
      this.log(`app_event_failed room=${room.id} event=${event}`);
    }
  }

  postAppEvent(room, event, user = null, extra = {}) {
    if (room.noticeOnly) return;
    const s = room.stats;
    const rec = { id: crypto.randomUUID(), room: room.id, event, user, at: Date.now(), ...extra };
    s.appEvents.push({ ...rec, delivered: false });
    if (s.appEvents.length > 300) s.appEvents.shift();
    if (typeof this.fetchImpl !== "function") { s.appEventsSkipped += 1; return; }
    if (!this.getConfig && (!this.appUrl || !this.secret)) { s.appEventsSkipped += 1; return; }
    const body = JSON.stringify({
      id: rec.id, room: rec.room, event: rec.event, user: rec.user, at: rec.at, ...extra,
    });
    const run = () => this.deliverAppEvent(room, rec, event, body).catch(() => {});
    if (this.getConfig) {
      // Hosted rooms resolve config asynchronously: keep one room's events in order.
      const prev = room.appEventQueue || Promise.resolve();
      const task = prev.then(run, run);
      room.appEventQueue = task;
      const clear = () => { if (room.appEventQueue === task) room.appEventQueue = null; };
      task.then(clear, clear);
    } else {
      // Local proof host has secret and appUrl directly: keep the first send immediate.
      run();
    }
  }

  // ---- outbound queues: at most 200 ms (10 frames) queued; drop oldest ----
  queueEntry(room, ws) {
    let q = room.outQueues.get(ws);
    if (!q) { q = { q: [], timer: null, flush: null }; room.outQueues.set(ws, q); }
    return q;
  }
  enqueue(room, ws, item, isAudio = false) {
    if (!isOpen(ws)) return;
    const entry = this.queueEntry(room, ws);
    if (isAudio && entry.q.length >= MAX_QUEUED_FRAMES) {
      const idx = entry.q.findIndex((x) => x.isAudio);
      if (idx >= 0) { entry.q.splice(idx, 1); room.stats.droppedOldest += 1; }
      else if (entry.q.length) { entry.q.shift(); room.stats.droppedOldest += 1; }
    }
    entry.q.push({ ...item, isAudio });
    this.pumpQueue(room, ws, entry);
  }
  pumpQueue(room, ws, entry) {
    if (entry.timer) return;
    if (!isOpen(ws)) { entry.q.length = 0; return; }
    while (entry.q.length && (ws.bufferedAmount || 0) <= LOW_WATER) {
      const item = entry.q.shift();
      if (item.kind === "binary") sendBinary(ws, item.data);
      else sendText(ws, item.text);
      if (typeof entry.flush === "function") entry.flush(item);
    }
    if (entry.q.length) {
      entry.timer = setTimeout(() => { entry.timer = null; this.pumpQueue(room, ws, entry); }, 5);
      entry.timer.unref?.();
    }
  }
  clearQueues(room) {
    for (const [, entry] of room.outQueues) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.q.length = 0;
    }
    room.outQueues.clear();
  }

  sendLegObj(room, leg, obj, { audio = false, markName = null } = {}) {
    if (!leg || !isOpen(leg.ws)) return false;
    const text = JSON.stringify(obj);
    const entry = this.queueEntry(room, leg.ws);
    if (audio && entry.q.length >= MAX_QUEUED_FRAMES) {
      const idx = entry.q.findIndex((x) => x.isAudio);
      if (idx >= 0) { entry.q.splice(idx, 1); room.stats.droppedOldest += 1; }
      else if (entry.q.length) { entry.q.shift(); room.stats.droppedOldest += 1; }
    }
    if (!entry.flush) {
      entry.flush = (item) => {
        if (item.markName && room.marks.has(item.markName)) room.marks.set(item.markName, performance.now());
      };
    }
    entry.q.push({ kind: "text", text, isAudio: audio, markName });
    this.pumpQueue(room, leg.ws, entry);
    return true;
  }
  sendTelnyxObj(room, obj, opts) {
    return this.sendLegObj(room, room.telnyx, obj, opts);
  }
  clearLeg(room, leg, why) {
    if (!leg || !isOpen(leg.ws)) return;
    const entry = this.queueEntry(room, leg.ws);
    const before = entry.q.length;
    entry.q = entry.q.filter((x) => !x.isAudio);
    if (before !== entry.q.length) room.stats.purgedOnClear += before - entry.q.length;
    room.stats.clearSent += 1;
    room.lastClearWhy = why;
    this.sendLegObj(room, leg, { event: "clear" });
  }
  sendTelnyxClear(room, why) {
    this.clearLeg(room, room.telnyx, why);
  }
  clearOutsideLeg(room, why) {
    this.clearLeg(room, room.outside, why);
  }
  dropQueue(room, ws) {
    const entry = room.outQueues.get(ws);
    if (!entry) return;
    if (entry.timer) clearTimeout(entry.timer);
    room.outQueues.delete(ws);
  }
  purgeBrowserQueue(room, ws) {
    const entry = room.outQueues.get(ws);
    if (!entry) return;
    const before = entry.q.length;
    entry.q = entry.q.filter((x) => !x.isAudio);
    if (before !== entry.q.length) room.stats.purgedOnRoute += before - entry.q.length;
  }

  // ---- sound helpers ----
  updateLegSockets(room) {
    const n = (room.telnyx && isOpen(room.telnyx.ws) ? 1 : 0)
      + (room.outside && room.outside.ws && isOpen(room.outside.ws) ? 1 : 0);
    room.stats.legSockets = n;
  }

  sendLegMedia(room, leg, payload, callerLeg = false) {
    if (!leg || !isOpen(leg.ws)) return false;
    if (callerLeg && (!room.telnyxReady || room.telnyx !== leg)) return false;
    const entry = this.queueEntry(room, leg.ws);
    if (entry.q.length >= MAX_QUEUED_FRAMES) {
      const idx = entry.q.findIndex((x) => x.isAudio);
      if (idx >= 0) { entry.q.splice(idx, 1); room.stats.droppedOldest += 1; }
      else if (entry.q.length) { entry.q.shift(); room.stats.droppedOldest += 1; }
    }
    if (!entry.flush) {
      entry.flush = (item) => {
        if (item.markName && room.marks.has(item.markName)) room.marks.set(item.markName, performance.now());
      };
    }
    const payloadB64 = payload.toString("base64");
    entry.q.push({ kind: "text", text: JSON.stringify({ event: "media", media: { payload: payloadB64 } }), isAudio: true });
    if (callerLeg) {
      room.stats.txMediaFrames += 1;
      room.stats.txMediaBytes += payload.length;
      room.lastBrowserAudioAt = Date.now();
      if (room.proofMarks && room.stats.txMediaFrames % room.markEvery === 0) {
        room.markSeq += 1;
        const name = `m${room.markSeq}`;
        room.marks.set(name, null);
        entry.q.push({ kind: "text", text: JSON.stringify({ event: "mark", mark: { name } }), markName: name });
        room.stats.marksSent += 1;
      }
    }
    this.pumpQueue(room, leg.ws, entry);
    return true;
  }

  sendBrowserPayload(room, rec, payload) {
    if (!rec || !isOpen(rec.ws)) return;
    const seq = rec.seq++ & 0xffff;
    const clockMs = Date.now() >>> 0;
    const frame = payload.length === SOUND_FRAME_BYTES
      ? makeBrowserFrame({ seq, clockMs, payload })
      : concatFrame(seq, clockMs, payload);
    this.enqueue(room, rec.ws, { kind: "binary", data: frame }, true);
    room.stats.txFramesToBrowsers += 1;
  }

  deliverFrame(room, listener, payload) {
    if (listener === "@caller") {
      return this.sendLegMedia(room, room.telnyx, payload, true);
    }
    if (listener === "@outside") {
      return this.sendLegMedia(room, room.outside, payload, false);
    }
    const rec = room.browsers.get(listener);
    if (rec) {
      this.sendBrowserPayload(room, rec, payload);
      return true;
    }
    return false;
  }

  // ---- caller clips: one clip player per caller phone leg ----
  createClipPlayer(room, ws) {
    let player;
    player = new ClipPlayer({
      callId: room.id,
      loadClip: this.loadClip,
      sendFrame: (frame) => {
        if (room.ended || room.clipPlayer !== player) return false;
        const leg = room.telnyx;
        if (!leg || leg.ws !== ws) return false;
        return this.sendLegMedia(room, leg, frame, true);
      },
      onEvent: (ev) => {
        if (ev.type === "say_done") {
          this.postAppEvent(room, "say_done", null, {
            say_id: ev.sayId ?? null,
            reason: ev.reason,
            clips: ev.clips,
            ...(Array.isArray(ev.missing) && ev.missing.length > 0
              ? { missing: ev.missing }
              : {}),
          });
          if (
            room.clipPlayer === player &&
            !room.ended &&
            (ev.reason === "ended" || ev.reason === "missing" || ev.reason === "failed")
          ) {
            this.syncRoom(room, this.now());
          }
        } else if (ev.type === "clip_missing") {
          this.log(`clip_missing room=${room.id} clip=${ev.clipId}`);
        }
      },
      ...(this.clipSetInterval ? { setInterval: this.clipSetInterval } : {}),
      ...(this.clipClearInterval ? { clearInterval: this.clipClearInterval } : {}),
    });
    return player;
  }
  stopRoomClip(room, reason = "cut") {
    const player = room.clipPlayer;
    room.clipPlayer = null;
    if (player && player.active) player.cut(reason);
  }
  syncRoomClip(room, now = this.now()) {
    if (room.ended) return;
    const player = room.clipPlayer;
    const voiceOpen = sourcesFor(room, "@caller", now).length > 0;
    const legOpen = callerLegOpen(room);
    if (player && player.active && voiceOpen) player.cut("answer");
    if (player && player.active && !legOpen) player.cut("cut");
    if (!room.sayPending) return;
    if (!player || !legOpen) return;
    const request = room.sayRequest || { sayId: null, clips: [] };
    room.sayPending = false;
    if (request.clips.length === 0) {
      if (player.active) player.say([], request.sayId);
      return;
    }
    if (voiceOpen) {
      this.postAppEvent(room, "say_done", null, {
        say_id: request.sayId ?? null,
        reason: "answer",
        clips: [...request.clips],
      });
      return;
    }
    player.say(request.clips, request.sayId);
  }

  // ---- hold/waiting audio: caller while held or waiting quietly; outside in no list ----
  syncHold(room, now = this.now()) {
    if (room.ended) {
      if (room.holdTimer) { clearInterval(room.holdTimer); room.holdTimer = null; }
      return;
    }
    const callerClip = Boolean(room.clipPlayer && room.clipPlayer.active);
    const waitingPhase = Boolean(room.waiting);
    const waitingMusic = waitingPhase && !room.speaking;
    const wantWaiting = callerLegOpen(room) && isCallerHeld(room, now) && waitingMusic && !callerClip;
    const wantCallerHold = callerLegOpen(room) && isCallerHeld(room, now) && !waitingPhase && !callerClip;
    const wantCaller = wantWaiting || wantCallerHold;
    const wantOutside = outsideHoldActive(room);
    const want = wantCaller || wantOutside;
    if (want && !room.holdTimer) {
      room.holdIndex = 0;
      const tickHold = () => {
        if (room.ended) return;
        const t = this.now();
        const clip = Boolean(room.clipPlayer && room.clipPlayer.active);
        const waiting = Boolean(room.waiting);
        const ww = callerLegOpen(room) && isCallerHeld(room, t) && waiting && !room.speaking && !clip;
        const wh = callerLegOpen(room) && isCallerHeld(room, t) && !waiting && !clip;
        const ow = outsideHoldActive(room);
        if (!ww && !wh && !ow) return;
        const frame = makeHoldFrame(room.holdIndex++);
        if (ww) {
          this.sendLegObj(room, room.telnyx, { event: "media", media: { payload: frame.toString("base64") } }, { audio: true });
          room.stats.waitingFramesSent += 1;
        }
        if (wh) {
          this.sendLegObj(room, room.telnyx, { event: "media", media: { payload: frame.toString("base64") } }, { audio: true });
          room.stats.holdFramesSent += 1;
        }
        if (ow) {
          this.sendLegObj(room, room.outside, { event: "media", media: { payload: frame.toString("base64") } }, { audio: true });
          room.stats.holdFramesSent += 1;
        }
      };
      tickHold();
      room.holdTimer = setInterval(tickHold, FRAME_MS);
      room.holdTimer.unref?.();
    } else if (!want && room.holdTimer) {
      clearInterval(room.holdTimer);
      room.holdTimer = null;
    }
  }

  // ---- mixed listener clock ----
  mixedCount(room) {
    let mixed = 0;
    for (const sources of room.mix.routes.values()) if (sources.length >= 2) mixed += 1;
    return mixed;
  }
  syncMixClock(room, now = this.now()) {
    const mixed = this.mixedCount(room);
    if (mixed > 0 && !room.mixTimer) {
      room.mixNextAt = now + FRAME_MS;
      this.armMixTimer(room);
    } else if (mixed === 0 && room.mixTimer) {
      clearTimeout(room.mixTimer);
      room.mixTimer = null;
      room.mixNextAt = null;
    }
  }
  armMixTimer(room) {
    if (room.ended || room.mixNextAt == null) return;
    const delay = Math.max(0, room.mixNextAt - this.now());
    room.mixTimer = setTimeout(() => this.runMixTimer(room), delay);
    room.mixTimer.unref?.();
  }
  runMixTimer(room) {
    room.mixTimer = null;
    if (room.ended) { room.mixNextAt = null; return; }
    if (this.mixedCount(room) === 0) { room.mixNextAt = null; return; }
    const now = this.now();
    if (room.mixNextAt == null) return;
    if (now < room.mixNextAt) { this.armMixTimer(room); return; }
    const late = Math.floor((now - room.mixNextAt) / FRAME_MS);
    if (late > 0) {
      room.stats.lateTicks += late;
      room.mixNextAt += late * FRAME_MS;
    }
    const deliveries = tick(room, now);
    for (const d of deliveries) this.deliverFrame(room, d.listener, d.frame);
    room.mixNextAt += FRAME_MS;
    this.armMixTimer(room);
  }

  // ---- state broadcast ----
  callerState(room) {
    if (room.telnyx && isOpen(room.telnyx.ws)) return "connected";
    return room.telnyxEverConnected ? "gone" : "waiting";
  }
  modeFor(room, user) {
    if (room.talk.has(user)) return "talk";
    if (room.consult.has(user)) return "consult";
    if (room.listen.has(user)) return "listen";
    if (room.coach.has(user)) return "coach";
    if (room.hold) return "hold";
    return "none";
  }
  stateFor(room, user) {
    const peers = [];
    for (const b of room.browsers.values()) if (b.user !== user) peers.push({ user: b.user, name: b.name });
    const gated = room.gate.has(user);
    return {
      t: "state", caller: this.callerState(room), mode: this.modeFor(room, user), peers,
      v: gated ? room.gate.get(user) : room.v, gate: gated,
    };
  }
  broadcastState(room) {
    if (room.noticeOnly) return;
    for (const b of room.browsers.values()) {
      if (isOpen(b.ws)) sendText(b.ws, JSON.stringify(this.stateFor(room, b.user)));
    }
  }

  // Tell-only notice for one room: a small {"t":"changed"} message with no
  // caller data, coalesced so a burst of Center saves becomes one notice.
  // Never creates a room, never waits for a socket, and failures are ignored.
  notifyChanged(roomId) {
    const room = this.rooms.get(String(roomId ?? ""));
    if (!room || room.ended) return { ok: true, sent: 0, queued: false, coalesced: false };
    if (room.changedPending) {
      room.stats.changedNoticesCoalesced += 1;
      return { ok: true, sent: 0, queued: false, coalesced: true };
    }
    room.changedPending = true;
    const timer = setTimeout(() => {
      room.changedPending = false;
      room.changedTimer = null;
      if (room.ended) return;
      for (const b of room.browsers.values()) {
        if (isOpen(b.ws)) sendText(b.ws, JSON.stringify({ t: "changed" }));
      }
      room.stats.changedNotices += 1;
    }, 10);
    if (typeof timer.unref === "function") timer.unref();
    room.changedTimer = timer;
    return { ok: true, sent: 0, queued: true, coalesced: false };
  }

  // ---- socket numbers and control reply ----
  nextSocket(room, user) {
    const n = (room.userSockets.get(user) || 0) + 1;
    room.userSockets.set(user, n);
    return n;
  }
  socketList(room) {
    const out = [];
    for (const b of room.browsers.values()) {
      if (b.ws && isOpen(b.ws)) out.push({ user: b.user, socket: b.socket });
    }
    if (room.outside && room.outside.ws && isOpen(room.outside.ws)) {
      out.push({ user: "@outside", socket: room.outside.socket });
    }
    return out;
  }
  controlReply(room, extra = {}) {
    return { ok: true, ...extra, v: room.v, rec: room.rec, sockets: this.socketList(room) };
  }

  // ---- central sync: reconcile, purge, clips, clock, hold, user_live ----
  syncRoom(room, now = this.now(), opts = {}) {
    if (room.ended || room.noticeOnly) return;
    if (room.syncing) { room.syncAgain = true; return; }
    room.syncing = true;
    try {
      do {
        room.syncAgain = false;
        const rec = reconcile(room, now);
        for (const listener of rec.purged) {
          if (listener === "@caller" || listener === "@outside") continue;
          const b = room.browsers.get(listener);
          if (b) this.purgeBrowserQueue(room, b.ws);
        }
        for (const legId of new Set(rec.clearLegs || [])) {
          if (legId === "@caller") this.clearLeg(room, room.telnyx, "route");
          else if (legId === "@outside") this.clearLeg(room, room.outside, "route");
        }
        this.syncRoomClip(room, now);
        this.syncMixClock(room, now);
        this.syncHold(room, now);
        this.syncLiveOpen(room, now, opts && opts.live);
      } while (room.syncAgain && !room.ended);
    } finally {
      room.syncing = false;
    }
  }
  syncLiveOpen(room, now = this.now(), forced = null) {
    if (room.ended) return;
    const open = new Set(sourcesFor(room, "@caller", now));
    for (const id of open) {
      if (room.liveVoices.has(id)) continue;
      const v = forced && forced.user === id ? forced.v : room.v;
      this.postAppEvent(room, "user_live", id, { v });
    }
    room.liveVoices = open;
  }

  // ---- browser attach / renew / takeover ----
  attachBrowser(roomId, ws, payload) {
    return attachBrowserSocket(this, roomId, ws, payload);
  }

  // ---- browser frames/messages ----
  handleBrowserMessage(room, rec, data, isBinary) {
    if (room.browsers.get(rec.key ?? rec.user) !== rec) return;
    const s = room.stats;
    if (isBinary) {
      const buf = rawToBuffer(data);
      const parsed = parseBrowserFrameSafe(buf);
      if (!parsed) { s.invalidBrowserFrames += 1; return; }
      if (rec.muted) {
        s.browserFramesWhileMuted += 1;
        if (s.mutedAt != null && Date.now() >= s.mutedAt) s.browserFramesAfterMuteArrived += 1;
        return;
      }
      if (room.ended) return;
      // Gated staff audio is forwarded only after the exact live confirmation.
      if (room.gate && room.gate.has(rec.user)) return;
      const inTalk = room.talk.has(rec.user);
      const inConsult = room.consult.has(rec.user);
      const isCoach = room.coach.has(rec.user);
      if (!inTalk && !inConsult && !isCoach) { s.droppedNotTalk += 1; return; }
      if (inTalk && (!room.telnyx || !isOpen(room.telnyx.ws) || !room.telnyxReady)) {
        s.droppedNoTelnyx += 1;
      }
      rec.lastAudioAt = Date.now();
      s.lastBrowserAudioAt = Date.now();
      const now = this.now();
      const deliveries = pushFrame(room, rec.user, parsed.payload, now);
      for (const d of deliveries) {
        const sent = this.deliverFrame(room, d.listener, d.frame);
        if (sent && d.listener === "@caller" && s.firstStaffFrameToCallerAt == null) {
          const firstAt = Date.now();
          s.firstStaffFrameToCallerAt = firstAt;
          this.postAppEvent(room, "first_staff_frame", rec.user, { at: firstAt });
        }
      }
      return;
    }
    const text = textOfMessage(data, false);
    if (text == null) return;
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    if (msg.t === "live") {
      if (typeof msg.v !== "number" || !Number.isFinite(msg.v)) return;
      confirmGate(this, room, rec.user, msg.v);
      return;
    }
    if (msg.t === "ping") {
      s.pings += 1;
      sendText(rec.ws, JSON.stringify({ t: "pong", at: msg.at ?? null }));
      return;
    }
    if (msg.t === "mute") {
      const want = Boolean(msg.on);
      if (want && !rec.muted) {
        rec.muted = true;
        s.muteCount += 1;
        s.mutedAt = Date.now();
        s.lastBrowserAudioBeforeMuteAt = s.lastBrowserAudioAt;
        s.browserFramesAfterMuteArrived = 0;
        this.sendTelnyxClear(room, "mute");
      } else if (!want && rec.muted) {
        rec.muted = false;
        s.unmuteCount += 1;
      }
    }
  }

  // ---- telnyx attach (caller leg default; outside leg by stream=@outside) ----
  attachTelnyx(roomId, ws, meta = {}) {
    const room = this.getRoom(roomId);
    if (room.ended) { closeWs(ws, 1000, "ended"); return; }
    if (isOutsideStreamUrl(meta.streamUrl)) return attachOutsideLeg(this, room, ws, meta);
    if (room.telnyx) {
      const old = room.telnyx.ws;
      room.telnyx = null;
      room.telnyxReady = false;
      this.stopRoomClip(room, "cut");
      this.dropQueue(room, old);
      if (old && old !== ws) closeWs(old, 1000, "replaced");
    }
    room.marks.clear();
    room.frameOrder?.caller?.reset();
    room.telnyx = { ws, connectedAt: Date.now(), streamUrl: meta.streamUrl || "" };
    room.stats.callerAttachedAt = this.now();
    room.stats.lastCallerMediaAt = null;
    room.telnyxReady = false;
    room.liveTelnyx = true;
    room.clipPlayer = this.createClipPlayer(room, ws);
    room.stats.telnyxConnections += 1;
    this.updateLegSockets(room);
    this.log(`telnyx_connected room=${room.id} count=${room.stats.telnyxConnections}`);
    this.persistRoom(room);
    ws.on("message", (data, isBinary) => this.handleTelnyxMessage(room, ws, data, isBinary, "caller"));
    ws.on("close", (code) => {
      room.stats.telnyxCloseCodes.push({ code, at: Date.now() });
      if (room.stats.telnyxCloseCodes.length > 50) room.stats.telnyxCloseCodes.shift();
      if (!room.telnyx || room.telnyx.ws !== ws) return; // replaced
      room.telnyx = null;
      room.telnyxReady = false;
      this.stopRoomClip(room, "cut");
      this.dropQueue(room, ws);
      room.marks.clear();
      this.updateLegSockets(room);
      room.liveTelnyx = false;
      this.persistRoom(room);
      if (!room.ended) {
        this.syncRoom(room, this.now());
        this.postAppEvent(room, "telnyx_lost", null);
        this.broadcastState(room);
      }
      this.log(`telnyx_closed room=${room.id} code=${code}`);
    });
  }
  handleTelnyxMessage(room, ws, data, isBinary, legRole = "caller") {
    const s = room.stats;
    if (room.ended) return;
    if (legRole === "caller") {
      if (!room.telnyx || room.telnyx.ws !== ws) return;
    } else {
      if (!room.outside || room.outside.ws !== ws) return;
    }
    if (isBinary) return;
    const text = textOfMessage(data, false);
    if (!text) return;
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== "object") return;
    const ev = msg.event;
    if (ev === "media") {
      const payloadB64 = msg.media && msg.media.payload;
      if (typeof payloadB64 !== "string") return;
      let payload;
      try { payload = Buffer.from(payloadB64, "base64"); } catch { return; }
      s.rxMediaFrames += 1;
      s.rxMediaBytes += payload.length;
      s.rxChunkSizes[payload.length] = (s.rxChunkSizes[payload.length] || 0) + 1;
      s.lastRxMediaAt = Date.now();
      if (payload.length !== SOUND_FRAME_BYTES) s.rxWrongLen += 1;
      const now = this.now();
      const track = mediaTrackOf(msg);
      const number = mediaNumber(msg);
      if (legRole === "caller") {
        s.lastCallerMediaAt = now;
        if (room.hold) { s.droppedHeld += 1; return; }
        if (room.frameOrder && !room.frameOrder.caller.accept(track, number)) {
          s.droppedOutOfOrder += 1;
          return;
        }
        const deliveries = pushFrame(room, "@caller", payload, now);
        for (const d of deliveries) this.deliverFrame(room, d.listener, d.frame);
        return;
      }
      const o = room.outside;
      if (!o || o.ws !== ws) return;
      if (room.frameOrder && !room.frameOrder.outside.accept(track, number)) {
        s.droppedOutOfOrder += 1;
        return;
      }
      if (!o.hasMedia) {
        o.hasMedia = true;
        this.postAppEvent(room, "outside_sound", "@outside");
        this.syncRoom(room, now);
      }
      // The guard hides outside from the caller via sourcesFor(caller); it
      // never drops outside for listeners or private talk.
      const deliveries = pushFrame(room, "@outside", payload, now);
      for (const d of deliveries) this.deliverFrame(room, d.listener, d.frame);
      return;
    }
    if (ev === "mark") {
      const name = msg.mark && msg.mark.name;
      if (!name || !room.marks.has(name)) return;
      s.telnyxEvents.mark += 1;
      const sentAt = room.marks.get(name);
      room.marks.delete(name);
      if (sentAt != null) {
        const rtt = Number((performance.now() - sentAt).toFixed(2));
        s.markRttsMs.push(rtt);
        if (s.markRttsMs.length > MAX_PENDING_STATS) s.markRttsMs.shift();
      }
      return;
    }
    if (ev === "connected") {
      s.telnyxEvents.connected += 1;
      return;
    }
    if (ev === "start") {
      s.telnyxEvents.start += 1;
      if (legRole === "caller") {
        room.frameOrder?.caller?.reset();
        room.telnyxReady = true;
        room.telnyxEverConnected = true;
        room.mediaFormat = msg.start && msg.start.media_format ? msg.start.media_format : null;
        this.persistRoom(room);
        this.postAppEvent(room, "telnyx_connected", null);
        this.syncRoom(room, this.now());
        this.broadcastState(room);
      } else {
        const o = room.outside;
        if (!o) return;
        room.frameOrder?.outside?.reset();
        o.ready = true;
        if (o.guardUntil && this.now() < o.guardUntil) this.sendLegMedia(room, o, guardToneFrame(0), false);
        this.syncRoom(room, this.now());
        this.broadcastState(room);
      }
      return;
    }
    if (ev === "stop") {
      s.telnyxEvents.stop += 1;
      return;
    }
    if (ev === "error") {
      s.telnyxEvents.error += 1;
      const p = msg.payload || {};
      s.lastTelnyxError = { code: p.code ?? null, title: p.title ?? null, detail: String(p.detail || "").slice(0, 160) };
      this.log(`telnyx_error room=${room.id} code=${p.code ?? "?"}`);
      return;
    }
    if (ev === "dtmf") {
      s.telnyxEvents.dtmf += 1;
      if (legRole !== "caller") return;
      const raw = (msg.dtmf && typeof msg.dtmf === "object" ? msg.dtmf.digit : msg.dtmf) ?? msg.digit;
      const digit = normalizeDtmfDigit(raw);
      if (digit) this.postAppEvent(room, "dtmf", null, { digit });
      return;
    }
  }

  // ---- control ----
  applyControl(roomId, body) {
    const room = this.getRoom(roomId);
    const knownStaff = new Set(room.knownStaff);
    for (const u of room.browsers.keys()) knownStaff.add(u);
    for (const u of room.pendingRenews.keys()) knownStaff.add(u);
    const val = validateAndNormalizeControl(body, { knownStaff });
    if (!val.ok) return { status: 400, body: { ok: false, error: val.error } };
    if (room.ended) return { status: 200, body: this.controlReply(room, { ignored: true, reason: "ended" }) };
    const nextV = val.value;
    if (nextV.v <= room.v) {
      room.stats.controlIgnored += 1;
      return { status: 200, body: this.controlReply(room, { ignored: true }) };
    }
    const now = this.now();
    const prev = {
      talk: new Set(room.talk), consult: new Set(room.consult),
      listen: new Set(room.listen), coach: new Map(room.coach), hold: room.hold,
      waiting: Boolean(room.waiting), speaking: Boolean(room.speaking),
    };
    const next = {
      talk: new Set(nextV.talk), consult: new Set(nextV.consult),
      listen: new Set(nextV.listen), coach: new Map(nextV.coach), hold: nextV.hold,
    };
    const gateIds = new Set(nextV.gate);
    // Snapshot bye targets before lists change: only sockets connected when
    // this body applies are closed, never one connected after it.
    const byeTargets = [];
    for (const entry of nextV.bye || []) {
      const rec = room.browsers.get(entry.user) || null;
      const pending = room.pendingRenews.get(entry.user) || null;
      if (rec || pending) byeTargets.push({ ...entry, rec, pending });
    }

    room.v = nextV.v;
    room.stats.controlCount += 1;
    room.talk = next.talk;
    room.consult = next.consult;
    room.listen = next.listen;
    room.coach = next.coach;
    room.hold = next.hold;
    if (nextV.waiting !== undefined) room.waiting = nextV.waiting;
    if (nextV.speaking !== undefined) room.speaking = nextV.speaking;
    room.say = nextV.say;
    room.sayId = nextV.say_id ?? null;
    const sayKey = JSON.stringify([room.sayId, room.say]);
    if (sayKey !== room.sayKey) {
      room.sayKey = sayKey;
      room.sayRequest = { sayId: room.sayId, clips: [...room.say] };
      room.sayPending = true;
    }
    room.rec = nextV.rec;
    if (nextV.proofMarks !== undefined) room.proofMarks = Boolean(nextV.proofMarks);
    updateGates(this, room, next.talk, gateIds);
    if (isOutsideGuardMove(prev, next)) startOutsideGuard(this, room, now);

    if (!nextV.end) {
      const clearsBefore = room.stats.clearSent;
      this.syncRoom(room, now);
      const wasWaitingMusic = prev.waiting && !prev.speaking;
      const isWaitingMusic = room.waiting && !room.speaking;
      if (wasWaitingMusic && !isWaitingMusic && room.stats.clearSent === clearsBefore) {
        this.clearLeg(room, room.telnyx, "waiting");
      }
      this.broadcastState(room);
    }
    // Close named people only after the new lists are applied and announced.
    for (const target of byeTargets) {
      const { reason } = target;
      if (target.pending && room.pendingRenews.get(target.user) === target.pending) {
        if (target.pending.renewTimer) clearTimeout(target.pending.renewTimer);
        room.pendingRenews.delete(target.user);
        sendText(target.pending.ws, JSON.stringify({ t: "bye", reason }));
        closeWs(target.pending.ws, 4000, reason);
      }
      if (target.rec && room.browsers.get(target.user) === target.rec) {
        sendText(target.rec.ws, JSON.stringify({ t: "bye", reason }));
        closeWs(target.rec.ws, 4000, reason);
      }
    }
    if (nextV.dropTelnyx != null && room.telnyx) this.dropCallerLeg(room, Number(nextV.dropTelnyx) || 4000);
    if (nextV.end) this.endRoom(room);
    else this.persistRoom(room);

    const reply = { ok: true, v: room.v, rec: room.rec, sockets: this.socketList(room) };
    if (val.warnings && val.warnings.length) reply.warnings = val.warnings;
    return { status: 200, body: reply };
  }
  dropCallerLeg(room, code = 4000, reason = "proof_drop") {
    if (!room.telnyx) return false;
    const t = room.telnyx;
    room.telnyx = null;
    room.telnyxReady = false;
    room.liveTelnyx = false;
    this.persistRoom(room);
    this.stopRoomClip(room, "cut");
    this.dropQueue(room, t.ws);
    room.marks.clear();
    this.updateLegSockets(room);
    if (!room.ended) this.syncRoom(room, this.now());
    closeWs(t.ws, code, reason);
    return true;
  }

  endRoom(room) {
    if (room.ended) return;
    room.ended = true;
    room.waiting = false;
    room.speaking = false;
    room.liveTelnyx = false;
    this.stopRoomClip(room, "cut");
    room.sayPending = false;
    room.sayRequest = null;
    clearGateTimers(room);
    if (room.holdTimer) { clearInterval(room.holdTimer); room.holdTimer = null; }
    if (room.mixTimer) { clearTimeout(room.mixTimer); room.mixTimer = null; }
    room.mixNextAt = null;
    clearOutsideGuard(room);
    for (const [, rec] of room.pendingRenews) {
      if (rec.renewTimer) clearTimeout(rec.renewTimer);
      sendText(rec.ws, JSON.stringify({ t: "bye", reason: "ended" }));
      closeWs(rec.ws, 4000, "ended");
    }
    room.pendingRenews.clear();
    this.clearLeg(room, room.telnyx, "end");
    if (room.outside && room.outside.ws && isOpen(room.outside.ws)) this.clearLeg(room, room.outside, "end");
    for (const b of [...room.browsers.values()]) {
      sendText(b.ws, JSON.stringify({ t: "bye", reason: "ended" }));
      closeWs(b.ws, 4000, "ended");
    }
    room.browsers.clear();
    const t = room.telnyx;
    room.telnyx = null;
    room.telnyxReady = false;
    if (t) closeWs(t.ws, 1000, "ended");
    const o = room.outside;
    room.outside = null;
    if (o) closeWs(o.ws, 1000, "ended");
    this.clearQueues(room);
    this.updateLegSockets(room);
    this.rooms.set(room.id, room);
    this.persistRoom(room);
    this.log(`room_ended room=${room.id}`);
  }

  dropTelnyxDirect(roomId, code = 4000) {
    const room = this.rooms.get(roomId);
    if (!room || !room.telnyx) return false;
    return this.dropCallerLeg(room, code, "proof_drop");
  }
}
