// Small stand-in relay for local softphone tests. Implements the contract in
// softphone/CONTRACT.md: HTTP health/control, browser WebSocket with
// single-use tokens, Telnyx media stream WebSocket, per-room mixing/hold/end.
// It is NOT the production relay; it listens on loopback and skips the Telnyx
// ed25519 header check because the local fake Telnyx cannot sign with
// Telnyx's private key. Run directly for local mode, or require() and start.
"use strict";
const http = require("node:http");
const crypto = require("node:crypto");
const { FRAME_BYTES, FRAME_MS, mixPcmu, encodeUlaw } = require("../audio.cjs");

const VERSION = "standin-relay-1";
const MAX_QUEUE_FRAMES = 120; // 2.4 s (delay injection rehearsal)
const MAX_SAMPLES = 400;
const APP_EVENT_TYPES = new Set(["telnyx_connected", "telnyx_lost", "staff_connected", "staff_lost"]);

function b64url(buf) {
  return Buffer.from(buf).toString("base64url");
}
function hmacHex(secret, text) {
  return crypto.createHmac("sha256", secret).update(text).digest("hex");
}
function hmacB64url(secret, text) {
  return crypto.createHmac("sha256", secret).update(text).digest("base64url");
}
function safeEqualHex(a, b) {
  if (typeof a !== "string" || typeof b !== "string") return false;
  const left = Buffer.from(a, "hex");
  const right = Buffer.from(b, "hex");
  return left.length === right.length && left.length > 0 && crypto.timingSafeEqual(left, right);
}

// Tokens the app hands to the browser: base64url(JSON).base64url(HMAC).
function signBrowserToken(secret, payload) {
  const first = b64url(JSON.stringify(payload));
  const sig = hmacB64url(secret, "browser|" + first);
  return first + "." + sig;
}

function verifyBrowserToken(secret, token, room) {
  if (typeof token !== "string") return { ok: false, reason: "missing_token" };
  const dot = token.indexOf(".");
  if (dot <= 0 || dot !== token.lastIndexOf(".")) return { ok: false, reason: "bad_token" };
  const first = token.slice(0, dot);
  const given = token.slice(dot + 1);
  const expected = hmacB64url(secret, "browser|" + first);
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return { ok: false, reason: "bad_signature" };
  let payload;
  try {
    payload = JSON.parse(Buffer.from(first, "base64url").toString("utf8"));
  } catch {
    return { ok: false, reason: "bad_payload" };
  }
  if (!payload || typeof payload !== "object") return { ok: false, reason: "bad_payload" };
  if (payload.room !== room) return { ok: false, reason: "wrong_room" };
  if (!Number.isFinite(Number(payload.exp)) || Number(payload.exp) * 1000 <= Date.now()) return { ok: false, reason: "expired" };
  if (!payload.jti || !payload.user) return { ok: false, reason: "bad_payload" };
  return { ok: true, payload };
}

function telnyxUrlFor(baseUrl, secret, room, expSeconds = Math.floor(Date.now() / 1000) + 5 * 3600) {
  const k = hmacHex(secret, `telnyx|${room}|${expSeconds}`);
  const wsBase = String(baseUrl).replace(/^http/, "ws").replace(/\/$/, "");
  return `${wsBase}/v1/telnyx/${encodeURIComponent(room)}?exp=${expSeconds}&k=${k}`;
}

function controlSignature(secret, rawBody, tsSeconds = Math.floor(Date.now() / 1000)) {
  return { ts: String(tsSeconds), sig: hmacHex(secret, `${tsSeconds}.${rawBody}`) };
}

// ---- Minimal RFC 6455 server-side WebSocket -----------------------------
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";

function sendFrame(socket, opcode, payload) {
  if (socket.destroyed) return;
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(payload || "");
  let header;
  if (data.length < 126) {
    header = Buffer.from([0x80 | opcode, data.length]);
  } else if (data.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(data.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(data.length), 2);
  }
  try {
    socket.write(Buffer.concat([header, data]));
  } catch {}
}

class WSConn {
  constructor(socket, { onMessage, onClose }) {
    this.socket = socket;
    this.onMessage = onMessage;
    this.onClose = onClose;
    this.closed = false;
    this.closeCode = null;
    this.buffer = Buffer.alloc(0);
    this.fragments = [];
    this.fragmentOpcode = null;
    socket.on("data", (chunk) => this._data(chunk));
    socket.on("close", () => this._closed());
    socket.on("error", () => this._closed());
  }
  _data(chunk) {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0];
      const b1 = this.buffer[1];
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        len = Number(this.buffer.readBigUInt64BE(2));
        offset = 10;
      }
      let mask = null;
      if (masked) {
        if (this.buffer.length < offset + 4) return;
        mask = this.buffer.subarray(offset, offset + 4);
        offset += 4;
      }
      if (this.buffer.length < offset + len) return;
      let payload = Buffer.from(this.buffer.subarray(offset, offset + len));
      this.buffer = this.buffer.subarray(offset + len);
      if (mask) for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      if (opcode === 0x8) {
        // close from client
        if (payload.length >= 2) this.closeCode = payload.readUInt16BE(0);
        this.close(1000, null, { silent: true });
        return;
      }
      if (opcode === 0x9) {
        sendFrame(this.socket, 0x0a, payload);
        continue;
      }
      if (opcode === 0x0a) continue;
      if (opcode === 0x0 || opcode === 0x1 || opcode === 0x2) {
        if (opcode === 0x1 || opcode === 0x2) {
          this.fragmentOpcode = opcode;
          this.fragments = [payload];
        } else {
          this.fragments.push(payload);
        }
        if (fin) {
          const full = Buffer.concat(this.fragments);
          const kind = this.fragmentOpcode;
          this.fragments = [];
          this.fragmentOpcode = null;
          try {
            this.onMessage?.(kind, full);
          } catch {}
        }
      }
    }
  }
  sendText(text) {
    sendFrame(this.socket, 0x1, Buffer.from(String(text), "utf8"));
  }
  sendBinary(buf) {
    sendFrame(this.socket, 0x2, buf);
  }
  close(code = 1000, reasonText = "", { silent = false } = {}) {
    if (this.closed) return;
    this.closed = true;
    this.closeCode = code;
    if (!this.socket.destroyed) {
      const payload = Buffer.alloc(2 + Buffer.byteLength(reasonText || ""));
      payload.writeUInt16BE(code, 0);
      if (reasonText) payload.write(reasonText, 2);
      if (!silent) sendFrame(this.socket, 0x8, payload);
      try {
        this.socket.end();
      } catch {}
    }
    try {
      this.socket.destroySoon?.();
    } catch {}
  }
  _closed() {
    if (this._closeNotified) return;
    this._closeNotified = true;
    this.closed = true;
    try {
      this.onClose?.(this.closeCode);
    } catch {}
  }
}

// ---- Hold tone (440 Hz, 8 kHz PCMU) -------------------------------------
function makeTone() {
  const frames = [];
  for (let n = 0; n < 50; n++) {
    const samples = new Float32Array(FRAME_BYTES);
    for (let i = 0; i < FRAME_BYTES; i++) {
      const t = (n * FRAME_BYTES + i) / 8000;
      // Gentle on/off cadence so it is clearly a waiting tone, not steady noise.
      const gate = (n % 25) < 20 ? 1 : 0;
      samples[i] = gate * 0.28 * Math.sin(2 * Math.PI * 440 * t);
    }
    const i16 = new Int16Array(FRAME_BYTES);
    for (let i = 0; i < FRAME_BYTES; i++) i16[i] = Math.round(samples[i] * 32767);
    frames.push(Buffer.from(encodeUlaw(i16)));
  }
  return frames;
}

function createStandinRelay({ secret, appUrl = "", host = "127.0.0.1", port = 0, quiet = true, holdDelayMs = 0, staffToCallerMs = null, callerToStaffMs = null } = {}) {
  if (!secret) throw new Error("standin relay needs a secret");
  const toneFrames = makeTone();
  const rooms = new Map();
  const usedJti = new Set();
  const relayEventLog = [];
  const appEventDropRules = [];
  let currentHoldDelayMs = Math.max(0, Math.min(30000, Math.floor(Number(holdDelayMs) || 0)));
  let currentStaffToCallerMs = Math.max(0, Math.min(2000, Math.floor(Number(staffToCallerMs ?? process.env.SOFTPHONE_DELAY_STAFF_TO_CALLER_MS ?? 0) || 0)));
  let currentCallerToStaffMs = Math.max(0, Math.min(2000, Math.floor(Number(callerToStaffMs ?? process.env.SOFTPHONE_DELAY_CALLER_TO_STAFF_MS ?? 0) || 0)));

  function setHoldDelayMs(ms) {
    currentHoldDelayMs = Math.max(0, Math.min(30000, Math.floor(Number(ms) || 0)));
    return currentHoldDelayMs;
  }

  function cancelHoldTimer(room) {
    if (room.holdTimer) {
      clearTimeout(room.holdTimer);
      room.holdTimer = null;
    }
  }

  function log(...args) {
    if (!quiet) console.log("[standin-relay]", ...args);
  }

  function roomFor(roomId, { create = true } = {}) {
    let room = rooms.get(roomId);
    if (!room && create) {
      room = {
        id: roomId,
        v: -1,
        control: { talk: [], consult: [], listen: [], hold: false, end: false },
        ended: false,
        createdAt: Date.now(),
        telnyx: null,
        telnyxHistory: [],
        browsers: new Map(),
        browsersHistory: [],
        queues: new Map(),
        pendingTalk: new Map(),
        noTalkSince: null,
        holdToneActive: false,
        holdToneFrames: 0,
        clearSent: 0,
        toneIndex: 0,
        seq: 0,
        tickTimer: null,
        holdTimer: null,
        metrics: {
          browserFramesIn: 0,
          browserFramesOut: 0,
          telnyxFramesIn: 0,
          telnyxFramesOut: 0,
          droppedOldest: 0,
          browserToRelayMs: [],
          relayQueueMs: [],
          toTelnyxTotalMs: [],
          relayToBrowserMs: [],
          mixTicks: 0,
          mutedFramesDropped: 0,
          removedUserFramesDropped: 0,
        },
        events: [],
      };
      rooms.set(roomId, room);
      room.tickTimer = setInterval(() => tick(room), FRAME_MS);
      room.tickTimer.unref?.();
    }
    return room;
  }

  function recordSample(list, value) {
    if (!Number.isFinite(value)) return;
    list.push(Number(value.toFixed(2)));
    if (list.length > MAX_SAMPLES) list.shift();
  }

  function event(room, name, user = null, extra = {}) {
    const entry = { at: new Date().toISOString(), atMs: Date.now(), event: name, user, ...extra };
    room.events.push(entry);
    if (room.events.length > 300) room.events.shift();
    relayEventLog.push({ room: room.id, ...entry });
    if (relayEventLog.length > 1000) relayEventLog.shift();
    // The real relay reports only these four app events; control/mute/ended
    // are internal room state and the app rejects them with 400.
    if (APP_EVENT_TYPES.has(name)) {
      void notifyApp({
        id: crypto.randomUUID(),
        room: room.id,
        event: name,
        user,
        at: entry.at,
      });
    }
  }

  function shouldDropAppEvent(body) {
    for (const rule of appEventDropRules) {
      if (rule.remaining <= 0) continue;
      if (rule.type && rule.type !== body.event) continue;
      if (rule.room && rule.room !== body.room) continue;
      rule.remaining -= 1;
      rule.dropped.push({ event: body.event, room: body.room, user: body.user, at: body.at });
      return true;
    }
    return false;
  }

  async function notifyApp(body) {
    if (!appUrl) return;
    if (shouldDropAppEvent(body)) return;
    const raw = JSON.stringify(body);
    const ts = Math.floor(Date.now() / 1000);
    const sig = hmacHex(secret, `${ts}.${raw}`);
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(String(appUrl).replace(/\/$/, "") + "/api/softphone/relay-events", {
          method: "POST",
          headers: { "content-type": "application/json", "x-cc-ts": String(ts), "x-cc-sig": sig },
          body: raw,
          signal: AbortSignal.timeout(4000),
        });
        if (res.ok || (res.status >= 400 && res.status < 500)) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
    }
  }

  function sendClear(room) {
    if (!room.telnyx?.ws || room.telnyx.ws.closed) return;
    room.telnyx.ws.sendText(JSON.stringify({ event: "clear" }));
    room.clearSent += 1;
  }

  function enqueue(room, key, frame) {
    let q = room.queues.get(key);
    if (!q) {
      q = [];
      room.queues.set(key, q);
    }
    if (q.length >= MAX_QUEUE_FRAMES) {
      q.shift();
      room.metrics.droppedOldest += 1;
    }
    q.push(frame);
  }

  function connectedBrowsers(room) {
    return [...room.browsers.values()].filter((b) => b.ws && !b.ws.closed);
  }

  function modeOf(room) {
    const c = room.control;
    if (c.hold) return "hold";
    if (c.consult.length) return "consult";
    if (c.talk.length) return "talk";
    return "none";
  }

  function stateMessage(room, forBrowser) {
    const caller = room.ended ? "gone" : room.telnyx ? "connected" : "waiting";
    const peers = connectedBrowsers(room)
      .filter((b) => b.user !== forBrowser.user)
      .map((b) => ({ user: b.user, name: b.name }));
    return JSON.stringify({ t: "state", caller, mode: modeOf(room), peers });
  }

  function broadcastState(room) {
    for (const b of connectedBrowsers(room)) {
      try {
        b.ws.sendText(stateMessage(room, b));
      } catch {}
    }
  }

  function browserFrameToBinary(room, browser, pcmu) {
    room.seq = (room.seq + 1) & 0xffff;
    const out = Buffer.alloc(8 + FRAME_BYTES);
    out[0] = 1;
    out[1] = 0;
    out.writeUInt16BE(room.seq, 2);
    out.writeUInt32BE(Date.now() >>> 0, 4);
    pcmu.copy(out, 8, 0, FRAME_BYTES);
    return out;
  }

  function tick(room) {
    if (room.ended) return;
    const now = Date.now();
    const c = room.control;
    const connected = connectedBrowsers(room);
    const talkConnected = c.talk.some((u) => room.browsers.get(u) && !room.browsers.get(u).ws.closed);
    if (!c.hold) {
      if (talkConnected) room.noTalkSince = null;
      else {
        if (room.noTalkSince == null) room.noTalkSince = now;
        if (now - room.noTalkSince >= 2000) room.holdToneActive = true;
      }
      if (talkConnected) room.holdToneActive = false;
    } else {
      room.noTalkSince = null;
      room.holdToneActive = true;
    }
    const holdTone = c.hold || room.holdToneActive;

    // 1. Mix talk frames captured since the last tick and queue toward Telnyx.
    if (!c.hold && room.pendingTalk.size > 0) {
      const frames = [];
      for (const user of c.talk) {
        const frame = room.pendingTalk.get(user);
        const browser = room.browsers.get(user);
        if (frame && browser && !browser.ws.closed && !browser.muted) frames.push(frame);
      }
      room.pendingTalk.clear();
      if (frames.length > 0 && room.telnyx) {
        const mixed = mixPcmu(frames.map((f) => f.pcmu));
        if (mixed) {
          room.metrics.mixTicks += 1;
          enqueue(room, "__telnyx__", { pcmu: mixed, enqueuedAt: now, clock: frames[0].clock, recvAt: frames[0].recvAt, dueAt: now + currentStaffToCallerMs });
        }
      }
    }

    // 2. Caller hears hold audio while on hold (or nobody in talk for 2 s).
    if (holdTone && room.telnyx) {
      const tone = toneFrames[room.toneIndex % toneFrames.length];
      room.toneIndex += 1;
      room.holdToneFrames += 1;
      enqueue(room, "__telnyx__", { pcmu: tone, enqueuedAt: now, tone: true, dueAt: now + currentStaffToCallerMs });
    }

    // 3. Drain one frame toward Telnyx.
    const tq = room.queues.get("__telnyx__");
    if (tq && tq.length && room.telnyx?.ws && !room.telnyx.ws.closed && (tq[0].dueAt == null || tq[0].dueAt <= now)) {
      const frame = tq.shift();
      const sentAt = Date.now();
      if (!frame.tone) {
        recordSample(room.metrics.relayQueueMs, sentAt - frame.enqueuedAt);
        // The browser clock in the binary header is ms truncated to 32 bits.
        if (frame.clock !== undefined) recordSample(room.metrics.toTelnyxTotalMs, (sentAt - frame.clock) >>> 0);
      }
      room.metrics.telnyxFramesOut += 1;
      room.telnyx.ws.sendText(JSON.stringify({ event: "media", media: { payload: frame.pcmu.toString("base64") } }));
    }

    // 4. Drain frames to each browser, keeping at most 2 frames (~40 ms)
    // buffered like a small jitter buffer even when timers drift.
    for (const browser of connected) {
      const q = room.queues.get(browser.user);
      let sent = 0;
      while (q && q.length && (q[0].dueAt == null || q[0].dueAt <= now) && (sent === 0 || q.length > 2)) {
        const frame = q.shift();
        const sentAt = Date.now();
        recordSample(room.metrics.relayToBrowserMs, sentAt - frame.enqueuedAt);
        room.metrics.browserFramesOut += 1;
        browser.framesOut += 1;
        browser.ws.sendBinary(browserFrameToBinary(room, browser, frame.pcmu));
        sent += 1;
        if (sent >= 4) break;
      }
    }
  }

  function commitControl(room, next, prev, v) {
    room.control = next;
    // Clear late audio on hold or when somebody leaves the talk list.
    const talkRemoved = prev.talk.some((u) => !next.talk.includes(u));
    if ((next.hold && !prev.hold) || talkRemoved) sendClear(room);
    if (next.hold) {
      // Nothing buffered toward browsers should leak when hold starts.
      for (const b of connectedBrowsers(room)) room.queues.set(b.user, []);
      room.queues.set("__telnyx__", []);
    }
    if (!next.talk.some((u) => room.browsers.get(u) && !room.browsers.get(u).ws.closed)) {
      if (room.noTalkSince == null && !next.hold) room.noTalkSince = Date.now();
    } else {
      room.noTalkSince = null;
    }
    event(room, "control", null, {
      v,
      talk: next.talk,
      consult: next.consult,
      listen: next.listen,
      hold: next.hold,
    });
    broadcastState(room);
  }

  function applyControl(room, body) {
    if (!body || typeof body !== "object") return;
    const v = Number(body.v);
    if (!Number.isFinite(v) || v <= room.v) return;
    // Reserve the version right away so a repeat or older body is ignored
    // even while a delayed hold is waiting to be applied.
    room.v = v;
    const prev = room.control;
    const next = {
      talk: Array.isArray(body.talk) ? body.talk.map(String) : [],
      consult: Array.isArray(body.consult) ? body.consult.map(String) : [],
      listen: Array.isArray(body.listen) ? body.listen.map(String) : [],
      hold: Boolean(body.hold),
      end: Boolean(body.end),
    };
    if (next.end) {
      cancelHoldTimer(room);
      room.control = next;
      endRoom(room);
      return;
    }
    // A newer control always replaces any pending delayed hold.
    cancelHoldTimer(room);
    if (next.hold && currentHoldDelayMs > 0) {
      room.holdTimer = setTimeout(() => {
        room.holdTimer = null;
        if (room.ended) return;
        commitControl(room, next, prev, v);
      }, currentHoldDelayMs);
      room.holdTimer.unref?.();
      return;
    }
    commitControl(room, next, prev, v);
  }

  function endRoom(room) {
    if (room.ended) return;
    cancelHoldTimer(room);
    room.ended = true;
    room.endedAt = Date.now();
    for (const b of connectedBrowsers(room)) {
      try {
        b.ws.sendText(JSON.stringify({ t: "bye", reason: "ended" }));
      } catch {}
      b.ws.close(4000, "ended");
      b.closedAt = Date.now();
      b.closeCode = 4000;
    }
    if (room.telnyx?.ws && !room.telnyx.ws.closed) {
      try {
        room.telnyx.ws.close(1000, "ended");
      } catch {}
    }
    event(room, "ended");
    if (room.tickTimer) {
      clearInterval(room.tickTimer);
      room.tickTimer = null;
    }
  }

  function handleBrowserMessage(room, browser, kind, payload) {
    if (kind === 0x1) {
      let msg;
      try {
        msg = JSON.parse(payload.toString("utf8"));
      } catch {
        return;
      }
      if (!msg || typeof msg !== "object") return;
      if (msg.t === "ping") {
        browser.ws.sendText(JSON.stringify({ t: "pong", at: msg.at }));
        return;
      }
      if (msg.t === "mute") {
        const on = Boolean(msg.on);
        if (on && !browser.muted) {
          browser.muted = true;
          sendClear(room);
          room.pendingTalk.delete(browser.user);
        }
        if (!on) browser.muted = false;
        event(room, "mute", browser.user, { on });
        return;
      }
      return;
    }
    if (kind !== 0x2) return;
    if (room.ended) return;
    if (payload.length < 8 + FRAME_BYTES || payload[0] !== 1) return;
    const frame = Buffer.from(payload.subarray(8, 8 + FRAME_BYTES));
    const clock = payload.readUInt32BE(4);
    const recvAt = Date.now();
    room.metrics.browserFramesIn += 1;
    browser.framesIn += 1;
    recordSample(room.metrics.browserToRelayMs, (recvAt - clock) >>> 0);
    if (browser.muted) {
      room.metrics.mutedFramesDropped += 1;
      return;
    }
    const c = room.control;
    if (c.consult.includes(browser.user)) {
      // Consult talks only to other consult users; never to the caller.
      for (const other of connectedBrowsers(room)) {
        if (other.user !== browser.user && c.consult.includes(other.user)) {
          enqueue(room, other.user, { pcmu: frame, enqueuedAt: recvAt });
        }
      }
      return;
    }
    if (c.talk.includes(browser.user) && !c.hold) {
      room.pendingTalk.set(browser.user, { pcmu: frame, clock, recvAt });
      return;
    }
    room.metrics.removedUserFramesDropped += 1;
  }

  function handleTelnyxMessage(room, kind, payload) {
    if (kind !== 0x1) return;
    let msg;
    try {
      msg = JSON.parse(payload.toString("utf8"));
    } catch {
      return;
    }
    if (!msg || typeof msg !== "object") return;
    if (msg.event === "media" && msg.media?.payload) {
      const pcmu = Buffer.from(String(msg.media.payload), "base64");
      if (pcmu.length !== FRAME_BYTES) return;
      room.metrics.telnyxFramesIn += 1;
      const c = room.control;
      const now = Date.now();
      const talkingConnected = c.talk.some((u) => room.browsers.get(u) && !room.browsers.get(u).ws.closed);
      const callerAudible = !c.hold && !room.holdToneActive && talkingConnected;
      if (!callerAudible) return;
      const recipients = new Set([...c.talk, ...c.listen]);
      for (const user of recipients) {
        const b = room.browsers.get(user);
        if (b && !b.ws.closed) enqueue(room, user, { pcmu, enqueuedAt: now, dueAt: now + currentCallerToStaffMs });
      }
      return;
    }
    // Telnyx control events (clear, connected, start) need no routing here.
  }

  function acceptUpgrade(req, socket, head) {
    const url = new URL(req.url, "http://127.0.0.1");
    const parts = url.pathname.split("/").filter(Boolean);
    // /v1/browser/{room} or /v1/telnyx/{room}
    if (parts.length !== 3 || parts[0] !== "v1" || !["browser", "telnyx"].includes(parts[1])) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }
    const kind = parts[1];
    const roomId = decodeURIComponent(parts[2]);
    const key = req.headers["sec-websocket-key"];
    if (!key) {
      socket.write("HTTP/1.1 400 Bad Request\r\n\r\n");
      socket.destroy();
      return;
    }
    const protocols = String(req.headers["sec-websocket-protocol"] || "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    let browserIdentity = null;
    if (kind === "telnyx") {
      const exp = Number(url.searchParams.get("exp"));
      const k = url.searchParams.get("k");
      if (!Number.isFinite(exp) || exp * 1000 <= Date.now()) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
      if (!safeEqualHex(k, hmacHex(secret, `telnyx|${roomId}|${exp}`))) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
    } else {
      const token = protocols[0] === "ccv1" ? protocols[1] : null;
      const verified = verifyBrowserToken(secret, token, roomId);
      if (!verified.ok || usedJti.has(verified.payload.jti)) {
        socket.write("HTTP/1.1 403 Forbidden\r\n\r\n");
        socket.destroy();
        return;
      }
      usedJti.add(verified.payload.jti);
      browserIdentity = verified.payload;
    }

    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    const headers = [
      "HTTP/1.1 101 Switching Protocols",
      "Upgrade: websocket",
      "Connection: Upgrade",
      `Sec-WebSocket-Accept: ${accept}`,
    ];
    if (kind === "browser") headers.push("Sec-WebSocket-Protocol: ccv1");
    socket.write(headers.join("\r\n") + "\r\n\r\n");
    if (head && head.length) socket.unshift(head);

    const room = roomFor(roomId);

    if (kind === "telnyx") {
      const entry = { streamId: null, connectedAt: Date.now(), closedAt: null, closeCode: null };
      room.telnyxHistory.push(entry);
      if (room.ended) {
        socket.write("");
        sendFrame(socket, 0x8, Buffer.from([0x03, 0xe8]));
        socket.destroy();
        return;
      }
      const conn = new WSConn(socket, {
        onMessage: (op, payload) => handleTelnyxMessage(room, op, payload),
        onClose: (code) => {
          entry.closedAt = Date.now();
          entry.closeCode = code;
          if (room.telnyx?.ws === conn) {
            room.telnyx = null;
            room.queues.set("__telnyx__", []);
            room.holdToneActive = false;
            event(room, "telnyx_lost");
            broadcastState(room);
          }
        },
      });
      conn.telnyxConn = true;
      room.telnyx = { ws: conn, streamId: null, connectedAt: Date.now(), entry };
      event(room, "telnyx_connected");
      broadcastState(room);
      return;
    }

    // Browser socket.
    const identity = browserIdentity;
    const previous = room.browsers.get(identity.user);
    if (previous && previous.ws && !previous.ws.closed) {
      try {
        previous.ws.sendText(JSON.stringify({ t: "bye", reason: "taken_over" }));
      } catch {}
      previous.closeCode = 4001;
      previous.closedAt = Date.now();
      const oldConn = previous.ws;
      room.browsers.delete(identity.user);
      oldConn.close(4001, "taken_over");
      if (room.control.talk.includes(identity.user)) sendClear(room);
    }
    const browser = {
      user: identity.user,
      name: identity.name || identity.user,
      tab: identity.tab || "",
      ws: null,
      muted: false,
      connectedAt: Date.now(),
      closedAt: null,
      closeCode: null,
      framesIn: 0,
      framesOut: 0,
    };
    const conn = new WSConn(socket, {
      onMessage: (op, payload) => handleBrowserMessage(room, browser, op, payload),
      onClose: (code) => {
        browser.closedAt = Date.now();
        browser.closeCode = browser.closeCode ?? code;
        if (room.browsers.get(browser.user)?.ws === conn) {
          room.browsers.delete(browser.user);
          room.pendingTalk.delete(browser.user);
          const c = room.control;
          if (c.talk.includes(browser.user)) sendClear(room);
          event(room, "staff_lost", browser.user);
          broadcastState(room);
        }
      },
    });
    browser.ws = conn;
    room.browsers.set(identity.user, browser);
    room.browsersHistory.push(browser);
    try {
      conn.sendText(stateMessage(room, browser));
    } catch {}
    event(room, "staff_connected", identity.user);
    broadcastState(room);
  }

  async function readRaw(req) {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    return Buffer.concat(chunks);
  }

  function sendJsonRes(res, status, body) {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store" });
    res.end(text);
  }

  function stats() {
    const out = {
      version: VERSION,
      now: Date.now(),
      droppedAppEvents: appEventDropRules.flatMap((rule) => rule.dropped),
      rooms: {},
    };
    for (const [id, room] of rooms) {
      out.rooms[id] = {
        // Live relay /v1/rooms/:id/stats shape (top-level hold/talk and stats);
        // legacy control/metrics stay for older local tests.
        version: VERSION,
        room: id,
        v: room.v,
        hold: room.control.hold,
        fallbackHold: Boolean(room.fallbackHold),
        talk: [...room.control.talk],
        consult: [...room.control.consult],
        listen: [...room.control.listen],
        telnyxConnected: Boolean(room.telnyx && room.telnyx.ws && !room.telnyx.ws.closed),
        telnyxReady: Boolean(room.telnyx && room.telnyx.ws && !room.telnyx.ws.closed),
        stats: {
          rxMediaFrames: room.metrics.telnyxFramesIn,
          txMediaFrames: room.metrics.telnyxFramesOut,
          holdFramesSent: room.holdToneFrames,
          clearSent: room.clearSent,
        },
        rejects: {},
        control: room.control,
        ended: room.ended,
        endedAt: room.endedAt ?? null,
        createdAt: room.createdAt,
        telnyx: room.telnyx
          ? { connected: true, connectedAt: room.telnyx.connectedAt }
          : { connected: false },
        telnyxHistory: room.telnyxHistory,
        browsers: room.browsersHistory.map((b) => ({
          user: b.user,
          name: b.name,
          tab: b.tab,
          connectedAt: b.connectedAt,
          closedAt: b.closedAt,
          closeCode: b.closeCode,
          framesIn: b.framesIn,
          framesOut: b.framesOut,
          muted: b.muted,
          open: Boolean(b.ws && !b.ws.closed),
        })),
        metrics: {
          browserFramesIn: room.metrics.browserFramesIn,
          browserFramesOut: room.metrics.browserFramesOut,
          telnyxFramesIn: room.metrics.telnyxFramesIn,
          telnyxFramesOut: room.metrics.telnyxFramesOut,
          droppedOldest: room.metrics.droppedOldest,
          mixTicks: room.metrics.mixTicks,
          mutedFramesDropped: room.metrics.mutedFramesDropped,
          removedUserFramesDropped: room.metrics.removedUserFramesDropped,
          clearSent: room.clearSent,
          holdToneFrames: room.holdToneFrames,
          browserToRelayMs: room.metrics.browserToRelayMs.slice(-200),
          relayQueueMs: room.metrics.relayQueueMs.slice(-200),
          toTelnyxTotalMs: room.metrics.toTelnyxTotalMs.slice(-200),
          relayToBrowserMs: room.metrics.relayToBrowserMs.slice(-200),
        },
        events: room.events.slice(-120),
      };
    }
    return out;
  }

  function reset() {
    for (const room of rooms.values()) {
      cancelHoldTimer(room);
      if (room.tickTimer) clearInterval(room.tickTimer);
      room.tickTimer = null;
      for (const b of room.browsers.values()) {
        try {
          b.ws?.close(1000, "reset");
        } catch {}
      }
      try {
        room.telnyx?.ws?.close(1000, "reset");
      } catch {}
    }
    rooms.clear();
    usedJti.clear();
    relayEventLog.length = 0;
    appEventDropRules.length = 0;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      if (req.method === "GET" && url.pathname === "/health") {
        sendJsonRes(res, 200, { ok: true, version: VERSION });
        return;
      }
      if (req.method === "GET" && url.pathname === "/local/stats") {
        sendJsonRes(res, 200, stats());
        return;
      }
      if (req.method === "POST" && url.pathname === "/local/reset") {
        reset();
        sendJsonRes(res, 200, { ok: true });
        return;
      }
      if (req.method === "POST" && url.pathname === "/local/hold-delay") {
        const raw = await readRaw(req);
        let body = {};
        try {
          body = JSON.parse(raw.toString("utf8") || "{}");
        } catch {
          body = {};
        }
        const ms = setHoldDelayMs(body.ms);
        sendJsonRes(res, 200, { ok: true, ms });
        return;
      }
      if (req.method === "POST" && url.pathname === "/local/drop-app-event") {
        // Test-only fault injection: lose the next matching app event, like
        // the real relay's staff_connected message getting lost on a busy site.
        const raw = await readRaw(req);
        let body = {};
        try {
          body = JSON.parse(raw.toString("utf8") || "{}");
        } catch {
          body = {};
        }
        const count = Math.max(1, Math.floor(Number(body.count) || 1));
        appEventDropRules.push({
          type: body.type ? String(body.type) : null,
          room: body.room ? String(body.room) : null,
          remaining: count,
          dropped: [],
        });
        sendJsonRes(res, 200, { ok: true, count });
        return;
      }
      const statsMatch = url.pathname.match(/^\/v1\/rooms\/([^/]+)\/stats$/);
      if (req.method === "GET" && statsMatch) {
        const roomId = decodeURIComponent(statsMatch[1]);
        const ts = String(req.headers["x-cc-ts"] ?? "");
        const sig = String(req.headers["x-cc-sig"] ?? "");
        if (!/^\d+$/.test(ts) || Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 60) {
          sendJsonRes(res, 401, { error: "stale_or_missing_ts" });
          return;
        }
        if (!safeEqualHex(sig, hmacHex(secret, `${ts}.`))) {
          sendJsonRes(res, 401, { error: "bad_signature" });
          return;
        }
        const room = roomFor(roomId);
        sendJsonRes(res, 200, {
          version: VERSION,
          room: roomId,
          ended: room.ended,
          v: room.v,
          hold: room.control.hold,
          talk: room.control.talk,
          consult: room.control.consult,
          listen: room.control.listen,
          browsers: connectedBrowsers(room).map((b) => ({
            user: b.user,
            name: b.name,
            tab: b.tab,
            muted: b.muted,
          })),
          telnyxConnected: Boolean(room.telnyx && !room.telnyx.ws.closed),
          telnyxReady: true,
        });
        return;
      }
      const controlMatch = url.pathname.match(/^\/v1\/rooms\/([^/]+)\/control$/);
      if (req.method === "POST" && controlMatch) {
        const roomId = decodeURIComponent(controlMatch[1]);
        const raw = await readRaw(req);
        const ts = String(req.headers["x-cc-ts"] ?? "");
        const sig = String(req.headers["x-cc-sig"] ?? "");
        if (!/^\d+$/.test(ts) || Math.abs(Math.floor(Date.now() / 1000) - Number(ts)) > 60) {
          sendJsonRes(res, 401, { error: "stale_or_missing_ts" });
          return;
        }
        if (!safeEqualHex(sig, hmacHex(secret, `${ts}.${raw.toString("utf8")}`))) {
          sendJsonRes(res, 401, { error: "bad_signature" });
          return;
        }
        let body;
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {
          sendJsonRes(res, 400, { error: "bad_json" });
          return;
        }
        const room = roomFor(roomId);
        const before = room.v;
        applyControl(room, body);
        sendJsonRes(res, 200, { ok: true, v: room.v, ignored: room.v === before });
        return;
      }
      sendJsonRes(res, 404, { error: "not_found" });
    } catch (error) {
      try {
        sendJsonRes(res, 500, { error: "relay_error" });
      } catch {}
    }
  });

  server.on("upgrade", (req, socket, head) => {
    try {
      acceptUpgrade(req, socket, head);
    } catch {
      try {
        socket.destroy();
      } catch {}
    }
  });

  return {
    server,
    rooms,
    stats,
    reset,
    setHoldDelayMs,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      const addr = server.address();
      return { port: addr.port, url: `http://${host}:${addr.port}`, host };
    },
    async close() {
      for (const room of rooms.values()) {
        if (room.tickTimer) clearInterval(room.tickTimer);
        for (const b of room.browsers.values()) {
          try {
            b.ws?.close(1000, "shutdown");
          } catch {}
        }
        try {
          room.telnyx?.ws?.close(1000, "shutdown");
        } catch {}
      }
      await new Promise((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
    },
  };
}

module.exports = {
  VERSION,
  createStandinRelay,
  signBrowserToken,
  verifyBrowserToken,
  telnyxUrlFor,
  controlSignature,
  hmacHex,
};

// Run directly: SOFTPHONE_RELAY_SECRET and SOFTPHONE_APP_URL are required.
if (require.main === module) {
  const secret = process.env.SOFTPHONE_RELAY_SECRET;
  if (!secret) {
    console.error("SOFTPHONE_RELAY_SECRET is required");
    process.exit(1);
  }
  const port = Number(process.env.SOFTPHONE_RELAY_PORT || 3155);
  const relay = createStandinRelay({
    secret,
    appUrl: process.env.SOFTPHONE_APP_URL || "",
    port,
    host: process.env.SOFTPHONE_RELAY_HOST || "127.0.0.1",
    holdDelayMs: Number(process.env.SOFTPHONE_HOLD_DELAY_MS || 0) || 0,
    staffToCallerMs: Number(process.env.SOFTPHONE_DELAY_STAFF_TO_CALLER_MS || 0) || 0,
    callerToStaffMs: Number(process.env.SOFTPHONE_DELAY_CALLER_TO_STAFF_MS || 0) || 0,
  });
  relay.listen().then(({ url }) => console.log("standin relay listening at " + url + " (health /health)"));
}
