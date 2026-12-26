// Injected into every staff test page (local fixture and real app) before any
// page script runs. It records exactly what is sent to the page's audio
// destination (what the staff speaker would play) and logs incoming softphone
// WebSocket frames so the tests can measure delay and jitter.
(() => {
  "use strict";

  // ---- Playback tap -----------------------------------------------------
  try {
    const origConnect = AudioNode.prototype.connect;
    const recByCtx = new WeakMap();
    const excluded = new WeakSet();
    let internal = false;
    const MAX_CHUNKS = 4000;

    function int16Base64(float) {
      const len = float.length;
      const bytes = new Uint8Array(len * 2);
      for (let i = 0; i < len; i++) {
        let v = float[i];
        if (v > 1) v = 1;
        else if (v < -1) v = -1;
        const s = Math.round(v * 32767) & 0xffff;
        bytes[i * 2] = s & 0xff;
        bytes[i * 2 + 1] = (s >> 8) & 0xff;
      }
      let binary = "";
      const step = 0x8000;
      for (let i = 0; i < bytes.length; i += step) {
        binary += String.fromCharCode.apply(null, bytes.subarray(i, i + step));
      }
      return btoa(binary);
    }

    window.__spRec = [];
    window.__spRecOn = true;
    window.__spRecTake = () => {
      const out = window.__spRec;
      window.__spRec = [];
      return out;
    };
    window.__spRecClear = () => {
      window.__spRec = [];
    };

    AudioNode.prototype.connect = function connect(dest, ...rest) {
      const result = origConnect.call(this, dest, ...rest);
      try {
        if (
          !internal &&
          dest &&
          this.context &&
          dest === this.context.destination &&
          !excluded.has(this) &&
          !(this.gain && typeof this.gain.value === "number" && this.gain.value === 0)
        ) {
          const ctx = this.context;
          let rec = recByCtx.get(ctx);
          if (!rec) {
            const sp = ctx.createScriptProcessor(2048, 1, 1);
            const zero = ctx.createGain();
            zero.gain.value = 0;
            excluded.add(sp);
            excluded.add(zero);
            sp.onaudioprocess = (ev) => {
              try {
                if (!window.__spRecOn) return;
                const ch = ev.inputBuffer.getChannelData(0);
                const copy = new Float32Array(ch);
                const latency = (ev.playbackTime - ctx.currentTime) * 1000;
                const t = Date.now() + (Number.isFinite(latency) ? latency : 0);
                window.__spRec.push({ t, rate: ctx.sampleRate, b64: int16Base64(copy) });
                if (window.__spRec.length > MAX_CHUNKS) {
                  window.__spRec.splice(0, window.__spRec.length - MAX_CHUNKS);
                }
              } catch {}
            };
            internal = true;
            try {
              origConnect.call(sp, zero);
              origConnect.call(zero, ctx.destination);
            } finally {
              internal = false;
            }
            rec = { sp, zero };
            recByCtx.set(ctx, rec);
          }
          origConnect.call(this, rec.sp);
        }
      } catch {}
      return result;
    };
  } catch {}

  // ---- WebSocket frame log + ping helper -------------------------------
  try {
    const OrigWS = window.WebSocket;
    window.__spWsLog = [];
    window.__spWsSent = [];
    window.__spPings = new Map();
    window.__spSockets = [];
    window.__spSocketEvents = [];
    let nextSocketId = 1;

    function cleanSocketUrl(url) {
      try {
        const raw = String(url || "");
        const cut = raw.search(/[?#]/);
        return cut >= 0 ? raw.slice(0, cut) : raw;
      } catch {
        return "";
      }
    }

    function pushSocketEvent(entry) {
      try {
        window.__spSocketEvents.push(entry);
        if (window.__spSocketEvents.length > 200) window.__spSocketEvents.shift();
      } catch {}
    }

    // G.711 mu-law decode table for incoming PCMU sound frames (160 bytes at
    // offset 8). Used to mark each socket frame audible/quiet so a test can
    // compare when caller sound reached the browser socket vs when it played.
    const PCMU_DECODE = new Float32Array(256);
    for (let u = 0; u < 256; u++) {
      const inv = ~u & 0xff;
      const sign = inv & 0x80;
      const exponent = (inv >> 4) & 0x07;
      const mantissa = inv & 0x0f;
      let sample = ((mantissa << 3) + 0x84) << exponent;
      sample -= 0x84;
      if (sign) sample = -sample;
      PCMU_DECODE[u] = sample / 32768;
    }

    function logBinary(buf) {
      try {
        if (!buf || buf.byteLength < 168) return;
        const u8 = new Uint8Array(buf);
        if (u8[0] !== 1) return;
        const dv = new DataView(buf);
        let power = 0;
        for (let i = 8; i < 168; i++) {
          const v = PCMU_DECODE[u8[i]];
          power += v * v;
        }
        const rms = Math.sqrt(power / 160);
        const db = rms > 1e-9 ? 20 * Math.log10(rms) : -120;
        window.__spWsLog.push({
          recvAt: Date.now(),
          flags: u8[1],
          seq: dv.getUint16(2, false),
          clock: dv.getUint32(4, false),
          len: buf.byteLength,
          db: Math.round(db * 10) / 10,
        });
        if (window.__spWsLog.length > 4000) window.__spWsLog.shift();
      } catch {}
    }

    function b64bytes(buf) {
      try {
        const u8 = new Uint8Array(buf);
        let binary = "";
        const step = 0x8000;
        for (let i = 0; i < u8.length; i += step) {
          binary += String.fromCharCode.apply(null, u8.subarray(i, i + step));
        }
        return btoa(binary);
      } catch {
        return "";
      }
    }

    class TappedWebSocket extends OrigWS {
      constructor(url, protocols) {
        super(url, protocols);
        try {
          const id = nextSocketId++;
          const cleanUrl = cleanSocketUrl(url);
          this.__spSocketId = id;
          this.__spCleanUrl = cleanUrl;
          window.__spSockets.push(this);
          if (window.__spSockets.length > 6) window.__spSockets.shift();
          pushSocketEvent({ at: Date.now(), type: "created", socket: id, url: cleanUrl });
          this.addEventListener("open", () => {
            pushSocketEvent({ at: Date.now(), type: "open", socket: id, url: cleanUrl });
          });
          this.addEventListener("close", (ev) => {
            pushSocketEvent({
              at: Date.now(),
              type: "close",
              socket: id,
              url: cleanUrl,
              code: Number(ev?.code) || 0,
              reason: String(ev?.reason || "").slice(0, 120),
              wasClean: Boolean(ev?.wasClean),
            });
          });
          this.addEventListener("error", () => {
            pushSocketEvent({ at: Date.now(), type: "error", socket: id, url: cleanUrl });
          });
          this.addEventListener("message", (ev) => {
            try {
              const data = ev.data;
              if (typeof data === "string") {
                let msg = null;
                try {
                  msg = JSON.parse(data);
                } catch {}
                if (msg && msg.t === "pong" && window.__spPings.has(msg.at)) {
                  const resolve = window.__spPings.get(msg.at);
                  window.__spPings.delete(msg.at);
                  if (resolve) resolve(Date.now() - msg.at);
                }
                return;
              }
              if (data instanceof ArrayBuffer) {
                logBinary(data);
              } else if (typeof Blob !== "undefined" && data instanceof Blob) {
                data.arrayBuffer().then(logBinary).catch(() => {});
              }
            } catch {}
          });
        } catch {}
      }
      send(data) {
        try {
          const u8 =
            data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : ArrayBuffer.isView(data)
                ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
                : null;
          if (u8 && u8.length >= 168 && u8[0] === 1) {
            window.__spWsSent.push({ sentAt: Date.now(), b64: b64bytes(u8) });
            if (window.__spWsSent.length > 8000) window.__spWsSent.shift();
          }
        } catch {}
        return super.send(data);
      }
    }
    window.WebSocket = TappedWebSocket;
    window.__spWsTake = () => {
      const out = window.__spWsLog;
      window.__spWsLog = [];
      return out;
    };
    window.__spWsSentTake = () => {
      const out = window.__spWsSent;
      window.__spWsSent = [];
      return out;
    };
    window.__spPing = (timeoutMs = 3000) =>
      new Promise((resolve) => {
        try {
          const open = [...window.__spSockets]
            .reverse()
            .find((s) => s && s.readyState === 1);
          if (!open) return resolve(null);
          const at = Date.now();
          const timer = setTimeout(() => {
            window.__spPings.delete(at);
            resolve(null);
          }, timeoutMs);
          window.__spPings.set(at, (rtt) => {
            clearTimeout(timer);
            resolve(rtt);
          });
          open.send(JSON.stringify({ t: "ping", at }));
        } catch {
          resolve(null);
        }
      });
  } catch {}
})();
