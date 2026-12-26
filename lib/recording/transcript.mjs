// Two-channel WAV -> per-side silent-cut chunks -> word-time turns -> transcript JSON.
// Docs: pre-recorded transcription is capped at 100 MB per upload and takes
// response_format=verbose_json (https://developers.telnyx.com/api-reference/audio/transcribe-speech-to-text,
// ../docs/transcribe-speech-to-text.md). Default engine is deepgram/nova-3-medical;
// omi-health/omi-med-stt-v1 is the other choice. Replies carry word times in
// segments[].words (https://developers.telnyx.com/docs/voice/stt/rest-api/parameters/model-config,
// ../docs/p-model-config.md); whisper/distil are refused because they have none
// (https://developers.telnyx.com/docs/voice/stt/models, ../docs/p-models.md).
// Chunks cut only at ~2 s silences, about 2 minutes each (well under the 100 MB
// cap), and long silences inside a piece (10 s or more) split it into separate
// requests; only speaking parts are sent, so a silent side costs nothing and
// `multichannel` is never sent. Left channel 0 is caller, right channel 1 is
// staff (REPORT.md §10). Progress (index + plan + finished chunks) stays in the
// bucket so a restart or next minute carries on without paying twice. A 429,
// timeout or 5xx leaves the chunk unsent and returns {done:false}; only real
// refusals throw. The final file is
// {version:1, engine, seconds, turns:[{start,end,speaker,text}]}.
import { assertWordTimedEngine, normalizeKeyterms, DEFAULT_ENGINE } from "./transcribe-telnyx.mjs";

export const DEFAULTS = {
  maxMs: 25000,
  minRequestMs: 12000,
  chunkSeconds: 120,
  searchSeconds: 8,
  cutSilenceSeconds: 2,
  longSilenceSeconds: 10,
  frameSeconds: 0.01,
  threshold: 300,
  minSpeechSeconds: 0.08,
  minTailSeconds: 1,
  gapSeconds: 0.67,
  padSeconds: 1.0,
};

const round3 = (n) => Math.round(Number(n) * 1000) / 1000;
const slug = (s) => String(s).replace(/[^a-zA-Z0-9._-]+/g, "_").slice(0, 120) || "x";

function joinWords(words) {
  return words.reduce((out, word) => {
    if (!out) return word;
    return /^[,.;:!?)\]]/.test(word) ? out + word : `${out} ${word}`;
  }, "");
}

function writeMonoWavHeader(buf, sampleRate, dataBytes) {
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
}

async function readWavHeader(storage, recordingPath) {
  const total = await storage.size(recordingPath);
  if (total === null || total === undefined) throw new Error(`recording file not found: ${recordingPath}`);
  if (total < 12) throw new Error("not a RIFF/WAVE file (header too short)");
  const first = await storage.read(recordingPath, { start: 0, end: Math.min(total, 12) });
  if (first.length < 12 || first.toString("ascii", 0, 4) !== "RIFF" || first.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a RIFF/WAVE file");
  }
  let fmt = null;
  let data = null;
  for (let pos = 12; pos + 8 <= total; ) {
    const ch = await storage.read(recordingPath, { start: pos, end: pos + 8 });
    if (ch.length < 8) break;
    const id = ch.toString("ascii", 0, 4);
    const size = ch.readUInt32LE(4);
    const body = pos + 8;
    if (id === "fmt ") {
      if (size < 16) throw new Error("truncated fmt chunk");
      const want = Math.min(size, 64);
      const b = await storage.read(recordingPath, { start: body, end: Math.min(total, body + want) });
      if (b.length < 16) throw new Error("truncated fmt chunk");
      let format = b.readUInt16LE(0);
      if (format === 0xfffe) {
        if (b.length < 26) throw new Error("truncated fmt chunk");
        format = b.readUInt16LE(24);
      }
      fmt = {
        format,
        channels: b.readUInt16LE(2),
        sampleRate: b.readUInt32LE(4),
        bits: b.readUInt16LE(14),
      };
    } else if (id === "data" && !data) {
      const avail = Math.max(0, total - body);
      const declared = size === 0 || size === 0xffffffff ? avail : Math.min(size, avail);
      data = { offset: body, bytes: declared };
    }
    if (fmt && data) break;
    const next = body + size + (size & 1);
    if (next <= pos) break;
    pos = next;
  }
  if (!fmt) throw new Error("missing fmt chunk");
  if (!data) throw new Error("missing data chunk");
  if (fmt.format !== 1) throw new Error(`unsupported WAV format ${fmt.format} (need PCM)`);
  if (fmt.bits !== 16) throw new Error(`unsupported WAV bit depth ${fmt.bits} (need 16)`);
  if (fmt.channels !== 1 && fmt.channels !== 2) {
    throw new Error(`unsupported WAV channel count ${fmt.channels} (mono or stereo only)`);
  }
  if (!fmt.sampleRate) throw new Error("bad sample rate");
  const blockAlign = fmt.channels * 2;
  const dataBytes = data.bytes - (data.bytes % blockAlign);
  const frames = dataBytes / blockAlign;
  const sides =
    fmt.channels === 1
      ? [{ speaker: "caller", channel: 0 }]
      : [{ speaker: "caller", channel: 0 }, { speaker: "staff", channel: 1 }];
  return {
    channels: fmt.channels,
    sampleRate: fmt.sampleRate,
    bitsPerSample: 16,
    blockAlign,
    dataOffset: data.offset,
    dataBytes,
    frames,
    duration: frames / fmt.sampleRate,
    sides,
  };
}

function minFrame(rms) {
  let min = rms[0];
  for (let i = 1; i < rms.length; i++) if (rms[i] < min) min = rms[i];
  return min;
}

function rmsFramesForChannel(raw, blockAlign, channelOffset, frameSamples) {
  const count = Math.floor(raw.length / (blockAlign * frameSamples));
  const out = new Float64Array(count);
  for (let f = 0; f < count; f++) {
    let sum = 0;
    const base = f * frameSamples * blockAlign + channelOffset;
    for (let i = 0; i < frameSamples; i++) {
      const v = raw.readInt16LE(base + i * blockAlign);
      sum += v * v;
    }
    out[f] = Math.sqrt(sum / frameSamples);
  }
  return out;
}

function quietRuns(rms, lim, minFrames) {
  const runs = [];
  for (let i = 0; i < rms.length; ) {
    if (rms[i] > lim) {
      i++;
      continue;
    }
    const a = i;
    while (i < rms.length && rms[i] <= lim) i++;
    if (i - a >= minFrames) runs.push({ a, b: i });
  }
  return runs;
}

async function readRms(storage, recordingPath, header, channel, fsamp, w0, w1) {
  if (w1 <= w0) return null;
  const raw = await storage.read(recordingPath, {
    start: header.dataOffset + w0 * header.blockAlign,
    end: header.dataOffset + w1 * header.blockAlign,
  });
  const rms = rmsFramesForChannel(raw, header.blockAlign, channel * 2, fsamp);
  return { w0, w1, rms };
}

// Cut only at silences of cutSilenceSeconds or more, nearest the ~2-minute
// target. If there is no such gap in the search window, keep the piece bounded
// at the target rather than growing past the memory limit.
async function findSilenceCut(storage, recordingPath, header, channel, cursor, target, opts) {
  const { cutSilenceSeconds, searchSeconds, frameSeconds, threshold } = opts;
  const sr = header.sampleRate;
  const N = header.frames;
  const blockAlign = header.blockAlign;
  const fsamp = Math.max(1, Math.round(sr * frameSeconds));
  const needFrames = Math.max(1, Math.ceil(cutSilenceSeconds / frameSeconds));
  const narrowHalf = Math.max(1, Math.round((cutSilenceSeconds / 2) * sr));
  const narrowStart = Math.max(cursor + fsamp, target - narrowHalf);
  const narrowEnd = Math.min(N, target + narrowHalf);
  const narrow = await readRms(storage, recordingPath, header, channel, fsamp, narrowStart, narrowEnd);
  if (narrow && narrow.rms.length) {
    const lim = Math.max(threshold, minFrame(narrow.rms) * 1.5);
    const runs = quietRuns(narrow.rms, lim, needFrames);
    if (runs.length) return target;
  }
  const half = Math.max(Math.round(searchSeconds * sr), narrowHalf);
  const w0 = Math.max(cursor + fsamp, target - half);
  const w1 = Math.min(N, target + half);
  const wide = await readRms(storage, recordingPath, header, channel, fsamp, w0, w1);
  if (wide && wide.rms.length) {
    const lim = Math.max(threshold, minFrame(wide.rms) * 1.5);
    const runs = quietRuns(wide.rms, lim, needFrames);
    let best = null;
    for (const run of runs) {
      const cut = w0 + Math.floor((run.a + run.b - 1) / 2) * fsamp;
      const dist = Math.abs(cut - target);
      if (!best || dist < best.dist) best = { cut, dist };
    }
    if (best) return best.cut;
  }
  return target;
}

// Split a piece where this side is silent for longSilenceSeconds or more, so
// hold music/pauses are not uploaded and billed. Only interior silences matter
// (edge silences are trimmed by the 1 s pad already); the cut goes at the
// silence midpoint, leaving the spoken parts to trim themselves with their pad.
async function splitAtLongSilences(storage, recordingPath, header, channel, startFrame, endFrame, opts) {
  const whole = [{ startFrame, endFrame }];
  if (!(opts.longSilenceSeconds > 0)) return whole;
  const sr = header.sampleRate;
  const fsamp = Math.max(1, Math.round(sr * opts.frameSeconds));
  const needFrames = Math.max(1, Math.ceil(opts.longSilenceSeconds / opts.frameSeconds));
  const res = await readRms(storage, recordingPath, header, channel, fsamp, startFrame, endFrame);
  if (!res || !res.rms.length) return whole;
  const lim = Math.max(opts.threshold, minFrame(res.rms) * 1.5);
  const runs = quietRuns(res.rms, lim, needFrames).filter((run) => run.a > 0 && run.b < res.rms.length);
  if (!runs.length) return whole;
  const pieces = [];
  let from = startFrame;
  for (const run of runs) {
    const cut = startFrame + Math.floor((run.a + run.b - 1) / 2) * fsamp;
    if (cut > from && cut < endFrame) {
      pieces.push({ startFrame: from, endFrame: cut });
      from = cut;
    }
  }
  if (from < endFrame) pieces.push({ startFrame: from, endFrame });
  return pieces.length ? pieces : whole;
}

async function buildPlan(storage, recordingPath, header, engine, opts) {
  const { chunkSeconds, frameSeconds, minTailSeconds } = opts;
  const sr = header.sampleRate;
  const N = header.frames;
  const fsamp = Math.max(1, Math.round(sr * frameSeconds));
  const minTail = Math.round(minTailSeconds * sr);
  const chunks = [];
  for (const { speaker, channel } of header.sides) {
    for (let cursor = 0; cursor < N; ) {
      const target = cursor + Math.round(chunkSeconds * sr);
      let end = N;
      if (target < N) {
        const cut = await findSilenceCut(storage, recordingPath, header, channel, cursor, target, opts);
        end = Math.max(cursor + fsamp, Math.min(cut, N));
        if (N - end < minTail) end = N;
      }
      if (end <= cursor) end = Math.min(N, cursor + fsamp);
      const pieces = await splitAtLongSilences(storage, recordingPath, header, channel, cursor, end, opts);
      for (const piece of pieces) chunks.push({ speaker, channel, startFrame: piece.startFrame, endFrame: piece.endFrame });
      cursor = end;
    }
  }
  return {
    version: 1,
    engine,
    recordingPath,
    header: {
      channels: header.channels,
      sampleRate: header.sampleRate,
      bitsPerSample: header.bitsPerSample,
      blockAlign: header.blockAlign,
      dataOffset: header.dataOffset,
      dataBytes: header.dataBytes,
      frames: header.frames,
      duration: header.duration,
      sides: header.sides,
    },
    chunks,
  };
}

function validPlan(plan, engine, recordingPath) {
  if (!plan || plan.version !== 1 || plan.engine !== engine || plan.recordingPath !== recordingPath) return false;
  const header = plan.header;
  if (!header || !Array.isArray(plan.chunks) || !Array.isArray(header.sides) || !header.sides.length) return false;
  const numbers = [header.channels, header.sampleRate, header.bitsPerSample, header.blockAlign, header.dataOffset, header.dataBytes, header.frames, header.duration];
  if (!numbers.every(Number.isFinite)) return false;
  if ((header.channels !== 1 && header.channels !== 2) || header.sampleRate <= 0 || header.blockAlign <= 0 || header.dataOffset < 0 || header.frames < 0) {
    return false;
  }
  for (const side of header.sides) {
    if (!side || (side.speaker !== "caller" && side.speaker !== "staff") || !Number.isInteger(side.channel)) return false;
  }
  for (const chunk of plan.chunks) {
    if (!chunk || (chunk.speaker !== "caller" && chunk.speaker !== "staff")) return false;
    if (!Number.isInteger(chunk.channel) || !Number.isInteger(chunk.startFrame) || !Number.isInteger(chunk.endFrame)) return false;
    if (chunk.startFrame < 0 || chunk.endFrame <= chunk.startFrame || chunk.endFrame > header.frames) return false;
  }
  return true;
}

async function extractMono(storage, recordingPath, header, channel, startFrame, endFrame) {
  const n = endFrame - startFrame;
  const out = Buffer.allocUnsafe(n * 2);
  const blockAlign = header.blockAlign;
  const stepFrames = Math.max(1, Math.floor(1048576 / blockAlign));
  let done = 0;
  while (done < n) {
    const take = Math.min(stepFrames, n - done);
    const raw = await storage.read(recordingPath, {
      start: header.dataOffset + (startFrame + done) * blockAlign,
      end: header.dataOffset + (startFrame + done + take) * blockAlign,
    });
    const got = Math.min(take, Math.floor(raw.length / blockAlign));
    if (got < take) throw new Error("recording ended early while reading audio");
    for (let i = 0; i < got; i++) {
      out.writeInt16LE(raw.readInt16LE(i * blockAlign + channel * 2), (done + i) * 2);
    }
    done += got;
  }
  return out;
}

function analyzeSpeech(pcm, sampleRate, opts) {
  const { threshold, frameSeconds, gapSeconds, minSpeechSeconds } = opts;
  const n = Math.max(1, Math.round(sampleRate * frameSeconds));
  const total = Math.floor(pcm.length / 2 / n);
  const runs = [];
  let cur = null;
  for (let f = 0; f < total; f++) {
    let sum = 0;
    const base = f * n * 2;
    for (let i = 0; i < n; i++) {
      const v = pcm.readInt16LE(base + i * 2);
      sum += v * v;
    }
    if (Math.sqrt(sum / n) >= threshold) {
      const t0 = f * frameSeconds;
      const t1 = t0 + frameSeconds;
      if (cur && t0 - cur.end <= gapSeconds) cur.end = t1;
      else {
        if (cur) runs.push(cur);
        cur = { start: t0, end: t1 };
      }
    }
  }
  if (cur) runs.push(cur);
  return runs.filter((run) => run.end - run.start >= minSpeechSeconds);
}

// Deepgram's segments overlap: each also carries the last word of the segment
// before and the first word of the one after, with the same times. Keep each
// spoken word once; a word really said twice has other times and stays.
function wordsOnce(words) {
  const seen = new Set();
  return words.filter((word) => {
    const key = `${round3(word.start)}|${round3(word.end)}|${word.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function turnsFromReply(reply, meta) {
  const body = typeof reply === "string" ? { text: reply } : reply && typeof reply === "object" ? reply : {};
  const topWords = Array.isArray(body.words) ? body.words : [];
  const segmentWords = Array.isArray(body.segments)
    ? body.segments.flatMap((segment) => (Array.isArray(segment?.words) ? segment.words : []))
    : [];
  const rawWords = topWords.length ? topWords : segmentWords;
  const timedWords = rawWords
    .map((w) => ({
      text: String(w.punctuated_word ?? w.word ?? w.text ?? ""),
      start: Number(w.start ?? w.start_time),
      end: Number(w.end ?? w.end_time),
    }))
    .filter((w) => w.text && Number.isFinite(w.start) && Number.isFinite(w.end))
    .map((w) => ({ ...w, end: Math.max(w.end, w.start) }))
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const words = wordsOnce(timedWords);
  if (!words.length) {
    const text = String(body.text ?? (Array.isArray(body.segments) ? body.segments.map((s) => s?.text || "").join(" ") : "")).trim();
    if (text) throw new Error("transcription engine returned text without word timings; word times are required");
    return [];
  }
  const toTurn = (start, end, text) => {
    const a = Math.max(meta.offset, Math.min(meta.chunkEnd, meta.offset + start));
    const b = Math.max(a, Math.min(meta.chunkEnd, meta.offset + end));
    return { start: round3(a), end: round3(b), speaker: meta.speaker, text };
  };
  const groups = [];
  let group = [];
  let prevEnd = null;
  for (const word of words) {
    if (group.length && word.start - prevEnd > meta.gapSeconds) {
      groups.push(group);
      group = [];
    }
    group.push(word);
    prevEnd = word.end;
  }
  if (group.length) groups.push(group);
  return groups
    .map((g) => toTurn(g[0].start, g[g.length - 1].end, joinWords(g.map((w) => w.text))))
    .filter((turn) => turn.text.trim());
}

function mergeTurns(turns) {
  const rank = { caller: 0, staff: 1 };
  return turns
    .slice()
    .sort((a, b) => a.start - b.start || a.end - b.end || (rank[a.speaker] ?? 9) - (rank[b.speaker] ?? 9))
    .map((turn) => ({ start: turn.start, end: turn.end, speaker: turn.speaker, text: turn.text }));
}

async function readFinal(storage, transcriptPath) {
  if (!(await storage.exists(transcriptPath))) return null;
  const raw = await storage.read(transcriptPath);
  try {
    const parsed = JSON.parse(raw.toString("utf8"));
    if (parsed && parsed.version === 1 && Array.isArray(parsed.turns) && Number.isFinite(Number(parsed.seconds))) {
      return { done: true, turns: parsed.turns.length, seconds: Number(parsed.seconds) };
    }
  } catch {}
  return null;
}

function shouldTryAgain(err) {
  if (!err) return false;
  const status = Number(err.status ?? err.code);
  if (Number.isFinite(status)) {
    if (status === 429 || status === 408 || status === 425 || status >= 500) return true;
    if (status >= 400 && status < 500) return false;
  }
  if (err.retryable === true) return true;
  const message = String(err.message ?? "");
  if (/timed out|timeout|HTTP 5\d\d|\b429\b|network|ECONN|ETIMEDOUT|EHOST|socket hang up|fetch failed/i.test(message)) return true;
  return false;
}

const workIndexPath = (transcriptPath) => `${transcriptPath}.work/index.json`;

async function addWorkFiles(storage, transcriptPath, files) {
  const indexPath = workIndexPath(transcriptPath);
  let list = [];
  const hadIndex = await storage.exists(indexPath);
  if (hadIndex) {
    const raw = await storage.read(indexPath);
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (parsed && Array.isArray(parsed.files)) list = parsed.files.filter((f) => typeof f === "string" && f);
    } catch {}
  }
  let changed = !hadIndex;
  for (const file of files) {
    if (!list.includes(file)) {
      list.push(file);
      changed = true;
    }
  }
  if (changed) {
    await storage.save(indexPath, JSON.stringify({ version: 1, transcriptPath, files: list }), "application/json");
  }
}

export async function deleteTranscript({ storage, transcriptPath } = {}) {
  if (!storage || !transcriptPath) throw new Error("deleteTranscript needs storage and transcriptPath");
  const indexPath = workIndexPath(transcriptPath);
  const paths = new Set([transcriptPath, indexPath]);
  if (await storage.exists(indexPath)) {
    const raw = await storage.read(indexPath);
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (parsed && Array.isArray(parsed.files)) {
        for (const file of parsed.files) if (typeof file === "string" && file) paths.add(file);
      }
    } catch {
      throw new Error("transcript work index is unreadable");
    }
  }
  for (const path of paths) await storage.delete(path);
  for (const path of paths) {
    if (await storage.exists(path)) throw new Error(`transcript file still exists after delete: ${path}`);
  }
  return { deleted: paths.size };
}

export async function transcribeNext(input = {}) {
  const { storage, recordingPath, transcriptPath, transcribe } = input;
  if (!storage || !recordingPath || !transcriptPath) throw new Error("transcribeNext needs storage, recordingPath and transcriptPath");
  if (typeof transcribe !== "function") throw new Error("transcribeNext needs a transcribe function");
  const engine = assertWordTimedEngine(input.engine ?? transcribe.engine ?? DEFAULT_ENGINE);
  const keyterms = normalizeKeyterms(input.keyterms);
  const opts = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) {
    if (input[key] === undefined) continue;
    const value = Number(input[key]);
    if (!Number.isFinite(value) || value < 0) throw new Error(`transcription option ${key} must be a non-negative number`);
    opts[key] = value;
  }
  if (opts.chunkSeconds <= 0 || opts.frameSeconds <= 0) {
    throw new Error("transcription chunkSeconds and frameSeconds must be greater than zero");
  }
  const started = Date.now();
  const deadline = started + opts.maxMs;

  const finished = await readFinal(storage, transcriptPath);
  if (finished) return finished;

  const workBase = `${transcriptPath}.work/${slug(engine)}`;
  const planKey = `${workBase}/plan.json`;
  const chunkPath = (index) => `${workBase}/chunks/${String(index).padStart(4, "0")}.json`;
  let plan = null;
  if (await storage.exists(planKey)) {
    const raw = await storage.read(planKey);
    try {
      const parsed = JSON.parse(raw.toString("utf8"));
      if (validPlan(parsed, engine, recordingPath)) plan = parsed;
    } catch {}
  }
  if (!plan) {
    const header = await readWavHeader(storage, recordingPath);
    plan = await buildPlan(storage, recordingPath, header, engine, opts);
    // The index names every work file before the first is written, in one save,
    // so a delete at any moment finds them all.
    await addWorkFiles(storage, transcriptPath, [planKey, ...plan.chunks.map((_, i) => chunkPath(i))]);
    await storage.save(planKey, JSON.stringify(plan), "application/json");
  } else {
    await addWorkFiles(storage, transcriptPath, [planKey, ...plan.chunks.map((_, i) => chunkPath(i))]);
  }

  const header = plan.header;
  const allTurns = [];
  const chunkKeys = [];
  for (let index = 0; index < plan.chunks.length; index++) {
    if (Date.now() >= deadline) return { done: false };
    const chunk = plan.chunks[index];
    const chunkKey = chunkPath(index);
    chunkKeys.push(chunkKey);
    if (await storage.exists(chunkKey)) {
      const raw = await storage.read(chunkKey);
      try {
        const cached = JSON.parse(raw.toString("utf8"));
        if (Array.isArray(cached.turns)) {
          allTurns.push(...cached.turns);
          continue;
        }
      } catch {}
    }
    const mono = await extractMono(storage, recordingPath, header, chunk.channel, chunk.startFrame, chunk.endFrame);
    const runs = analyzeSpeech(mono, header.sampleRate, opts);
    if (!runs.length) {
      await storage.save(chunkKey, JSON.stringify({ silent: true, turns: [] }), "application/json");
      continue;
    }
    const sr = header.sampleRate;
    const chunkFrames = chunk.endFrame - chunk.startFrame;
    const padFrames = Math.round(opts.padSeconds * sr);
    const firstFrame = Math.round(runs[0].start * sr);
    const lastFrame = Math.ceil(runs[runs.length - 1].end * sr);
    const trimStart = Math.max(0, firstFrame - padFrames);
    const trimEnd = Math.min(chunkFrames, Math.max(trimStart + 1, lastFrame + padFrames));
    const slice = mono.subarray(trimStart * 2, trimEnd * 2);
    const wav = Buffer.allocUnsafe(44 + slice.length);
    writeMonoWavHeader(wav, sr, slice.length);
    slice.copy(wav, 44);
    const startSeconds = (chunk.startFrame + trimStart) / sr;
    const endSeconds = (chunk.startFrame + trimEnd) / sr;
    const remaining = deadline - Date.now();
    if (remaining <= 0 || remaining < opts.minRequestMs) return { done: false };
    const request = {
      wav,
      engine,
      speaker: chunk.speaker,
      start: round3(startSeconds),
      end: round3(endSeconds),
      sampleRate: sr,
      timeoutMs: remaining,
    };
    // keyterm is a Deepgram-only model_config option; other engines reject it.
    if (engine.startsWith("deepgram/") && keyterms.length) request.keyterms = keyterms;
    let reply;
    try {
      reply = await transcribe(request);
    } catch (err) {
      // 429, timeout and 5xx mean try again next step without losing progress;
      // only real refusals (400/401/403/413/no word times) throw.
      if (shouldTryAgain(err)) return { done: false };
      throw err;
    }
    const turns = turnsFromReply(reply, {
      speaker: chunk.speaker,
      offset: startSeconds,
      chunkEnd: endSeconds,
      gapSeconds: opts.gapSeconds,
    });
    await storage.save(chunkKey, JSON.stringify({ silent: false, turns }), "application/json");
    allTurns.push(...turns);
    if (index + 1 < plan.chunks.length && Date.now() >= deadline) return { done: false };
  }

  const turns = mergeTurns(allTurns);
  const final = { version: 1, engine, seconds: round3(header.duration), turns };
  if (!(await storage.exists(recordingPath))) return { done: false };
  await storage.save(transcriptPath, JSON.stringify(final), "application/json");
  const indexPath = workIndexPath(transcriptPath);
  await Promise.allSettled([planKey, indexPath, ...chunkKeys].map((key) => Promise.resolve().then(() => storage.delete(key))));
  return { done: true, turns: turns.length, seconds: final.seconds };
}
