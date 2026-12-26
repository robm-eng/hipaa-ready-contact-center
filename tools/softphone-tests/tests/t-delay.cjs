// Delay (PART B): two incoming calls on our own test numbers.
//   Call 1: answered after 3 s of visible ringing.
//   Call 2: answered at once (as soon as Answer appears).
// The caller plays a known synthetic sound from the caller's own leg (Telnyx
// playback_start on the caller call control id, never a playback on our own
// leg): a continuous quiet 1300 Hz carrier with a louder 70 ms chirp every
// 1000 ms, started before Answer. The staff browser fake microphone detects
// each caller chirp in its speaker tap and answers it after a known pause with
// a different 2700 Hz staff chirp (clock-free ping-pong check).
//
// Words measured:
//   - Answer/Resume/Return to call -> first caller sound in browser speaker.
//   - One-way talk delay each way from a dual-channel Telnyx recording of the
//     caller leg (deleted at Telnyx right after download):
//       caller->staff: recording caller chirp onset (via recording_started_at)
//         vs browser speaker-tap caller chirp onset.
//       staff->caller: browser staff chirp send time vs recording staff chirp
//         onset in the caller-heard channel.
//     If the split does not agree with the ping-pong round trip (or a usable
//     recording clock / dual channels are missing), only the round trip and
//     half of it are reported.
//   - Error margin stated in the output (round trip +-35 ms, split +-90 ms on
//     top of onset detection/correlation; real clock alignment depends on
//     Telnyx-reported recording_started_at).
// Local runs are labelled LOCAL STAND-IN (not live). Synthetic tones only.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const config = require("../config.cjs");
const checks = require("../checks.cjs");
const audio = require("../audio.cjs");
const timesHelpers = require("./t-times.cjs");
const { runTest } = require("../scenario.cjs");
const { api, errInfo, statusDetail, startCallerRecording, fetchAndDeleteRecording } = require("../recording-helpers.cjs");
const { selectOurRecording, CHIRP_GAPS_MS, callerChirpOffsets, pairRepliesByPattern, queryNtpOffsetMs, arrivalGapStats, boundRecordingStartError } = require("../delay-lib.cjs");

const CALLER_FREQ = 1300;
const STAFF_FREQ = 2700;
const CHIRP_MS = 70;
const PERIOD_MS = 1000;
const PAUSE_MS = 250;
const CARRIER_AMP = 0.05;
const CHIRP_AMP = 0.6;
const PLAYBACK_TOTAL_MS = 12200;
const LIVE = !process.env.SOFTPHONE_FAKE_TELNYX_URL && process.env.SOFTPHONE_LOCAL !== "1";
const LISTEN_MS = LIVE ? 11000 : 9000;
const MENU_LIVE_MS = 10000;
const MENU_LOCAL_MS = 400;
const OUT_DIR = path.join(__dirname, "..", "out");
const ROUNDTRIP_MARGIN_MS = 35;
const SPLIT_MARGIN_MS = 90;
const SECOND_LINE_TOLERANCE_MS = 25;
const MIN_CHIRPS = 6;
// DELAY_TALK_ONLY=1: answer after 3 s and talk steadily for 25 s, no Hold,
// no reload, no locator waits after Answer. At least 12 exchanges per call.
const TALK_ONLY = process.env.DELAY_TALK_ONLY === "1";
const TALK_ONLY_LISTEN_MS = 25000;
const TALK_ONLY_MIN_EXCHANGES = 12;
// DELAY_SEQ_START=<n>: ask delay-mic.cjs to shift every incoming sound
// frame's uint16 sequence by n (mod 65536) before the app sees it. With
// n=64700 the wrap comes about 16 s after connect, inside DELAY_TALK_ONLY.
const SEQ_START = (() => {
  const raw = process.env.DELAY_SEQ_START;
  if (raw == null || String(raw).trim() === "") return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  return ((Math.trunc(n) % 65536) + 65536) % 65536;
})();

// Force the real post-reload "Return to call" prompt in automated Chrome.
const AUTOPLAY_BLOCK = `(() => {
  try {
    if (window.top !== window) return;
    const Orig = window.AudioContext || window.webkitAudioContext;
    if (!Orig) return;
    if (window.__delayAuto) return;
    window.__delayAuto = true;
    const origResume = Orig.prototype.resume;
    Orig.prototype.resume = function () {
      const ua = navigator.userActivation;
      if (ua && !ua.hasBeenActive && !ua.isActive) return new Promise(() => {});
      return origResume.apply(this, arguments);
    };
  } catch {}
})();`;


const RELOAD_WATCH = `(() => {
  try {
    if (window.top !== window) return;
    const S = window.__timesReload = { returnAt: null, connectedAt: null, panelAt: null, actionEnabledAt: null, log: [], clicks: 0 };
    const now = () => performance.now();
    const chipStatus = () => { const c = document.querySelector(".sp-chip"); return c ? c.getAttribute("data-status") : null; };
    let lastClick = -1000;
    let usableSince = null;
    const step = () => {
      const t = now();
      const st = chipStatus();
      if (st) {
        const last = S.log[S.log.length - 1];
        if (!last || last.status !== st) S.log.push({ at: Math.round(t * 10) / 10, status: st });
        if (st === "return" && S.returnAt == null) S.returnAt = t;
        if (st === "connected" && S.connectedAt == null) S.connectedAt = t;
      }
      if (st === "return" && !document.querySelector(".sp-panel") && t - lastClick > 60) {
        lastClick = t;
        S.clicks += 1;
        const chip = document.querySelector(".sp-chip");
        if (chip) { try { chip.click(); } catch {} }
      }
      const panel = document.querySelector(".sp-panel");
      let usable = false;
      if (panel && panel.getAttribute("data-status") === "return" && st === "return") {
        if (S.panelAt == null) S.panelAt = t;
        const btn = panel.querySelector("button.sp-action");
        usable = Boolean(btn && !btn.disabled && /Return to call/i.test((btn.textContent || "").trim()));
      }
      if (usable) {
        if (usableSince == null) usableSince = t;
        if (S.actionEnabledAt == null && t - usableSince >= 150) S.actionEnabledAt = usableSince;
      } else {
        usableSince = null;
      }
      if (S.connectedAt == null) setTimeout(step, 2);
    };
    step();
  } catch {}
})();`;

async function cdpEval(session, expression) {
  try {
    const r = await session.send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: false });
    if (r.exceptionDetails) return null;
    return r.result ? r.result.value : null;
  } catch {
    return null;
  }
}

function fmtMs(v) {
  return v == null || !Number.isFinite(v) ? "—" : Number(v).toFixed(1);
}

function median(arr) {
  const a = (arr || []).filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}
function round1(v) {
  return v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10;
}
function statsOf(values) {
  const a = (values || []).filter(Number.isFinite);
  if (!a.length) return { n: 0, median: null, slowest: null, min: null };
  const sorted = a.slice().sort((x, y) => x - y);
  return {
    n: a.length,
    median: round1(median(a)),
    slowest: round1(sorted[sorted.length - 1]),
    min: round1(sorted[0]),
  };
}

// Build the caller sound WAV: continuous 1300 Hz carrier + a 70 ms louder
// chirp every 1000 ms. Always audible, no gaps; chirps are found by correlation.
function buildCallerSoundWav({ totalMs = PLAYBACK_TOTAL_MS, rate = 8000 } = {}) {
  const n = Math.round((rate * totalMs) / 1000);
  const samples = new Float32Array(n);
  const chirpLen = Math.round((rate * CHIRP_MS) / 1000);
  for (let i = 0; i < n; i++) {
    samples[i] = CARRIER_AMP * Math.sin((2 * Math.PI * CALLER_FREQ * i) / rate);
  }
  for (const offMs of callerChirpOffsets(totalMs)) {
    const start = Math.round((rate * offMs) / 1000);
    for (let pos = 0; pos < chirpLen && start + pos < n; pos += 1) {
      const idx = start + pos;
      const w = 0.5 - 0.5 * Math.cos((2 * Math.PI * pos) / Math.max(1, chirpLen - 1));
      samples[idx] = CHIRP_AMP * w * Math.sin((2 * Math.PI * CALLER_FREQ * idx) / rate);
    }
  }
  return audio.writeWavBuffer(samples, rate);
}

// Correlation/matched-filter tone-chirp detector. Blocks of 5 ms, complex
// demodulation at freq, then normalized correlation of the block amplitude
// envelope with a Hann-windowed chirp template. Returns onsets in ms.
function detectToneChirps(samples, rate, freq, { chirpMs = CHIRP_MS, ampMin = 0.12, fracMin = 0.25, minCorr = 0.45 } = {}) {
  const blockMs = 5;
  const block = Math.max(8, Math.round((rate * blockMs) / 1000));
  const nBlocks = Math.floor(samples.length / block);
  if (nBlocks < 2) return [];
  const amps = new Float32Array(nBlocks);
  const fracs = new Float32Array(nBlocks);
  const w = (2 * Math.PI * freq) / rate;
  for (let b = 0; b < nBlocks; b++) {
    const off = b * block;
    let re = 0;
    let im = 0;
    let power = 0;
    for (let i = 0; i < block; i++) {
      const v = samples[off + i];
      re += v * Math.cos(w * i);
      im += v * Math.sin(w * i);
      power += v * v;
    }
    const amp = (2 * Math.hypot(re, im)) / block;
    const mean = power / block;
    amps[b] = amp;
    fracs[b] = mean > 1e-12 ? (amp * amp) / 2 / mean : 0;
  }
  const L = Math.max(2, Math.round(chirpMs / blockMs));
  const tpl = new Float32Array(L);
  let sumW = 0;
  let sumW2 = 0;
  for (let k = 0; k < L; k++) {
    const h = 0.5 - 0.5 * Math.cos((2 * Math.PI * k) / Math.max(1, L - 1));
    tpl[k] = h;
    sumW += h;
    sumW2 += h * h;
  }
  const normW = Math.sqrt(sumW2);
  const out = [];
  let lastAccept = -1e9;
  for (let i = 0; i + L <= nBlocks; i++) {
    const onsetMs = i * blockMs;
    if (onsetMs - lastAccept < chirpMs * 0.8) continue;
    let dot = 0;
    let normX = 0;
    let fracSum = 0;
    let fracN = 0;
    for (let k = 0; k < L; k++) {
      const a = amps[i + k];
      dot += tpl[k] * a;
      normX += a * a;
      if (k >= Math.floor(L / 4) && k <= Math.ceil((3 * L) / 4)) {
        fracSum += fracs[i + k];
        fracN += 1;
      }
    }
    if (normX <= 1e-12) continue;
    const corr = dot / (normW * Math.sqrt(normX));
    const weightedAmp = dot / sumW;
    const meanFrac = fracN ? fracSum / fracN : 0;
    if (weightedAmp >= ampMin && meanFrac >= fracMin && corr >= minCorr) {
      out.push({ atMs: onsetMs, corr: Math.round(corr * 100) / 100, amp: Math.round(weightedAmp * 1000) / 1000 });
      lastAccept = onsetMs;
    }
  }
  return out;
}

// Concatenate browser playback chunks (speaker tap) into one 8 kHz timeline.
function chunksToSignal(chunks) {
  const valid = (chunks || []).filter((c) => c && Number.isFinite(c.t) && c.samples && c.samples.length && c.rate);
  if (!valid.length) return { samples: new Float32Array(0), rate: 8000, t0: 0 };
  const t0 = Math.min(...valid.map((c) => c.t));
  let tEnd = t0;
  const parts = valid.map((c) => {
    const x = audio.resample(c.samples, c.rate, 8000);
    const startSample = Math.max(0, Math.round(((c.t - t0) / 1000) * 8000));
    tEnd = Math.max(tEnd, c.t + (c.samples.length / c.rate) * 1000);
    return { startSample, x };
  });
  const total = Math.max(1, Math.ceil(((tEnd - t0) / 1000) * 8000));
  const out = new Float32Array(total);
  for (const p of parts) {
    for (let i = 0; i < p.x.length && p.startSample + i < total; i++) out[p.startSample + i] = p.x[i];
  }
  return { samples: out, rate: 8000, t0 };
}

function findChirpsInChunks(chunks, freq, opts = {}) {
  const sig = chunksToSignal(chunks);
  if (!sig.samples.length) return [];
  return detectToneChirps(sig.samples, sig.rate, freq, opts).map((d) => ({
    t: sig.t0 + d.atMs,
    atMs: d.atMs,
    corr: d.corr,
    amp: d.amp,
  }));
}

// First caller sound: requires the 1300 Hz carrier narrowband energy share
// (never speech/noise) in browser speaker playback at/after afterMs.
function firstCallerToneInChunks(chunks, afterMs, { freq = CALLER_FREQ } = {}) {
  const { firstCarrierInChunks } = require("../delay-lib.cjs");
  return firstCarrierInChunks(chunks, afterMs, { freq });
}

// ---- In-page sound WebSocket tap helpers (delay-mic.cjs) ----------------
async function takeSoundFrames(page) {
  try {
    const rows = await page.evaluate(() => (typeof window.__delayWsTake === "function" ? window.__delayWsTake() : []));
    return Array.isArray(rows) ? rows : [];
  } catch {
    return [];
  }
}

async function resetSoundTap(page) {
  try {
    await page.evaluate(() => {
      if (typeof window.__delayWsReset === "function") window.__delayWsReset();
    });
  } catch {}
}

// Decode received socket frames (tap stores 160-byte PCMU payload b64) after
// the call into [{wall, samples, seq, clock, socketId}].
function decodeSocketFrames(rows) {
  const out = [];
  for (const r of rows || []) {
    if (!r || !Number.isFinite(r.recvAt) || typeof r.b64 !== "string") continue;
    try {
      const buf = Buffer.from(r.b64, "base64");
      if (buf.length < 160) continue;
      out.push({
        wall: r.recvAt,
        samples: audio.pcmuToFloat(buf.subarray(0, 160)),
        seq: Number.isInteger(r.seq) ? r.seq : null,
        clock: Number.isInteger(r.clock) ? r.clock : null,
        socketId: r.socketId ?? null,
      });
    } catch {}
  }
  return out;
}

// Decode browser sent frames (browser-tap.cjs stores 168-byte frame b64).
function decodeSentFrames(rows) {
  const out = [];
  for (const r of rows || []) {
    if (!r || !Number.isFinite(r.sentAt) || typeof r.b64 !== "string") continue;
    try {
      const buf = Buffer.from(r.b64, "base64");
      if (buf.length < 168 || buf[0] !== 1) continue;
      out.push({
        wall: r.sentAt,
        samples: audio.pcmuToFloat(buf.subarray(8, 168)),
        seq: buf.readUInt16BE(2),
        clock: buf.readUInt32BE(4),
      });
    } catch {}
  }
  return out;
}

// Find the first uint16 sequence wrap in the sound frames handed to the app
// (the tap records the sequence after DELAY_SEQ_START rewrites it): a large
// backward jump from the high half to the low half on the same socket.
function findSeqWrap(frames) {
  const list = (frames || [])
    .filter((r) => r && Number.isFinite(r.recvAt) && Number.isInteger(r.seq))
    .slice()
    .sort((a, b) => a.recvAt - b.recvAt);
  for (let i = 1; i < list.length; i += 1) {
    const prev = list[i - 1];
    const cur = list[i];
    if (prev.socketId != null && cur.socketId != null && prev.socketId !== cur.socketId) continue;
    if (prev.seq > 32768 && cur.seq < 32768 && cur.seq < prev.seq) {
      return {
        detected: true,
        at: cur.recvAt,
        beforeRecvAt: prev.recvAt,
        beforeSeq: prev.seq,
        afterSeq: cur.seq,
        frameIndex: i,
        framesBefore: i,
        framesAfter: list.length - i,
      };
    }
  }
  return { detected: false };
}

// Match socket-arrival caller chirps to playback caller chirps one-to-one on
// the same browser clock. Normal socket→playback delay is ~0.15–0.3 s; the
// window is generous but narrower than the 1 s minimum caller chirp spacing.
function pairSocketPlaybackTones(socketChirps, playbackChirps, { minDelay = -40, maxDelay = 1500 } = {}) {
  const S = (socketChirps || [])
    .map((d) => ({ d, t: Number.isFinite(d.sampleMs) ? d.sampleMs : d.wallMs }))
    .filter((x) => Number.isFinite(x.t))
    .sort((a, b) => a.t - b.t);
  const P = (playbackChirps || [])
    .filter((d) => d && Number.isFinite(d.t))
    .map((d) => ({ d, t: d.t }))
    .sort((a, b) => a.t - b.t);
  const used = new Set();
  const pairs = [];
  for (const ev of P) {
    let chosen = -1;
    for (let i = S.length - 1; i >= 0; i -= 1) {
      if (used.has(i)) continue;
      const delay = ev.t - S[i].t;
      if (delay < minDelay) continue;
      if (delay > maxDelay) break;
      chosen = i;
      break;
    }
    if (chosen !== -1) {
      used.add(chosen);
      pairs.push({ socket: S[chosen].d, playback: ev.d, delay: ev.t - S[chosen].t });
    }
  }
  return pairs;
}

// Longest continuous stretch of audible silence in the browser playback tap
// around the wrap (chunks whose peak amplitude stays below the threshold).
function largestPlaybackSilenceAround(chunks, wrapAt, {
  threshold = 0.02,
  windowBeforeMs = 2000,
  windowAfterMs = 20000,
  mergeGapMs = 70,
} = {}) {
  if (!Number.isFinite(wrapAt)) return { ms: 0, fromAt: null, toAt: null };
  const parts = [];
  for (const c of chunks || []) {
    if (!c || !Number.isFinite(c.t) || !c.samples || !c.samples.length || !c.rate) continue;
    const durMs = (c.samples.length / c.rate) * 1000;
    let peak = 0;
    for (let i = 0; i < c.samples.length; i += 1) {
      const v = Math.abs(c.samples[i]);
      if (v > peak) peak = v;
    }
    parts.push({ start: c.t, end: c.t + durMs, silent: peak < threshold });
  }
  parts.sort((a, b) => a.start - b.start);
  const runs = [];
  let cur = null;
  for (const p of parts) {
    if (p.silent) {
      if (cur && p.start <= cur.end + mergeGapMs) {
        cur.end = Math.max(cur.end, p.end);
      } else {
        if (cur) runs.push(cur);
        cur = { start: p.start, end: p.end };
      }
    } else if (cur) {
      runs.push(cur);
      cur = null;
    }
  }
  if (cur) runs.push(cur);
  const lo = wrapAt - windowBeforeMs;
  const hi = wrapAt + windowAfterMs;
  let best = null;
  for (const r of runs) {
    if (r.end < lo || r.start > hi) continue;
    const ms = r.end - r.start;
    if (!best || ms > best.rawMs) best = { rawMs: ms, ms: round1(ms), fromAt: r.start, toAt: r.end };
  }
  return best ? { ms: best.ms, fromAt: best.fromAt, toAt: best.toAt } : { ms: 0, fromAt: null, toAt: null };
}

// Run the same tone-chirp detector over a sequence of decoded frames (each
// exactly 20 ms). Onset maps to the frame that carried it; wallMs is that
// frame's arrival/send wall time (when the sound data reached the socket),
// sampleMs adds the sample offset inside the frame for reference.
function detectChirpsInDecodedFrames(frames, freq) {
  const usable = (frames || []).filter((f) => f && f.samples && f.samples.length === 160);
  if (!usable.length) return [];
  // Break the stream into contiguous runs (sequence broken or arrival gap
  // over 80 ms) so a lost frame never shifts a later chirp onto the wrong
  // frame's wall time.
  const runs = [];
  let run = [];
  for (const f of usable) {
    const prev = run[run.length - 1];
    const seqBreak = prev && prev.seq != null && f.seq != null && ((prev.seq + 1) & 0xffff) !== f.seq;
    const gapBreak = prev && Number.isFinite(f.wall) && Number.isFinite(prev.wall) && f.wall - prev.wall > 80;
    if (prev && (seqBreak || gapBreak)) {
      runs.push(run);
      run = [];
    }
    run.push(f);
  }
  if (run.length) runs.push(run);
  const out = [];
  for (const framesRun of runs) {
    const signal = new Float32Array(framesRun.length * 160);
    for (let i = 0; i < framesRun.length; i += 1) signal.set(framesRun[i].samples, i * 160);
    for (const d of detectToneChirps(signal, 8000, freq)) {
      const frameIdx = Math.min(framesRun.length - 1, Math.max(0, Math.floor(d.atMs / 20)));
      const withinMs = d.atMs - frameIdx * 20;
      const frame = framesRun[frameIdx];
      out.push({
        atMs: d.atMs,
        wallMs: frame.wall,
        sampleMs: frame.wall + withinMs,
        frameIdx,
        withinMs,
        corr: d.corr,
        amp: d.amp,
        seq: frame.seq == null ? null : frame.seq,
        clock: frame.clock == null ? null : frame.clock,
      });
    }
  }
  return out;
}

// Greedy one-to-one pairing: for each event time b, pair with the latest
// reference r such that b - r is in [minDelay, maxDelay]. Returns delays.
function pairDelays(refs, events, { minDelay = -40, maxDelay = 2500 } = {}) {
  const R = (refs || []).filter(Number.isFinite).slice().sort((a, b) => a - b);
  const E = (events || []).filter(Number.isFinite).slice().sort((a, b) => a - b);
  const used = new Set();
  const delays = [];
  const pairs = [];
  for (const b of E) {
    let chosen = -1;
    for (let i = R.length - 1; i >= 0; i--) {
      if (used.has(i)) continue;
      const d = b - R[i];
      if (d < minDelay) continue;
      if (d > maxDelay) break;
      chosen = i;
      break;
    }
    if (chosen !== -1) {
      used.add(chosen);
      const d = b - R[chosen];
      delays.push(d);
      pairs.push({ ref: R[chosen], event: b, delay: d });
    }
  }
  return { delays, pairs };
}

function analyzeRecordingChannels(rec, recStartMs, opts = {}) {
  const chans = rec.channelData || [rec.channels || []];
  const at8 = chans.map((ch) => (rec.sampleRate === 8000 ? ch : audio.resample(ch, rec.sampleRate, 8000)));
  const per = at8.map((ch) => ({
    caller: detectToneChirps(ch, 8000, CALLER_FREQ, opts.caller || {}),
    staff: detectToneChirps(ch, 8000, STAFF_FREQ, opts.staff || {}),
  }));
  let callerCh = 0;
  let staffCh = 0;
  for (let i = 1; i < per.length; i++) {
    if (per[i].caller.length > per[callerCh].caller.length) callerCh = i;
    if (per[i].staff.length > per[staffCh].staff.length) staffCh = i;
  }
  const dual = at8.length >= 2 && callerCh !== staffCh;
  return {
    dual,
    callerCh,
    staffCh,
    caller: per[callerCh].caller.map((d) => ({ ...d, wallMs: recStartMs + d.atMs })),
    staff: per[staffCh].staff.map((d) => ({ ...d, wallMs: recStartMs + d.atMs })),
    channels: at8.length,
    perChannelCounts: per.map((p) => ({ caller: p.caller.length, staff: p.staff.length })),
  };
}

async function startCallerTone(ctx, ccid, callerWav) {
  const deadline = Date.now() + 8000;
  let info = { ok: false, status: null, code: null };
  while (Date.now() < deadline) {
    try {
      if (ctx.local) {
        const res = await fetch(ctx.fakeTelnyxUrl + `/local/calls/${encodeURIComponent(ccid)}/caller_playback`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ playback_content: callerWav.toString("base64"), loop: "infinity" }),
          signal: AbortSignal.timeout(15000),
        });
        if (!res.ok) {
          let code = null;
          try {
            const j = await res.json();
            code = j?.errors?.[0]?.code || j?.errors?.[0]?.title || null;
          } catch {}
          info = { ok: false, status: res.status, code };
          await config.sleep(250);
          continue;
        }
      } else {
        await api(ctx, "POST", `/calls/${encodeURIComponent(ccid)}/actions/playback_start`, {
          playback_content: callerWav.toString("base64"),
          audio_type: "wav",
          loop: "infinity",
        });
      }
      return { ok: true, status: 200, code: null };
    } catch (e) {
      const ei = errInfo(e);
      info = { ok: false, status: ei.status, code: ei.code };
      await config.sleep(250);
    }
  }
  return info;
}

async function waitMenuAndSendDtmf(ctx, maya, ccid, callStart, plan) {
  let seen = null;
  await ctx.waitFor(
    async () => {
      const st = await ctx.appState(maya);
      const c = (st.snapshot?.calls || []).find(
        (x) =>
          x.direction === "inbound" &&
          x.caller_number === config.CALLER_FROM &&
          Date.parse(x.created_at || 0) >= callStart - 5000,
      );
      if (!c) return false;
      seen = c;
      if (c.ivr_prompted === true) return true;
      if (c.ivr_prompted === undefined) return c.state === "ivr" && Boolean(c.connected_at);
      return false;
    },
    { timeoutMs: ctx.local ? 15000 : 30000, intervalMs: 100, label: `call ${plan.index}: caller answered, menu playing` },
  );
  const ivrSeenAt = Date.now();
  const menuWaitMs = ctx.local ? MENU_LOCAL_MS : MENU_LIVE_MS;
  if (menuWaitMs > 0) await config.sleep(menuWaitMs);
  await ctx.sendCallerDtmf(ccid, "1");
  const dtmfAt = Date.now();
  return { callId: seen?.id || null, ivrSeenAt, menuWaitMs, dtmfAt, menuHeardMs: dtmfAt - callStart };
}

// The contact center's own inbound leg (its call_control_id is in the app
// state legs; the caller's leg belongs to the test caller's own call).
async function findContactCenterLeg(ctx, staff, callId) {
  const deadline = Date.now() + (ctx.local ? 5000 : 10000);
  while (Date.now() < deadline) {
    try {
      const st = await ctx.appState(staff);
      const legs = (st?.snapshot?.legs || []).filter((l) => l && l.work_item_id === callId && l.call_control_id);
      const own = legs.find((l) => l.leg_role === "customer") || legs[0] || null;
      if (own) return { ccid: String(own.call_control_id), legId: own.id || null, legRole: own.leg_role || null };
    } catch {}
    await config.sleep(100);
  }
  return null;
}

async function waitOffer(ctx, maya, ccid, startedAt) {
  let call = null;
  const offered = async () => {
    const st = await ctx.appState(maya);
    call = (st.snapshot?.calls || []).find(
      (c) =>
        c.direction === "inbound" &&
        c.caller_number === config.CALLER_FROM &&
        Date.parse(c.created_at || 0) >= startedAt - 5000,
    );
    return (
      call &&
      ["queued", "agent_ringing"].includes(call.state) &&
      (call.offered_agent_id === "agt_maya" || call.agent_id === "agt_maya")
    );
  };
  await ctx.waitFor(offered, {
    timeoutMs: ctx.local ? 15000 : 45000,
    intervalMs: 100,
    label: "incoming call offered to Maya",
  });
  return call;
}

async function waitFirstCallerSound(ctx, staff, afterMs, { timeoutMs = 16000, label = "first caller sound" } = {}) {
  let hit = null;
  await ctx.waitFor(
    async () => {
      await staff.drain();
      const t = firstCallerToneInChunks(staff.chunks, afterMs);
      if (t != null) {
        hit = t;
        return true;
      }
      return false;
    },
    { timeoutMs, intervalMs: 80, label },
  );
  return hit;
}

async function waitReturnButton(ctx, page) {
  await ctx.waitFor(
    async () => {
      const chip = page.locator(".sp-chip").first();
      const st = await chip.getAttribute("data-status").catch(() => null);
      if (st === "return" && (await page.locator(".sp-panel").count()) === 0) {
        await chip.click().catch(() => {});
      }
      const btn = page.getByRole("button", { name: /^Return to call$/i }).first();
      return (await btn.count()) > 0 && (await btn.isEnabled().catch(() => false));
    },
    { timeoutMs: 25000, intervalMs: 80, label: "Return to call button enabled" },
  );
}

function printDelayTable(analysis, times, ctx) {
  const label = ctx.local ? "LOCAL STAND-IN (not live)" : "LIVE";
  console.log("DELAY-TABLE-BEGIN");
  console.log(`Delay — ${label} — all values in milliseconds (count, median, slowest)`);
  const wName = 68;
  console.log("Measure".padEnd(wName) + "n".padStart(3) + "median".padStart(10) + "slowest".padStart(10) + "  note");
  const rows = [];
  if (analysis.splitTrusted) {
    if (analysis.oneWayCallerToStaff) rows.push({ name: "One-way talk delay: caller→staff", ...analysis.oneWayCallerToStaff, note: "dual recording caller chirp vs browser speaker tap (±90 ms)" });
    if (analysis.oneWayStaffToCaller) rows.push({ name: "One-way talk delay: staff→caller", ...analysis.oneWayStaffToCaller, note: "browser staff chirp send vs recording caller-heard chirp (±90 ms)" });
  } else {
    if (analysis.roundTrip) rows.push({ name: "Round trip (caller chirp → caller hears staff reply, pause removed)", ...analysis.roundTrip, note: "clock-free, same recording (±35 ms)" });
    if (analysis.halfRoundTrip) rows.push({ name: "Half of round trip (split not trusted; estimate only)", ...analysis.halfRoundTrip, note: "round trip / 2" });
  }
  if (analysis.splitTrusted && analysis.roundTrip) {
    rows.push({ name: "Ping-pong round trip check (caller chirp → caller hears reply)", ...analysis.roundTrip, note: "clock-free, pause removed; used to trust the split" });
  }
  const line = analysis.line;
  if (line) {
    if (line.x) rows.push({ name: "Chirp→reply on caller leg (X, includes pause)", ...line.x, note: "dual recording of caller leg (±35 ms)" });
    if (line.y) rows.push({ name: "Chirp→reply on contact-center leg (Y, includes pause)", ...line.y, note: "dual recording of contact-center leg" });
    if (line.xMinusY) rows.push({ name: "Second phone line round trip (X − Y)", ...line.xMinusY, note: "free of any shared clock; one median per call (±35 ms)" });
    if (line.yMinusPause) rows.push({ name: "Our own delay (Y − pause)", ...line.yMinusPause, note: "staff reply path with the test pause removed" });
  }
  const cls = analysis.contactLegSplit;
  if (cls) {
    const eb = cls.errorMs != null ? `±${cls.errorMs} ms (NTP rtt/2 + 40 ms onset)` : "error bar unknown";
    if (cls.callerToStaff) rows.push({ name: "Caller→staff from contact-center leg recording (NTP corrected)", ...cls.callerToStaff, note: eb });
    if (cls.staffToCaller) rows.push({ name: "Staff→caller from contact-center leg recording (NTP corrected)", ...cls.staffToCaller, note: eb });
  }
  const ss = analysis.socketSplit;
  if (ss) {
    const eb = ss.errorMs != null ? `±${ss.errorMs} ms (NTP + start bound + onset)` : "error bar unknown";
    if (ss.recordingToSocket?.n) rows.push({ name: "Caller split A: contact-center recording → socket arrival", ...ss.recordingToSocket, note: `network/Telnyx side; ${eb}` });
    if (ss.socketToPlayback?.n) rows.push({ name: "Caller split B: socket arrival → playback (browser buffer)", ...ss.socketToPlayback, note: "same browser clock (±40 ms onset)" });
    if (ss.emitToSend?.n) rows.push({ name: "Staff split A: emit → browser socket send", ...ss.emitToSend, note: "browser capture/send; same browser clock (±40 ms onset)" });
    if (ss.sendToRecording?.n) rows.push({ name: "Staff split B: socket send → contact-center recording", ...ss.sendToRecording, note: `network/Telnyx side; ${eb}` });
  }
  const grouped = new Map();
  for (const t of times || []) {
    if (!t || !Number.isFinite(t.ms)) continue;
    const key = String(t.name || "");
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(t.ms);
  }
  for (const [name, vals] of grouped) {
    const st = statsOf(vals);
    const detail = (times || []).find((t) => t && t.name === name)?.detail || "";
    rows.push({ name, ...st, note: detail });
  }
  for (const row of rows) {
    const note = String(row.note || "").replace(/\s+/g, " ").slice(0, 72);
    console.log(
      row.name.slice(0, wName - 1).padEnd(wName) +
        String(row.n ?? 0).padStart(3) +
        fmtMs(row.median).padStart(10) +
        fmtMs(row.slowest).padStart(10) +
        (note ? "  " + note : ""),
    );
  }
  console.log(
    `Margin: round trip ±${ROUNDTRIP_MARGIN_MS} ms; split ±${SPLIT_MARGIN_MS} ms (onset/correlation plus Telnyx-reported recording_started_at vs browser clock, corrected by NTP offset).`,
  );
  console.log(
    analysis.clockKnown
      ? `Mac clock offset (NTP ${analysis.clock.server}, lowest round trip of ${analysis.clock.readings?.length ?? 1}/${analysis.clock.requested ?? 1} readings): ${fmtMs(analysis.clock.offsetMs)} (true = Mac + offset; NTP round trip ${fmtMs(analysis.clock.rttMs)}, ±${fmtMs(analysis.clock.errorMs ?? (analysis.clock.rttMs || 0) / 2)}).`
      : `Mac clock offset: unknown (NTP query failed: ${String(analysis.clock?.error || "no reply").slice(0, 80)}). One-way split is not reliable.`,
  );
  if (analysis.clockKnown && Array.isArray(analysis.clock.readings) && analysis.clock.readings.length) {
    console.log(
      `NTP readings (rtt/offset ms): ${analysis.clock.readings.map((r) => `${fmtMs(r.rttMs)}/${fmtMs(r.offsetMs)}`).join(", ")}; used lowest rtt.`,
    );
  }
  console.log(
    !analysis.clockKnown
      ? `Split: not reliable (Mac clock offset unknown). Reporting only round trip and half of it.`
      : analysis.splitTrusted
        ? `Split trusted: caller→staff + staff→caller medians = ${fmtMs(analysis.splitSumMs)} ms vs round trip ${fmtMs(analysis.roundTrip?.median)} ms (difference ${fmtMs(analysis.splitDifferenceMs)} ms, allowed ±${fmtMs(analysis.splitToleranceMs)} ms).`
        : `Split: not reliable (${analysis.splitReason || "round trip and split disagree"}). Reporting only round trip and half of it.`,
  );
  console.log(
    `Chirps found by correlation: caller ${analysis.chirpCounts?.callerFound ?? 0}, staff ${analysis.chirpCounts?.staffFound ?? 0} (require ≥${MIN_CHIRPS} each); caller chirps detected in browser ${analysis.chirpCounts?.browserCallerHeard ?? 0}; staff replies emitted ${analysis.chirpCounts?.staffReplies ?? 0}.`,
  );
  for (const lc of line?.perCall || []) {
    if (!lc) continue;
    if (Number.isFinite(lc.xMinusYMs)) {
      console.log(
        `Call ${lc.index} second-line split: X=${fmtMs(lc.x?.median)} ms, Y=${fmtMs(lc.y?.median)} ms, X−Y=${fmtMs(lc.xMinusYMs)} ms (second phone line round trip), Y−pause=${fmtMs(lc.yMinusPauseMs)} ms (our own delay; pause ${fmtMs(lc.pauseMs)} ms).`,
      );
    } else {
      console.log(`Call ${lc.index} second-line split: not measured (${String(lc.error || "no pairs").slice(0, 80)}).`);
    }
  }
  if (ss) {
    for (const pc of ss.perCall || []) {
      console.log(
        `Call ${pc.index} socket split: recording→socket ${fmtMs(pc.recordingToSocket?.median)} ms (n=${pc.recordingToSocket?.n || 0}), socket→playback ${fmtMs(pc.socketToPlayback?.median)} ms (n=${pc.socketToPlayback?.n || 0}), staff emit→send ${fmtMs(pc.emitToSend?.median)} ms (n=${pc.emitToSend?.n || 0}), staff send→recording ${fmtMs(pc.sendToRecording?.median)} ms (n=${pc.sendToRecording?.n || 0}); frames=${pc.frames} sent=${pc.sentFrames}, caller chirps in socket=${pc.socketCallerChirps}, staff chirps in sent=${pc.sentStaffChirps}.`,
      );
      const g = pc.gaps || {};
      console.log(
        `Call ${pc.index} socket arrival gaps: n=${g.n ?? 0} median ${fmtMs(g.median)} ms, p95 ${fmtMs(g.p95)} ms, worst ${fmtMs(g.worst)} ms; under 15 ms ${g.under15 ?? 0}, over 30 ms ${g.over30 ?? 0} (excluded ${g.excluded ?? 0}).`,
      );
      const b = pc.contactRecordingStartBound;
      if (b) {
        const relWindow =
          b.window && Number.isFinite(b.recordingStartedAtMs)
            ? `; allowed start window ${fmtMs(b.window.lowMs - b.recordingStartedAtMs)} to ${fmtMs(b.window.highMs - b.recordingStartedAtMs)} ms around recording_started_at`
            : "";
        console.log(
          `Call ${pc.index} recording start-time bound: ${
            b.bounded
              ? `±${fmtMs(b.errorMs)} ms (plus NTP ±${fmtMs(b.ntpErrorMs)} ms)`
              : b.inconsistent
                ? `${fmtMs(b.errorMs)} ms at least (request windows do not overlap; gap ${fmtMs(b.inconsistencyMs)} ms)`
                : `${String(b.reason || "not bounded")}${Number.isFinite(b.errorMs) ? ` (at least ${fmtMs(b.errorMs)} ms)` : ""}`
          }${relWindow}${b.clockBasis ? ` [${b.clockBasis}]` : ""}.`,
        );
      }
    }
    if (ss.gaps) {
      const g = ss.gaps;
      console.log(
        `All calls socket arrival gaps: n=${g.n} median ${fmtMs(g.median)} ms, p95 ${fmtMs(g.p95)} ms, worst ${fmtMs(g.worst)} ms; under 15 ms ${g.under15}, over 30 ms ${g.over30} (excluded ${g.excluded}).`,
      );
    }
  }
  const wt = analysis.wrapTest;
  if (wt) {
    console.log(
      `Wrap test (DELAY_SEQ_START=${wt.seqStart}): wrap seen on ${wt.perCall.filter((w) => w.detected).length}/${wt.perCall.length} call(s); caller tones at page socket before wrap ${wt.socketCallerBefore}, after wrap ${wt.socketCallerAfter}; caller tones heard in playback before wrap ${wt.playbackMatchedBefore}, after wrap ${wt.playbackMatchedAfter}; missing after wrap ${wt.missingAfterWrap}; largest playback silence around wrap ${fmtMs(wt.largestSilenceMs)} ms.`,
    );
    for (const w of wt.perCall) {
      if (w.detected) {
        const silenceWhere =
          w.largestSilenceFromSinceWrapMs != null
            ? ` (+${fmtMs(w.largestSilenceFromSinceWrapMs)} to +${fmtMs(w.largestSilenceToSinceWrapMs)} ms from wrap)`
            : "";
        console.log(
          `Wrap call ${w.index}: uint16 sequence wrapped at +${fmtMs(w.wrapAfterFirstFrameMs)} ms after first sound frame (seq ${w.beforeSeq}→${w.afterSeq}, frame ${w.framesBefore + 1}); caller tones at page socket before/after wrap ${w.socketCallerBefore}/${w.socketCallerAfter}; caller tones heard in playback before/after wrap ${w.playbackMatchedBefore}/${w.playbackMatchedAfter}; missing after wrap ${w.missingAfterWrapCount}; largest playback silence around wrap ${fmtMs(w.largestSilenceMs)} ms${silenceWhere}.`,
        );
      } else {
        console.log(
          `Wrap call ${w.index}: no uint16 sequence wrap seen (caller tones at socket ${w.socketCallerBefore + w.socketCallerAfter}, heard in playback ${w.playbackRawBefore + w.playbackRawAfter}).`,
        );
      }
    }
  }
  if (ctx.local) console.log("Note: LOCAL STAND-IN rehearsal only (fake Telnyx + stand-in relay + real app build). Not a live result.");
  else console.log("Note: live run. Recording deleted at Telnyx after download; synthetic tones only.");
  console.log("DELAY-TABLE-END");
}

function saveDelayEvidence(ctx, doc) {
  let file = null;
  try {
    const argOut = process.env.SOFTPHONE_DELAY_OUT ? path.resolve(process.env.SOFTPHONE_DELAY_OUT) : "";
    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    file =
      argOut ||
      (ctx.local
        ? path.join(OUT_DIR, `delay-${stamp}.json`)
        : path.join(config.LIVE_EVIDENCE_DIR, `delay-${stamp}.json`));
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
    const evidence = {
      id: "delay",
      version: 1,
      mode: ctx.mode,
      local: ctx.local,
      source: ctx.local ? "local-stand-in" : "live",
      startedAt: new Date(ctx.startedAt).toISOString(),
      durationMs: Date.now() - ctx.startedAt,
      ...doc,
      checks: ctx.checks,
      problems: ctx.problems,
    };
    fs.writeFileSync(file, JSON.stringify(evidence, null, 2), { mode: 0o600 });
    try {
      fs.chmodSync(file, 0o600);
    } catch {}
    console.log(`delay json: ${file}`);
    ctx.details.delayFile = file;
    return file;
  } catch (error) {
    ctx.check(false, "Delay JSON saved", String(error?.message || error).slice(0, 180));
    return null;
  }
}

runTest({
  id: "delay",
  maxSeconds: 300,
  async run(ctx) {
    const actionTimes = [];
    const calls = [];
    const splitAgg = { recToSocket: [], socketToPlayback: [], emitToSend: [], sendToRec: [], gapFrames: [], perCall: [] };
    let maya = null;
    let callerWav = null;
    let ntpClock = null;
    const cleanupCaller = [];
    let activeRecs = null;

    const addTime = (name, ms, detail = "") => {
      if (!Number.isFinite(ms)) return;
      actionTimes.push({ name, ms: round1(ms), detail: String(detail || "") });
    };

    try {
      callerWav = buildCallerSoundWav();
      maya = await ctx.launchStaff("maya", {
        allowAutoplay: false,
        delayMic: {
          rate: 48000,
          callerFreq: CALLER_FREQ,
          staffFreq: STAFF_FREQ,
          chirpMs: CHIRP_MS,
          pauseMs: PAUSE_MS,
          amp: 0.55,
          ...(SEQ_START != null ? { seqStart: SEQ_START } : {}),
        },
      });
      const page = maya.page;
      page.on("dialog", (d) => d.accept().catch(() => {}));
      const mic = await maya.enableMic({ timeoutMs: ctx.local ? 15000 : 25000 });
      ctx.check(mic.ready, "Maya's microphone is ready", mic.blocked ? "blocked" : mic.timeout ? "timeout" : mic.detail || "");
      await timesHelpers.installHelpers(page);
      ntpClock = await queryNtpOffsetMs({ timeoutMs: 1400, readings: 8 });
      ctx.note(
        "Mac clock offset (NTP)",
        ntpClock.ok
          ? {
              server: ntpClock.server,
              offsetMs: ntpClock.offsetMs,
              rttMs: ntpClock.rttMs,
              errorMs: ntpClock.errorMs,
              readings: ntpClock.readings?.length || 0,
              readRttMs: (ntpClock.readings || []).map((r) => r.rttMs),
              method: ntpClock.method,
            }
          : { unknown: true, error: ntpClock.error || "no NTP reply" },
      );
      ctx.details.clock = ntpClock;
      if (await maya.clearLeftoverWrapUp().catch(() => false)) ctx.note("Finished a wrap-up left by an earlier run");
      await ctx.waitFor(
        async () => {
          const st = await ctx.appState(maya);
          const a = (st.snapshot?.agents || []).find((x) => x.id === "agt_maya");
          return a && a.status === "Available" && !a.pending_status;
        },
        { timeoutMs: 30000, intervalMs: 150, label: "Maya Available before delay call" },
      );
      await timesHelpers.waitChip(ctx, page, ["ready", "connected"], 15000);

      const plans = TALK_ONLY
        ? Array.from({ length: config.delayCalls() }, (_, i) => ({ index: i + 1, answerAfterMs: 3000, suffix: " (talk only, after 3 s ringing)" }))
        : config.delayCalls() === 1
          ? [{ index: 1, answerAfterMs: 0, suffix: " (answered at once)" }]
          : [
              { index: 1, answerAfterMs: 3000, suffix: " (after 3 s ringing)" },
              { index: 2, answerAfterMs: 0, suffix: " (answered at once)" },
            ];
      for (const plan of plans) {
        const callStart = Date.now();
        const placed = await ctx.placeInbound({
          caller: "caller_a",
          from: config.CALLER_FROM,
          silent: true,
          plain: true,
        });
        const ccid = placed.callControlId;
        cleanupCaller.push(ccid);
        const rec = await startCallerRecording(ctx, ccid);
        activeRecs = { ccid, at: rec.at || callStart, contactCcid: null, contactAt: null };
        ctx.check(rec.ok, `Call ${plan.index}: caller leg recording started`, statusDetail(rec));
        const menu = await waitMenuAndSendDtmf(ctx, maya, ccid, callStart, plan);
        ctx.note(`Call ${plan.index}: menu heard and DTMF 1 sent`, {
          menuWaitMs: menu.menuWaitMs,
          menuHeardMs: Math.round(menu.menuHeardMs),
          caller: "plain Call Control call, no assistant",
        });
        const tone = await startCallerTone(ctx, ccid, callerWav);
        ctx.note(`Call ${plan.index}: caller tone playback request`, { status: tone.status, code: tone.code });
        ctx.check(tone.ok, `Call ${plan.index}: caller tone playback accepted after DTMF 1`, statusDetail(tone));
        const tools = { recordOk: rec.ok, playbackOk: tone.ok, recordDetail: statusDetail(rec), toneDetail: statusDetail(tone) };
        const call = await waitOffer(ctx, maya, ccid, callStart);
        const callId = call.id;
        // Second recording on the contact center's own inbound leg of the same
        // call. Caller-leg chirp→reply span is X; contact-center-leg span is Y.
        const contactLeg = await findContactCenterLeg(ctx, maya, callId);
        const contactRec = contactLeg
          ? await startCallerRecording(ctx, contactLeg.ccid)
          : { ok: false, status: null, code: "no_contact_center_leg", at: null };
        activeRecs.contactCcid = contactLeg ? contactLeg.ccid : null;
        activeRecs.contactAt = contactRec.at || callStart;
        ctx.check(
          contactRec.ok,
          `Call ${plan.index}: contact-center leg recording started`,
          contactLeg ? statusDetail(contactRec) : "no call_control_id in app state legs",
        );
        let stepError = null;
        let ringInfo = null;
        let answerSoundMs = null;
        let answerSoundOk = true;
        let soundFrameRows = [];
        let sentStartIdx = 0;
        let callerStopTimes = null;
        let contactStopTimes = null;
        try {
        await maya.waitForOffer({ timeoutMs: ctx.local ? 6000 : 60000 });
        const offeredAt = Date.now();
        if (plan.answerAfterMs > 0) await config.sleep(plan.answerAfterMs);
        const preState = await ctx.appState(maya);
        const preCall = (preState.snapshot?.calls || []).find((c) => c.id === callId) || call;
        ringInfo = timesHelpers.ringStreamAtPress(preCall);
        ctx.note(`Call ${plan.index}: ring-time stream state at Answer`, ringInfo);

        await maya.drain();
        await maya.drainDelay();
        maya.chunks.length = 0;
        maya.delayLog.length = 0;
        sentStartIdx = maya.sentFrames.length;
        await resetSoundTap(page);
        const answerPress = await timesHelpers.pressAndWait(page, {
          action: () => page.getByRole("button", { name: /^Answer$/ }).first().click(),
          condition: "statusMatches",
          arg: { re: "Connected" },
          timeoutMs: 25000,
        });
        ctx.check(answerPress.ok, `Call ${plan.index}: Answer${plan.suffix} shows Connected on screen`, answerPress.ok ? `${answerPress.ms} ms` : "timeout");
        const answerEpoch = answerPress.pressEpoch ?? Date.now();
        if (answerPress.ok) {
          try {
            const t = await waitFirstCallerSound(ctx, maya, answerEpoch, { timeoutMs: 5000, label: `call ${plan.index}: first caller sound after Answer` });
            answerSoundMs = Math.max(0, t - answerEpoch);
            addTime(`Call ${plan.index}${plan.suffix}: Answer→first caller sound`, answerSoundMs, "browser speaker, 1300 Hz carrier share");
            ctx.check(true, `Call ${plan.index}: first caller sound after Answer`, `${answerSoundMs.toFixed(1)} ms`);
          } catch (e) {
            answerSoundOk = false;
            ctx.check(
              false,
              `Call ${plan.index}: first caller sound after Answer`,
              `no 1300 Hz caller tone reached the browser within 5 s after Answer; playback request ${statusDetail(tone)}; check playback_start and target leg`,
            );
          }
        } else {
          answerSoundOk = false;
        }
        if (answerSoundOk) {
          await ctx.waitFor(
            async () => {
              const st = await ctx.appState(maya);
              const c = (st.snapshot?.calls || []).find((x) => x.id === callId);
              return c && c.state === "bridged" && Boolean(c.connected_at);
            },
            { timeoutMs: 15000, intervalMs: 100, label: `call ${plan.index}: bridged after Answer` },
          );
          if (!TALK_ONLY) await timesHelpers.waitChip(ctx, page, "connected", 15000);

          if (!TALK_ONLY) {
          // Hold 1.2 s, then Resume -> first caller sound.
          const holdPress = await timesHelpers.pressAndWait(page, {
            action: () => page.getByRole("button", { name: /^Hold$/ }).first().click(),
            condition: "holdScreen",
            timeoutMs: 20000,
          });
          ctx.check(holdPress.ok, `Call ${plan.index}: Hold shows On hold`, holdPress.ok ? `${holdPress.ms} ms` : "timeout");
          await config.sleep(1200);
          const resumePress = await timesHelpers.pressAndWait(page, {
            action: () => page.getByRole("button", { name: /^Resume$/ }).first().click(),
            condition: "resumeScreen",
            timeoutMs: 20000,
          });
          ctx.check(resumePress.ok, `Call ${plan.index}: Resume shows Connected`, resumePress.ok ? `${resumePress.ms} ms` : "timeout");
          const resumeEpoch = resumePress.pressEpoch ?? Date.now();
          if (resumePress.ok) {
            try {
              const t = await waitFirstCallerSound(ctx, maya, resumeEpoch, { timeoutMs: 18000, label: `call ${plan.index}: first caller sound after Resume` });
              const ms = Math.max(0, t - resumeEpoch);
              addTime(`Call ${plan.index}${plan.suffix}: Resume→first caller sound`, ms, "browser speaker, 1300 Hz carrier share");
              ctx.check(true, `Call ${plan.index}: first caller sound after Resume`, `${ms.toFixed(1)} ms`);
            } catch (e) {
              ctx.check(false, `Call ${plan.index}: first caller sound after Resume`, String(e.message || e).slice(0, 160));
            }
          }

          // Reload, then Return to call -> first caller sound. Keep the sound
          // frames copied by the WebSocket tap before the page reload discards it.
          await maya.drain();
          await maya.drainDelay();
          soundFrameRows.push(...(await takeSoundFrames(page)));
          await maya.context.addInitScript({ content: AUTOPLAY_BLOCK });
          await maya.context.addInitScript({ content: RELOAD_WATCH });
          const cdp = await maya.context.newCDPSession(page);
          await page.reload({ waitUntil: "domcontentloaded", timeout: 25000 });
          let rl = null;
          try {
            await ctx.waitFor(
              async () => {
                rl = await cdpEval(
                  cdp,
                  `(() => { const S = window.__timesReload; return S ? { returnAt: S.returnAt, connectedAt: S.connectedAt, panelAt: S.panelAt, actionEnabledAt: S.actionEnabledAt, clicks: S.clicks, log: S.log } : null; })()`,
                );
                return Boolean(rl && (rl.actionEnabledAt != null || rl.connectedAt != null));
              },
              { timeoutMs: 15000, intervalMs: 25, label: `call ${plan.index}: reloaded page reaches Return to call or connected` },
            );
          } catch (e) {
            let dbg = null;
            try {
              dbg = await page.evaluate(() => ({
                hasReload: Boolean(window.__timesReload),
                hasDelayMic: Boolean(window.__delayMic),
                chip: document.querySelector(".sp-chip")?.getAttribute("data-status") || null,
                panel: document.querySelector(".sp-panel")?.innerText?.slice(0, 120) || null,
                text: document.body.innerText.slice(0, 180),
              }));
            } catch (e2) {
              dbg = { evalError: String(e2.message || e2).slice(0, 120) };
            }
            console.log("RELOAD-DEBUG " + JSON.stringify(dbg));
            throw e;
          }
          ctx.check(
            rl && (rl.actionEnabledAt != null || rl.connectedAt != null),
            `Call ${plan.index}: reloaded page rejoins the call (Return to call shown or reconnected by itself)`,
            rl ? `actionEnabledAt=${rl.actionEnabledAt} connectedAt=${rl.connectedAt}` : "no data",
          );
          let returnSoundMs = null;
          if (rl && rl.actionEnabledAt != null) {
            const actionBtn = page.locator(".sp-panel button.sp-action").first();
            await actionBtn.waitFor({ state: "visible", timeout: 3000 });
            await ctx.waitFor(async () => actionBtn.isEnabled().catch(() => false), { timeoutMs: 5000, intervalMs: 30, label: "Return to call button enabled" });
            await maya.drain();
            await timesHelpers.installHelpers(page);
            await timesHelpers.armPress(page, ["click"]);
            const returnClickAt = Date.now();
            await actionBtn.click();
            const clickedAt = await page.evaluate(() => window.__times?.pressEpoch ?? null).catch(() => null);
            const returnEpoch = clickedAt ?? returnClickAt;
            try {
              const t = await waitFirstCallerSound(ctx, maya, returnEpoch, { timeoutMs: 18000, label: `call ${plan.index}: first caller sound after Return to call` });
              returnSoundMs = Math.max(0, t - returnEpoch);
              addTime(`Call ${plan.index}${plan.suffix}: Return to call→first caller sound`, returnSoundMs, "browser speaker, 1300 Hz carrier share");
              ctx.check(true, `Call ${plan.index}: first caller sound after Return to call`, `${returnSoundMs.toFixed(1)} ms`);
            } catch (e) {
              ctx.check(false, `Call ${plan.index}: first caller sound after Return to call`, String(e.message || e).slice(0, 160));
            }
            await timesHelpers.waitChip(ctx, page, "connected", 20000);
          }

          } // !TALK_ONLY

          // Stay on the call long enough for the chirp exchanges.
          const listenUntil = Date.now() + (TALK_ONLY ? TALK_ONLY_LISTEN_MS : LISTEN_MS);
          while (Date.now() < listenUntil) {
            await config.sleep(500);
            await maya.drain().catch(() => {});
            await maya.drainDelay().catch(() => {});
          }
        }
        } catch (e) {
          stepError = String(e?.message || e).slice(0, 180);
          ctx.check(false, `Call ${plan.index}: steps completed`, stepError);
        }

        // Capture browser chirp detections/emissions, socket frames and the speaker timeline.
        await maya.drain();
        await maya.drainDelay();
        soundFrameRows.push(...(await takeSoundFrames(page)));
        const sentFrames = maya.sentFrames.slice(sentStartIdx);
        const callChunks = maya.chunks.slice();
        const delayLog = maya.delayLog.slice();
        maya.chunks.length = 0;
        maya.delayLog.length = 0;

        // Stop both recordings while the call is still up, then hang up staff.
        let recording = null;
        let recError = null;
        try {
          const sentAt = Date.now();
          await api(ctx, "POST", `/calls/${encodeURIComponent(ccid)}/actions/record_stop`, {});
          callerStopTimes = { sentAt, at: Date.now() };
        } catch (e) {
          recError = String(e.message || e).slice(0, 140);
        }
        let contactRecError = null;
        if (contactLeg) {
          try {
            const sentAt = Date.now();
            await api(ctx, "POST", `/calls/${encodeURIComponent(contactLeg.ccid)}/actions/record_stop`, {});
            contactStopTimes = { sentAt, at: Date.now() };
          } catch (e) {
            contactRecError = String(e.message || e).slice(0, 140);
          }
        }
        await maya.hangUp();
        await maya.waitForWrapUp({ timeoutMs: 15000 }).catch(() => {});
        await maya.finishWrapUp({ outcome: "Resolved", notes: "Delay test call. Synthetic tones only. Fictional data." }).catch(() => {});
        if (!recError) {
          recording = await fetchAndDeleteRecording(ctx, ccid, rec.at || callStart);
        } else {
          recording = { ok: false, error: recError, deleted: false, verifiedGone: false };
        }
        ctx.check(
          Boolean(recording.deleted && recording.verifiedGone && recording.othersKept),
          `Call ${plan.index}: our recording deleted at Telnyx after download, only that one, and confirmed gone`,
          recording.error ||
            `id=${recording.meta?.id || "?"} initiated_by=${recording.meta?.initiated_by || "missing"} gone=${Boolean(recording.verifiedGone)} othersKept=${Boolean(recording.othersKept)} others=${(recording.otherIds || []).join(",") || "none"}`,
        );
        ctx.note(`Call ${plan.index}: recording chosen`, {
          recordingId: recording.meta?.id || null,
          initiatedBy: recording.meta?.initiated_by || null,
          format: recording.meta?.format || null,
          hasWav: Boolean(recording.meta?.download_urls?.wav),
          othersKept: Boolean(recording.othersKept),
          otherIds: recording.otherIds || [],
        });
        let contactRecording = null;
        if (contactLeg && !contactRecError) {
          contactRecording = await fetchAndDeleteRecording(ctx, contactLeg.ccid, contactRec.at || callStart);
        } else {
          contactRecording = {
            ok: false,
            error: contactRecError || (contactLeg ? "contact-center recording not started" : "no contact-center leg"),
            deleted: false,
            verifiedGone: false,
            othersKept: false,
          };
        }
        ctx.check(
          Boolean(contactRecording.deleted && contactRecording.verifiedGone && contactRecording.othersKept),
          `Call ${plan.index}: contact-center leg recording deleted at Telnyx after download, only that one, and confirmed gone`,
          contactRecording.error ||
            `id=${contactRecording.meta?.id || "?"} call_control_id=${contactLeg?.ccid || "?"} initiated_by=${contactRecording.meta?.initiated_by || "missing"} gone=${Boolean(contactRecording.verifiedGone)} othersKept=${Boolean(contactRecording.othersKept)}`,
        );
        ctx.note(`Call ${plan.index}: contact-center leg recording chosen`, {
          legId: contactLeg?.legId || null,
          legRole: contactLeg?.legRole || null,
          recordingId: contactRecording.meta?.id || null,
          initiatedBy: contactRecording.meta?.initiated_by || null,
          format: contactRecording.meta?.format || null,
          hasWav: Boolean(contactRecording.meta?.download_urls?.wav),
          othersKept: Boolean(contactRecording.othersKept),
          otherIds: contactRecording.otherIds || [],
        });
        activeRecs = null;
        let recAnalysis = null;
        let recStartMs = null;
        if (process.env.SOFTPHONE_DELAY_DEBUG && recording.ok && recording.buffer) {
          try {
            const dbgDir = "/private/var/folders/j9/xfb8qs090v9fpry7hygf3ccr0000gn/T/opencode/delay-dbg";
            fs.mkdirSync(dbgDir, { recursive: true });
            fs.writeFileSync(path.join(dbgDir, `rec-${plan.index}.wav`), recording.buffer);
            const sig = chunksToSignal(callChunks);
            fs.writeFileSync(path.join(dbgDir, `browser-${plan.index}.wav`), audio.writeWavBuffer(sig.samples, sig.rate));
            let relayStats = null;
            try { relayStats = await (await fetch(ctx.relayUrl + "/local/stats")).json(); } catch {}
            const sentStats = (maya.sentFrames || []).slice(-40).map((f) => {
              try {
                const b = Buffer.from(f.b64, "base64");
                const pcmu = b.subarray(8, 8 + 160);
                const x = audio.pcmuToFloat(pcmu);
                let peak = 0;
                for (const v of x) peak = Math.max(peak, Math.abs(v));
                return { t: f.sentAt, peak: Math.round(peak * 1000) / 1000 };
              } catch { return null; }
            });
            fs.writeFileSync(path.join(dbgDir, `browser-${plan.index}.json`), JSON.stringify({ t0: sig.t0, chunks: callChunks.length, firstT: callChunks[0]?.t, lastT: callChunks[callChunks.length - 1]?.t, rates: [...new Set(callChunks.map((c) => c.rate))], delayLog, relayStats, sentFrames: (maya.sentFrames || []).length, sentStats }));
          } catch {}
        }
        if (recording.ok && recording.buffer) {
          try {
            const rec = audio.parseWavChannels(recording.buffer);
            recStartMs = Date.parse(recording.meta.recording_started_at || "");
            if (!Number.isFinite(recStartMs)) recStartMs = null;
            recAnalysis = {
              channels: rec.channels,
              sampleRate: rec.sampleRate,
              durationMs: Math.round((Math.max(...rec.channelData.map((c) => c.length)) / rec.sampleRate) * 1000),
              ...(recStartMs != null ? analyzeRecordingChannels(rec, recStartMs) : { dual: false, caller: [], staff: [] }),
            };
          } catch (e) {
            ctx.check(false, `Call ${plan.index}: recording parsed`, String(e.message || e).slice(0, 140));
          }
        } else {
          ctx.check(false, `Call ${plan.index}: recording downloaded`, recording.error || "no buffer");
        }
        let contactRecAnalysis = null;
        let contactRecStartMs = null;
        if (contactRecording.ok && contactRecording.buffer) {
          try {
            const rec = audio.parseWavChannels(contactRecording.buffer);
            contactRecStartMs = Date.parse(contactRecording.meta.recording_started_at || "");
            if (!Number.isFinite(contactRecStartMs)) contactRecStartMs = null;
            contactRecAnalysis = {
              channels: rec.channels,
              sampleRate: rec.sampleRate,
              durationMs: Math.round((Math.max(...rec.channelData.map((c) => c.length)) / rec.sampleRate) * 1000),
              ...(contactRecStartMs != null ? analyzeRecordingChannels(rec, contactRecStartMs) : { dual: false, caller: [], staff: [] }),
            };
          } catch (e) {
            ctx.check(false, `Call ${plan.index}: contact-center leg recording parsed`, String(e.message || e).slice(0, 140));
          }
        } else if (contactLeg) {
          ctx.check(false, `Call ${plan.index}: contact-center leg recording downloaded`, contactRecording.error || "no buffer");
        }

        // Browser side detections: caller chirps heard in speaker + staff replies.
        const browserCaller = findChirpsInChunks(callChunks, CALLER_FREQ);
        const browserStaff = findChirpsInChunks(callChunks, STAFF_FREQ);
        const staffEmissions = delayLog.filter((e) => Number.isFinite(e.t));
        const pauseSamples = delayLog.map((e) => e.pauseActualMs).filter(Number.isFinite);
        const pauseMedian = pauseSamples.length ? median(pauseSamples) : PAUSE_MS;

        // ---- DELAY-SPLIT: analyse the copied sound-WebSocket frames after the call ----
        const socketFrames = decodeSocketFrames(soundFrameRows).sort((a, b) => a.wall - b.wall);
        const socketCallerChirps = detectChirpsInDecodedFrames(socketFrames, CALLER_FREQ);
        const sentDecoded = decodeSentFrames(sentFrames).sort((a, b) => a.wall - b.wall);
        const sentStaffChirps = detectChirpsInDecodedFrames(sentDecoded, STAFF_FREQ);
        const gapRows = soundFrameRows
          .filter((r) => r && Number.isFinite(r.recvAt))
          .map((r) => ({ recvAt: r.recvAt, seq: r.seq, socketId: r.socketId }));
        const gapStats = arrivalGapStats(gapRows);
        const ntpOffsetForSplit = ntpClock && ntpClock.ok ? ntpClock.offsetMs : 0;
        const contactCallerRecWall = (contactRecAnalysis?.caller || []).map((d) => d.wallMs);
        const contactStaffRecWall = (contactRecAnalysis?.staff || []).map((d) => d.wallMs);
        const recToSocketPair = contactRecAnalysis
          ? pairRepliesByPattern(contactCallerRecWall, socketCallerChirps.map((d) => d.wallMs + ntpOffsetForSplit), { pauseMs: 0, maxDelayMs: 4000, toleranceMs: 150 })
          : { delays: [], error: "no contact-center leg recording" };
        const socketToPlaybackPair = pairRepliesByPattern(
          socketCallerChirps.map((d) => d.wallMs),
          browserCaller.map((d) => d.t),
          { pauseMs: 0, maxDelayMs: 2000, toleranceMs: 150 },
        );
        const emitToSendPair = pairRepliesByPattern(
          staffEmissions.map((e) => e.t),
          sentStaffChirps.map((d) => d.wallMs),
          { pauseMs: 0, maxDelayMs: 2000, toleranceMs: 150 },
        );
        const sendToRecPair = contactRecAnalysis
          ? pairRepliesByPattern(sentStaffChirps.map((d) => d.wallMs + ntpOffsetForSplit), contactStaffRecWall, { pauseMs: 0, maxDelayMs: 4000, toleranceMs: 150 })
          : { delays: [], error: "no contact-center leg recording" };
        const splitDelays = {
          recToSocket: recToSocketPair.delays.map((d) => Math.max(0, d)),
          socketToPlayback: socketToPlaybackPair.delays.map((d) => Math.max(0, d)),
          emitToSend: emitToSendPair.delays.map((d) => Math.max(0, d)),
          sendToRec: sendToRecPair.delays.map((d) => Math.max(0, d)),
        };
        const ntpErr = ntpClock && ntpClock.ok ? ntpClock.rttMs / 2 : null;
        // Local fake Telnyx stamps recording_started_at with the Mac clock, so
        // the request windows are compared in Mac time there; live Telnyx uses
        // its own clock, so request windows move to true time with the NTP offset.
        const boundOffset = ctx.local ? 0 : ntpOffsetForSplit;
        const boundNtpErr = ctx.local ? 0 : ntpErr;
        const contactStartBound = boundRecordingStartError({
          recStartMs: contactRecStartMs,
          recEndMs: Date.parse(contactRecording.meta?.recording_ended_at || ""),
          durationMs: contactRecAnalysis?.durationMs ?? null,
          startSentAt: contactRec.sentAt,
          startRespAt: contactRec.at,
          stopSentAt: contactStopTimes?.sentAt,
          stopRespAt: contactStopTimes?.at,
          ntpOffsetMs: boundOffset,
          ntpErrorMs: boundNtpErr,
        });
        const callerStartBound = boundRecordingStartError({
          recStartMs,
          recEndMs: Date.parse(recording.meta?.recording_ended_at || ""),
          durationMs: recAnalysis?.durationMs ?? null,
          startSentAt: rec.sentAt,
          startRespAt: rec.at,
          stopSentAt: callerStopTimes?.sentAt,
          stopRespAt: callerStopTimes?.at,
          ntpOffsetMs: boundOffset,
          ntpErrorMs: boundNtpErr,
        });
        if (contactStartBound) contactStartBound.clockBasis = ctx.local ? "Mac clock (local stand-in recording stamps)" : "true time via NTP offset";
        const splitErrorMs =
          ntpErr != null ? round1(ntpErr + 40 + (Number.isFinite(contactStartBound?.errorMs) ? contactStartBound.errorMs : 0)) : null;
        // ---- WRAP-TEST: tones before/after the uint16 sequence wrap ----
        let wrapAnalysis = null;
        if (SEQ_START != null) {
          const wrap = findSeqWrap(soundFrameRows);
          const tonePairs = wrap.detected ? pairSocketPlaybackTones(socketCallerChirps, browserCaller) : [];
          const matchedAfter = new Set(tonePairs.filter((p) => p.socket.wallMs >= wrap.at).map((p) => p.socket));
          const socketBefore = wrap.detected ? socketCallerChirps.filter((d) => d.wallMs < wrap.at) : [];
          const socketAfter = wrap.detected ? socketCallerChirps.filter((d) => d.wallMs >= wrap.at) : [];
          const missingAfter = socketAfter.filter((d) => !matchedAfter.has(d));
          const silence = wrap.detected ? largestPlaybackSilenceAround(callChunks, wrap.at) : { ms: 0, fromAt: null, toAt: null };
          const firstFrameAt = gapRows.length ? gapRows[0].recvAt : null;
          wrapAnalysis = {
            seqStart: SEQ_START,
            detected: wrap.detected,
            wrapAt: wrap.detected ? wrap.at : null,
            wrapAfterFirstFrameMs: wrap.detected && firstFrameAt != null ? round1(wrap.at - firstFrameAt) : null,
            beforeSeq: wrap.detected ? wrap.beforeSeq : null,
            afterSeq: wrap.detected ? wrap.afterSeq : null,
            frameIndex: wrap.detected ? wrap.frameIndex : null,
            framesBefore: wrap.detected ? wrap.framesBefore : null,
            framesAfter: wrap.detected ? wrap.framesAfter : null,
            socketCallerBefore: socketBefore.length,
            socketCallerAfter: socketAfter.length,
            socketCallerAfterSinceWrapMs: wrap.detected ? socketAfter.map((d) => round1(d.wallMs - wrap.at)) : [],
            playbackMatchedBefore: tonePairs.filter((p) => p.socket.wallMs < wrap.at).length,
            playbackMatchedAfter: tonePairs.filter((p) => p.socket.wallMs >= wrap.at).length,
            playbackRawBefore: wrap.detected ? browserCaller.filter((d) => d.t < wrap.at).length : 0,
            playbackRawAfter: wrap.detected ? browserCaller.filter((d) => d.t >= wrap.at).length : 0,
            missingAfterWrapCount: missingAfter.length,
            missingAfterWrap: missingAfter.map((d) => ({
              wallMs: d.wallMs,
              sinceWrapMs: round1(d.wallMs - wrap.at),
              seq: d.seq ?? null,
            })),
            largestSilenceMs: silence.ms,
            largestSilenceFromSinceWrapMs: silence.fromAt != null ? round1(silence.fromAt - wrap.at) : null,
            largestSilenceToSinceWrapMs: silence.toAt != null ? round1(silence.toAt - wrap.at) : null,
            playbackChunks: callChunks.length,
          };
        }
        const arrivalBase = gapRows.length ? gapRows[0].recvAt : 0;
        const rawArrivals = gapRows.map((r) => ({
          t: Math.round((r.recvAt - arrivalBase) * 10) / 10,
          seq: r.seq ?? null,
        }));
        const socketTap = {
          frames: soundFrameRows.length,
          arrivalsBaseEpochMs: arrivalBase,
          arrivals: rawArrivals,
          decodedFrames: socketFrames.length,
          sentFrames: sentFrames.length,
          sentDecodedFrames: sentDecoded.length,
          socketCallerChirps: socketCallerChirps.length,
          sentStaffChirps: sentStaffChirps.length,
          gaps: gapStats,
          recordingToSocket: statsOf(splitDelays.recToSocket),
          socketToPlayback: statsOf(splitDelays.socketToPlayback),
          emitToSend: statsOf(splitDelays.emitToSend),
          sendToRecording: statsOf(splitDelays.sendToRec),
          pairs: {
            recordingToSocket: splitDelays.recToSocket.length,
            socketToPlayback: splitDelays.socketToPlayback.length,
            emitToSend: splitDelays.emitToSend.length,
            sendToRecording: splitDelays.sendToRec.length,
          },
          pairingErrors: {
            recordingToSocket: recToSocketPair.error || null,
            socketToPlayback: socketToPlaybackPair.error || null,
            emitToSend: emitToSendPair.error || null,
            sendToRecording: sendToRecPair.error || null,
          },
          contactRecordingStartBound: contactStartBound,
          callerRecordingStartBound: callerStartBound,
          errorMs: splitErrorMs,
          ...(wrapAnalysis ? { wrap: wrapAnalysis } : {}),
        };
        splitAgg.recToSocket.push(...splitDelays.recToSocket);
        splitAgg.socketToPlayback.push(...splitDelays.socketToPlayback);
        splitAgg.emitToSend.push(...splitDelays.emitToSend);
        splitAgg.sendToRec.push(...splitDelays.sendToRec);
        splitAgg.gapFrames.push(...gapRows.map((r) => ({ ...r, socketId: `${plan.index}:${r.socketId}` })));
        splitAgg.perCall.push({
          index: plan.index,
          frames: soundFrameRows.length,
          sentFrames: sentFrames.length,
          socketCallerChirps: socketCallerChirps.length,
          sentStaffChirps: sentStaffChirps.length,
          recordingToSocket: socketTap.recordingToSocket,
          socketToPlayback: socketTap.socketToPlayback,
          emitToSend: socketTap.emitToSend,
          sendToRecording: socketTap.sendToRecording,
          gaps: gapStats,
          contactRecordingStartBound: contactStartBound,
          callerRecordingStartBound: callerStartBound,
          errorMs: splitErrorMs,
          ...(wrapAnalysis ? { wrap: wrapAnalysis } : {}),
        });

        calls.push({
          index: plan.index,
          answerAfterMs: plan.answerAfterMs,
          callId,
          ccid,
          ringInfo,
          tools,
          answerSoundMs: round1(answerSoundMs),
          resumeSoundMs: round1(
            actionTimes.find((x) => x.name.startsWith(`Call ${plan.index}`) && x.name.includes("Resume→"))?.ms ?? null,
          ),
          returnSoundMs: round1(
            actionTimes.find((x) => x.name.startsWith(`Call ${plan.index}`) && x.name.includes("Return to call→"))?.ms ?? null,
          ),
          recording: {
            ok: recording.ok,
            deleted: recording.deleted,
            verifiedGone: Boolean(recording.verifiedGone),
            othersKept: Boolean(recording.othersKept),
            error: recording.error || null,
            recordingId: recording.meta?.id || null,
            initiatedBy: recording.meta?.initiated_by || null,
            startedAt: recording.meta?.recording_started_at || null,
            recStartMs,
          },
          recordingAnalysis: recAnalysis
            ? {
                dual: recAnalysis.dual,
                channels: recAnalysis.channels,
                sampleRate: recAnalysis.sampleRate,
                durationMs: recAnalysis.durationMs,
                callerChirps: recAnalysis.caller,
                staffChirps: recAnalysis.staff,
                perChannelCounts: recAnalysis.perChannelCounts,
              }
            : null,
          contactCenterLeg: contactLeg
            ? { legId: contactLeg.legId, legRole: contactLeg.legRole, ccid: contactLeg.ccid }
            : null,
          contactRecording: {
            ok: contactRecording.ok,
            deleted: contactRecording.deleted,
            verifiedGone: Boolean(contactRecording.verifiedGone),
            othersKept: Boolean(contactRecording.othersKept),
            error: contactRecording.error || null,
            recordingId: contactRecording.meta?.id || null,
            initiatedBy: contactRecording.meta?.initiated_by || null,
            startedAt: contactRecording.meta?.recording_started_at || null,
            recStartMs: contactRecStartMs,
          },
          contactRecordingAnalysis: contactRecAnalysis
            ? {
                dual: contactRecAnalysis.dual,
                channels: contactRecAnalysis.channels,
                sampleRate: contactRecAnalysis.sampleRate,
                durationMs: contactRecAnalysis.durationMs,
                callerChirps: contactRecAnalysis.caller,
                staffChirps: contactRecAnalysis.staff,
                perChannelCounts: contactRecAnalysis.perChannelCounts,
              }
            : null,
          browser: {
            callerChirps: browserCaller,
            staffChirps: browserStaff,
            staffEmissions,
            pauseMedianMs: round1(pauseMedian),
            chunks: callChunks.length,
          },
          socketTap,
          callDurationMs: Date.now() - callStart,
        });
        if (!answerSoundOk) {
          ctx.note(`Call ${plan.index}: stopping after fast-fail on no caller tone after Answer`, {
            playbackStatus: tone.status,
            playbackCode: tone.code,
          });
          break;
        }
        if (stepError) break;
        await config.sleep(300);
      }

      // ---- Combine the two calls and check the split against ping-pong. ----
      const callerToStaffDelays = [];
      const staffToCallerDelays = [];
      const roundTripDelays = [];
      const lineXDelays = [];
      const lineYDelays = [];
      const lineRttPerCall = [];
      const ourDelayPerCall = [];
      const contactCSDelays = [];
      const contactSCDelays = [];
      const contactPerCall = [];
      let callerFound = 0;
      let staffFound = 0;
      let browserCallerHeard = 0;
      let staffReplies = 0;
      const perCallSplit = [];
      for (const c of calls) {
        const ra = c.recordingAnalysis;
        const b = c.browser;
        browserCallerHeard += b.callerChirps.length;
        staffReplies += b.staffEmissions.length;
        if (!ra) {
          perCallSplit.push({ index: c.index, split: false, reason: "no recording" });
          continue;
        }
        callerFound += ra.callerChirps.length;
        staffFound += ra.staffChirps.length;
        if (!ra.dual || !Number.isFinite(c.recording.recStartMs)) {
          perCallSplit.push({ index: c.index, split: false, reason: !ra.dual ? "dual channels not separable" : "recording_started_at missing" });
        } else if (!(ntpClock && ntpClock.ok)) {
          perCallSplit.push({ index: c.index, split: false, reason: "Mac clock offset unknown; split not reliable" });
        } else {
          const recCallerWall = ra.callerChirps.map((d) => d.wallMs);
          const recStaffWall = ra.staffChirps.map((d) => d.wallMs);
          // Put the Mac timestamps on true time first (NTP offset = true - Mac).
          const browserTrue = b.callerChirps.map((d) => d.t + ntpClock.offsetMs);
          const emissionTrue = b.staffEmissions.map((e) => e.t + ntpClock.offsetMs);
          const cs = pairRepliesByPattern(recCallerWall, browserTrue, { pauseMs: 0, maxDelayMs: 4000, toleranceMs: 120 });
          const sc = pairRepliesByPattern(emissionTrue, recStaffWall, { pauseMs: 0, maxDelayMs: 4000, toleranceMs: 120 });
          const csDelays = cs.delays.map((d) => Math.max(0, d));
          const scDelays = sc.delays.map((d) => Math.max(0, d));
          callerToStaffDelays.push(...csDelays);
          staffToCallerDelays.push(...scDelays);
          perCallSplit.push({
            index: c.index,
            split: true,
            callerToStaff: statsOf(csDelays),
            staffToCaller: statsOf(scDelays),
            pairs: { callerToStaff: csDelays.length, staffToCaller: scDelays.length },
            clockOffsetMs: ntpClock.offsetMs,
          });
        }
        // NTP-corrected one-way split measured from the CONTACT-CENTER leg's
        // recording: browser receive true time vs caller chirp on that leg
        // (caller→staff), browser emission true time vs staff chirp on that leg
        // (staff→caller). Error bar = NTP rtt/2 + 40 ms chirp onset.
        const contactRa = c.contactRecordingAnalysis;
        if (contactRa && ntpClock && ntpClock.ok && Number.isFinite(c.contactRecording.recStartMs)) {
          const contactCallerWall = (contactRa.callerChirps || []).map((d) => d.wallMs);
          const contactStaffWall = (contactRa.staffChirps || []).map((d) => d.wallMs);
          const browserTrueContact = b.callerChirps.map((d) => d.t + ntpClock.offsetMs);
          const emissionTrueContact = b.staffEmissions.map((e) => e.t + ntpClock.offsetMs);
          const ccs = pairRepliesByPattern(contactCallerWall, browserTrueContact, { pauseMs: 0, maxDelayMs: 4000, toleranceMs: 120 });
          const csc = pairRepliesByPattern(emissionTrueContact, contactStaffWall, { pauseMs: 0, maxDelayMs: 4000, toleranceMs: 120 });
          const csD = ccs.delays.map((d) => Math.max(0, d));
          const scD = csc.delays.map((d) => Math.max(0, d));
          contactCSDelays.push(...csD);
          contactSCDelays.push(...scD);
          contactPerCall.push({
            index: c.index,
            callerToStaff: statsOf(csD),
            staffToCaller: statsOf(scD),
            pairs: { callerToStaff: csD.length, staffToCaller: scD.length },
          });
        } else {
          contactPerCall.push({
            index: c.index,
            callerToStaff: { n: 0 },
            staffToCaller: { n: 0 },
            reason: !contactRa ? "no contact-center leg recording" : !(ntpClock && ntpClock.ok) ? "Mac clock offset unknown" : "recording_started_at missing",
          });
        }

        // Clock-free ping-pong round trip from the recording only. Pair each
        // reply by order with the exact caller chirp that caused it, using the
        // uneven gap pattern so a slip cannot match.
        const recCallerTimes = ra.callerChirps.map((d) => d.wallMs);
        const recStaffTimes = ra.staffChirps.map((d) => d.wallMs);
        const pauses = b.staffEmissions.map((e) => e.pauseActualMs).filter(Number.isFinite);
        const pauseUse = pauses.length ? median(pauses) : PAUSE_MS;
        const pairedRT = pairRepliesByPattern(recCallerTimes, recStaffTimes, { pauseMs: pauseUse, maxDelayMs: 6000 });
        const rt = pairedRT.delays.filter((d) => Number.isFinite(d) && d >= 0).map((d) => Math.max(0, d));
        c.pingPong = {
          roundTrip: statsOf(rt),
          pauseUsedMs: round1(pauseUse),
          pairs: rt.length,
          shift: pairedRT.shift,
          spreadMs: pairedRT.spreadMs == null ? null : round1(pairedRT.spreadMs),
          error: pairedRT.error || null,
        };
        if (pairedRT.error) ctx.note(`Call ${c.index}: ping-pong pairing`, pairedRT.error);
        roundTripDelays.push(...rt);

        // Second phone line vs our own path, same call, no shared clock:
        //   X = caller-leg recording chirp→reply (includes line both ways)
        //   Y = contact-center-leg recording chirp→reply (no phone line)
        //   X - Y = second phone line's round trip; Y - pause = our own delay.
        const lineRa = c.contactRecordingAnalysis;
        let lineSplit = null;
        if (lineRa && lineRa.callerChirps?.length && lineRa.staffChirps?.length && recCallerTimes.length && recStaffTimes.length) {
          // Keep maxDelayMs below the 6100 ms caller chirp pattern cycle, or a
          // pure cycle shift ties the true pairing (equal drift and spread).
          const xPair = pairRepliesByPattern(recCallerTimes, recStaffTimes, { pauseMs: 0, maxDelayMs: 6000 });
          const yPair = pairRepliesByPattern(
            lineRa.callerChirps.map((d) => d.wallMs),
            lineRa.staffChirps.map((d) => d.wallMs),
            { pauseMs: 0, maxDelayMs: 6000 },
          );
          if (xPair.delays.length && yPair.delays.length) {
            const xs = statsOf(xPair.delays);
            const ys = statsOf(yPair.delays);
            lineSplit = {
              index: c.index,
              x: xs,
              y: ys,
              pairs: { callerLeg: xPair.delays.length, contactCenterLeg: yPair.delays.length },
              xMinusYMs: round1(xs.median - ys.median),
              yMinusPauseMs: round1(ys.median - pauseUse),
              pauseMs: round1(pauseUse),
              error: null,
            };
            lineXDelays.push(...xPair.delays);
            lineYDelays.push(...yPair.delays);
          } else {
            lineSplit = { index: c.index, x: null, y: null, xMinusYMs: null, yMinusPauseMs: null, error: xPair.error || yPair.error || "no pairs" };
          }
        } else {
          lineSplit = {
            index: c.index,
            x: null,
            y: null,
            xMinusYMs: null,
            yMinusPauseMs: null,
            error: !lineRa ? "no contact-center leg recording" : "no chirps in contact-center leg recording",
          };
        }
        c.lineSplit = lineSplit;
        if (Number.isFinite(lineSplit.xMinusYMs)) lineRttPerCall.push(lineSplit.xMinusYMs);
        if (Number.isFinite(lineSplit.yMinusPauseMs)) ourDelayPerCall.push(lineSplit.yMinusPauseMs);
      }

      const socketSplit = {
        recordingToSocket: statsOf(splitAgg.recToSocket),
        socketToPlayback: statsOf(splitAgg.socketToPlayback),
        emitToSend: statsOf(splitAgg.emitToSend),
        sendToRecording: statsOf(splitAgg.sendToRec),
        gaps: arrivalGapStats(splitAgg.gapFrames),
        perCall: splitAgg.perCall,
        errorMs: (() => {
          if (!(ntpClock && ntpClock.ok)) return null;
          const startBounds = calls.map((c) => c.socketTap?.contactRecordingStartBound?.errorMs).filter(Number.isFinite);
          const startErr = startBounds.length ? Math.max(...startBounds) : null;
          return round1(ntpClock.rttMs / 2 + 40 + (startErr == null ? 0 : startErr));
        })(),
        errorBasis: "NTP round trip / 2 (lowest of 8 readings) + recording start-time bound + 40 ms chirp onset",
      };
      const wrapTest = SEQ_START == null
        ? null
        : (() => {
            const perCall = calls.map((c) => ({
              index: c.index,
              ...(c.socketTap?.wrap || { detected: false }),
            }));
            const sum = (key) => perCall.reduce((n, w) => n + (Number(w[key]) || 0), 0);
            const allDetected = perCall.length > 0 && perCall.every((w) => w.detected);
            const largestSilenceMs = perCall.reduce(
              (m, w) => Math.max(m, Number.isFinite(w.largestSilenceMs) ? w.largestSilenceMs : 0),
              0,
            );
            return {
              seqStart: SEQ_START,
              perCall,
              allDetected,
              socketCallerBefore: sum("socketCallerBefore"),
              socketCallerAfter: sum("socketCallerAfter"),
              playbackMatchedBefore: sum("playbackMatchedBefore"),
              playbackMatchedAfter: sum("playbackMatchedAfter"),
              playbackRawBefore: sum("playbackRawBefore"),
              playbackRawAfter: sum("playbackRawAfter"),
              missingAfterWrap: sum("missingAfterWrapCount"),
              largestSilenceMs: round1(largestSilenceMs),
              ok: allDetected && sum("socketCallerAfter") > 0 && sum("missingAfterWrapCount") === 0,
            };
          })();
      const oneWayCS = statsOf(callerToStaffDelays);
      const oneWaySC = statsOf(staffToCallerDelays);
      const roundTrip = statsOf(roundTripDelays);
      const halfRoundTrip = roundTrip.n ? statsOf(roundTripDelays.map((d) => d / 2)) : { n: 0, median: null, slowest: null };
      const lineX = statsOf(lineXDelays);
      const lineY = statsOf(lineYDelays);
      const lineRtt = statsOf(lineRttPerCall);
      const ourDelay = statsOf(ourDelayPerCall);
      const line = {
        x: lineX.n ? lineX : null,
        y: lineY.n ? lineY : null,
        xMinusY: lineRtt.n ? lineRtt : null,
        yMinusPause: ourDelay.n ? ourDelay : null,
        pairs: { x: lineXDelays.length, y: lineYDelays.length },
        perCall: calls.map((c) => c.lineSplit || null).filter(Boolean),
      };
      const contactCS = statsOf(contactCSDelays);
      const contactSC = statsOf(contactSCDelays);
      const clockErrorMs = ntpClock && ntpClock.ok ? round1((ntpClock.rttMs || 0) / 2 + 40) : null;
      const contactLegSplit = {
        callerToStaff: contactCS.n ? contactCS : null,
        staffToCaller: contactSC.n ? contactSC : null,
        errorMs: clockErrorMs,
        errorBasis: "NTP round trip / 2 + 40 ms chirp onset",
        perCall: contactPerCall,
      };
      const splitSumMs = oneWayCS.n && oneWaySC.n ? round1(oneWayCS.median + oneWaySC.median) : null;
      const splitDifferenceMs = splitSumMs != null && roundTrip.median != null ? round1(Math.abs(splitSumMs - roundTrip.median)) : null;
      const splitToleranceMs = roundTrip.median != null ? Math.max(120, Math.round(Math.abs(roundTrip.median) * 0.3)) : 150;
      const enoughChirps = callerFound >= MIN_CHIRPS && staffFound >= MIN_CHIRPS && browserCallerHeard >= MIN_CHIRPS && staffReplies >= MIN_CHIRPS;
      const allDual = calls.length === config.delayCalls() && calls.every((c) => c.recordingAnalysis?.dual && Number.isFinite(c.recording.recStartMs));
      const clockKnown = Boolean(ntpClock && ntpClock.ok);
      let splitTrusted = Boolean(
        clockKnown &&
          allDual &&
          enoughChirps &&
          oneWayCS.n >= MIN_CHIRPS &&
          oneWaySC.n >= MIN_CHIRPS &&
          roundTrip.n >= MIN_CHIRPS &&
          splitDifferenceMs != null &&
          splitDifferenceMs <= splitToleranceMs,
      );
      let splitReason = "";
      if (!splitTrusted) {
        if (!clockKnown) splitReason = "Mac clock offset unknown (no NTP reply); one-way split not reliable";
        else if (!allDual) splitReason = "dual-channel recording or recording_started_at missing";
        else if (!enoughChirps) splitReason = `fewer than ${MIN_CHIRPS} chirps each way found by correlation`;
        else if (oneWayCS.n < MIN_CHIRPS || oneWaySC.n < MIN_CHIRPS || roundTrip.n < MIN_CHIRPS) splitReason = `fewer than ${MIN_CHIRPS} paired chirps`;
        else splitReason = `split sum ${splitSumMs} ms vs round trip ${roundTrip.median} ms differs by ${splitDifferenceMs} ms (allowed ±${splitToleranceMs} ms)`;
      }

      ctx.check(callerFound >= MIN_CHIRPS, `At least ${MIN_CHIRPS} caller chirps found by correlation in the recording`, `n=${callerFound}`);
      ctx.check(staffFound >= MIN_CHIRPS, `At least ${MIN_CHIRPS} staff chirps found by correlation in the recording`, `n=${staffFound}`);
      ctx.check(browserCallerHeard >= MIN_CHIRPS, `At least ${MIN_CHIRPS} caller chirps detected in the browser speaker`, `n=${browserCallerHeard}`);
      ctx.check(staffReplies >= MIN_CHIRPS, `At least ${MIN_CHIRPS} staff ping-pong replies emitted`, `n=${staffReplies}`);
      ctx.check(allDual, "Dual-channel recording of the caller leg with recording_started_at on each call", allDual ? "dual" : "not usable");
      ctx.check(roundTrip.n >= MIN_CHIRPS, "Ping-pong round trip measured without a shared clock", `n=${roundTrip.n}`);
      ctx.check(
        calls.length > 0 && calls.every((c) => (c.socketTap?.frames || 0) > 0),
        "Sound WebSocket tap received sound frames on every call (copy only during the call; decoded after)",
        calls.map((c) => `call ${c.index}: frames=${c.socketTap?.frames || 0} sent=${c.socketTap?.sentFrames || 0}`).join("; "),
      );
      ctx.check(
        calls.length > 0 &&
          calls.every((c) => (c.socketTap?.recordingToSocket?.n || 0) > 0 && (c.socketTap?.socketToPlayback?.n || 0) > 0),
        "Caller socket-tap split measured on every call (contact recording→socket arrival, socket arrival→playback)",
        calls
          .map(
            (c) =>
              `call ${c.index}: recording→socket n=${c.socketTap?.recordingToSocket?.n || 0} median ${fmtMs(c.socketTap?.recordingToSocket?.median)} ms; socket→playback n=${c.socketTap?.socketToPlayback?.n || 0} median ${fmtMs(c.socketTap?.socketToPlayback?.median)} ms`,
          )
          .join("; "),
      );
      ctx.check(
        calls.length > 0 && calls.every((c) => (c.socketTap?.emitToSend?.n || 0) > 0),
        "Staff socket-tap split measured on every call (emit→browser socket send)",
        calls
          .map((c) => `call ${c.index}: n=${c.socketTap?.emitToSend?.n || 0} median ${fmtMs(c.socketTap?.emitToSend?.median)} ms`)
          .join("; "),
      );
      if (wrapTest) {
        ctx.check(
          wrapTest.allDetected,
          `Sequence wrap test: uint16 sequence wrapped during the call on every call (DELAY_SEQ_START=${wrapTest.seqStart})`,
          wrapTest.perCall
            .map((w) =>
              w.detected
                ? `call ${w.index}: wrap +${fmtMs(w.wrapAfterFirstFrameMs)} ms after first sound frame (seq ${w.beforeSeq}→${w.afterSeq}, frame ${w.framesBefore + 1})`
                : `call ${w.index}: no wrap seen`,
            )
            .join("; "),
        );
        ctx.check(
          wrapTest.allDetected && wrapTest.socketCallerAfter > 0,
          "Sequence wrap test: caller tones were present at the socket after the wrap on every call",
          wrapTest.perCall
            .map((w) => `call ${w.index}: caller tones at socket before/after wrap ${w.socketCallerBefore}/${w.socketCallerAfter}`)
            .join("; "),
        );
        ctx.check(
          wrapTest.ok,
          "Sequence wrap test: no caller tone after the wrap was missing in playback while it was present at the socket",
          wrapTest.perCall
            .map(
              (w) =>
                `call ${w.index}: socket after wrap ${w.socketCallerAfter}, heard in playback after wrap ${w.playbackMatchedAfter}, missing ${w.missingAfterWrapCount}; caller tones heard in playback before/after wrap ${w.playbackMatchedBefore}/${w.playbackMatchedAfter}; largest playback silence around wrap ${fmtMs(w.largestSilenceMs)} ms`,
            )
            .join("; "),
        );
      }
      ctx.check(
        contactLegSplit.callerToStaff && contactLegSplit.staffToCaller && contactLegSplit.callerToStaff.n >= MIN_CHIRPS && contactLegSplit.staffToCaller.n >= MIN_CHIRPS,
        "Contact-center leg recording split measured (NTP corrected, with error bar)",
        `caller→staff n=${contactLegSplit.callerToStaff?.n || 0} median ${fmtMs(contactLegSplit.callerToStaff?.median)} ms; staff→caller n=${contactLegSplit.staffToCaller?.n || 0} median ${fmtMs(contactLegSplit.staffToCaller?.median)} ms; error ±${fmtMs(contactLegSplit.errorMs)} ms`,
      );
      if (TALK_ONLY) {
        const talkDetail = calls
          .map((c) => `call ${c.index}: caller=${c.recordingAnalysis?.callerChirps?.length || 0} staff=${c.recordingAnalysis?.staffChirps?.length || 0} replies=${c.browser.staffEmissions.length}`)
          .join("; ");
        ctx.check(
          calls.length > 0 &&
            calls.every(
              (c) =>
                (c.recordingAnalysis?.callerChirps?.length || 0) >= TALK_ONLY_MIN_EXCHANGES &&
                (c.recordingAnalysis?.staffChirps?.length || 0) >= TALK_ONLY_MIN_EXCHANGES &&
                c.browser.staffEmissions.length >= TALK_ONLY_MIN_EXCHANGES,
            ),
          `Talk-only: at least ${TALK_ONLY_MIN_EXCHANGES} exchanges per call`,
          talkDetail || "no calls",
        );
      }
      const lineCallsMeasured = calls.filter((c) => c.lineSplit && Number.isFinite(c.lineSplit.xMinusYMs)).length;
      ctx.check(
        calls.length > 0 && lineCallsMeasured === calls.length,
        "Second phone line round trip measured on every call (X on caller leg minus Y on contact-center leg)",
        `${lineCallsMeasured}/${calls.length} call(s); X−Y median ${fmtMs(line.xMinusY?.median)} ms; Y−pause median ${fmtMs(line.yMinusPause?.median)} ms`,
      );
      const expectedLineMs =
        Number(process.env.SOFTPHONE_DELAY_LINE_CALLER_TO_APP_MS || 0) + Number(process.env.SOFTPHONE_DELAY_LINE_APP_TO_CALLER_MS || 0);
      if (ctx.local && expectedLineMs > 0) {
        const measured = line.xMinusY?.median ?? null;
        ctx.check(
          measured != null && Math.abs(measured - expectedLineMs) <= SECOND_LINE_TOLERANCE_MS,
          `Second phone line round trip matches the stand-in line (${expectedLineMs} ± ${SECOND_LINE_TOLERANCE_MS} ms)`,
          `measured ${fmtMs(measured)} ms (X=${fmtMs(line.x?.median)} ms, Y=${fmtMs(line.y?.median)} ms)`,
        );
      }
      if (!splitTrusted) ctx.note("Split not trusted; reporting only round trip and half of it", splitReason);

      const analysis = {
        marginMs: { roundTrip: ROUNDTRIP_MARGIN_MS, split: SPLIT_MARGIN_MS },
        clock: ntpClock,
        clockKnown,
        chirp: { callerFreq: CALLER_FREQ, staffFreq: STAFF_FREQ, chirpMs: CHIRP_MS, periodMs: PERIOD_MS, gapsMs: CHIRP_GAPS_MS, pauseMs: PAUSE_MS },
        chirpCounts: {
          callerFound,
          staffFound,
          browserCallerHeard,
          staffReplies,
          callerToStaffPairs: callerToStaffDelays.length,
          staffToCallerPairs: staffToCallerDelays.length,
          roundTripPairs: roundTripDelays.length,
        },
        splitTrusted,
        splitReason: splitReason || null,
        splitSumMs,
        splitDifferenceMs,
        splitToleranceMs,
        oneWayCallerToStaff: splitTrusted ? oneWayCS : null,
        oneWayStaffToCaller: splitTrusted ? oneWaySC : null,
        roundTrip,
        halfRoundTrip: splitTrusted ? null : halfRoundTrip,
        reported: splitTrusted
          ? { callerToStaff: oneWayCS, staffToCaller: oneWaySC, roundTrip, basis: "split trusted against ping-pong" }
          : { roundTrip, halfRoundTrip, basis: "split not trusted; round trip and half only" },
        line,
        contactLegSplit,
        socketSplit,
        wrapTest,
        perCallSplit,
        perCall: calls,
      };
      printDelayTable(analysis, actionTimes, ctx);
      saveDelayEvidence(ctx, { analysis, times: actionTimes, calls });
    } finally {
      if (activeRecs) {
        // An unexpected step error escaped: still stop, download and delete
        // both recordings so none is left behind at Telnyx.
        const ar = activeRecs;
        activeRecs = null;
        try {
          await api(ctx, "POST", `/calls/${encodeURIComponent(ar.ccid)}/actions/record_stop`, {}).catch(() => {});
          await fetchAndDeleteRecording(ctx, ar.ccid, ar.at).catch(() => {});
          if (ar.contactCcid) {
            await api(ctx, "POST", `/calls/${encodeURIComponent(ar.contactCcid)}/actions/record_stop`, {}).catch(() => {});
            await fetchAndDeleteRecording(ctx, ar.contactCcid, ar.contactAt).catch(() => {});
          }
          ctx.check(false, "Emergency cleanup after unexpected error: both recordings stopped, downloaded and deleted", `caller=${ar.ccid} contact=${ar.contactCcid || "none"}`);
        } catch (e) {
          ctx.check(false, "Emergency cleanup after unexpected error", String(e?.message || e).slice(0, 140));
        }
      }
      if (maya) await maya.close().catch(() => {});
      for (const ccid of cleanupCaller) {
        if (ctx.local) await ctx.callerHangup(ccid).catch(() => {});
      }
    }
  },
});

module.exports = {
  CALLER_FREQ,
  STAFF_FREQ,
  CHIRP_MS,
  PERIOD_MS,
  PAUSE_MS,
  ROUNDTRIP_MARGIN_MS,
  SPLIT_MARGIN_MS,
  buildCallerSoundWav,
  detectToneChirps,
  chunksToSignal,
  findChirpsInChunks,
  firstCallerToneInChunks,
  pairDelays,
  analyzeRecordingChannels,
  statsOf,
  // Shared recording helpers, reused by t-staff-trial.cjs.
  api,
  errInfo,
  statusDetail,
  startCallerRecording,
  fetchAndDeleteRecording,
};
