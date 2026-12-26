// Sound measurements for the staff-trial test (and any recorded call).
// Pure analysis functions on mono Float32 samples; unit-testable with made-up
// audio (see trial-sound.unit.test.mjs). All thresholds are stated in the
// report limits so a clean result can be read honestly.
"use strict";
const audio = require("./audio.cjs");
const checks = require("./checks.cjs");

const ANALYSIS_RATE = 8000;

// ---- small math helpers -------------------------------------------------
function toFloat(samples) {
  return samples instanceof Float32Array ? samples : Float32Array.from(samples || []);
}
function msToSample(ms, rate) {
  return Math.max(0, Math.round((ms / 1000) * rate));
}
function sampleToMs(n, rate) {
  return (n / rate) * 1000;
}
function dbOfPower(power) {
  return power > 1e-12 ? 10 * Math.log10(power) : -120;
}
function round(v, digits = 1) {
  if (v == null || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
function median(values) {
  const list = values.filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!list.length) return null;
  const mid = Math.floor(list.length / 2);
  return list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2;
}
function stats(values) {
  const list = values.filter((v) => Number.isFinite(v));
  if (!list.length) return { count: 0, medianMs: null, minMs: null, maxMs: null, meanMs: null };
  const sum = list.reduce((a, b) => a + b, 0);
  return {
    count: list.length,
    medianMs: round(median(list)),
    minMs: round(Math.min(...list)),
    maxMs: round(Math.max(...list)),
    meanMs: round(sum / list.length),
  };
}

// 20 ms window, 10 ms hop frame loudness in dBFS. Frame i covers
// [i*hopMs, i*hopMs + frameMs) and dB(i) is the RMS over that window.
function frameDb(samples, sampleRate, { frameMs = 20, hopMs = 10 } = {}) {
  const x = toFloat(samples);
  const frameN = Math.max(1, Math.round((sampleRate * frameMs) / 1000));
  const hopN = Math.max(1, Math.round((sampleRate * hopMs) / 1000));
  const out = [];
  for (let start = 0; start + frameN <= x.length; start += hopN) {
    let power = 0;
    for (let i = 0; i < frameN; i++) {
      const v = x[start + i];
      power += v * v;
    }
    out.push({ startMs: sampleToMs(start, sampleRate), db: dbOfPower(power / frameN) });
  }
  return out;
}

function frameDbAt(frames, ms) {
  if (!frames.length) return -120;
  const hop = frames.length > 1 ? frames[1].startMs - frames[0].startMs : 10;
  const idx = Math.max(0, Math.min(frames.length - 1, Math.floor(ms / hop)));
  return frames[idx].db;
}

// Speech activity intervals from frame loudness. Short gaps (pauses between
// syllables) are merged; very short bursts are ignored.
function speechSegments(samples, sampleRate, {
  thresholdDb = -38,
  minSpeechMs = 80,
  mergeGapMs = 160,
  frameMs = 20,
  hopMs = 10,
} = {}) {
  const x = toFloat(samples);
  const frames = frameDb(x, sampleRate, { frameMs, hopMs });
  const hop = hopMs;
  const active = [];
  let run = null;
  for (const f of frames) {
    if (f.db >= thresholdDb) {
      if (!run) run = { start: f.startMs, end: f.startMs + frameMs };
      else run.end = f.startMs + frameMs;
    } else if (run) {
      active.push(run);
      run = null;
    }
  }
  if (run) active.push(run);
  const merged = [];
  for (const seg of active) {
    const prev = merged[merged.length - 1];
    if (prev && seg.start - prev.end <= mergeGapMs) prev.end = Math.max(prev.end, seg.end);
    else merged.push({ ...seg });
  }
  return merged
    .filter((seg) => seg.end - seg.start >= (minSpeechMs || 0))
    .map((seg) => ({ startMs: round(seg.start), endMs: round(seg.end), ms: round(seg.end - seg.start) }));
}

// ---- 1. Dropouts inside a known spoken line -----------------------------
// Envelope (10 ms RMS) for alignment.
function envelope(samples, sampleRate, stepMs = 10) {
  const x = toFloat(samples);
  const step = Math.max(1, Math.round((sampleRate * stepMs) / 1000));
  const out = [];
  for (let i = 0; i + step <= x.length; i += step) {
    let p = 0;
    for (let j = 0; j < step; j++) p += x[i + j] * x[i + j];
    out.push(Math.sqrt(p / step));
  }
  return { env: out, stepMs };
}

// Find where source audio starts inside received audio near approxStartMs.
// Envelope correlation (normalized) is robust to codec gain and phase.
function alignSourceToReceived(source, received, sampleRate, {
  approxStartMs = 0,
  searchMs = 2500,
  stepMs = 10,
} = {}) {
  const src = envelope(source, sampleRate, stepMs);
  const rec = envelope(received, sampleRate, stepMs);
  const s = src.env;
  let sMean = 0;
  for (const v of s) sMean += v;
  sMean /= Math.max(1, s.length);
  const sc = s.map((v) => v - sMean);
  let sNorm = 0;
  for (const v of sc) sNorm += v * v;
  if (sNorm < 1e-9 || !rec.env.length) {
    return { offsetMs: approxStartMs, score: 0, searched: 0 };
  }
  const lo = Math.max(0, Math.floor((approxStartMs - searchMs) / stepMs));
  const hi = Math.min(rec.env.length - 1, Math.ceil((approxStartMs + searchMs) / stepMs));
  let best = { offsetMs: approxStartMs, score: -1 };
  for (let start = lo; start <= hi; start++) {
    if (start + s.length > rec.env.length) break;
    let mean = 0;
    for (let i = 0; i < s.length; i++) mean += rec.env[start + i];
    mean /= s.length;
    let dot = 0;
    let rNorm = 0;
    for (let i = 0; i < s.length; i++) {
      const rv = rec.env[start + i] - mean;
      dot += sc[i] * rv;
      rNorm += rv * rv;
    }
    const score = rNorm > 1e-12 ? dot / Math.sqrt(sNorm * rNorm) : 0;
    if (score > best.score) best = { offsetMs: start * stepMs, score: round(score, 3) };
  }
  return { ...best, searched: hi - lo + 1, resolutionMs: stepMs };
}

// Silent holes >= minHoleMs inside the spoken parts of a known source line.
function dropoutsInLine({
  received,
  source,
  sampleRate,
  approxStartMs = 0,
  searchMs = 2500,
  minHoleMs = 40,
  silenceDb = -45,
  relDropDb = 25,
  sourceActiveDb = -38,
} = {}) {
  const rx = toFloat(received);
  const sx = toFloat(source);
  const align = alignSourceToReceived(sx, rx, sampleRate, { approxStartMs, searchMs });
  const lineStart = align.offsetMs;
  const sFrames = frameDb(sx, sampleRate);
  const rFrames = frameDb(rx, sampleRate);
  const frameMs = 20;
  const hopMs = 10;
  const srcDurMs = sampleToMs(sx.length, sampleRate);
  const flags = [];
  for (let rel = 0; rel < srcDurMs; rel += hopMs) {
    const srcDb = frameDbAt(sFrames, rel);
    if (srcDb < sourceActiveDb) continue;
    const gotDb = frameDbAt(rFrames, lineStart + rel);
    const dropped = gotDb <= silenceDb || srcDb - gotDb >= relDropDb;
    flags.push({ rel, dropped });
  }
  // Consecutive dropped frames become one hole; account for the 20 ms window
  // smearing by adding one hop at the end and clamping to the source span.
  const holes = [];
  let run = null;
  for (const f of flags) {
    if (f.dropped) {
      if (!run) run = { startRelMs: f.rel, endRelMs: f.rel + hopMs };
      else run.endRelMs = f.rel + hopMs;
    } else if (run) {
      holes.push(run);
      run = null;
    }
  }
  if (run) holes.push(run);
  const out = [];
  for (const h of holes) {
    const ms = h.endRelMs - h.startRelMs + (frameMs - hopMs);
    if (ms >= minHoleMs) {
      out.push({
        lineStartMs: round(lineStart),
        relStartMs: round(h.startRelMs),
        relEndMs: round(h.endRelMs),
        ms: round(ms),
        atMs: round(lineStart + h.startRelMs),
      });
    }
  }
  return {
    alignedStartMs: round(lineStart),
    alignmentScore: align.score,
    sourceDurationMs: round(srcDurMs),
    count: out.length,
    longestMs: out.length ? round(Math.max(...out.map((h) => h.ms))) : 0,
    totalMs: round(out.reduce((a, h) => a + h.ms, 0)),
    holes: out,
  };
}

// ---- 2. Clipping --------------------------------------------------------
function clippingStats(samples, { clipLevel = 0.98 } = {}) {
  const x = toFloat(samples);
  let clipped = 0;
  let peak = 0;
  for (let i = 0; i < x.length; i++) {
    const a = Math.abs(x[i]);
    if (a > peak) peak = a;
    if (a >= clipLevel) clipped += 1;
  }
  return {
    clipLevel,
    clippedSamples: clipped,
    totalSamples: x.length,
    percent: x.length ? round((clipped / x.length) * 100, 3) : 0,
    peakDb: round(peak > 1e-9 ? 20 * Math.log10(peak) : -120),
  };
}

// ---- 3 & 4. Speech loudness and background noise ------------------------
function loudnessStats(samples, sampleRate, { speechThresholdDb = -38, frameMs = 20, hopMs = 10 } = {}) {
  const x = toFloat(samples);
  const frames = frameDb(x, sampleRate, { frameMs, hopMs });
  let speechPower = 0;
  let speechN = 0;
  let noisePower = 0;
  let noiseN = 0;
  let digitalN = 0;
  const allDb = [];
  for (const f of frames) {
    allDb.push(f.db);
    if (f.db >= speechThresholdDb) {
      speechPower += 10 ** (f.db / 10);
      speechN += 1;
    } else if (f.db <= -90) {
      digitalN += 1;
    } else {
      noisePower += 10 ** (f.db / 10);
      noiseN += 1;
    }
  }
  let peak = 0;
  for (let i = 0; i < x.length; i++) if (Math.abs(x[i]) > peak) peak = Math.abs(x[i]);
  const sorted = allDb.slice().sort((a, b) => a - b);
  const p10 = sorted.length ? sorted[Math.floor(sorted.length * 0.1)] : -120;
  const speechDbfs = speechN ? round(dbOfPower(speechPower / speechN)) : null;
  const noiseDbfs = noiseN ? round(dbOfPower(noisePower / noiseN)) : null;
  return {
    speechDbfs,
    speechMs: round(speechN * hopMs),
    peakDb: round(peak > 1e-9 ? 20 * Math.log10(peak) : -120),
    backgroundNoiseDbfs: noiseDbfs,
    backgroundNoiseMethod: noiseN
      ? "mean power of 20 ms frames between -90 dBFS and the speech threshold"
      : "no non-digital quiet frames; p10 of all frames reported",
    backgroundP10Dbfs: round(p10),
    quietFrames: noiseN,
    digitalSilenceFrames: digitalN,
    speechThresholdDb,
  };
}

// ---- 5. Words correct (word-level edit distance) ------------------------
function wordList(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}
function wordErrors(expected, heard) {
  const a = Array.isArray(expected) ? expected : wordList(expected);
  const b = Array.isArray(heard) ? heard : wordList(heard);
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = 0; i <= n; i++) dp[i][0] = i;
  for (let j = 0; j <= m; j++) dp[0][j] = j;
  for (let i = 1; i <= n; i++) {
    for (let j = 1; j <= m; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i][j] = Math.min(dp[i - 1][j] + 1, dp[i][j - 1] + 1, dp[i - 1][j - 1] + cost);
    }
  }
  let i = n;
  let j = m;
  let sub = 0;
  let del = 0;
  let ins = 0;
  let matches = 0;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && dp[i][j] === dp[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)) {
      if (a[i - 1] === b[j - 1]) matches += 1;
      else sub += 1;
      i -= 1;
      j -= 1;
    } else if (i > 0 && dp[i][j] === dp[i - 1][j] + 1) {
      del += 1;
      i -= 1;
    } else {
      ins += 1;
      j -= 1;
    }
  }
  return {
    expectedWords: n,
    heardWords: m,
    matches,
    correctPercent: n ? round((matches / n) * 100) : null,
    wordErrorPercent: n ? round(((sub + del + ins) / n) * 100) : null,
    substitutions: sub,
    deletions: del,
    insertions: ins,
  };
}

// ---- 6 & 7. Overlap and reply gaps --------------------------------------
// callerVoice: audio recorded on the staff side (what the staff heard).
// staffVoice: audio recorded on the caller side (what the caller heard).
function overlapAndGaps({
  callerVoice,
  staffVoice,
  sampleRate,
  thresholdDb = -38,
  minSpeechMs = 80,
  mergeGapMs = 160,
  maxReplyGapMs = 12000,
} = {}) {
  const callerSegs = speechSegments(callerVoice, sampleRate, { thresholdDb, minSpeechMs, mergeGapMs });
  const staffSegs = speechSegments(staffVoice, sampleRate, { thresholdDb, minSpeechMs, mergeGapMs });
  const overlaps = [];
  let totalMs = 0;
  for (const c of callerSegs) {
    for (const s of staffSegs) {
      const start = Math.max(c.startMs, s.startMs);
      const end = Math.min(c.endMs, s.endMs);
      if (end - start <= 0) continue;
      const startedBy = c.startMs < s.startMs ? "caller" : s.startMs < c.startMs ? "staff" : "together";
      overlaps.push({ startMs: round(start), endMs: round(end), ms: round(end - start), startedBy });
    }
  }
  overlaps.sort((a, b) => a.startMs - b.startMs);
  // Merge adjacent overlap slices just for total accounting.
  const mergedOverlap = [];
  for (const o of overlaps) {
    totalMs += o.ms;
    const prev = mergedOverlap[mergedOverlap.length - 1];
    if (prev && o.startMs <= prev.endMs + 20) prev.endMs = Math.max(prev.endMs, o.endMs);
    else mergedOverlap.push({ startMs: o.startMs, endMs: o.endMs });
  }
  const startedByCounts = { caller: 0, staff: 0, together: 0 };
  for (const o of overlaps) startedByCounts[o.startedBy] += 1;
  // Reply gaps: a speaker starts after the other speaker's nearest finished
  // segment and was not already speaking.
  const staffWaitsAfterCaller = [];
  for (const s of staffSegs) {
    const blocked = staffSegs.some((o) => o !== s && o.startMs < s.startMs && o.endMs > s.startMs);
    if (blocked) continue;
    const prior = callerSegs.filter((c) => c.endMs <= s.startMs).sort((a, b) => b.endMs - a.endMs)[0];
    if (!prior) continue;
    const gap = s.startMs - prior.endMs;
    if (gap >= -20 && gap <= maxReplyGapMs) staffWaitsAfterCaller.push({ atMs: s.startMs, gapMs: round(Math.max(0, gap)) });
  }
  const callerWaitsAfterStaff = [];
  for (const c of callerSegs) {
    const blocked = callerSegs.some((o) => o !== c && o.startMs < c.startMs && o.endMs > c.startMs);
    if (blocked) continue;
    const prior = staffSegs.filter((s) => s.endMs <= c.startMs).sort((a, b) => b.endMs - a.endMs)[0];
    if (!prior) continue;
    const gap = c.startMs - prior.endMs;
    if (gap >= -20 && gap <= maxReplyGapMs) callerWaitsAfterStaff.push({ atMs: c.startMs, gapMs: round(Math.max(0, gap)) });
  }
  return {
    thresholdDb,
    callerSpeech: callerSegs,
    staffSpeech: staffSegs,
    overlap: {
      totalSeconds: round(totalMs / 1000, 2),
      segments: overlaps,
      mergedRanges: mergedOverlap.map((r) => ({ startMs: r.startMs, endMs: r.endMs, ms: round(r.endMs - r.startMs) })),
      startedByCounts,
    },
    replyGaps: {
      staffWaitedAfterCaller: { stats: stats(staffWaitsAfterCaller.map((x) => x.gapMs)), turns: staffWaitsAfterCaller },
      callerWaitedAfterStaff: { stats: stats(callerWaitsAfterStaff.map((x) => x.gapMs)), turns: callerWaitsAfterStaff },
    },
  };
}

// ---- 8. How much of the first line after Answer was lost ---------------
function firstLineLoss({
  received,
  source,
  sampleRate,
  approxStartMs = 0,
  searchMs = 2500,
  speechThresholdDb = -38,
} = {}) {
  const rx = toFloat(received);
  const sx = toFloat(source);
  const align = alignSourceToReceived(sx, rx, sampleRate, { approxStartMs, searchMs });
  const sFrames = frameDb(sx, sampleRate);
  const rFrames = frameDb(rx, sampleRate);
  const hopMs = 10;
  let sourceOnsetMs = 0;
  const srcDurMs = sampleToMs(sx.length, sampleRate);
  for (let rel = 0; rel <= srcDurMs; rel += hopMs) {
    if (frameDbAt(sFrames, rel) >= speechThresholdDb) {
      sourceOnsetMs = rel;
      break;
    }
  }
  const alignedSourceStartMs = align.offsetMs + sourceOnsetMs;
  let firstHeardMs = null;
  let consecutive = 0;
  for (let t = Math.max(0, alignedSourceStartMs - 100); t <= align.offsetMs + srcDurMs; t += hopMs) {
    const db = frameDbAt(rFrames, t);
    if (db >= speechThresholdDb) {
      consecutive += 1;
      if (consecutive >= 2) {
        firstHeardMs = t - hopMs;
        break;
      }
    } else {
      consecutive = 0;
    }
  }
  const lineSpeechMs = Math.max(0, srcDurMs - sourceOnsetMs);
  const lostMs = firstHeardMs == null ? lineSpeechMs : Math.max(0, firstHeardMs - alignedSourceStartMs);
  return {
    lostMs: round(Math.min(lostMs, lineSpeechMs)),
    lostPercent: lineSpeechMs ? round((Math.min(lostMs, lineSpeechMs) / lineSpeechMs) * 100) : null,
    alignedSourceStartMs: round(alignedSourceStartMs),
    firstHeardMs: firstHeardMs == null ? null : round(firstHeardMs),
    lineSpeechMs: round(lineSpeechMs),
    sourceDurationMs: round(srcDurMs),
    alignmentScore: align.score,
  };
}

// ---- Hold window classification -----------------------------------------
function classifyHold(samples, sampleRate, { speechThresholdDb = -38, staffTexts = [], transcribe = null } = {}) {
  const x = toFloat(samples);
  const segs = speechSegments(x, sampleRate, { thresholdDb: speechThresholdDb, minSpeechMs: 100, mergeGapMs: 250 });
  const loud = loudnessStats(x, sampleRate, { speechThresholdDb });
  const totalMs = sampleToMs(x.length, sampleRate);
  const activeMs = segs.reduce((a, s) => a + (s.endMs - s.startMs), 0);
  const longestSegMs = segs.length ? Math.max(...segs.map((s) => s.endMs - s.startMs)) : 0;
  let kind = "silence";
  let whisperText = null;
  if (activeMs >= 250) {
    // continuous audio with no speech-like pauses is called music/continuous;
    // speech-like pauses or words matching known staff lines are flagged.
    const pauseCount = Math.max(0, segs.length - 1);
    const activeShare = totalMs ? activeMs / totalMs : 0;
    kind = pauseCount === 0 && activeShare > 0.6 ? "music_or_continuous_audio" : "audio_with_pauses";
    if (typeof transcribe === "function") {
      const tx = transcribe(x, sampleRate);
      whisperText = tx?.text || null;
      const heard = wordList(whisperText);
      const staffWords = new Set(staffTexts.flatMap((t) => wordList(t)).filter((w) => w.length > 3));
      const hits = heard.filter((w) => staffWords.has(w));
      if (hits.length >= 2) kind = "staff_speech";
    }
  }
  return {
    kind,
    durationMs: round(totalMs),
    activeMs: round(activeMs),
    activeShare: round(totalMs ? activeMs / totalMs : 0, 2),
    longestContinuousMs: round(longestSegMs),
    segments: segs.length,
    speechDbfs: loud.speechDbfs,
    peakDb: loud.peakDb,
    whisperText,
    note:
      kind === "staff_speech"
        ? "FAULT: staff speech suspected during hold"
        : "classification by energy/continuity/whisper word overlap; silence below -38 dBFS",
  };
}

// ---- Dual-channel recording alignment / channel picking -----------------
// The Telnyx caller-leg dual recording has the recorded leg (caller) on
// channel A and the other leg (staff) on channel B. We confirm which channel
// is the caller by correlating envelopes with the browser playback (what the
// staff heard = caller voice), and return both shifted to the staff timeline.
function splitDualRecording(channels, recordingRate, staffSide, staffSideRate, { approxLagMs = null, windowMs = 3000 } = {}) {
  if (!channels || channels.length < 2) throw new Error("dual recording needs 2 channels");
  const rate = ANALYSIS_RATE;
  const a = audio.resample(channels[0], recordingRate, rate);
  const b = audio.resample(channels[1], recordingRate, rate);
  const staffSideAt = audio.resample(toFloat(staffSide), staffSideRate, rate);
  const stepMs = 20;
  const ref = envelope(staffSideAt, rate, stepMs).env;
  const envA = envelope(a, rate, stepMs).env;
  const envB = envelope(b, rate, stepMs).env;
  function corrScore(env, lagSteps) {
    const n = Math.min(ref.length, env.length - Math.max(0, lagSteps));
    let rMean = 0;
    let eMean = 0;
    let count = 0;
    for (let i = 0; i < n; i++) {
      const j = i + lagSteps;
      if (j < 0 || j >= env.length) continue;
      rMean += ref[i];
      eMean += env[j];
      count += 1;
    }
    if (count < 20) return { score: 0, count };
    rMean /= count;
    eMean /= count;
    let dot = 0;
    let rn = 0;
    let en = 0;
    for (let i = 0; i < n; i++) {
      const j = i + lagSteps;
      if (j < 0 || j >= env.length) continue;
      const rv = ref[i] - rMean;
      const ev = env[j] - eMean;
      dot += rv * ev;
      rn += rv * rv;
      en += ev * ev;
    }
    return { score: rn > 1e-12 && en > 1e-12 ? dot / Math.sqrt(rn * en) : 0, count };
  }
  function bestLag(env) {
    let best = { lagSteps: 0, score: -1 };
    const maxLag = Math.min(Math.max(env.length, ref.length), 900); // ±18 s at 20 ms
    let lo = -maxLag;
    let hi = maxLag;
    if (Number.isFinite(approxLagMs)) {
      // Recording starts at or just after the call's t0, so its clock offset
      // is close to -(recStart.sentAt - t0). Search only around that.
      const center = Math.round(approxLagMs / stepMs);
      const half = Math.round(windowMs / stepMs);
      lo = Math.max(-maxLag, center - half);
      hi = Math.min(maxLag, center + half);
    }
    for (let lag = lo; lag <= hi; lag++) {
      const { score } = corrScore(env, lag);
      if (score > best.score) best = { lagSteps: lag, score: round(score, 3) };
    }
    return best;
  }
  const aLag = bestLag(envA);
  const bLag = bestLag(envB);
  // The caller leg channel should match the browser playback (caller voice).
  const callerIsA = aLag.score >= bLag.score;
  const callerVoice = callerIsA ? a : b;
  const staffVoice = callerIsA ? b : a;
  // Both channels come from the same recording file, so the recording clock
  // offset measured on the caller-voice channel applies to both.
  const callerLagMs = (callerIsA ? aLag.lagSteps : bLag.lagSteps) * stepMs;
  const staffLagMs = callerLagMs;
  const callerScore = callerIsA ? aLag.score : bLag.score;
  const otherScore = callerIsA ? bLag.score : aLag.score;
  // Shift both to the staff-side timeline: recording time t maps to staff
  // timeline t - lag (lag > 0 means the recording content is delayed vs the
  // browser playback; out[i - offset] = samples[i]).
  const shift = (samples, lagMs) => {
    const offset = Math.round((lagMs / 1000) * rate);
    const refLen = ref.length * Math.round((rate * stepMs) / 1000);
    const len = Math.max(samples.length + Math.abs(offset), refLen) + 1;
    const out = new Float32Array(len);
    for (let i = 0; i < samples.length; i++) {
      const dst = i - offset;
      if (dst >= 0 && dst < out.length) out[dst] = samples[i];
    }
    return out;
  };
  return {
    sampleRate: rate,
    callerVoice: shift(callerVoice, callerLagMs),
    staffVoice: shift(staffVoice, staffLagMs),
    alignment: {
      selectedCallerChannel: callerIsA ? "A(channel0)" : "B(channel1)",
      callerScore,
      otherScore,
      callerLagMs,
      staffLagMs,
      approxLagMs: Number.isFinite(approxLagMs) ? approxLagMs : null,
      resolutionMs: stepMs,
    },
  };
}

// ---- Staff line transcription -------------------------------------------
function sliceMs(samples, rate, startMs, endMs) {
  const x = toFloat(samples);
  const a = Math.max(0, Math.round((startMs / 1000) * rate));
  const b = Math.min(x.length, Math.round((endMs / 1000) * rate));
  if (b <= a) return new Float32Array(0);
  return x.slice(a, b);
}

// Full report for one call. Inputs are aligned on the same timeline:
//   callerSide: audio the CALLER heard (contains staff voice)
//   staffSide: audio the STAFF heard (contains caller voice, from browser tap)
//   staffLines: [{id, text, source (8k mono or any), sourceRate, approxStartMs, muted}]
function analyzeCall({
  callerSide,
  callerRate = ANALYSIS_RATE,
  staffSide,
  staffRate = ANALYSIS_RATE,
  staffLines = [],
  callerTranscript = null,
  callerTranscriptNote = "",
  doWhisper = true,
} = {}) {
  const rate = ANALYSIS_RATE;
  const cs = audio.resample(toFloat(callerSide), callerRate, rate);
  const ss = audio.resample(toFloat(staffSide), staffRate, rate);
  const lines = staffLines.map((ln) => {
    const src = audio.resample(toFloat(ln.source), ln.sourceRate || rate, rate);
    return { ...ln, sourceAt: src };
  });
  const sides = {
    callerSide: {
      description: "what the caller heard (Telnyx caller-leg recording channel with staff voice)",
      ...clippingStats(cs),
      loudness: loudnessStats(cs, rate),
    },
    staffSide: {
      description: "what the staff heard (browser playback tap, caller voice)",
      ...clippingStats(ss),
      loudness: loudnessStats(ss, rate),
    },
  };
  const cLoud = sides.callerSide.loudness.speechDbfs;
  const sLoud = sides.staffSide.loudness.speechDbfs;
  const loudnessDifferenceDb = cLoud != null && sLoud != null ? round(Math.abs(cLoud - sLoud)) : null;

  const dropoutRows = [];
  const wordRows = [];
  const lineWindows = [];
  let firstLineLossResult = null;
  for (const ln of lines) {
    const srcMs = sampleToMs(ln.sourceAt.length, rate);
    const approx = ln.approxStartMs ?? 0;
    if (ln.muted) {
      // Check the muted line did not reach the caller: look at the same
      // timeline window between approx and approx + line length.
      lineWindows.push({ id: ln.id, muted: true, approxStartMs: approx, sourceMs: round(srcMs) });
      continue;
    }
    const lineAlign = alignSourceToReceived(ln.sourceAt, cs, rate, { approxStartMs: approx });
    const lineStart = lineAlign.offsetMs;
    const drop = dropoutsInLine({
      received: cs,
      source: ln.sourceAt,
      sampleRate: rate,
      approxStartMs: approx,
    });
    dropoutRows.push({ id: ln.id, ...drop });
    lineWindows.push({
      id: ln.id,
      startMs: round(lineStart),
      endMs: round(lineStart + srcMs),
      alignmentScore: lineAlign.score,
      sourceMs: round(srcMs),
    });
    if (doWhisper) {
      const clip = sliceMs(cs, rate, lineStart - 120, lineStart + srcMs + 250);
      const tx = checks.transcribeSamples(clip, rate);
      const score = wordErrors(ln.text, tx.ok ? tx.text : "");
      wordRows.push({
        id: ln.id,
        expected: ln.text,
        heard: tx.ok ? tx.text : "",
        whisperOk: tx.ok,
        whisperError: tx.ok ? null : tx.error || "failed",
        ...score,
      });
    }
    if (!firstLineLossResult && ln.first) {
      const loss = firstLineLoss({
        received: cs,
        source: ln.sourceAt,
        sampleRate: rate,
        approxStartMs: approx,
      });
      firstLineLossResult = { id: ln.id, ...loss };
    }
  }
  const dropouts = {
    lines: dropoutRows,
    count: dropoutRows.reduce((a, d) => a + d.count, 0),
    longestMs: dropoutRows.reduce((a, d) => Math.max(a, d.longestMs), 0),
    totalMs: round(dropoutRows.reduce((a, d) => a + d.totalMs, 0)),
    minHoleMs: 40,
  };
  let staffWordsOverall = null;
  if (wordRows.length) {
    const expected = wordRows.reduce((a, w) => a + w.expectedWords, 0);
    const matches = wordRows.reduce((a, w) => a + w.matches, 0);
    const heard = wordRows.reduce((a, w) => a + w.heardWords, 0);
    const errors = wordRows.reduce((a, w) => a + w.substitutions + w.deletions + w.insertions, 0);
    staffWordsOverall = {
      lines: wordRows.length,
      expectedWords: expected,
      matches,
      correctPercent: expected ? round((matches / expected) * 100) : null,
      wordErrorPercent: expected ? round((errors / expected) * 100) : null,
    };
  }
  let callerWords = null;
  if (doWhisper && callerTranscript) {
    const tx = checks.transcribeSamples(ss, rate);
    const score = wordErrors(callerTranscript, tx.ok ? tx.text : "");
    callerWords = {
      ...score,
      expectedText: callerTranscript,
      heardText: tx.ok ? tx.text : "",
      whisperOk: tx.ok,
      weakness:
        "WEAKER: the caller side has no known source audio; its reference is the AI conversation transcript, which is produced separately and has coarse timestamps and its own recognition errors.",
      transcriptNote: callerTranscriptNote || "",
    };
  }
  const overlap = overlapAndGaps({ callerVoice: ss, staffVoice: cs, sampleRate: rate });
  return {
    limits: [
      "Mono analysis at 8 kHz; stereo channels downmixed before analysis.",
      "Speech is 20 ms frames at 10 ms hop above a fixed -38 dBFS threshold (not a VAD model); quiet speech or loud noise can be misclassified.",
      "Dropouts need >= 40 ms silent (<= -45 dBFS or >= 25 dB below source) inside source-active frames of a known staff line; alignment resolution is 10 ms by envelope correlation.",
      "Clipping means sample magnitude >= 0.98 of full scale (16-bit WAV scale); G.711/PCMU peaks naturally at 0.98, so a PCMU-decoded side cannot show clipping above that floor.",
      "Loudness is mean power of frames above the speech threshold; background noise is mean power of 20 ms frames between -90 dBFS and the speech threshold (digital silence excluded, otherwise p10 is shown).",
      "Staff word accuracy compares whisper (base model) on the caller-side audio near each known source line with the exact line text; caller word accuracy compares whisper of the staff-side audio with the AI caller transcript and is weaker.",
      "Overlap/reply gaps use energy only; they cannot tell speech from other loud audio and are aligned via the recording's caller channel vs the browser playback (resolution 20 ms, plus any codec timing differences).",
      "First-line loss is the gap between the known source speech onset (after alignment) and the first two consecutive audible frames on the caller side; it cannot separate app loss from caller/Telnyx/recording start loss.",
      "Whisper accuracy varies with voice, codec and background noise; a clean score is evidence, not a guarantee.",
    ],
    sides,
    loudnessDifferenceDb,
    dropouts,
    words: { staffLines: wordRows, staffOverall: staffWordsOverall, caller: callerWords },
    overlap: overlap.overlap,
    replyGaps: overlap.replyGaps,
    speechSegments: { callerVoice: overlap.callerSpeech, staffVoice: overlap.staffSpeech },
    lineWindows,
    firstLineLoss: firstLineLossResult,
  };
}

function formatReport(report) {
  const r = report;
  const lines = [];
  const f = (v, unit = "") => (v == null ? "n/a" : `${v}${unit}`);
  lines.push("SOUND REPORT");
  lines.push(`- Dropouts (>=40 ms inside staff lines): count=${r.dropouts.count}, longest=${f(r.dropouts.longestMs, " ms")}, total=${f(r.dropouts.totalMs, " ms")}`);
  for (const d of r.dropouts.lines) {
    if (d.count) lines.push(`    line ${d.id}: ${d.count} hole(s), longest ${d.longestMs} ms at ${d.holes.map((h) => h.relStartMs + " ms").join(", ")}`);
  }
  lines.push(`- Clipping: caller side ${f(r.sides.callerSide.percent, "%")} (peak ${f(r.sides.callerSide.peakDb, " dBFS")}), staff side ${f(r.sides.staffSide.percent, "%")} (peak ${f(r.sides.staffSide.peakDb, " dBFS")})`);
  lines.push(`- Speech loudness: caller side ${f(r.sides.callerSide.loudness.speechDbfs, " dBFS")}, staff side ${f(r.sides.staffSide.loudness.speechDbfs, " dBFS")}, difference ${f(r.loudnessDifferenceDb, " dB")}`);
  lines.push(`- Background noise: caller side ${f(r.sides.callerSide.loudness.backgroundNoiseDbfs, " dBFS")}, staff side ${f(r.sides.staffSide.loudness.backgroundNoiseDbfs, " dBFS")}`);
  if (r.words.staffLines.length) {
    lines.push(`- Staff line words correct (whisper vs known text): ${r.words.staffLines.map((w) => `${w.id}=${f(w.correctPercent, "%")} [${w.heard || "?"}]`).join("; ")}`);
    if (r.words.staffOverall) lines.push(`  overall ${r.words.staffOverall.correctPercent}% of ${r.words.staffOverall.expectedWords} words (WER ${r.words.staffOverall.wordErrorPercent}%)`);
  }
  if (r.words.caller) {
    lines.push(`- Caller words correct (WEAKER, whisper vs AI transcript): ${f(r.words.caller.correctPercent, "%")} (WER ${f(r.words.caller.wordErrorPercent, "%")}, expected ${r.words.caller.expectedWords}, heard ${r.words.caller.heardWords})`);
  } else {
    lines.push("- Caller words correct: n/a (no transcript)");
  }
  lines.push(`- Overlap: ${f(r.overlap.totalSeconds, " s")} both spoke at once; started by caller=${r.overlap.startedByCounts.caller}, staff=${r.overlap.startedByCounts.staff}, together=${r.overlap.startedByCounts.together}`);
  lines.push(`- Reply gap: staff waited after caller median ${f(r.replyGaps.staffWaitedAfterCaller.stats.medianMs, " ms")} (n=${r.replyGaps.staffWaitedAfterCaller.stats.count}, range ${f(r.replyGaps.staffWaitedAfterCaller.stats.minMs)}-${f(r.replyGaps.staffWaitedAfterCaller.stats.maxMs)}); caller waited after staff median ${f(r.replyGaps.callerWaitedAfterStaff.stats.medianMs, " ms")} (n=${r.replyGaps.callerWaitedAfterStaff.stats.count})`);
  lines.push(`- First line after Answer lost: ${f(r.firstLineLoss?.lostMs, " ms")} (${f(r.firstLineLoss?.lostPercent, "%")} of the line)`);
  lines.push("METHOD LIMITS:");
  for (const l of r.limits) lines.push("  * " + l);
  return lines.join("\n");
}

module.exports = {
  ANALYSIS_RATE,
  frameDb,
  speechSegments,
  alignSourceToReceived,
  dropoutsInLine,
  clippingStats,
  loudnessStats,
  wordList,
  wordErrors,
  overlapAndGaps,
  firstLineLoss,
  classifyHold,
  splitDualRecording,
  sliceMs,
  analyzeCall,
  formatReport,
  stats,
};
