// Checks shared by local and live tests: transcription, word matching,
// loudness/silence, transcript windows, delay numbers and a clean-end check.
"use strict";
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync, execFile } = require("node:child_process");
const audio = require("./audio.cjs");

const SILENCE_MAX_DB = -38; // anything quieter than this counts as silence
const AUDIBLE_MIN_DB = -34; // speech or tone must be louder than this to count

function findWhisper() {
  if (process.env.SOFTPHONE_WHISPER !== undefined) {
    const custom = process.env.SOFTPHONE_WHISPER;
    return custom && fs.existsSync(custom) ? custom : null;
  }
  for (const candidate of ["/opt/homebrew/bin/whisper", "/usr/local/bin/whisper"]) {
    if (fs.existsSync(candidate)) return candidate;
  }
  try {
    const out = execFileSync("which", ["whisper"], { encoding: "utf8" }).trim();
    if (out && fs.existsSync(out)) return out;
  } catch {}
  return null;
}

function whisperModel() {
  return process.env.SOFTPHONE_WHISPER_MODEL || "base";
}

function haveCommand(name) {
  try {
    execFileSync("which", [name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function missingTools() {
  const missing = [];
  if (!findWhisper()) missing.push("whisper (pip install openai-whisper, or set SOFTPHONE_WHISPER)");
  if (!haveCommand("ffmpeg")) missing.push("ffmpeg (brew install ffmpeg)");
  if (!haveCommand("say")) missing.push("say (macOS text-to-speech)");
  try {
    require("./config.cjs").findPlaywright();
  } catch {
    missing.push("Playwright (npm i playwright-core, or set SOFTPHONE_PLAYWRIGHT)");
  }
  return missing;
}

function transcribeWav(file, { model = whisperModel(), timeoutMs = 180000 } = {}) {
  const whisper = findWhisper();
  if (!whisper) return { ok: false, text: "", segments: [], error: "whisper_not_found" };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sp-whisper-"));
  const base = path.basename(file).replace(/\.wav$/i, "");
  try {
    execFileSync(
      whisper,
      [file, "--model", model, "--language", "en", "--output_format", "json", "--output_dir", dir, "--verbose", "False"],
      { stdio: "pipe", timeout: timeoutMs },
    );
    const jsonFile = path.join(dir, base + ".json");
    if (!fs.existsSync(jsonFile)) return { ok: false, text: "", segments: [], error: "whisper_no_json" };
    const parsed = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
    const segments = (parsed.segments || []).map((s) => ({
      start: Number(s.start) || 0,
      end: Number(s.end) || Number(s.start) || 0,
      text: String(s.text || "").trim(),
    }));
    const text = String(parsed.text || segments.map((s) => s.text).join(" ")).trim();
    return { ok: true, text, segments, model };
  } catch (error) {
    return { ok: false, text: "", segments: [], model, error: "whisper_failed: " + String(error.message || error).slice(0, 200) };
  } finally {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {}
  }
}

function transcribeSamples(samples, sampleRate, { model = whisperModel(), keepFile, timeoutMs } = {}) {
  const at16 = audio.resample(samples, sampleRate, 16000);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sp-tx-"));
  const file = keepFile || path.join(dir, "clip.wav");
  try {
    audio.writeWav(file, at16, 16000);
    const result = transcribeWav(file, { model, timeoutMs });
    return { ...result, file: keepFile || null, durationMs: Math.round((at16.length / 16000) * 1000) };
  } finally {
    if (!keepFile) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  }
}

// ---- Word matching ------------------------------------------------------
function words(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
}

function markerWords(marker) {
  return words(marker);
}

// Known transcript near-sounds for one staff marker phrase only. The speech
// engine has heard "canyon maple rocket" as "can you make a rocket"; a match
// needs the whole contiguous sequence, so one word or silence never counts.
const NEAR_SOUND_PHRASES = Object.freeze({
  "canyon maple rocket": Object.freeze(["can you make a rocket", "can you make the rocket"]),
});

function hasWordSequence(heardWords, phraseWords) {
  if (!phraseWords.length || heardWords.length < phraseWords.length) return false;
  for (let i = 0; i <= heardWords.length - phraseWords.length; i += 1) {
    let all = true;
    for (let j = 0; j < phraseWords.length; j += 1) {
      if (heardWords[i + j] !== phraseWords[j]) {
        all = false;
        break;
      }
    }
    if (all) return true;
  }
  return false;
}

// How many words of an unguessable phrase appear in the text.
function markerHits(text, marker, { minWords = 2 } = {}) {
  const heardWords = words(text);
  const heard = new Set(heardWords);
  const wanted = markerWords(marker);
  const nearSounds = NEAR_SOUND_PHRASES[wanted.join(" ")] || [];
  const nearHit = nearSounds.some((phrase) => hasWordSequence(heardWords, markerWords(phrase)));
  const hits = nearHit ? wanted.slice() : wanted.filter((w) => heard.has(w));
  const needed = Math.min(Math.max(1, Number(minWords) || 2), wanted.length || 2);
  return { hits, total: wanted.length, ok: nearHit || hits.length >= needed };
}

function containsMarker(text, marker) {
  return markerHits(text, marker).ok;
}

// Any clear human speech, for callers such as a live AI assistant that do not
// say the fixed fixture phrase. Short noise like "You" or a single word does
// not count.
function clearSpeech(text, { minWords = 3 } = {}) {
  const heard = words(text).filter((w) => /^[a-z]{2,}$/.test(w));
  const needed = Math.max(2, Number(minWords) || 3);
  return { ok: heard.length >= needed, count: heard.length, words: heard.slice(0, 40) };
}

// Cross-talk check for one call from two transcripts: what the staff speaker
// played (caller speech) and what the caller heard (staff speech). Own staff
// marker must be heard by its caller, own caller phrase by its staff, and no
// other staff marker or other caller phrase may appear in either direction.
function crossTalkProblems({
  staffHeardText = "",
  callerHeardText = "",
  staffKey,
  callerKey,
  staff = null,
  callers = null,
} = {}) {
  const staffMap = staff || require("./config.cjs").STAFF;
  const callerMap = callers || require("./config.cjs").CALLERS;
  const problems = [];
  const ownMarker = staffMap[staffKey]?.marker || "";
  const ownPhrase = callerMap[callerKey]?.phrase || "";
  if (!ownMarker) problems.push(`unknown staff ${staffKey}`);
  if (!ownPhrase) problems.push(`unknown caller ${callerKey}`);
  if (ownPhrase && !markerHits(staffHeardText, ownPhrase).ok) {
    problems.push(`staff did not hear own caller phrase ${callerKey}`);
  }
  if (ownMarker && !markerHits(callerHeardText, ownMarker).ok) {
    problems.push(`caller did not hear own staff marker ${staffKey}`);
  }
  for (const [key, info] of Object.entries(callerMap)) {
    if (key === callerKey) continue;
    if (markerHits(staffHeardText, info.phrase).ok) problems.push(`staff heard another caller phrase ${key}`);
  }
  for (const [key, info] of Object.entries(staffMap)) {
    if (key === staffKey) continue;
    if (markerHits(callerHeardText, info.marker).ok) problems.push(`caller heard another staff marker ${key}`);
    if (markerHits(staffHeardText, info.marker).ok) problems.push(`staff playback had another staff marker ${key}`);
  }
  return problems;
}

// ---- Loudness -----------------------------------------------------------
// samples: Float32Array mono; window [fromMs,toMs) relative to samples start.
function loudnessOfSamples(samples, sampleRate, { fromMs = 0, toMs = null } = {}) {
  const a = Math.max(0, Math.floor((fromMs / 1000) * sampleRate));
  const b = Math.min(samples.length, toMs == null ? samples.length : Math.ceil((toMs / 1000) * sampleRate));
  if (b <= a) return { maxDb: -120, meanDb: -120, windows: 0 };
  const size = Math.max(1, Math.round(sampleRate * 0.1));
  let maxDb = -120;
  let sum = 0;
  let n = 0;
  for (let i = a; i + size <= b; i += size) {
    let power = 0;
    for (let j = 0; j < size; j++) {
      const v = samples[i + j];
      power += v * v;
    }
    const rms = Math.sqrt(power / size);
    const db = rms > 1e-9 ? 20 * Math.log10(rms) : -120;
    if (db > maxDb) maxDb = db;
    sum += db;
    n += 1;
  }
  if (n === 0) {
    let power = 0;
    const len = b - a;
    for (let i = a; i < b; i++) power += samples[i] * samples[i];
    const rms = Math.sqrt(power / len);
    maxDb = rms > 1e-9 ? 20 * Math.log10(rms) : -120;
    return { maxDb: round1(maxDb), meanDb: round1(maxDb), windows: 1 };
  }
  return { maxDb: round1(maxDb), meanDb: round1(sum / n), windows: n };
}

function round1(v) {
  return Math.round(v * 10) / 10;
}

// Playback chunks from the browser tap: [{t: wallClockMsOfFirstSample, rate, samples}].
// Build a window [fromMs,toMs) from wall clock, with silence in gaps.
function buildWindow(chunks, fromMs, toMs, outRate = 16000) {
  const durationMs = Math.max(1, toMs - fromMs);
  const length = Math.max(1, Math.ceil((durationMs / 1000) * outRate));
  const out = new Float32Array(length);
  for (const chunk of chunks) {
    if (!chunk || !Number.isFinite(chunk.t)) continue;
    const chunkMs = (chunk.samples.length / chunk.rate) * 1000;
    if (chunk.t + chunkMs < fromMs || chunk.t > toMs) continue;
    const src = chunk.rate === outRate ? chunk.samples : audio.resample(chunk.samples, chunk.rate, outRate);
    const startMs = chunk.t - fromMs;
    const offset = Math.round((startMs / 1000) * outRate);
    for (let i = 0; i < src.length; i++) {
      const idx = offset + i;
      if (idx >= 0 && idx < out.length) out[idx] = src[i];
    }
  }
  return out;
}

function playbackLoudness(chunks, { fromMs, toMs }) {
  const mix = buildWindow(chunks, fromMs, toMs, 8000);
  return loudnessOfSamples(mix, 8000);
}

// Check a window of what the staff speaker played: loudness plus transcript.
function analyzePlaybackWindow(chunks, fromMs, toMs, { keepFile } = {}) {
  const mix16 = buildWindow(chunks, fromMs, toMs, 16000);
  const loud = loudnessOfSamples(mix16, 16000);
  const tx = transcribeSamples(mix16, 16000, { keepFile });
  return { fromMs, toMs, loudness: loud, text: tx.text, transcriptOk: tx.ok, error: tx.error || null, segments: tx.segments };
}

// Caller-received media frames from the local fake Telnyx: [{t, pcmu: Buffer}].
// Bins are 100 ms by arrival wall clock; missing bins are silence.
function framesLoudness(frames, { fromMs, toMs }) {
  const binMs = 100;
  const bins = new Map();
  for (const f of frames) {
    if (f.t < fromMs || f.t >= toMs) continue;
    const key = Math.floor((f.t - fromMs) / binMs);
    const float = audio.pcmuToFloat(f.pcmu);
    let power = 0;
    for (let i = 0; i < float.length; i++) power += float[i] * float[i];
    const db = Math.sqrt(power / float.length) > 1e-9 ? 20 * Math.log10(Math.sqrt(power / float.length)) : -120;
    const cur = bins.get(key);
    if (cur === undefined || db > cur) bins.set(key, db);
  }
  const totalBins = Math.max(1, Math.ceil((toMs - fromMs) / binMs));
  let maxDb = -120;
  let sum = 0;
  for (let i = 0; i < totalBins; i++) {
    const db = bins.get(i) ?? -120;
    if (db > maxDb) maxDb = db;
    sum += db;
  }
  return { maxDb: round1(maxDb), meanDb: round1(sum / totalBins), bins: totalBins, loudBins: bins.size };
}

function isSilent(loudness) {
  return loudness.maxDb < SILENCE_MAX_DB;
}

function isAudible(loudness) {
  return loudness.maxDb > AUDIBLE_MIN_DB;
}

// Build a WAV from caller-received frames across [fromMs,toMs) with silence
// for gaps, so whisper timestamps map to wall clock.
function framesWindowSamples(frames, fromMs, toMs, rate = 8000) {
  const length = Math.max(1, Math.ceil(((toMs - fromMs) / 1000) * rate));
  const out = new Float32Array(length);
  let lastSlot = -1;
  for (const f of frames) {
    if (f.t < fromMs || f.t >= toMs) continue;
    const slot = Math.max(lastSlot + 1, Math.round(((f.t - fromMs) / 1000) * rate / 160));
    lastSlot = slot;
    const float = audio.pcmuToFloat(f.pcmu);
    const offset = slot * 160;
    for (let i = 0; i < float.length && offset + i < out.length; i++) out[offset + i] = float[i];
  }
  return out;
}

function transcribeFramesWindow(frames, fromMs, toMs, opts = {}) {
  const samples = framesWindowSamples(frames, fromMs, toMs, 8000);
  return transcribeSamples(samples, 8000, opts);
}

// ---- Transcript messages (live Telnyx conversation or local fake) -------
function overlapWindow(m, startMs, endMs, { startMargin = 700, endMargin = 300 } = {}) {
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs <= startMs) return false;
  const mStart = m.ts;
  const mEnd = Math.max(m.endTs ?? m.ts, m.ts + 250);
  return mStart < endMs - endMargin && mEnd > startMs + startMargin;
}

function messagesInWindow(messages, { fromMs, toMs, role = null, startMargin, endMargin } = {}) {
  return (messages || []).filter(
    (m) =>
      (!role || m.role === role) &&
      (fromMs === undefined || toMs === undefined || overlapWindow(m, fromMs, toMs, { startMargin, endMargin })),
  );
}

// A sentence the click cut in half: it began before the click, it lacks the
// end of the phrase, and it closed within the 2.5 s the AI needs to notice
// silence. Whole phrases, or anything that starts after the click, still count.
function cutOffByClick(m, clickAtMs, marker) {
  if (!Number.isFinite(clickAtMs)) return false;
  const last = String(marker || "").trim().split(/\s+/).pop().toLowerCase();
  const complete = String(m.text || "").toLowerCase().includes(last);
  return m.ts < clickAtMs && (m.endTs ?? m.ts) <= clickAtMs + 2500 && !complete;
}

function normalizeMessages(raw) {
  return (raw || [])
    .map((m) => {
      const sent = typeof m.ts === "number" ? m.ts : Date.parse(m.sent_at || m.created_at || 0);
      const ended = typeof m.endTs === "number" ? m.endTs : Date.parse(m.ended_at || m.sent_at || m.created_at || 0);
      return {
        role: m.role,
        text: String(m.text || ""),
        sent_at: m.sent_at || (Number.isFinite(sent) ? new Date(sent).toISOString() : null),
        ended_at: m.ended_at || null,
        ts: sent,
        endTs: Number.isFinite(ended) ? Math.max(ended, sent) : sent,
      };
    })
    .filter((m) => Number.isFinite(m.ts))
    .sort((a, b) => a.ts - b.ts);
}

function transcriptTextInWindow(messages, { fromMs, toMs, role = null, startMargin, endMargin } = {}) {
  return messagesInWindow(messages, { fromMs, toMs, role, startMargin, endMargin })
    .map((m) => m.text)
    .join(" ")
    .trim();
}

// ---- Delay stats --------------------------------------------------------
function stats(values) {
  const clean = (values || []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b);
  if (!clean.length) return { n: 0, median: null, p95: null, max: null, min: null };
  const at = (p) => clean[Math.min(clean.length - 1, Math.max(0, Math.round((clean.length - 1) * p)))];
  return {
    n: clean.length,
    median: round1(at(0.5)),
    p95: round1(at(0.95)),
    max: round1(clean[clean.length - 1]),
    min: round1(clean[0]),
  };
}

// Browser WebSocket log from the page tap: [{recvAt, clock, seq, flags, len}].
function wsArrivalStats(wsLog) {
  const clean = (wsLog || []).filter((e) => Number.isFinite(e.recvAt) && Number.isFinite(e.clock));
  if (clean.length < 2) return { n: clean.length, clockDelta: stats([]), jitter: stats([]), gaps: stats([]) };
  const clockDelta = clean.map((e) => e.recvAt - e.clock);
  const jitter = [];
  const gaps = [];
  for (let i = 1; i < clean.length; i++) {
    const wallGap = clean[i].recvAt - clean[i - 1].recvAt;
    gaps.push(wallGap);
    jitter.push(Math.abs(wallGap - 20));
  }
  return {
    n: clean.length,
    // Only comparable when the relay and browser share a clock (local mode).
    clockDelta: stats(clockDelta),
    jitter: stats(jitter),
    gaps: stats(gaps),
  };
}

// First audible moment in playback chunks after a click was injected.
function findClickOnset(chunks, clickAtMs, { searchMs = 5000, thresholdDb = -32 } = {}) {
  const sorted = [...chunks]
    .filter((c) => c.t + (c.samples.length / c.rate) * 1000 >= clickAtMs - 50 && c.t <= clickAtMs + searchMs)
    .sort((a, b) => a.t - b.t);
  for (const chunk of sorted) {
    let power = 0;
    const win = Math.max(1, Math.round(chunk.rate * 0.01)); // 10 ms blocks
    for (let start = 0; start + win <= chunk.samples.length; start += win) {
      power = 0;
      for (let i = 0; i < win; i++) power += chunk.samples[start + i] * chunk.samples[start + i];
      const rms = Math.sqrt(power / win);
      const db = rms > 1e-9 ? 20 * Math.log10(rms) : -120;
      if (db > thresholdDb) {
        const onset = chunk.t + (start / chunk.rate) * 1000;
        if (onset >= clickAtMs - 80) return { found: true, onsetMs: round1(onset), latencyMs: round1(onset - clickAtMs), db: round1(db) };
      }
    }
  }
  return { found: false, onsetMs: null, latencyMs: null, db: null };
}

// ---- Clean end check ----------------------------------------------------
// state: app /api/state json. fake: {calls:[...]} from local fake (optional).
// relayRoom: local relay room stats (optional). staff: array of statuses.
function checkCleanEnd({ state, fake, relayRoom, extraProblem = null, ignoreTestMode = false }) {
  const problems = [];
  const snap = state?.snapshot || {};
  const calls = snap.calls || [];
  const open = calls.filter((c) => !["ended", "transferred"].includes(c.state));
  if (open.length) problems.push(`${open.length} call(s) still open in the app`);
  const wraps = calls.filter(
    (c) => !c.disposition && (c.state === "transferred" || (c.state === "ended" && Boolean(c.connected_at))),
  );
  if (wraps.length) problems.push(`${wraps.length} call(s) still waiting for wrap-up`);
  const notAvailable = (snap.agents || [])
    .filter((a) => ["agt_maya", "agt_luis", "agt_priya"].includes(a.id) && a.status !== "Available")
    .map((a) => `${a.id}=${a.status}`);
  if (notAvailable.length) problems.push("staff not Available: " + notAvailable.join(", "));
  if (state && state.testRun && state.testRun.active && !ignoreTestMode) problems.push("test mode is still active");
  if (fake) {
    const openFake = (fake.calls || []).filter((c) => !c.ended && !["ended", "hangup"].includes(c.state));
    if (openFake.length) problems.push(`${openFake.length} fake Telnyx call(s) not ended`);
    const openStreams = (fake.calls || []).filter((c) => c.streamOpen);
    if (openStreams.length) problems.push(`${openStreams.length} media stream(s) still open in fake Telnyx`);
  }
  if (relayRoom) {
    const openBrowsers = (relayRoom.browsers || []).filter((b) => b.open);
    if (openBrowsers.length) problems.push(`${openBrowsers.length} browser socket(s) still open in relay`);
    const telnyxOpen = relayRoom.telnyx?.connected;
    if (telnyxOpen) problems.push("relay still has a Telnyx stream open");
  }
  if (extraProblem) problems.push(extraProblem);
  return { ok: problems.length === 0, problems };
}

module.exports = {
  SILENCE_MAX_DB,
  AUDIBLE_MIN_DB,
  findWhisper,
  whisperModel,
  missingTools,
  transcribeWav,
  transcribeSamples,
  words,
  markerWords,
  markerHits,
  containsMarker,
  clearSpeech,
  crossTalkProblems,
  loudnessOfSamples,
  buildWindow,
  playbackLoudness,
  analyzePlaybackWindow,
  framesLoudness,
  isSilent,
  isAudible,
  framesWindowSamples,
  transcribeFramesWindow,
  overlapWindow,
  messagesInWindow,
  cutOffByClick,
  normalizeMessages,
  transcriptTextInWindow,
  stats,
  wsArrivalStats,
  findClickOnset,
  checkCleanEnd,
};
