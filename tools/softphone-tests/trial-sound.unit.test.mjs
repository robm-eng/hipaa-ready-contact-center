// Unit tests for sound-report.cjs using made-up audio with known faults.
// Run: node --test tools/softphone-tests/trial-sound.unit.test.mjs
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const sr = require("./sound-report.cjs");

const RATE = 8000;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Speech-like: sum of harmonics with syllable envelope + a little noise.
function speechLike(durationMs, { amp = 0.3, startMs = 0, seed = 1, f0 = 160 } = {}) {
  const n = Math.round((durationMs / 1000) * RATE);
  const out = new Float32Array(n);
  const rnd = mulberry32(seed);
  const s0 = Math.round((startMs / 1000) * RATE);
  for (let i = s0; i < n; i++) {
    const t = (i - s0) / RATE;
    const syllable = 0.55 + 0.45 * Math.abs(Math.sin(2 * Math.PI * 3.2 * t));
    const v =
      Math.sin(2 * Math.PI * f0 * t) * 0.5 +
      Math.sin(2 * Math.PI * f0 * 2.1 * t) * 0.3 +
      Math.sin(2 * Math.PI * f0 * 3.3 * t) * 0.2;
    out[i] = amp * syllable * v + (rnd() - 0.5) * 0.004;
  }
  return out;
}

function tone(durationMs, freq = 440, amp = 0.3) {
  const n = Math.round((durationMs / 1000) * RATE);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / RATE);
  return out;
}

function place(totalMs, parts) {
  const out = new Float32Array(Math.round((totalMs / 1000) * RATE));
  for (const { atMs, samples } of parts) {
    const off = Math.round((atMs / 1000) * RATE);
    for (let i = 0; i < samples.length && off + i < out.length; i++) out[off + i] = samples[i];
  }
  return out;
}

test("clean source line has zero dropouts", () => {
  const source = speechLike(1500);
  const received = place(3000, [{ atMs: 500, samples: source }]);
  const d = sr.dropoutsInLine({ received, source, sampleRate: RATE, approxStartMs: 500, searchMs: 300 });
  assert.equal(d.count, 0);
  assert.equal(d.longestMs, 0);
  assert.ok(Math.abs(d.alignedStartMs - 500) <= 20, `aligned ${d.alignedStartMs}`);
});

test("a 60 ms hole inside a spoken line is counted and measured", () => {
  const source = speechLike(1500, { seed: 2 });
  const withHole = Float32Array.from(source);
  const a = Math.round((0.65 * RATE));
  const b = a + Math.round((0.06 * RATE)); // exactly 60 ms at 650-710 ms
  for (let i = a; i < b; i++) withHole[i] = 0;
  const received = place(3000, [{ atMs: 500, samples: withHole }]);
  const d = sr.dropoutsInLine({ received, source, sampleRate: RATE, approxStartMs: 460, searchMs: 300 });
  assert.ok(d.count >= 1, `count ${d.count}`);
  assert.ok(d.longestMs >= 40 && d.longestMs <= 90, `longest ${d.longestMs}`);
  assert.ok(d.holes[0].relStartMs >= 620 && d.holes[0].relStartMs <= 680, `hole at ${d.holes[0].relStartMs}`);
});

test("1% clipping is measured as about 1%", () => {
  const x = speechLike(2000, { seed: 3 });
  const n = x.length;
  const clipCount = Math.round(n * 0.01);
  for (let k = 0; k < clipCount; k++) {
    const idx = Math.floor((k * n) / clipCount);
    x[idx] = k % 2 ? 1 : -1;
  }
  const c = sr.clippingStats(x);
  assert.ok(c.percent >= 0.95 && c.percent <= 1.05, `percent ${c.percent}`);
  assert.equal(c.clippedSamples, clipCount);
  const clean = sr.clippingStats(speechLike(1000));
  assert.equal(clean.clippedSamples, 0);
});

test("missing first 300 ms of the first line is measured as about 300 ms", () => {
  const source = speechLike(1500, { seed: 4 });
  const cut = Float32Array.from(source);
  const cutN = Math.round(0.3 * RATE);
  for (let i = 0; i < cutN; i++) cut[i] = 0;
  const received = place(3000, [{ atMs: 700, samples: cut }]);
  const loss = sr.firstLineLoss({ received, source, sampleRate: RATE, approxStartMs: 700, searchMs: 300 });
  assert.ok(loss.lostMs >= 270 && loss.lostMs <= 330, `lost ${loss.lostMs}`);
  const clean = sr.firstLineLoss({
    received: place(3000, [{ atMs: 700, samples: source }]),
    source,
    sampleRate: RATE,
    approxStartMs: 700,
    searchMs: 300,
  });
  assert.ok(clean.lostMs <= 20, `clean lost ${clean.lostMs}`);
});

test("speech loudness and background noise are separated", () => {
  const speech = tone(2000, 440, 0.25); // RMS 0.1768 = -15.05 dBFS
  const noise = new Float32Array(Math.round((1000 / 1000) * RATE));
  const rnd = mulberry32(9);
  const rmsTarget = 10 ** (-50 / 20);
  for (let i = 0; i < noise.length; i++) noise[i] = (rnd() * 2 - 1) * Math.sqrt(3) * rmsTarget;
  const x = place(3000, [{ atMs: 0, samples: noise }, { atMs: 500, samples: speech }, { atMs: 2500, samples: noise }]);
  const l = sr.loudnessStats(x, RATE);
  assert.ok(l.speechDbfs >= -16.5 && l.speechDbfs <= -13.5, `speech ${l.speechDbfs}`);
  assert.ok(l.backgroundNoiseDbfs >= -52 && l.backgroundNoiseDbfs <= -48, `noise ${l.backgroundNoiseDbfs}`);
});

test("word accuracy counts right, wrong, missing and extra words", () => {
  const exact = sr.wordErrors("The weather is sunny today", "the weather is sunny today.");
  assert.equal(exact.correctPercent, 100);
  assert.equal(exact.wordErrorPercent, 0);
  const oneWrong = sr.wordErrors("The weather is sunny today", "the weather is rainy today");
  assert.equal(oneWrong.matches, 4);
  assert.equal(oneWrong.substitutions, 1);
  assert.equal(oneWrong.correctPercent, 80);
  const missing = sr.wordErrors("one two three four", "one two four");
  assert.equal(missing.deletions, 1);
  assert.equal(missing.correctPercent, 75);
});

test("overlap reports seconds and who started; reply gap measures the wait", () => {
  const callerVoice = place(4500, [{ atMs: 0, samples: tone(1000, 300, 0.3) }, { atMs: 3200, samples: tone(400, 300, 0.3) }]);
  const staffVoice = place(4500, [{ atMs: 1800, samples: tone(1000, 500, 0.3) }]);
  const noOverlap = sr.overlapAndGaps({ callerVoice, staffVoice, sampleRate: RATE });
  assert.equal(noOverlap.overlap.totalSeconds, 0);
  const staffWaits = noOverlap.replyGaps.staffWaitedAfterCaller.stats;
  assert.equal(staffWaits.count, 1);
  assert.ok(staffWaits.medianMs >= 760 && staffWaits.medianMs <= 840, `gap ${staffWaits.medianMs}`);
  assert.equal(noOverlap.replyGaps.callerWaitedAfterStaff.stats.count, 1);

  const staffEarly = place(4500, [{ atMs: 800, samples: tone(1000, 500, 0.3) }]);
  const overlap = sr.overlapAndGaps({ callerVoice, staffVoice: staffEarly, sampleRate: RATE });
  assert.ok(overlap.overlap.totalSeconds >= 0.15 && overlap.overlap.totalSeconds <= 0.3, `overlap ${overlap.overlap.totalSeconds}`);
  assert.equal(overlap.overlap.startedByCounts.caller, 1);
  assert.equal(overlap.overlap.segments[0].startedBy, "caller");
});

test("hold classification: silence, continuous audio, staff speech", () => {
  const silence = new Float32Array(RATE * 2);
  assert.equal(sr.classifyHold(silence, RATE).kind, "silence");
  const music = tone(2000, 523, 0.2);
  assert.equal(sr.classifyHold(music, RATE).kind, "music_or_continuous_audio");
  const speech = place(2000, [{ atMs: 0, samples: tone(300, 300, 0.3) }, { atMs: 500, samples: tone(300, 300, 0.3) }]);
  const hold = sr.classifyHold(speech, RATE, {
    staffTexts: ["purple giraffe trombone"],
    transcribe: () => ({ ok: true, text: "purple giraffe trombone" }),
  });
  assert.equal(hold.kind, "staff_speech");
});

test("dual recording: caller channel is picked by matching browser playback and timelines align", () => {
  const callerVoice = place(3000, [{ atMs: 0, samples: speechLike(800, { seed: 5 }) }, { atMs: 1500, samples: speechLike(700, { seed: 6 }) }]);
  const staffVoice = place(3000, [{ atMs: 900, samples: speechLike(500, { seed: 7, f0: 220 }) }]);
  const delay = Math.round(0.2 * RATE);
  const shifted = new Float32Array(callerVoice.length + delay);
  shifted.set(callerVoice, delay);
  const shiftedStaff = new Float32Array(staffVoice.length + delay);
  shiftedStaff.set(staffVoice, delay);
  const split = sr.splitDualRecording([shifted, shiftedStaff], RATE, callerVoice, RATE);
  assert.equal(split.alignment.selectedCallerChannel, "A(channel0)");
  assert.ok(split.alignment.callerScore > 0.5, `score ${split.alignment.callerScore}`);
  assert.ok(split.alignment.callerLagMs >= 160 && split.alignment.callerLagMs <= 240, `lag ${split.alignment.callerLagMs}`);
  assert.ok(Math.abs(split.alignment.staffLagMs - split.alignment.callerLagMs) <= 20, `staff lag ${split.alignment.staffLagMs}`);
  const segs = sr.speechSegments(split.staffVoice, split.sampleRate);
  const first = segs.find((s) => s.startMs >= 700);
  assert.ok(first && Math.abs(first.startMs - 900) <= 80, `staff voice at ${first?.startMs}`);
});

test("full report runs on synthetic two-sided call and formats cleanly", () => {
  const line1 = speechLike(1200, { seed: 11, startMs: 0 });
  const callerVoice = place(5000, [{ atMs: 200, samples: speechLike(700, { seed: 12, f0: 210 }) }, { atMs: 2500, samples: speechLike(600, { seed: 13, f0: 210 }) }]);
  const staffVoice = place(5000, [{ atMs: 1800, samples: line1 }]);
  const report = sr.analyzeCall({
    callerSide: staffVoice,
    staffSide: callerVoice,
    staffLines: [{ id: "L1", text: "hello there", source: line1, sourceRate: RATE, approxStartMs: 1800, first: true }],
    callerTranscript: "pelican copper marigold",
    doWhisper: false,
  });
  assert.equal(report.firstLineLoss.id, "L1");
  assert.ok(report.firstLineLoss.lostMs <= 30);
  assert.ok(report.overlap.totalSeconds >= 0);
  const text = sr.formatReport(report);
  assert.match(text, /SOUND REPORT/);
  assert.match(text, /METHOD LIMITS/);
});
