// Local fake Telnyx for softphone tests. Speaks just enough of the v2 API for
// the call flow, sends real 20 ms PCMU media streams to the stand-in relay
// (caller side) and records what the caller hears from the staff browser.
"use strict";
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const crypto = require("node:crypto");
const { pathToFileURL } = require("node:url");
const audio = require("../audio.cjs");
const voices = require("../voices.cjs");
const checks = require("../checks.cjs");
const { SERVICE_TO, CALLER_FROM } = require("../config.cjs");

const FRAME_MS = 20;

function makeClickFrames() {
  const frames = [];
  for (let n = 0; n < 5; n++) {
    const samples = new Float32Array(audio.FRAME_BYTES);
    for (let i = 0; i < samples.length; i++) {
      const t = (n * audio.FRAME_BYTES + i) / 8000;
      samples[i] = 0.6 * Math.sin(2 * Math.PI * 1000 * t);
    }
    const i16 = new Int16Array(samples.length);
    for (let i = 0; i < samples.length; i++) i16[i] = Math.round(samples[i] * 32767);
    frames.push(Buffer.from(audio.encodeUlaw(i16)));
  }
  return frames;
}

const CLICK_FRAMES = makeClickFrames();
const SILENCE_FRAME = audio.silenceFrame();
const voiceFrameCache = new Map();
function voiceFrames(name) {
  if (!voiceFrameCache.has(name)) {
    const file = voices.ensureVoice(name);
    voiceFrameCache.set(name, audio.wavToPcmuFrames(file));
  }
  return voiceFrameCache.get(name);
}

function readRaw(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), "cache-control": "no-store" });
  res.end(text);
}

// Header-capable WebSocket client for the Telnyx media stream. The real relay
// checks telnyx-timestamp + telnyx-signature-ed25519 over
// "{timestamp}|{stream_url}", which the browser-style global WebSocket cannot
// send. Uses the proof helper (RFC 6455 client, no dependencies).
function connectSignedWebSocket(streamUrl, signingKey) {
  const listeners = { open: [], message: [], close: [], error: [] };
  let conn = null;
  const ws = {
    readyState: 0,
    addEventListener(type, fn) {
      (listeners[type] || (listeners[type] = [])).push(fn);
      return ws;
    },
    send(data) {
      try { if (conn) conn.send(String(data)); } catch {}
    },
    close(code = 1000, reason = "") {
      try { conn?.close(code, reason); } catch {}
    },
  };
  const emit = (type, ev) => {
    for (const fn of listeners[type] || []) {
      try { fn(ev); } catch {}
    }
  };
  Promise.resolve()
    .then(() => import(pathToFileURL(path.resolve(__dirname, "..", "..", "softphone-proof", "lib", "ws.mjs")).href))
    .then(async ({ connectWs }) => {
      const headers = {};
      if (signingKey) {
        const ts = Math.floor(Date.now() / 1000);
        headers["telnyx-timestamp"] = String(ts);
        headers["telnyx-signature-ed25519"] = crypto
          .sign(null, Buffer.from(`${ts}|${streamUrl}`), signingKey)
          .toString("base64");
      }
      const c = await connectWs(streamUrl, headers);
      conn = c;
      ws.readyState = 1;
      emit("open", {});
      c.on("message", (data, isBinary) => {
        emit("message", { data: isBinary ? data : String(data) });
      });
      c.on("close", (code) => {
        ws.readyState = 3;
        emit("close", { code });
      });
    })
    .catch((error) => {
      ws.readyState = 3;
      emit("error", { error: String(error?.message || error) });
      emit("close", { code: 1006 });
    });
  return ws;
}

function createFakeTelnyx({ appUrl, host = "127.0.0.1", port = 0, quiet = true, webhookPath = "/api/telnyx/voice/webhook", signingKeyBase64 = "" } = {}) {
  if (!appUrl) throw new Error("fake Telnyx needs appUrl for webhooks");
  const calls = new Map(); // caller-leg ccid -> call
  const commands = [];
  const webhooks = [];
  let idCounter = 0;
  const clampMs = (v) => Math.max(0, Math.min(5000, Math.floor(Number(v) || 0)));
  let lineCallerToAppMs = clampMs(process.env.SOFTPHONE_DELAY_LINE_CALLER_TO_APP_MS);
  let lineAppToCallerMs = clampMs(process.env.SOFTPHONE_DELAY_LINE_APP_TO_CALLER_MS);
  const signingKey = signingKeyBase64
    ? crypto.createPrivateKey({ key: Buffer.from(signingKeyBase64, "base64"), format: "der", type: "pkcs8" })
    : null;

  function log(...args) {
    if (!quiet) console.log("[fake-telnyx]", ...args);
  }

  function newId(prefix) {
    idCounter += 1;
    return `${prefix}_${crypto.randomUUID()}`;
  }

  function newCcid() {
    return "v3:" + crypto.randomBytes(16).toString("hex");
  }

  async function sendWebhook(eventType, payload) {
    const id = newId("evt");
    const body = JSON.stringify({
      data: {
        id,
        event_type: eventType,
        occurred_at: new Date().toISOString(),
        payload: { id: payload.call_control_id || newId("call"), ...payload },
      },
    });
    const entry = { at: Date.now(), eventType, ccid: payload.call_control_id || null, status: null, ok: false };
    webhooks.push(entry);
    if (webhooks.length > 500) webhooks.shift();
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        const headers = { "content-type": "application/json" };
        if (signingKey) {
          const timestamp = Math.floor(Date.now() / 1000);
          headers["telnyx-timestamp"] = String(timestamp);
          headers["telnyx-signature-ed25519"] = crypto
            .sign(null, Buffer.from(`${timestamp}|${body}`), signingKey)
            .toString("base64");
        }
        const res = await fetch(String(appUrl).replace(/\/$/, "") + webhookPath, {
          method: "POST",
          headers,
          body,
          signal: AbortSignal.timeout(5000),
        });
        entry.status = res.status;
        entry.ok = res.ok;
        if (res.ok || (res.status >= 400 && res.status < 500)) return entry;
      } catch (error) {
        entry.error = String(error.message || error).slice(0, 120);
      }
      await new Promise((r) => setTimeout(r, 200 * (attempt + 1)));
    }
    return entry;
  }

  function summarizeCall(c) {
    return {
      callControlId: c.ccid,
      appCallControlId: c.appCcid || c.ccid,
      conversations: (c.conversations || []).map((x) => ({ id: x.id, seq: x.seq, assistantId: x.assistantId, startedAt: x.startedAt })),
      assistantRestarts: (c.assistantRestarts || []).map((x) => ({ at: x.at, assistantId: x.assistantId, conversationId: x.conversationId, seq: x.seq })),
      direction: c.direction,
      from: c.from,
      to: c.to,
      caller: c.caller,
      state: c.state,
      ended: c.ended,
      endedBy: c.endedBy || null,
      room: c.room || null,
      streamOpen: Boolean(c.stream && c.stream.open && !c.stream.closedAt),
      streamOpenedAt: c.stream?.openedAt ?? null,
      streamClosedAt: c.stream?.closedAt ?? null,
      streamCloseCode: c.stream?.closeCode ?? null,
      streamReconnects: c.stream?.reconnectCount ?? 0,
      streamReconnectAttempts: c.stream?.reconnectAttempts ?? [],
      streamFailed: c.stream?.failedAt ? { at: c.stream.failedAt, reason: c.stream.failReason } : null,
      answeredAt: c.answeredAt ?? null,
      framesSent: c.framesSent || 0,
      receivedFrames: c.received?.length || 0,
      clearCount: c.clearEvents?.length || 0,
      paused: Boolean(c.paused),
      clicks: (c.clicks || []).map((k) => ({ requestedAt: k.requestedAt, firstSentAt: k.firstSentAt ?? null, lastSentAt: k.lastSentAt ?? null })),
      recordingId: (c.recordings || []).find((r) => !r.auto)?.id || null,
      playbackFrames: c.playback?.frames?.length || 0,
      createdAt: c.createdAt,
    };
  }

  function ensureCall(ccid) {
    const c = calls.get(ccid) || [...calls.values()].find((x) => x.appCcid && x.appCcid === ccid);
    if (!c) {
      const error = new Error("unknown call");
      error.status = 404;
      throw error;
    }
    return c;
  }

  function appFacingCcid(c) {
    return c.appCcid || c.ccid;
  }

  function legForCcid(c, ccid) {
    return c.appCcid && c.appCcid !== c.ccid && ccid === c.appCcid ? "app" : "caller";
  }

  function legCcid(c, leg) {
    return leg === "app" && c.appCcid ? c.appCcid : c.ccid;
  }

  function isSilentPlayback() {
    return process.env.FAKE_SILENT_PLAYBACK === "1" || process.env.SOFTPHONE_FAKE_SILENT_PLAYBACK === "1";
  }

  function decodePlaybackWav(b64) {
    const buf = Buffer.from(String(b64), "base64");
    const wav = audio.parseWavChannels(buf);
    const x = audio.resample(wav.channelData[0], wav.sampleRate, 8000);
    const pcmu = audio.floatToPcmu(x);
    const frames = [];
    for (let i = 0; i + audio.FRAME_BYTES <= pcmu.length; i += audio.FRAME_BYTES) {
      frames.push(Buffer.from(pcmu.subarray(i, i + audio.FRAME_BYTES)));
    }
    return frames;
  }

  function stopPump(c) {
    if (c.pumpTimer) {
      clearTimeout(c.pumpTimer);
      c.pumpTimer = null;
    }
  }

  function sendMedia(c, frame, genT = null) {
    if (!c.stream || !c.stream.ws) return false;
    try {
      c.stream.ws.send(JSON.stringify({ event: "media", media: { payload: frame.toString("base64") } }));
    } catch {
      return false;
    }
    const t = Date.now();
    c.framesSent += 1;
    // genT is when the caller-side sound was generated; t is when it reached
    // the contact-center leg stream. t - genT carries the simulated line delay.
    c.sent.push({ t, genT: genT == null ? t : genT, pcmu: frame });
    if (c.sent.length > 40000) c.sent.splice(0, 5000);
    return true;
  }

  function pump(c) {
    if (!c.stream || !c.stream.open || c.stream.closedAt || c.ended) return;
    const ws = c.stream.ws;
    const now = Date.now();
    if (ws.readyState !== 1) {
      c.pumpTimer = setTimeout(() => pump(c), FRAME_MS);
      c.pumpTimer.unref?.();
      return;
    }
    let sentFrame = false;
    for (const click of c.clicks || []) {
      if (click.nextIndex < CLICK_FRAMES.length) {
        const dueAt = click.requestedAt + click.nextIndex * FRAME_MS;
        if (now >= dueAt - 2) {
          const frame = CLICK_FRAMES[click.nextIndex];
          const sentAt = Date.now();
          sendMedia(c, frame, click.requestedAt + click.nextIndex * FRAME_MS);
          if (click.firstSentAt == null) click.firstSentAt = sentAt;
          click.lastSentAt = sentAt;
          click.nextIndex += 1;
          sentFrame = true;
          break;
        }
      }
    }
    if (!sentFrame && c.playback) {
      const pb = c.playback;
      let frame = SILENCE_FRAME;
      if (now >= pb.startedAt) {
        const idx = Math.floor((now - pb.startedAt) / FRAME_MS);
        if (idx >= 0 && idx < pb.frames.length) frame = pb.frames[idx];
      }
      sendMedia(c, frame);
    } else if (!sentFrame && c.callerPlayback) {
      const pb = c.callerPlayback;
      const upstreamMs = c.callerToAppMs || 0;
      let frame = SILENCE_FRAME;
      let genT = now;
      if (now >= pb.startedAt + upstreamMs) {
        const rawIdx = Math.floor((now - pb.startedAt - upstreamMs) / FRAME_MS);
        let idx = rawIdx;
        if (pb.loop) idx = ((rawIdx % pb.frames.length) + pb.frames.length) % pb.frames.length;
        if (rawIdx >= 0 && idx < pb.frames.length && (pb.loop || rawIdx < pb.frames.length)) {
          frame = pb.frames[idx];
          genT = pb.startedAt + rawIdx * FRAME_MS;
        }
      }
      sendMedia(c, frame, genT);
    } else if (!sentFrame && !c.paused && !c.clickOnly) {
      const frames = c.callerFrames;
      if (frames && frames.length) {
        const frame = frames[c.frameIndex % frames.length];
        c.frameIndex += 1;
        sendMedia(c, frame, now);
      }
    }
    const nextIn = FRAME_MS - ((Date.now() - c.stream.startedAt) % FRAME_MS);
    c.pumpTimer = setTimeout(() => pump(c), Math.max(2, nextIn));
    c.pumpTimer.unref?.();
  }

  // Telnyx media-stream reconnect (ARCH-FACTS.md section 4, documented):
  // when the stream WebSocket drops, Telnyx reconnects to the SAME stream_url
  // (same query/auth token, fresh timestamp signature), up to 4 attempts per
  // disconnect: first immediately, then ~0.5/1/2 s (+/-25%), at most ~4
  // reconnects per 30 s. Media between attempts is dropped and never replayed;
  // the call continues. If all attempts fail, Telnyx sends streaming.failed
  // with reason "disconnected" and the stream ends. No reconnect when the
  // server closes 1000/1007/1008/1011 or the stream is stopped/restarted.
  const STREAM_RECONNECT_DELAYS_MS = [0, 500, 1000, 2000];
  const STREAM_RECONNECT_WINDOW_MS = 30000;
  const STREAM_RECONNECT_MAX = 4;

  function stopStreamTimers(stream) {
    if (!stream) return;
    if (stream.attemptTimer) { clearTimeout(stream.attemptTimer); stream.attemptTimer = null; }
    if (stream.openTimer) { clearTimeout(stream.openTimer); stream.openTimer = null; }
    if (stream.stableTimer) { clearTimeout(stream.stableTimer); stream.stableTimer = null; }
  }

  function streamFailed(c, stream, reason) {
    if (stream.failedAt) return;
    stream.failedAt = Date.now();
    stream.failReason = reason;
    c.streamFailed = { at: stream.failedAt, reason, streamId: stream.streamId };
    if (!c.ended) {
      void sendWebhook("streaming.failed", {
        call_control_id: appFacingCcid(c),
        stream_id: stream.streamId,
        reason,
        failure_reason: reason,
        occurred_at: new Date().toISOString(),
      });
    }
  }

  function attachStreamSocket(c, stream, isReconnect = false) {
    const ws = signingKey ? connectSignedWebSocket(stream.url, signingKey) : new globalThis.WebSocket(stream.url);
    stream.ws = ws;
    let opened = false;
    // An attempt that accepts nothing in ~5 s counts as disconnected (docs).
    stream.openTimer = setTimeout(() => {
      stream.openTimer = null;
      if (c.stream !== stream || stream.ws !== ws || opened) return;
      try { ws.close(1006, "open_timeout"); } catch {}
    }, 5000);
    stream.openTimer.unref?.();
    ws.addEventListener("open", () => {
      if (c.stream !== stream || stream.ws !== ws) return;
      opened = true;
      if (stream.openTimer) { clearTimeout(stream.openTimer); stream.openTimer = null; }
      stream.open = true;
      stream.openedAt = Date.now();
      stream.closedAt = null;
      if (stream.everOpened && isReconnect) stream.reconnectCount += 1;
      stream.everOpened = true;
      if (stream.stableTimer) { clearTimeout(stream.stableTimer); stream.stableTimer = null; }
      stream.stableTimer = setTimeout(() => {
        stream.stableTimer = null;
        if (c.stream === stream && stream.open) stream.attemptsThisDisconnect = 0;
      }, 5000);
      stream.stableTimer.unref?.();
      log("stream open", c.ccid, c.room);
      // Real Telnyx sends connected + start before media; a reconnect keeps the
      // same stream id and runs the headers again so the relay marks it ready.
      try {
        ws.send(JSON.stringify({ event: "connected", stream_id: stream.streamId }));
        ws.send(JSON.stringify({
          event: "start",
          stream_id: stream.streamId,
          start: { media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 } },
        }));
      } catch {}
      pump(c);
    });
    ws.addEventListener("message", (ev) => {
      if (c.stream !== stream || stream.ws !== ws) return;
      const data = ev.data;
      if (typeof data !== "string") return;
      let msg;
      try {
        msg = JSON.parse(data);
      } catch {
        return;
      }
      if (msg.event === "media" && msg.media?.payload) {
        const pcmu = Buffer.from(String(msg.media.payload), "base64");
        if (pcmu.length === audio.FRAME_BYTES) {
          c.received.push({ t: Date.now(), pcmu });
          if (c.received.length > 20000) c.received.splice(0, 5000);
        }
        return;
      }
      if (msg.event === "clear") {
        c.clearEvents.push({ t: Date.now() });
        return;
      }
      c.streamEvents = c.streamEvents || [];
      c.streamEvents.push({ t: Date.now(), event: msg.event || "unknown" });
    });
    ws.addEventListener("close", (ev) => {
      if (c.stream !== stream || stream.ws !== ws) return;
      if (stream.openTimer) { clearTimeout(stream.openTimer); stream.openTimer = null; }
      stream.open = false;
      stream.closedAt = Date.now();
      stream.closeCode = ev.code ?? null;
      stopPump(c);
      if (stream.intentional || stream.stopped || c.ended) return;
      // Documented no-reconnect close codes (server closes cleanly).
      if ([1000, 1007, 1008, 1011].includes(ev.code)) {
        streamFailed(c, stream, stream.everOpened ? "disconnected_no_reconnect" : "connection_failed");
        return;
      }
      if (!stream.everOpened) {
        streamFailed(c, stream, "connection_failed");
        return;
      }
      scheduleStreamReconnect(c, stream);
    });
    ws.addEventListener("error", () => {
      if (c.stream !== stream || stream.ws !== ws) return;
      stream.error = "ws_error";
    });
  }

  function scheduleStreamReconnect(c, stream) {
    if (stream.failedAt || stream.stopped || stream.intentional || c.ended) return;
    const now = Date.now();
    stream.reconnectAttemptTimes = (stream.reconnectAttemptTimes || []).filter((t) => now - t < STREAM_RECONNECT_WINDOW_MS);
    const attemptsThisDisconnect = stream.attemptsThisDisconnect || 0;
    if (attemptsThisDisconnect >= STREAM_RECONNECT_DELAYS_MS.length || stream.reconnectAttemptTimes.length >= STREAM_RECONNECT_MAX) {
      streamFailed(c, stream, "disconnected");
      return;
    }
    const base = STREAM_RECONNECT_DELAYS_MS[attemptsThisDisconnect];
    const jitter = base === 0 ? 0 : base * (0.75 + Math.random() * 0.5);
    const delay = Math.round(jitter);
    const attemptNo = attemptsThisDisconnect + 1;
    stream.attemptsThisDisconnect = attemptNo;
    if (stream.attemptTimer) { clearTimeout(stream.attemptTimer); stream.attemptTimer = null; }
    stream.reconnectAttempts = stream.reconnectAttempts || [];
    stream.reconnectAttempts.push({ attempt: attemptNo, afterMs: delay, at: null, openedAt: null });
    const record = stream.reconnectAttempts[stream.reconnectAttempts.length - 1];
    stream.attemptTimer = setTimeout(() => {
      stream.attemptTimer = null;
      if (c.stream !== stream || stream.stopped || stream.intentional || c.ended || stream.failedAt) return;
      record.at = Date.now();
      stream.reconnectAttemptTimes.push(record.at);
      attachStreamSocket(c, stream, true);
    }, delay);
    stream.attemptTimer.unref?.();
  }

  function startStreaming(c, streamUrl) {
    if (c.stream && c.stream.ws && !c.stream.closedAt) {
      // Stop any old one first; a replaced stream is not a disconnect.
      c.stream.intentional = true;
      stopStreamTimers(c.stream);
      try {
        c.stream.ws.close(1000, "restart");
      } catch {}
    }
    const roomMatch = String(streamUrl).match(/\/v1\/telnyx\/([^/?#]+)/);
    c.room = roomMatch ? decodeURIComponent(roomMatch[1]) : c.room || null;
    const stream = {
      url: streamUrl,
      streamId: "stream_" + appFacingCcid(c).slice(-8),
      ws: null,
      open: false,
      openedAt: null,
      closedAt: null,
      closeCode: null,
      startedAt: Date.now(),
      error: null,
      everOpened: false,
      intentional: false,
      stopped: false,
      reconnectCount: 0,
      reconnectAttempts: [],
      reconnectAttemptTimes: [],
      attemptsThisDisconnect: 0,
      attemptTimer: null,
      openTimer: null,
      failedAt: null,
      failReason: null,
    };
    c.stream = stream;
    c.received = [];
    c.sent = [];
    c.clearEvents = [];
    c.framesSent = 0;
    c.frameIndex = 0;
    let WS;
    try {
      WS = globalThis.WebSocket;
      if (!WS) throw new Error("no WebSocket client in this Node");
      attachStreamSocket(c, stream);
    } catch (error) {
      stream.error = String(error.message || error).slice(0, 160);
      streamFailed(c, stream, "connection_failed");
      return stream;
    }
    return stream;
  }

  function endStream(c, code = 1000) {
    stopPump(c);
    const stream = c.stream;
    if (stream) {
      stream.intentional = true;
      stream.stopped = true;
      stopStreamTimers(stream);
      if (stream.ws) {
        try {
          stream.ws.close(code, "call_end");
        } catch {}
      }
    }
  }


  function createCall({ direction, from, to, caller = "caller_a", clientState = null }) {
    const ccid = newCcid();
    const twoLeg = direction === "inbound";
    const c = {
      ccid,
      appCcid: twoLeg ? newCcid() : ccid,
      direction,
      from,
      to,
      caller,
      clientState,
      callerToAppMs: twoLeg ? lineCallerToAppMs : 0,
      appToCallerMs: twoLeg ? lineAppToCallerMs : 0,
      callerFrames: voiceFrames(caller),
      frameIndex: 0,
      framesSent: 0,
      state: "initiated",
      ended: false,
      endedBy: null,
      createdAt: Date.now(),
      received: [],
      sent: [],
      clearEvents: [],
      clicks: [],
      playback: null,
      callerPlayback: null,
      recordings: [
        {
          id: newId("rec_auto"),
          startedAt: Date.now(),
          endedAt: null,
          initiatedBy: "OutboundAPI",
          format: "mp3",
          auto: true,
          leg: "caller",
        },
      ],
      stream: null,
      paused: false,
      clickOnly: false,
      conversations: [],
      conversationSeq: 0,
      assistantRestarts: [],
      room: null,
      pumpTimer: null,
      answeredAt: null,
      commands: [],
    };
    calls.set(ccid, c);
    startConversation(c, null);
    return c;
  }

  async function placeInbound({ from = CALLER_FROM, to = SERVICE_TO, caller = "caller_a" } = {}) {
    const c = createCall({ direction: "inbound", from, to, caller });
    c.state = "ringing";
    // The app receives its own inbound leg call control id, different from the
    // caller's leg id returned to the test (as real Telnyx does).
    void sendWebhook("call.initiated", {
      call_control_id: appFacingCcid(c),
      direction: "incoming",
      from,
      to,
      call_leg_id: newId("leg"),
      call_session_id: newId("sess"),
      occurred_at: new Date().toISOString(),
    });
    return { callControlId: c.ccid, appCallControlId: appFacingCcid(c), from, to, caller };
  }

  async function createOutboundCall({ from = SERVICE_TO, to, caller = null, clientState = null, streamUrl = null } = {}) {
    const chosenCaller = caller || (to === CALLER_FROM ? "caller_a" : "caller_a");
    const c = createCall({ direction: "outbound", from, to, caller: chosenCaller, clientState });
    c.state = "initiated";
    c.streamUrl = streamUrl || null;
    c.autoAnswerTimer = setTimeout(() => {
      if (c.ended) return;
      c.state = "answered";
      c.answeredAt = Date.now();
      void sendWebhook("call.answered", {
        call_control_id: appFacingCcid(c),
        direction: "outgoing",
        from,
        to,
        call_leg_id: newId("leg"),
        ...(c.clientState ? { client_state: c.clientState } : {}),
        occurred_at: new Date().toISOString(),
      });
      if (c.streamUrl) {
        // Telnyx starts a stream carried on the dial when the call answers.
        c.state = "streaming";
        startStreaming(c, c.streamUrl);
        setTimeout(() => {
          if (c.ended) return;
          void sendWebhook("streaming.started", {
            call_control_id: appFacingCcid(c),
            stream_id: "stream_" + appFacingCcid(c).slice(-8),
            started_at: new Date().toISOString(),
          });
        }, 60);
      }
    }, 250);
    c.autoAnswerTimer.unref?.();
    return c;
  }

  async function callerHangup(ccid) {
    const c = ensureCall(ccid);
    if (c.ended) return { ok: true, alreadyEnded: true };
    c.ended = true;
    c.endedBy = "caller";
    c.state = "hangup";
    stopRecordings(c);
    if (c.autoAnswerTimer) clearTimeout(c.autoAnswerTimer);
    endStream(c, 1000);
    void sendWebhook("call.hangup", {
      call_control_id: appFacingCcid(c),
      direction: c.direction === "inbound" ? "incoming" : "outgoing",
      from: c.from,
      to: c.to,
      hangup_cause: "normal_clearing",
      hangup_source: "caller",
      ...(c.clientState ? { client_state: c.clientState } : {}),
      occurred_at: new Date().toISOString(),
    });
    return { ok: true };
  }

  // ---- Assistant conversations on a call leg -----------------------------
  // A call leg starts with one conversation (the caller AI dialed with the
  // assistant). ai_assistant_start creates a new conversation on the same leg
  // and sends call.conversation.created, like Telnyx does after a restart.
  function startConversation(c, assistantId, { webhook = false } = {}) {
    c.conversationSeq = (c.conversationSeq || 0) + 1;
    const startedAt = Date.now();
    const conv = {
      id: newId("conv"),
      seq: c.conversationSeq,
      assistantId: assistantId || null,
      startedAt,
      startedFrame: c.received.length,
    };
    if (!Array.isArray(c.conversations)) c.conversations = [];
    c.conversations.push(conv);
    c.transcriptCache = null;
    if (webhook) {
      void sendWebhook("call.conversation.created", {
        call_control_id: c.ccid,
        conversation_id: conv.id,
        ...(assistantId ? { assistant_id: assistantId } : {}),
        occurred_at: new Date(startedAt).toISOString(),
      });
    }
    return conv;
  }

  function currentConversation(c) {
    if (!Array.isArray(c.conversations) || !c.conversations.length) return startConversation(c, null);
    return c.conversations[c.conversations.length - 1];
  }

  // ---- Transcript from recorded caller-bound audio -----------------------
  function recordingWav(c, file, frames = c.received, t0Override = null) {
    const t0 = t0Override ?? (c.stream?.openedAt || c.stream?.startedAt || c.createdAt);
    let lastSlot = -1;
    const slots = [];
    for (const f of frames) {
      const slot = Math.max(lastSlot + 1, Math.round((f.t - t0) / 20));
      lastSlot = slot;
      slots.push({ slot, pcmu: f.pcmu });
    }
    const totalSamples = Math.max(800, (lastSlot + 1) * 160);
    const samples = new Float32Array(totalSamples);
    for (const s of slots) {
      const decoded = audio.pcmuToFloat(s.pcmu);
      const offset = s.slot * 160;
      for (let i = 0; i < decoded.length && offset + i < samples.length; i++) samples[offset + i] = decoded[i];
    }
    audio.writeWav(file, samples, 8000);
    return { t0, durationMs: Math.round((totalSamples / 8000) * 1000) };
  }

  async function conversation(c, { all = false } = {}) {
    const conv = currentConversation(c);
    const frames = all ? c.received : c.received.slice(conv.startedFrame ?? 0);
    const framesKey = conv.id + ":" + frames.length + ":" + (frames[frames.length - 1]?.t || 0);
    if (c.transcriptCache && c.transcriptCache.key === framesKey) return c.transcriptCache.value;
    const data = [];
    const callerText = voices.VOICES[c.caller] || voices.VOICES.caller_a;
    const t0 = all ? c.stream?.openedAt || c.stream?.startedAt || c.createdAt : conv.seq > 1 ? conv.startedAt : c.stream?.openedAt || c.stream?.startedAt || c.createdAt;
    data.push({
      role: "assistant",
      text: callerText,
      sent_at: new Date(t0).toISOString(),
      ended_at: new Date(t0 + 6000).toISOString(),
    });
    if (frames.length > 0) {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sp-fake-call-"));
      const file = path.join(dir, "received.wav");
      try {
        const { t0: recT0 } = recordingWav(c, file, frames, t0);
        const tx = checks.transcribeWav(file);
        if (tx.ok) {
          for (const seg of tx.segments) {
            if (!seg.text) continue;
            data.push({
              role: "user",
              text: seg.text,
              sent_at: new Date(recT0 + seg.start * 1000).toISOString(),
              ended_at: new Date(recT0 + seg.end * 1000).toISOString(),
            });
          }
        }
        c.transcriptError = tx.ok ? null : tx.error || "transcribe_failed";
      } finally {
        try {
          fs.rmSync(dir, { recursive: true, force: true });
        } catch {}
      }
    }
    const value = {
      data,
      error: c.transcriptError || null,
      conversationId: conv.id,
      conversationSeq: conv.seq,
      conversations: (c.conversations || []).map((x) => ({
        id: x.id,
        seq: x.seq,
        assistantId: x.assistantId,
        startedAt: x.startedAt,
        startedFrame: x.startedFrame,
      })),
    };
    c.transcriptCache = { key: framesKey, value };
    return value;
  }

  function receivedPayload(c) {
    return {
      callControlId: c.ccid,
      room: c.room,
      streamOpenedAt: c.stream?.openedAt ?? null,
      createdAt: c.createdAt,
      frames: c.received.map((f) => ({ t: f.t, b64: f.pcmu.toString("base64") })),
      clearEvents: c.clearEvents,
      clicks: (c.clicks || []).map((k) => ({ requestedAt: k.requestedAt, firstSentAt: k.firstSentAt ?? null, lastSentAt: k.lastSentAt ?? null })),
    };
  }

  function stopRecordings(c, leg = null) {
    const now = Date.now();
    for (const rec of c.recordings || []) {
      if (leg && (rec.leg || "caller") !== leg) continue;
      if (!rec.endedAt) rec.endedAt = now;
    }
  }

  function buildRecording(c, rec) {
    if (!rec) return null;
    const t0 = rec.startedAt;
    const t1 = rec.endedAt || Date.now();
    const totalFrames = Math.max(1, Math.ceil((t1 - t0) / 20) + 2);
    const chCaller = new Float32Array(totalFrames * 160);
    const chHeard = new Float32Array(totalFrames * 160);
    const place = (list, target, timeOf) => {
      for (const f of list || []) {
        const at = timeOf(f);
        if (!Number.isFinite(at)) continue;
        const slot = Math.round((at - t0) / 20);
        if (slot < 0 || slot >= totalFrames) continue;
        const x = audio.pcmuToFloat(f.pcmu);
        const off = slot * 160;
        for (let i = 0; i < x.length && off + i < target.length; i++) target[off + i] = x[i];
      }
    };
    if ((rec.leg || "caller") === "app") {
      // Contact-center leg: caller audio as it arrives at the app leg (after
      // the line's caller->app delay) and the app's own outgoing audio at the
      // app leg (before the line's app->caller delay).
      place(c.sent, chCaller, (f) => f.t);
      place(c.received, chHeard, (f) => f.t);
    } else {
      // Caller leg: the caller's own audio at the caller end (generated time,
      // before the line) and staff audio as heard by the caller (after the
      // line's app->caller delay).
      place(c.sent, chCaller, (f) => (f.genT == null ? f.t : f.genT));
      place(c.received, chHeard, (f) => f.t + (c.appToCallerMs || 0));
    }
    return { channels: [chCaller, chHeard], sampleRate: 8000, startedAt: t0, endedAt: t1 };
  }

  function recordingMetaRow(c, rec, req) {
    const host = req?.headers?.host || "127.0.0.1";
    const completed = Boolean(rec.endedAt);
    const urls = {};
    if (completed) {
      if (rec.format === "wav") urls.wav = `http://${host}/local/recordings/${rec.id}.wav`;
      else urls.mp3 = `http://${host}/local/recordings/${rec.id}.mp3`;
    }
    return {
      id: rec.id,
      call_control_id: legCcid(c, rec.leg || "caller"),
      status: completed ? "completed" : "recording",
      channels: "dual",
      format: rec.format,
      initiated_by: rec.initiatedBy,
      recording_started_at: new Date(rec.startedAt).toISOString(),
      recording_ended_at: rec.endedAt ? new Date(rec.endedAt).toISOString() : null,
      created_at: new Date(rec.startedAt).toISOString(),
      download_urls: urls,
    };
  }

  function recordingMeta(c, req) {
    return (c.recordings || []).map((rec) => recordingMetaRow(c, rec, req));
  }

  function reset() {
    for (const c of calls.values()) {
      if (c.autoAnswerTimer) clearTimeout(c.autoAnswerTimer);
      stopPump(c);
      try {
        c.stream?.ws?.close(1000, "reset");
      } catch {}
    }
    calls.clear();
    commands.length = 0;
    webhooks.length = 0;
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, "http://127.0.0.1");
      const pathname = url.pathname;
      const method = req.method;
      const raw = method === "GET" || method === "HEAD" ? "" : (await readRaw(req)).toString("utf8");
      let body = {};
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          sendJson(res, 400, { errors: [{ title: "bad json" }] });
          return;
        }
      }

      // ---- Local helpers (not part of Telnyx) ----
      if (pathname === "/local/health") return sendJson(res, 200, { ok: true, service: "fake-telnyx" });
      if (pathname === "/local/inbound" && method === "POST") {
        const out = await placeInbound(body);
        return sendJson(res, 200, out);
      }
      if (pathname === "/local/calls" && method === "GET") {
        return sendJson(res, 200, {
          calls: [...calls.values()].map(summarizeCall),
          commands: commands.slice(-100),
          webhooks: webhooks.slice(-100).map((w) => ({ at: w.at, eventType: w.eventType, ccid: w.ccid, ok: w.ok, status: w.status })),
        });
      }
      let m = pathname.match(/^\/local\/calls\/([^/]+)\/(hangup|pause|resume|click|received|conversation)$/);
      if (m) {
        const ccid = decodeURIComponent(m[1]);
        const action = m[2];
        const c = ensureCall(ccid);
        if (action === "hangup" && method === "POST") {
          return sendJson(res, 200, await callerHangup(ccid));
        }
        if (action === "pause" && method === "POST") {
          c.paused = true;
          c.clickOnly = true;
          return sendJson(res, 200, { ok: true, paused: true });
        }
        if (action === "resume" && method === "POST") {
          c.paused = false;
          c.clickOnly = false;
          return sendJson(res, 200, { ok: true, paused: false });
        }
        if (action === "click" && method === "POST") {
          const frameCount = Math.max(1, Math.round(Number(body.ms || 100) / FRAME_MS));
          const click = {
            requestedAt: Date.now() + 30,
            firstSentAt: null,
            lastSentAt: null,
            nextIndex: 0,
            frameCount,
          };
          c.clicks.push(click);
          return sendJson(res, 200, { ok: true, requestedAt: click.requestedAt, callControlId: ccid });
        }
        if (action === "received" && method === "GET") {
          return sendJson(res, 200, receivedPayload(c));
        }
        if (action === "conversation" && method === "GET") {
          const all = url.searchParams.get("all") === "1";
          return sendJson(res, 200, await conversation(c, { all }));
        }
      }
      m = pathname.match(/^\/local\/calls\/([^/]+)\/caller_playback$/);
      if (m && method === "POST") {
        const c = ensureCall(decodeURIComponent(m[1]));
        try {
          const frames = decodePlaybackWav(body.playback_content || "");
          if (!frames.length) return sendJson(res, 422, { errors: [{ title: "empty playback" }] });
          if (isSilentPlayback()) {
            // Accepted but plays nothing: used by the local fail-fast rehearsal.
            return sendJson(res, 200, { ok: true, frames: frames.length, silent: true });
          }
          c.callerPlayback = { frames, startedAt: Date.now() + 20, loop: body.loop !== false, requestedAt: Date.now() };
          return sendJson(res, 200, { ok: true, frames: frames.length });
        } catch {
          return sendJson(res, 422, { errors: [{ title: "bad wav" }] });
        }
      }
      if (pathname === "/local/reset" && method === "POST") {
        reset();
        return sendJson(res, 200, { ok: true });
      }

      // ---- Telnyx v2 shaped API ----
      if (pathname === "/v2/phone_numbers" && method === "GET") {
        return sendJson(res, 200, {
          data: [
            { id: "pn_service", phone_number: SERVICE_TO, connection_id: "conn_cc", status: "active", messaging_profile_id: null },
          ],
          meta: { total_pages: 1, total_results: 1, page_number: 1, page_size: 50 },
        });
      }
      if (pathname === "/v2/call_control_applications" && method === "GET") {
        return sendJson(res, 200, {
          data: [
            {
              id: "app_cc",
              application_name: "Softphone local test Call Control",
              webhook_event_url: String(appUrl).replace(/\/$/, "") + webhookPath,
              active: true,
            },
          ],
          meta: { total_pages: 1, total_results: 1 },
        });
      }
      m = pathname.match(/^\/v2\/connections\/([^/]+)\/active_calls$/);
      if (m && method === "GET") {
        const active = [...calls.values()].filter((c) => !c.ended).map((c) => ({
          call_control_id: appFacingCcid(c),
          call_leg_id: "leg_" + appFacingCcid(c).slice(-6),
          call_session_id: "sess_" + appFacingCcid(c).slice(-6),
          connection_id: "conn_cc",
          from: c.from,
          to: c.to,
          direction: c.direction === "inbound" ? "incoming" : "outgoing",
          state: c.state,
          start_time: new Date(c.createdAt / 1000).toISOString(),
        }));
        return sendJson(res, 200, { data: active });
      }
      if (pathname === "/v2/calls" && method === "POST") {
        commands.push({ at: Date.now(), method, path: pathname, action: "dial", body });
        if (!body.to || body.to !== CALLER_FROM) {
          return sendJson(res, 422, { errors: [{ title: "Unprocessable", detail: "fake Telnyx only dials the approved caller number" }] });
        }
        const c = await createOutboundCall({ from: body.from || SERVICE_TO, to: body.to, caller: body.caller, clientState: body.client_state || null, streamUrl: body.stream_url || null });
        return sendJson(res, 200, {
          data: {
            call_control_id: c.ccid,
            call_leg_id: "leg_" + c.ccid.slice(-6),
            call_session_id: "sess_" + c.ccid.slice(-6),
            from: c.from,
            to: c.to,
            direction: "outgoing",
            state: "initiated",
            is_alive: true,
          },
        });
      }
      m = pathname.match(/^\/v2\/calls\/([^/]+)$/);
      if (m && method === "GET") {
        const reqCcid = decodeURIComponent(m[1]);
        const c = ensureCall(reqCcid);
        return sendJson(res, 200, {
          data: {
            call_control_id: reqCcid,
            from: c.from,
            to: c.to,
            direction: c.direction === "inbound" ? "incoming" : "outgoing",
            state: c.state,
            is_alive: !c.ended,
          },
        });
      }
      m = pathname.match(/^\/v2\/calls\/([^/]+)\/actions\/([a-z_]+)$/);
      if (m && method === "POST") {
        const ccid = decodeURIComponent(m[1]);
        const action = m[2];
        const c = ensureCall(ccid);
        c.commands.push({ action, body, at: Date.now() });
        commands.push({ at: Date.now(), method, path: pathname, action, callControlId: ccid, body });
        if (action === "answer") {
          if (c.ended) return sendJson(res, 422, { errors: [{ title: "call ended" }] });
          c.state = "answered";
          c.answeredAt = c.answeredAt || Date.now();
          if (c.direction === "inbound" && !c.answeredWebhookSent) {
            c.answeredWebhookSent = true;
            void sendWebhook("call.answered", {
              call_control_id: appFacingCcid(c),
              direction: "incoming",
              from: c.from,
              to: c.to,
              call_leg_id: newId("leg"),
              call_session_id: newId("sess"),
              occurred_at: new Date().toISOString(),
            });
          }
          return sendJson(res, 200, { data: { ok: true } });
        }
        if (action === "ai_assistant_start") {
          if (c.ended) return sendJson(res, 422, { errors: [{ title: "call ended" }] });
          const assistantId = typeof body?.assistant?.id === "string" ? body.assistant.id.trim() : "";
          if (!assistantId) return sendJson(res, 422, { errors: [{ title: "assistant.id required" }] });
          const extraKeys = Object.keys(body || {}).filter((key) => key !== "assistant");
          if (extraKeys.length) {
            return sendJson(res, 422, { errors: [{ title: "only assistant.id is supported on restart" }] });
          }
          // Only the caller leg carries the test caller's AI assistant.
          if (c.direction === "inbound" && ccid !== c.ccid) {
            return sendJson(res, 422, { errors: [{ title: "ai_assistant_start must target the caller leg" }] });
          }
          c.paused = false;
          c.clickOnly = false;
          c.frameIndex = 0;
          const conv = startConversation(c, assistantId, { webhook: true });
          if (!Array.isArray(c.assistantRestarts)) c.assistantRestarts = [];
          c.assistantRestarts.push({ at: conv.startedAt, assistantId, conversationId: conv.id, seq: conv.seq });
          return sendJson(res, 200, {
            data: { ok: true, conversation_id: conv.id, call_control_id: c.ccid },
          });
        }
        if (action === "hangup") {
          if (!c.ended) {
            c.ended = true;
            c.endedBy = "staff";
            c.state = "hangup";
            stopRecordings(c);
            if (c.autoAnswerTimer) clearTimeout(c.autoAnswerTimer);
            endStream(c, 1000);
          }
          return sendJson(res, 200, { data: { ok: true } });
        }
        if (action === "streaming_start") {
          if (c.ended) return sendJson(res, 422, { errors: [{ title: "call ended" }] });
          if (!body.stream_url) return sendJson(res, 422, { errors: [{ title: "stream_url required" }] });
          c.state = "streaming";
          startStreaming(c, body.stream_url);
          // Like Telnyx, send streaming.started once the stream connects.
          setTimeout(() => {
            if (c.ended) return;
            void sendWebhook("streaming.started", {
              call_control_id: appFacingCcid(c),
              stream_id: "stream_" + appFacingCcid(c).slice(-8),
              started_at: new Date().toISOString(),
            });
          }, 60);
          return sendJson(res, 200, { data: { ok: true, stream_id: "stream_" + appFacingCcid(c).slice(-8) } });
        }
        if (action === "streaming_stop") {
          endStream(c, 1000);
          c.state = c.ended ? c.state : "answered";
          return sendJson(res, 200, { data: { ok: true } });
        }
        if (action === "speak") {
          // Real Telnyx finishes a short announcement and sends
          // call.speak.ended, echoing the client_state and command_id from the
          // speak request.
          setTimeout(() => {
            if (c.ended) return;
            void sendWebhook("call.speak.ended", {
              call_control_id: appFacingCcid(c),
              status: "completed",
              ...(body.client_state ? { client_state: body.client_state } : {}),
              ...(body.command_id ? { command_id: body.command_id } : {}),
              occurred_at: new Date().toISOString(),
            });
          }, 250);
          return sendJson(res, 200, { data: { ok: true } });
        }
        if (action === "gather_using_speak") {
          // Real Telnyx gathers the caller's menu digit and sends gather.ended.
          // The local fake caller presses menu 1 (General Support) after a
          // short pause, unless the test set a different digit on the call.
          const digits = c.menuDigits || "1";
          setTimeout(() => {
            if (c.ended) return;
            void sendWebhook("call.gather.ended", {
              call_control_id: appFacingCcid(c),
              status: "valid",
              digits,
              ...(body.client_state ? { client_state: body.client_state } : {}),
              occurred_at: new Date().toISOString(),
            });
          }, 250);
          return sendJson(res, 200, { data: { ok: true } });
        }
        if (action === "record_start") {
          if (c.ended) return sendJson(res, 422, { errors: [{ title: "call ended" }] });
          const leg = legForCcid(c, ccid);
          let ours = (c.recordings || []).find((r) => !r.auto && !r.endedAt && (r.leg || "caller") === leg);
          if (!ours) {
            ours = {
              id: newId("rec"),
              startedAt: Date.now(),
              endedAt: null,
              initiatedBy: "StartCallRecordingAPI",
              format: body.format === "wav" ? "wav" : body.format || "wav",
              auto: false,
              leg,
            };
            c.recordings.push(ours);
          }
          return sendJson(res, 200, { data: { ok: true, recording_id: ours.id, call_control_id: ccid } });
        }
        if (action === "record_stop") {
          stopRecordings(c, legForCcid(c, ccid));
          return sendJson(res, 200, { data: { ok: true } });
        }
        if (action === "playback_start") {
          if (c.ended) return sendJson(res, 422, { errors: [{ title: "call ended" }] });
          const b64 = body.playback_content || body.media_content || "";
          if (!b64) return sendJson(res, 422, { errors: [{ title: "playback_content required" }] });
          try {
            const frames = decodePlaybackWav(b64);
            if (isSilentPlayback()) {
              return sendJson(res, 200, { data: { ok: true, frames: frames.length, silent: true } });
            }
            const startedAt = Date.now() + 20;
            c.playback = { frames, startedAt, endedAt: startedAt + frames.length * FRAME_MS, requestedAt: Date.now() };
            return sendJson(res, 200, { data: { ok: true, frames: frames.length } });
          } catch (e) {
            return sendJson(res, 422, { errors: [{ title: "bad playback wav" }] });
          }
        }
        if (action === "playback_stop") {
          c.playback = null;
          return sendJson(res, 200, { data: { ok: true } });
        }
        if (action === "send_dtmf") {
          return sendJson(res, 200, { data: { ok: true } });
        }
        return sendJson(res, 200, { data: { ok: true } });
      }

      if (pathname === "/v2/recordings" && method === "GET") {
        const ccid = url.searchParams.get("filter[call_control_id]") || url.searchParams.get("filter%5Bcall_control_id%5D");
        const rows = [];
        for (const c of calls.values()) {
          for (const rec of c.recordings || []) {
            if (ccid && legCcid(c, rec.leg || "caller") !== ccid) continue;
            rows.push(recordingMetaRow(c, rec, req));
          }
        }
        return sendJson(res, 200, { data: rows, meta: { total_pages: 1, total_results: rows.length } });
      }
      m = pathname.match(/^\/v2\/recordings\/([^/]+)$/);
      if (m && method === "DELETE") {
        const rid = decodeURIComponent(m[1]);
        let removed = false;
        for (const c of calls.values()) {
          const idx = (c.recordings || []).findIndex((r) => r.id === rid);
          if (idx !== -1) {
            c.recordings.splice(idx, 1);
            removed = true;
          }
        }
        if (!removed) return sendJson(res, 404, { errors: [{ title: "recording not found" }] });
        return sendJson(res, 200, { data: { ok: true } });
      }
      m = pathname.match(/^\/local\/recordings\/([^/]+)\.wav$/);
      if (m && method === "GET") {
        const rid = decodeURIComponent(m[1]);
        for (const c of calls.values()) {
          const target = (c.recordings || []).find((r) => r.id === rid);
          if (target) {
            const rec = buildRecording(c, target);
            if (!rec) break;
            const buf = audio.writeWavChannelsBuffer(rec.channels, rec.sampleRate);
            res.writeHead(200, { "content-type": "audio/wav", "content-length": buf.length, "cache-control": "no-store" });
            res.end(buf);
            return;
          }
        }
        return sendJson(res, 404, { errors: [{ title: "recording not found" }] });
      }

      sendJson(res, 404, { errors: [{ title: "Not Found", detail: `${method} ${pathname}` }] });
    } catch (error) {
      const status = Number.isInteger(error?.status) ? error.status : 500;
      try {
        sendJson(res, status, { errors: [{ title: "Error", detail: String(error.message || error).slice(0, 200) }] });
      } catch {}
    }
  });

  return {
    server,
    calls,
    commands,
    webhooks,
    placeInbound,
    callerHangup,
    reset,
    async listen() {
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, host, resolve);
      });
      const addr = server.address();
      return { port: addr.port, url: `http://${host}:${addr.port}` };
    },
    async close() {
      reset();
      await new Promise((resolve) => server.close(() => resolve()));
      server.closeAllConnections?.();
    },
  };
}

module.exports = { createFakeTelnyx };

if (require.main === module) {
  const appUrl = process.env.SOFTPHONE_APP_URL;
  if (!appUrl) {
    console.error("SOFTPHONE_APP_URL is required (where to send Telnyx webhooks)");
    process.exit(1);
  }
  const fake = createFakeTelnyx({
    appUrl,
    port: Number(process.env.SOFTPHONE_FAKE_TELNYX_PORT || 3156),
    host: process.env.SOFTPHONE_FAKE_TELNYX_HOST || "127.0.0.1",
    webhookPath: process.env.SOFTPHONE_WEBHOOK_PATH || "/api/telnyx/voice/webhook",
    signingKeyBase64: process.env.SOFTPHONE_FAKE_SIGNING_KEY || "",
  });
  fake.listen().then(({ url }) => console.log("fake Telnyx listening at " + url));
}
