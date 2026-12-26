// Responsive fake microphone for the delay test, injected into the staff page.
// It replaces getUserMedia with an in-page Web Audio destination stream: the
// test browser emits a short staff tone ("staff chirp") after a known pause
// whenever it detects the caller chirp in the page's speaker playback tap
// (window.__spRec). Synthetic tones only; no real microphone is used.
(() => {
  "use strict";
  const cfg = window.__delayMicConfig;
  if (!cfg) return;
  try {
    const SR = Number(cfg.rate) || 48000;
    const CALLER_FREQ = Number(cfg.callerFreq) || 1300;
    const STAFF_FREQ = Number(cfg.staffFreq) || 2700;
    const CHIRP_MS = Number(cfg.chirpMs) || 70;
    const PAUSE_MS = Number(cfg.pauseMs) || 250;
    const AMP = Number(cfg.amp) || 0.55;
    const TRIAL = Boolean(cfg.trial);
    // DELAY_SEQ_START=<n>: when set, rewrite the uint16 sequence in bytes 2-3
    // of every incoming sound frame handed to the app as (original + n) mod
    // 65536, leaving every other byte untouched. Used to prove a client
    // accepts sound across the 16-bit sequence wrap without waiting 21.85 min.
    const SEQ_START =
      cfg.seqStart != null && cfg.seqStart !== "" && Number.isFinite(Number(cfg.seqStart))
        ? ((Math.trunc(Number(cfg.seqStart)) % 65536) + 65536) % 65536
        : null;
    const state = { log: [], detections: [], started: false, gumCalls: 0, ctxState: null, trackState: null, errors: [] };
    window.__delayMic = state;
    const trialState = { queue: [], log: [], errors: [] };
    window.__trialMicState = trialState;
    window.__trialMicLog = trialState.log;
    window.__trialMicTake = () => { const out = trialState.log; trialState.log = []; return out; };
    window.__trialMicSay = (id, b64) => {
      try {
        const bin = atob(b64);
        const n = Math.floor(bin.length / 2);
        const samples = new Float32Array(n);
        for (let i = 0; i < n; i++) {
          let v = bin.charCodeAt(i * 2) | (bin.charCodeAt(i * 2 + 1) << 8);
          if (v >= 32768) v -= 65536;
          samples[i] = v / 32768;
        }
        trialState.queue.push({ id, samples, queuedAt: Date.now() });
        return { queued: trialState.queue.length, samples: n };
      } catch (e) {
        trialState.errors.push(String(e && e.message || e).slice(0, 120));
        return { queued: -1, error: String(e && e.message || e) };
      }
    };
    window.__trialMicBusy = () => trialState.queue.length + (activeEntry && activeEntry.kind === "trial" ? 1 : 0);
    window.__delayMicTake = () => {
      const out = state.log;
      state.log = [];
      return out;
    };

    // ---- Sound WebSocket tap (installed before any page script) ----------
    // Wraps WebSocket (already wrapped by browser-tap.cjs, which runs first)
    // and copies every received sound frame: arrival wall time, sequence,
    // header timestamp (relay clock ms, bytes 4-7), and the PCMU payload.
    // Copy and store only during the call; decoding and chirp detection run
    // after the call in Node, so the tap does not change timing.
    if (!TRIAL) try {
      const BaseWS = window.WebSocket;
      if (BaseWS && !window.__delayWsTapped) {
        window.__delayWsTapped = true;
        const wsState = { frames: [], nextSocketId: 0, maxFrames: 80000, overflow: 0 };
        window.__delayWsState = wsState;
        const toB64 = (u8) => {
          let binary = "";
          const step = 0x8000;
          for (let i = 0; i < u8.length; i += step) {
            binary += String.fromCharCode.apply(null, u8.subarray(i, i + step));
          }
          return btoa(binary);
        };
        window.__delayWsReset = () => {
          wsState.frames = [];
        };
        window.__delayWsTake = () => {
          const rows = wsState.frames.map((f) => ({
            recvAt: f.recvAt,
            seq: f.seq,
            origSeq: f.origSeq,
            clock: f.clock,
            flags: f.flags,
            socketId: f.socketId,
            len: f.len,
            b64: toB64(f.pcmu),
          }));
          wsState.frames = [];
          return rows;
        };
        function recordBinary(socketId, recvAt, data) {
          let view;
          if (data instanceof ArrayBuffer) view = new Uint8Array(data);
          else if (ArrayBuffer.isView(data)) view = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
          else return;
          if (view.length < 168 || view[0] !== 1) return;
          const flags = view[1];
          const origSeq = (view[2] << 8) | view[3];
          let seq = origSeq;
          if (SEQ_START != null) {
            // This listener runs before the app's onmessage handler (attached
            // after construction), so rewriting the received ArrayBuffer in
            // place hands the app the shifted sequence and nothing else changes.
            seq = (origSeq + SEQ_START) & 0xffff;
            view[2] = (seq >> 8) & 0xff;
            view[3] = seq & 0xff;
          }
          const clock = ((view[4] << 24) | (view[5] << 16) | (view[6] << 8) | view[7]) >>> 0;
          const pcmu = view.slice(8, 168);
          if (wsState.frames.length >= wsState.maxFrames) {
            wsState.overflow += 1;
            return;
          }
          wsState.frames.push({ recvAt, seq, origSeq, clock, flags, socketId, len: view.length, pcmu });
        }
        class SoundTapWebSocket extends BaseWS {
          constructor(url, protocols) {
            super(url, protocols);
            try {
              const socketId = ++wsState.nextSocketId;
              this.addEventListener("message", (ev) => {
                try {
                  const data = ev.data;
                  const recvAt = Date.now();
                  if (typeof data === "string") return;
                  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
                    recordBinary(socketId, recvAt, data);
                  } else if (typeof Blob !== "undefined" && data instanceof Blob) {
                    data.arrayBuffer().then((buf) => recordBinary(socketId, recvAt, buf)).catch(() => {});
                  }
                } catch {}
              });
            } catch {}
          }
        }
        window.WebSocket = SoundTapWebSocket;
      }
    } catch {}
    const prime = () => {
      try {
        startAudio();
        if (ctx && ctx.state !== "running") Promise.resolve(ctx.resume()).catch(() => {});
      } catch {}
    };
    try {
      document.addEventListener("pointerdown", prime, true);
      document.addEventListener("click", prime, true);
      window.addEventListener("keydown", prime, true);
    } catch {}

    function makeChirp(freq, ms, rate) {
      const n = Math.round((rate * ms) / 1000);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / Math.max(1, n - 1));
        out[i] = AMP * w * Math.sin((2 * Math.PI * freq * i) / rate);
      }
      return out;
    }
    const staffChirp = makeChirp(STAFF_FREQ, CHIRP_MS, SR);

    let ctx = null;
    let dest = null;
    let sp = null;
    let active = null;
    let activePos = 0;
    let activeEntry = null;
    const pending = [];

    function emitNow(entry) {
      active = staffChirp;
      activePos = 0;
      activeEntry = entry;
      const t = Date.now();
      entry.t = t;
      entry.pauseActualMs = entry.callerHeardAt == null ? null : t - entry.callerHeardAt;
      state.log.push(entry);
    }

    function startAudio() {
      if (ctx) return;
      const Ctx = window.AudioContext || window.webkitAudioContext;
      ctx = new Ctx({ sampleRate: SR, latencyHint: "interactive" });
      try {
        Promise.resolve(ctx.resume()).catch(() => {});
      } catch {}
      dest = ctx.createMediaStreamDestination();
      sp = ctx.createScriptProcessor(1024, 1, 1);
      sp.onaudioprocess = (ev) => {
        const out = ev.outputBuffer.getChannelData(0);
        out.fill(0);
        let i = 0;
        while (i < out.length) {
          if (!active && TRIAL && trialState.queue.length) {
            const item = trialState.queue.shift();
            active = item.samples;
            activePos = 0;
            activeEntry = { kind: "trial", id: item.id, queuedAt: item.queuedAt, startAt: Date.now(), endAt: null };
            trialState.log.push(activeEntry);
          }
          if (!active) {
            if (pending.length) {
              const now = Date.now();
              const dueIdx = pending.findIndex((e) => e.emitAtWall <= now + 4);
              if (dueIdx !== -1) {
                const [entry] = pending.splice(dueIdx, 1);
                emitNow(entry);
              }
            }
            if (!active) break;
          }
          const n = Math.min(out.length - i, active.length - activePos);
          for (let j = 0; j < n; j++) out[i + j] = active[activePos + j];
          activePos += n;
          i += n;
          if (activePos >= active.length) {
            if (activeEntry && activeEntry.kind === "trial") activeEntry.endAt = Date.now();
            active = null;
            activePos = 0;
            activeEntry = null;
          }
        }
      };
      sp.connect(dest);
      const zero = ctx.createGain();
      zero.gain.value = 0;
      sp.connect(zero);
      zero.connect(ctx.destination);
      state.started = true;
      const kick = () => {
        try {
          if (ctx && ctx.state !== "running") Promise.resolve(ctx.resume()).catch(() => {});
        } catch {}
      };
      try {
        document.addEventListener("pointerdown", kick, true);
        document.addEventListener("click", kick, true);
        window.addEventListener("keydown", kick, true);
      } catch {}
    }

    const md = navigator.mediaDevices || (navigator.mediaDevices = {});
    md.getUserMedia = async function gUM() {
      state.gumCalls += 1;
      try {
        startAudio();
        try {
          Promise.resolve(ctx.resume()).catch(() => {});
        } catch {}
        // The phone stops the previous microphone track when it re-attaches.
        // Once a MediaStreamDestination track is stopped it stays silent, so
        // make a fresh destination (and reconnect the source) per request.
        const liveTrack = dest.stream.getAudioTracks()[0];
        if (!liveTrack || liveTrack.readyState !== "live") {
          try { sp.disconnect(dest); } catch {}
          dest = ctx.createMediaStreamDestination();
          sp.connect(dest);
        }
        state.ctxState = ctx.state;
        state.trackState = dest.stream.getAudioTracks()[0]?.readyState || null;
        state.stream = dest.stream;
        return dest.stream;
      } catch (e) {
        state.errors.push(String(e && e.message || e).slice(0, 120));
        throw e;
      }
    };
    md.getUserMedia.toString = () => "function gUM() { [delay-mic] }";

    // ---- Caller chirp detection in the page playback tap -----------------
    const seen = new WeakSet();
    let lastDetectAt = -1e9;
    function b64ToF32(b64) {
      const bin = atob(b64);
      const n = Math.floor(bin.length / 2);
      const out = new Float32Array(n);
      for (let i = 0; i < n; i++) {
        const lo = bin.charCodeAt(i * 2);
        const hi = bin.charCodeAt(i * 2 + 1);
        let v = lo | (hi << 8);
        if (v >= 32768) v -= 65536;
        out[i] = v / 32768;
      }
      return out;
    }
    function scanChunk(chunk) {
      if (!chunk || seen.has(chunk) || !chunk.b64) return;
      seen.add(chunk);
      let x;
      try {
        x = b64ToF32(chunk.b64);
      } catch {
        return;
      }
      const rate = chunk.rate || SR;
      const block = Math.max(32, Math.round(rate * 0.01));
      const w = (2 * Math.PI * CALLER_FREQ) / rate;
      for (let off = 0; off + block <= x.length; off += block) {
        let re = 0;
        let im = 0;
        let power = 0;
        for (let i = 0; i < block; i++) {
          const v = x[off + i];
          re += v * Math.cos(w * i);
          im += v * Math.sin(w * i);
          power += v * v;
        }
        const amp = (2 * Math.hypot(re, im)) / block;
        const mean = power / block;
        const frac = mean > 1e-12 ? (amp * amp) / 2 / mean : 0;
        if (amp > 0.12 && frac > 0.3) {
          const onsetMs = chunk.t + (off / rate) * 1000;
          if (onsetMs - lastDetectAt < 280) continue;
          lastDetectAt = onsetMs;
          const det = { callerHeardAt: onsetMs, at: Date.now(), amp: Number(amp.toFixed(3)) };
          state.detections.push(det);
          pending.push({
            kind: "pingpong",
            callerHeardAt: onsetMs,
            emitAtWall: Math.max(Date.now() + 2, onsetMs + PAUSE_MS),
            plannedPauseMs: PAUSE_MS,
          });
          break;
        }
      }
    }
    if (!TRIAL) setInterval(() => {
      const rec = window.__spRec;
      if (!Array.isArray(rec) || !rec.length) return;
      for (const chunk of rec) scanChunk(chunk);
    }, 15);
  } catch {}
})();
