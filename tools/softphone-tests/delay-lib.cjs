// Pure helpers for the delay test (no I/O), so unit tests can cover them.
"use strict";
const dgram = require("node:dgram");

function parseMs(value) {
  const n = Date.parse(value || "");
  return Number.isFinite(n) ? n : null;
}

// Pick OUR caller-leg recording: initiated_by = StartCallRecordingAPI, wav,
// matching our call_control_id and close to our record_start time. If
// initiated_by is missing, pick the row whose download_urls has wav.
function selectOurRecording(rows, { ccid = null, startedAtMs = null } = {}) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.id) : [];
  if (!list.length) return null;
  let candidates = list;
  if (ccid) {
    const exact = candidates.filter((r) => r.call_control_id === ccid);
    if (exact.length) candidates = exact;
  }
  const hasInitiated = candidates.some((r) => r.initiated_by !== undefined && r.initiated_by !== null && r.initiated_by !== "");
  let picked = hasInitiated
    ? candidates.filter((r) => r.initiated_by === "StartCallRecordingAPI")
    : candidates.slice();
  const hasWav = (r) => Boolean(r.download_urls && r.download_urls.wav) || r.format === "wav";
  const wavPicked = picked.filter(hasWav);
  if (wavPicked.length) picked = wavPicked;
  if (!picked.length) return null;
  if (Number.isFinite(startedAtMs)) {
    const near = picked.filter((r) => {
      const t = parseMs(r.recording_started_at) ?? parseMs(r.created_at);
      return t != null && t >= startedAtMs - 15000 && t <= startedAtMs + 120000;
    });
    if (near.length) picked = near;
  }
  picked.sort((a, b) => {
    const ta = parseMs(a.recording_started_at) ?? parseMs(a.created_at) ?? 0;
    const tb = parseMs(b.recording_started_at) ?? parseMs(b.created_at) ?? 0;
    return tb - ta;
  });
  return picked[0];
}

// Narrowband 1300 Hz carrier detector for "first caller sound". A 20 ms window
// must have enough 1300 Hz amplitude AND the 1300 Hz power must be a large
// share of the window's total power (two consecutive hops), so speech or noise
// cannot be mistaken for the caller carrier.
function carrierWindow(samples, off, n, w) {
  let re = 0;
  let im = 0;
  let power = 0;
  for (let i = 0; i < n; i++) {
    const v = samples[off + i];
    re += v * Math.cos(w * i);
    im += v * Math.sin(w * i);
    power += v * v;
  }
  const amp = (2 * Math.hypot(re, im)) / n;
  const tonePower = (amp * amp) / 2;
  const meanPower = power / n;
  const share = meanPower > 1e-12 ? tonePower / meanPower : 0;
  return { amp, share };
}

function firstCarrierInChunks(chunks, afterMs, {
  freq = 1300,
  ampMin = 0.032,
  shareMin = 0.5,
  windowMs = 20,
  hopMs = 10,
  minConsecutive = 2,
} = {}) {
  let best = null;
  for (const c of chunks || []) {
    if (!c || !Number.isFinite(c.t) || !c.samples || !c.samples.length || !c.rate) continue;
    const durMs = (c.samples.length / c.rate) * 1000;
    if (c.t + durMs < afterMs - 2) continue;
    const rate = c.rate;
    const win = Math.max(16, Math.round((rate * windowMs) / 1000));
    const hop = Math.max(8, Math.round((rate * hopMs) / 1000));
    const w = (2 * Math.PI * freq) / rate;
    let streak = 0;
    let streakStart = null;
    for (let off = 0; off + win <= c.samples.length; off += hop) {
      const t = c.t + (off / rate) * 1000;
      const { amp, share } = carrierWindow(c.samples, off, win, w);
      const ok = amp >= ampMin && share >= shareMin;
      if (ok) {
        if (streak === 0) streakStart = t;
        streak += 1;
        if (streak >= minConsecutive) {
          const onset = Math.max(afterMs, streakStart);
          if (onset >= afterMs - 6 && (best == null || onset < best)) best = onset;
          break;
        }
      } else {
        streak = 0;
        streakStart = null;
      }
    }
  }
  return best;
}


// Caller chirp gaps (ms) repeat as an uneven pattern so a reply cannot be
// paired with the wrong caller chirp when the round trip exceeds one gap.
const CHIRP_GAPS_MS = [1000, 1300, 1700, 2100];
const CHIRP_CYCLE_MS = CHIRP_GAPS_MS.reduce((a, b) => a + b, 0);

// Caller chirp offsets (ms) for a playback of totalMs, matching the uneven
// pattern exactly across the loop seam when totalMs is a cycle multiple.
function callerChirpOffsets(totalMs, startMs = 200) {
  const out = [];
  for (let base = startMs; base < totalMs; base += CHIRP_CYCLE_MS) {
    let t = base;
    for (const gap of CHIRP_GAPS_MS) {
      if (t < totalMs) out.push(t);
      t += gap;
    }
  }
  return out;
}

// Pair each recorded staff reply with the caller chirp that caused it.
// Replies and chirps keep their order; pauses (hold, reload) may drop chirps
// or replies, and slow drift is allowed between neighbouring pairs
// (toleranceMs). A small dynamic program picks the most pairs, then the
// smoothest chain (total neighbour drift, then spread). Negative values are
// never reported.
function pairRepliesByPattern(callerTimes, staffTimes, { pauseMs = 250, maxDelayMs = 6000, toleranceMs = 120 } = {}) {
  const C = (callerTimes || []).filter(Number.isFinite).slice().sort((a, b) => a - b);
  const S = (staffTimes || []).filter(Number.isFinite).slice().sort((a, b) => a - b);
  if (!C.length || !S.length) return { delays: [], pairs: [], spreadMs: null, shift: null, error: "no chirps" };
  const edges = [];
  for (let si = 0; si < S.length; si += 1) {
    for (let ci = 0; ci < C.length; ci += 1) {
      const d = S[si] - C[ci] - pauseMs;
      if (d >= -25 && d <= maxDelayMs) edges.push({ si, ci, d: Math.max(0, d) });
    }
  }
  if (!edges.length) return { delays: [], pairs: [], spreadMs: null, shift: null, error: "no non-negative alignment fits the uneven chirp pattern" };
  // best[i] = best chain ending at edges[i]: { count, drift, min, max, prev }
  const order = edges.map((_, i) => i).sort((a, b) => edges[a].si - edges[b].si || edges[a].ci - edges[b].ci || edges[a].d - edges[b].d);
  const best = new Array(edges.length).fill(null);
  for (const i of order) {
    const e = edges[i];
    let cur = { count: 1, drift: 0, min: e.d, max: e.d, prev: -1 };
    for (let j = 0; j < edges.length; j += 1) {
      const p = best[j];
      if (!p) continue;
      const pe = edges[j];
      if (pe.si >= e.si || pe.ci >= e.ci) continue;
      const step = Math.abs(e.d - pe.d);
      if (step > toleranceMs) continue;
      const cand = {
        count: p.count + 1,
        drift: p.drift + step,
        min: Math.min(p.min, e.d),
        max: Math.max(p.max, e.d),
        prev: j,
      };
      const better =
        cand.count > cur.count ||
        (cand.count === cur.count &&
          (cand.drift < cur.drift ||
            (cand.drift === cur.drift && cand.max - cand.min < cur.max - cur.min)));
      if (better) cur = cand;
    }
    best[i] = cur;
  }
  let bi = -1;
  for (let i = 0; i < edges.length; i += 1) {
    if (!best[i]) continue;
    if (bi === -1) { bi = i; continue; }
    const a = best[i], b = best[bi];
    const better =
      a.count > b.count ||
      (a.count === b.count &&
        (a.drift < b.drift || (a.drift === b.drift && a.max - a.min < b.max - b.min)));
    if (better) bi = i;
  }
  const chain = [];
  for (let i = bi; i !== -1 && i != null; i = best[i].prev) chain.push(edges[i]);
  chain.reverse();
  const pairs = chain.map((e) => ({ caller: C[e.ci], staff: S[e.si], delay: e.d }));
  const ds = pairs.map((p) => p.delay);
  const spread = Math.max(...ds) - Math.min(...ds);
  return { delays: ds, pairs, spreadMs: spread, shift: null, error: null };
}

// Query an NTP server over UDP for the local clock offset: offset = true - Mac
// (positive means the Mac clock is behind). Takes `readings` (default 8)
// readings and returns the one with the lowest round trip, because a single
// slow reply (e.g. 272 ms) makes the offset error bar (rtt / 2) useless.
// Returns {ok:false,error} if no reply; never throws.
function queryNtpOffsetMs({
  servers = ["time.apple.com", "pool.ntp.org", "time.google.com"],
  timeoutMs = 1600,
  readings = 8,
  spacingMs = 25,
  maxTotalMs = 9000,
} = {}) {
  const NTP_EPOCH = 2208988800000;
  const readTs = (buf, off) => {
    const secs = buf.readUInt32BE(off);
    const frac = buf.readUInt32BE(off + 4);
    return secs * 1000 + Math.round((frac * 1000) / 4294967296) - NTP_EPOCH;
  };
  const queryOne = (server) => new Promise((resolve) => {
    let sock;
    let done = false;
    const finish = (val) => {
      if (done) return;
      done = true;
      try { sock?.close(); } catch {}
      resolve(val);
    };
    try {
      sock = dgram.createSocket("udp4");
    } catch (e) {
      resolve({ ok: false, error: String(e.message || e) });
      return;
    }
    const timer = setTimeout(() => finish({ ok: false, error: "timeout" }), timeoutMs);
    sock.on("error", (e) => { clearTimeout(timer); finish({ ok: false, error: String(e.message || e) }); });
    sock.on("message", (msg) => {
      if (!msg || msg.length < 48) return;
      const t1 = sentAt;
      const t4 = Date.now();
      const t2 = readTs(msg, 32);
      const t3 = readTs(msg, 40);
      clearTimeout(timer);
      if (!Number.isFinite(t2) || !Number.isFinite(t3) || t2 < 1e9) {
        finish({ ok: false, error: "bad timestamp" });
        return;
      }
      const offsetMs = ((t2 - t1) + (t3 - t4)) / 2;
      const rttMs = (t4 - t1) - (t3 - t2);
      finish({ ok: true, server, offsetMs: Math.round(offsetMs * 10) / 10, rttMs: Math.round(rttMs * 10) / 10 });
    });
    const req = Buffer.alloc(48);
    req[0] = 0x1b; // LI 0, version 3, mode client
    const sentAt = Date.now();
    try {
      sock.send(req, 123, server, (err) => { if (err) { clearTimeout(timer); finish({ ok: false, error: String(err.message || err) }); } });
    } catch (e) {
      clearTimeout(timer);
      finish({ ok: false, error: String(e.message || e) });
    }
  });
  return (async () => {
    const results = [];
    const errors = [];
    const wanted = Math.max(1, Math.floor(Number(readings) || 8));
    const startedAt = Date.now();
    let preferred = 0;
    for (let i = 0; i < wanted; i += 1) {
      if (Date.now() - startedAt > maxTotalMs) {
        errors.push(`stopped after ${maxTotalMs} ms`);
        break;
      }
      let hit = null;
      for (let attempt = 0; attempt < servers.length; attempt += 1) {
        const idx = (preferred + attempt) % servers.length;
        const server = servers[idx];
        // eslint-disable-next-line no-await-in-loop
        const res = await queryOne(server);
        if (res.ok) {
          hit = { ...res, reading: i + 1 };
          preferred = idx;
          break;
        }
        errors.push(`${server}:${res.error}`);
      }
      if (hit) results.push(hit);
      if (i < wanted - 1 && spacingMs > 0) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => setTimeout(resolve, spacingMs));
      }
    }
    if (!results.length) {
      return {
        ok: false,
        error: errors.join("; ") || "no NTP reply",
        offsetMs: null,
        server: null,
        rttMs: null,
        readings: [],
        requested: wanted,
      };
    }
    let best = results[0];
    for (const r of results) {
      if (r.rttMs < best.rttMs) best = r;
    }
    const round1 = (v) => Math.round(v * 10) / 10;
    return {
      ok: true,
      server: best.server,
      offsetMs: best.offsetMs,
      rttMs: best.rttMs,
      errorMs: round1(best.rttMs / 2),
      readings: results,
      requested: wanted,
      failures: errors,
      method: "lowest round trip of multiple NTP readings",
    };
  })();
}

// Nearest-rank percentile on a sorted numeric array (p in 0..100).
function percentileNearest(sorted, p) {
  if (!sorted || !sorted.length) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function medianOf(values) {
  const a = (values || []).filter(Number.isFinite).slice().sort((x, y) => x - y);
  if (!a.length) return null;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

// Arrival gaps between consecutive received sound frames (20 ms cadence).
// Counts under 15 ms (burst / early) and over 30 ms (late, the jitter buffer
// grows at gap > 30 ms or gap < 15 ms), plus median, p95 and worst. Only
// consecutive sequence numbers on the same socket within maxGapMs are used,
// so reconnect/hold/reload discontinuities are counted as excluded instead of
// polluting the worst gap.
function arrivalGapStats(frames, { maxGapMs = 1000 } = {}) {
  const list = (frames || [])
    .filter((f) => f && Number.isFinite(f.recvAt))
    .slice()
    .sort((a, b) => a.recvAt - b.recvAt);
  const gaps = [];
  let excluded = 0;
  for (let i = 1; i < list.length; i += 1) {
    const prev = list[i - 1];
    const cur = list[i];
    const gap = cur.recvAt - prev.recvAt;
    const sameSocket = prev.socketId == null || cur.socketId == null || prev.socketId === cur.socketId;
    const consecutive =
      prev.seq == null || cur.seq == null || ((prev.seq + 1) & 0xffff) === cur.seq;
    if (!sameSocket || !consecutive || gap < 0 || gap > maxGapMs) {
      excluded += 1;
      continue;
    }
    gaps.push(gap);
  }
  const sorted = gaps.slice().sort((a, b) => a - b);
  const round1 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 10) / 10);
  return {
    n: gaps.length,
    median: round1(medianOf(sorted)),
    p95: round1(percentileNearest(sorted, 95)),
    worst: sorted.length ? round1(sorted[sorted.length - 1]) : null,
    min: sorted.length ? round1(sorted[0]) : null,
    under15: gaps.filter((g) => g < 15).length,
    over30: gaps.filter((g) => g > 30).length,
    excluded,
    maxGapMs,
  };
}

// Bound the recording clock's own start-time error from the record_start and
// record_stop request windows (Mac clock ms, moved to true time with
// ntpOffsetMs) and the recording length. The real start must lie in
// [start request sent, start reply received] and the real end in
// [stop request sent, stop reply received]; the recording length pins
// end - start, so the implied start window is the stop window shifted back
// by the length. If the windows overlap, the distance from the reported
// recording_started_at to the farthest edge bounds the start-time error.
// Never throws; returns nulls when request times are missing.
function boundRecordingStartError({
  recStartMs,
  recEndMs = null,
  durationMs = null,
  startSentAt = null,
  startRespAt = null,
  stopSentAt = null,
  stopRespAt = null,
  ntpOffsetMs = 0,
  ntpErrorMs = null,
  paddingMs = 40,
} = {}) {
  const round1 = (v) => (Number.isFinite(v) ? Math.round(v * 10) / 10 : null);
  if (!Number.isFinite(recStartMs)) return { okay: false, bounded: false, reason: "recording_started_at missing", errorMs: null };
  const toTrue = (v) => (Number.isFinite(v) ? v + (Number(ntpOffsetMs) || 0) : null);
  let len = null;
  let lenSlack = 0;
  if (Number.isFinite(recEndMs) && recEndMs > recStartMs) {
    len = recEndMs - recStartMs;
  } else if (Number.isFinite(durationMs) && durationMs > 0) {
    len = durationMs;
    lenSlack = Math.max(0, Number(paddingMs) || 0);
  }
  const sLow = toTrue(startSentAt);
  const sHigh = toTrue(startRespAt);
  const startWindow = sLow != null && sHigh != null ? [Math.min(sLow, sHigh), Math.max(sLow, sHigh)] : null;
  const tLow = toTrue(stopSentAt);
  const tHigh = toTrue(stopRespAt);
  const endWindow = tLow != null && tHigh != null ? [Math.min(tLow, tHigh), Math.max(tLow, tHigh)] : null;
  const endStartWindow = len != null && endWindow ? [endWindow[0] - len - lenSlack, endWindow[1] - len + lenSlack] : null;
  const lows = [];
  const highs = [];
  if (startWindow) { lows.push(startWindow[0]); highs.push(startWindow[1]); }
  if (endStartWindow) { lows.push(endStartWindow[0]); highs.push(endStartWindow[1]); }
  const base = {
    okay: true,
    lengthMs: len == null ? null : round1(len),
    lengthSlackMs: lenSlack,
    startRequestWindowMs: startWindow ? { lowMs: round1(startWindow[0]), highMs: round1(startWindow[1]) } : null,
    impliedStartFromStopMs: endStartWindow ? { lowMs: round1(endStartWindow[0]), highMs: round1(endStartWindow[1]) } : null,
    ntpErrorMs: round1(ntpErrorMs),
    recordingStartedAt: new Date(recStartMs).toISOString(),
    recordingStartedAtMs: recStartMs,
  };
  if (!lows.length) {
    return { ...base, bounded: false, inside: false, reason: "record_start/record_stop request times missing", errorMs: null };
  }
  const low = Math.max(...lows);
  const high = Math.min(...highs);
  if (low > high) {
    const gap = low - high;
    return {
      ...base,
      bounded: false,
      inside: false,
      inconsistent: true,
      inconsistencyMs: round1(gap),
      errorMs: round1(Math.max(low - recStartMs, recStartMs - high, gap)),
      combinedErrorMs: round1(Math.max(low - recStartMs, recStartMs - high, gap) + (Number.isFinite(ntpErrorMs) ? ntpErrorMs : 0)),
      window: { lowMs: round1(low), highMs: round1(high) },
      reason: "recording length and request windows do not overlap; error is at least this large",
    };
  }
  const inside = recStartMs >= low - 0.5 && recStartMs <= high + 0.5;
  const errorMs = Math.max(recStartMs - low, high - recStartMs, 0);
  return {
    ...base,
    bounded: inside,
    inside,
    inconsistent: false,
    errorMs: round1(errorMs),
    combinedErrorMs: round1(errorMs + (Number.isFinite(ntpErrorMs) ? ntpErrorMs : 0)),
    window: { lowMs: round1(low), highMs: round1(high) },
    reason: inside ? null : "recording_started_at lies outside the request window; error is at least this large",
    errorAtLeastMs: inside ? null : round1(errorMs),
  };
}

module.exports = {
  CHIRP_GAPS_MS,
  CHIRP_CYCLE_MS,
  callerChirpOffsets,
  pairRepliesByPattern,
  queryNtpOffsetMs,
  selectOurRecording,
  hasWavUrl: (r) => Boolean(r && r.download_urls && r.download_urls.wav),
  carrierWindow,
  firstCarrierInChunks,
  percentileNearest,
  medianOf,
  arrivalGapStats,
  boundRecordingStartError,
};
