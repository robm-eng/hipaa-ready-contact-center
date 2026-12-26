import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeSample,
  decodeSample,
  encodePcmu,
  decodePcmu,
  SILENCE_BYTE,
} from "../lib/softphone-client/pcmu.mjs";
import { Resampler, createResampler } from "../lib/softphone-client/resampler.mjs";
import { JitterBuffer, FRAME_SAMPLES, FRAME_MS } from "../lib/softphone-client/jitter.mjs";

function tone(freq, rate, seconds, amp = 1) {
  const n = Math.round(rate * seconds);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) out[i] = amp * Math.sin((2 * Math.PI * freq * i) / rate);
  return out;
}

function rms(arr, from = 0, to = arr.length) {
  let sum = 0;
  for (let i = from; i < to; i++) sum += arr[i] * arr[i];
  return Math.sqrt(sum / Math.max(1, to - from));
}

function dominantFreq(samples, rate, candidates) {
  // Goertzel power for candidate frequencies.
  const power = (f) => {
    const w = (2 * Math.PI * f) / rate;
    const c = 2 * Math.cos(w);
    let s0 = 0, s1 = 0, s2 = 0;
    for (let i = 0; i < samples.length; i++) {
      s0 = samples[i] + c * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    return s1 * s1 + s2 * s2 - c * s1 * s2;
  };
  let best = candidates[0], bestP = -1;
  for (const f of candidates) {
    const p = power(f);
    if (p > bestP) { best = f; bestP = p; }
  }
  return best;
}

test("PCMU silence, sign, round trip and known values", () => {
  assert.equal(SILENCE_BYTE, 0xff);
  assert.equal(encodeSample(0), 0xff);
  assert.equal(decodeSample(0xff), 0);
  assert.equal(encodeSample(1000), 0xce);
  assert.equal(Math.round(decodeSample(0xce) * 32768), 988);
  assert.equal(encodeSample(100), 0xf2);
  assert.equal(encodeSample(-1000), 0x4e);
  // Round trip of a speech-like signal keeps correlation and level.
  const x = tone(440, 8000, 0.25, 0.5);
  const bytes = encodePcmu(x);
  const y = decodePcmu(bytes);
  assert.equal(bytes.length, x.length);
  let dot = 0, nx = 0, ny = 0, err = 0;
  for (let i = 0; i < x.length; i++) {
    dot += x[i] * y[i]; nx += x[i] * x[i]; ny += y[i] * y[i];
    err += (x[i] - y[i]) ** 2;
  }
  const snr = 10 * Math.log10(nx / err);
  assert.ok(snr > 30, `PCMU SNR ${snr.toFixed(1)} dB`);
  assert.ok(dot / Math.sqrt(nx * ny) > 0.998);
  // Clipping is clamped, never wrapped.
  const loud = encodePcmu(new Float32Array([3, -3, 1, -1]));
  const back = decodePcmu(loud);
  assert.ok(back[0] > 0.9 && back[1] < -0.9);
  // All byte values decode and re-encode to a close value.
  for (let u = 0; u < 256; u++) {
    const v = decodeSample(u);
    const again = encodeSample(Math.round(v * 32768));
    assert.ok(Math.abs(decodeSample(again) - v) < 0.001, `byte ${u}`);
  }
});

for (const rate of [48000, 44100, 32000, 16000]) {
  test(`resampler from ${rate} Hz keeps speech band and blocks aliasing`, () => {
    const r = createResampler(rate);
    const seconds = 0.5;
    const expected = Math.round(seconds * 8000);

    // 1 kHz passes at full level.
    const pass = r.push(tone(1000, rate, seconds, 0.8));
    // The low-pass needs a few milliseconds of lookahead, so streaming output
    // trails the input by the filter delay (about 5 ms).
    assert.ok(pass.length >= expected - 64 && pass.length <= expected + 4, `len ${pass.length}`);
    const mid = rms(pass, 800, 3200);
    assert.ok(Math.abs(mid - 0.8 / Math.SQRT2) < 0.03, `1 kHz rms ${mid}`);
    assert.equal(dominantFreq(pass.subarray(800, 3200), 8000, [500, 1000, 2000, 3000]), 1000);

    // 3 kHz still passes (within ~1.5 dB).
    const r3 = createResampler(rate);
    const p3 = r3.push(tone(3000, rate, seconds, 0.8));
    const m3 = rms(p3, 800, 3200);
    assert.ok(m3 > (0.8 / Math.SQRT2) * 0.8, `3 kHz rms ${m3}`);

    // 5.5 kHz and 9 kHz are attenuated hard (they would alias without the filter).
    for (const f of [5500, 9000]) {
      const rf = createResampler(rate);
      const pf = rf.push(tone(f, rate, seconds, 0.8));
      const mf = rms(pf, 800, 3200);
      assert.ok(mf < 0.004, `${f} Hz leaked at rms ${mf}`);
    }
  });
}

test("resampler streaming gives same sound regardless of block size and DC offset", () => {
  const rate = 48000;
  const total = rate * 0.3;
  const full = new Float32Array(total);
  for (let i = 0; i < total; i++) full[i] = 0.5 + 0.3 * Math.sin((2 * Math.PI * 700 * i) / rate);
  const one = createResampler(rate).push(full);
  const r2 = createResampler(rate);
  const parts = [];
  for (let off = 0; off < total; off += 128) {
    parts.push(r2.push(full.subarray(off, Math.min(total, off + 128))));
  }
  const joined = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { joined.set(p, o); o += p.length; }
  assert.ok(Math.abs(joined.length - one.length) <= 2);
  // Skip the filter start-up region.
  for (let i = 1000; i < joined.length - 1000; i++) {
    assert.ok(Math.abs(joined[i] - one[i]) < 1e-4, `mismatch at ${i}`);
  }
  // DC average is preserved (0.5).
  const mean = joined.reduce((a, b) => a + b, 0) / joined.length;
  assert.ok(Math.abs(mean - 0.5) < 0.02, `mean ${mean}`);
  // 8 kHz in, 8 kHz out is an exact copy.
  const r3 = new Resampler(8000);
  const block = new Float32Array([0.1, -0.2, 0.3]);
  assert.deepEqual(Array.from(r3.push(block)), Array.from(block));
});

function frame(seed = 0) {
  const f = new Float32Array(FRAME_SAMPLES);
  for (let i = 0; i < FRAME_SAMPLES; i++) f[i] = (0.2 + seed * 0.01) * Math.sin((2 * Math.PI * (i + seed) * 440) / 8000);
  return f;
}

test("jitter buffer target follows arrival lateness spread with an 80 ms floor and 160 ms cap", () => {
  const jb = new JitterBuffer();
  const t0 = 1000;
  // Steady 20 ms arrivals: floor is 4 frames (80 ms). Priming reserves two
  // extra frames for the worklet's first 30 ms request.
  for (let i = 0; i < 6; i++) jb.push(frame(i), i, t0 + i * FRAME_MS);
  assert.equal(jb.targetMs, 80);
  assert.equal(jb.bufferMs, 120);
  const first = jb.pull();
  assert.ok(first, "first frame plays once target + prefetch is buffered");
  assert.equal(jb.played, 1);
  assert.equal(jb.bufferMs, 100, "target still buffered after the first pull");

  // One ordinary 10 ms wobble (gap 30 then 10) must not ratchet the target up.
  jb.push(frame(6), 6, t0 + 120);
  jb.push(frame(7), 7, t0 + 130);
  jb.push(frame(8), 8, t0 + 150);
  // Pulling keeps the queue near target; the target itself must not grow.
  assert.ok(jb.pull());
  assert.equal(jb.targetMs, 80, "small wobbles keep the 80 ms floor");

  // A sustained clumped pattern (0/40 ms gaps) stays at the 4-frame floor.
  let t = t0 + 1000;
  let next = 9;
  for (let i = 0; i < 150; i++) {
    t += i % 2 === 0 ? 0 : 40;
    jb.push(frame(next), next, t);
    next++;
    jb.pull();
  }
  assert.equal(jb.targetMs, 80, "clumped real-time arrivals do not grow the target");

  // Sustained wide gaps push the spread up, capped at 8 frames (160 ms).
  const jb2 = new JitterBuffer();
  let t2 = 0;
  for (let i = 0; i < 30; i++) {
    jb2.push(frame(i % 8), i, t2);
    t2 += 160;
  }
  assert.equal(jb2.targetMs, 160);
  // After the wide gaps leave the 2.5 s window, target returns to the floor.
  for (let i = 0; i < 200; i++) {
    jb2.push(frame((30 + i) % 8), 30 + i, t2);
    t2 += FRAME_MS;
    jb2.pull();
  }
  assert.equal(jb2.targetMs, 80);
});

test("jitter buffer trims the quietest frame after a second over target, at most every 200 ms", () => {
  const jb = new JitterBuffer();
  const quiet = new Float32Array(FRAME_SAMPLES);
  const speech = frame(1);
  let t = 0;
  // Prime at the 80 ms floor: 6 frames fill target + 2 prefetch frames.
  for (let seq = 0; seq < 6; seq++) { jb.push(speech, seq, t); t += 20; }
  t -= 20;
  assert.ok(jb.pull(), "primes at 80 ms target + 2 prefetch frames");
  assert.equal(jb.queue.length, 5);
  // Keep the queue two frames over target (6 before each pull) for 900 ms.
  for (let i = 0; i < 45; i++) { t += 20; jb.push(speech, 6 + i, t); jb.pull(); }
  assert.equal(jb.trimmed, 0, "no trim before a full second over target");
  // Put one silent frame in the queue, then reach the one-second mark.
  let nextSeq = 51;
  const quietSeq = nextSeq++;
  t += 20; jb.push(quiet, quietSeq, t);
  const lostBefore = jb.lost;
  const concealedBefore = jb.concealed;
  let quietDropped = false;
  for (let i = 0; i < 6 && jb.trimmed === 0; i++) {
    t += 20; jb.push(speech, nextSeq++, t); jb.pull();
    if (jb.trimmed === 1) quietDropped = !jb.queue.some((f) => f.seq === quietSeq);
  }
  assert.equal(jb.trimmed, 1, "quietest frame dropped after 1 s over target");
  assert.ok(quietDropped, "the silent frame is the one dropped");
  // At most one trim every 200 ms: nine more cycles stay at one trim.
  for (let i = 0; i < 9; i++) { t += 20; jb.push(speech, nextSeq++, t); jb.pull(); }
  assert.equal(jb.trimmed, 1, "at most one trim every 200 ms");
  // The deliberate drop is not counted as lost or concealed when its hole passes.
  for (let i = 0; i < 12; i++) { t += 20; jb.push(speech, nextSeq++, t); jb.pull(); }
  assert.equal(jb.lost, lostBefore, "dropped frame is not counted as lost");
  assert.equal(jb.concealed, concealedBefore, "dropped frame is not concealed");
  // Loud uniform frames still trim (no absolute loudness threshold).
  const noisy = new JitterBuffer();
  let nt = 0;
  for (let seq = 0; seq < 6; seq++) { noisy.push(speech, seq, nt); nt += 20; }
  nt -= 20;
  assert.ok(noisy.pull());
  for (let i = 0; i < 51; i++) { nt += 20; noisy.push(speech, 6 + i, nt); noisy.pull(); }
  assert.equal(noisy.trimmed, 1, "trims even when every frame is loud");
});

test("jitter buffer recovers from a 200 ms stall back near the floor within 3 s", () => {
  const jb = new JitterBuffer();
  let t = 0;
  let seq = 0;
  // 2 s of steady arrivals (speech frames), pulling one frame per 20 ms.
  for (let i = 0; i < 100; i++) {
    jb.push(frame(seq), seq, t);
    seq++;
    jb.pull();
    t += 20;
  }
  assert.equal(jb.targetMs, 80);
  // 200 ms stall: the worklet keeps pulling and hits a real underrun.
  for (let i = 0; i < 10; i++) jb.pull();
  assert.ok(jb.underruns >= 1, "underrun during stall");
  assert.ok(jb.targetMs > 80, "grows at once on a real underrun");
  const before = jb.underruns + jb.lost;
  // Arrivals resume 200 ms late and run steady for 3 s.
  t += 200;
  for (let i = 0; i < 150; i++) {
    jb.push(frame(seq), seq, t);
    seq++;
    jb.pull();
    t += 20;
  }
  // Three seconds after the stall the target and queue are back at the floor.
  assert.equal(jb.targetMs, 80, `target after recovery ${jb.targetMs}`);
  assert.ok(jb.bufferMs <= 100, `buffer after recovery ${jb.bufferMs}`);
  assert.equal(jb.underruns + jb.lost, before, "no extra gaps after recovery");
});

test("jitter buffer fills sequence gaps smoothly and counts loss", () => {
  const jb = new JitterBuffer();
  const t = 500;
  // Seq 0 arrives, then seq 1 is lost, then seq 2..6 arrive (six frames
  // prime the first pull with target + prefetch).
  // Arrivals are on time; the relay simply never sent seq 1.
  jb.push(frame(0), 0, t);
  jb.push(frame(2), 2, t + 20);
  jb.push(frame(3), 3, t + 40);
  jb.push(frame(4), 4, t + 60);
  jb.push(frame(5), 5, t + 80);
  jb.push(frame(6), 6, t + 100);
  const f0 = jb.pull();
  assert.equal(jb.played, 1);
  const concealed = jb.pull();
  assert.ok(concealed, "gap is filled, not skipped");
  assert.equal(jb.lost, 1);
  // The concealed frame is a faded copy of the last good frame, not silence
  // (a hard zero would click), and the next real frame resumes normally.
  const ratio = rms(concealed) / rms(f0);
  assert.ok(ratio > 0.4 && ratio < 0.95, `conceal level ${ratio.toFixed(2)}`);
  const next = jb.pull();
  assert.equal(jb.played, 2);
  assert.ok(Math.abs(rms(next) / rms(f0) - 1) < 0.25, "real sound resumes after the gap");
  assert.equal(jb.lost, 1);
});

test("jitter buffer underrun grows target and never returns old frames", () => {
  const jb = new JitterBuffer();
  const t = 0;
  for (let i = 0; i < 6; i++) jb.push(frame(1), i, t + i * 20);
  for (let i = 0; i < 6; i++) assert.ok(jb.pull());
  assert.equal(jb.bufferMs, 0);
  const starved = jb.pull();
  assert.ok(starved, "concealment instead of a crash");
  assert.equal(jb.underruns, 1);
  assert.equal(jb.targetMs, 100, "grows one frame at once on a real underrun");
  // While rebuffering, frames fill back up to the new target first.
  for (let i = 0; i < 6; i++) jb.push(frame(i), 6 + i, t + 100 + i * 20);
  assert.ok(jb.targetMs >= 80 && jb.targetMs <= 120, `target ${jb.targetMs}`);
  assert.ok(jb.pull());
  assert.equal(jb.played, 7);
  // A frame older than what we already played is refused.
  assert.equal(jb.push(frame(0), 1, t + 500), false);
});

test("jitter buffer overflow drops the oldest sound instead of building delay", () => {
  const jb = new JitterBuffer({ minFrames: 3, maxFrames: 8 });
  // 20 frames arrive in one burst (e.g. after a stall on the network).
  const samples = [];
  for (let i = 0; i < 20; i++) {
    const f = new Float32Array(FRAME_SAMPLES);
    f.fill(i + 1); // distinguishable level per frame
    samples.push(f);
    jb.push(f, i, i === 0 ? 0 : 1);
  }
  assert.equal(jb.queue.length, 8);
  assert.equal(jb.dropped, 12);
  assert.equal(jb.queue[0].seq, 12, "oldest frames were discarded");
  assert.ok(jb.bufferMs <= 160);
  // Playback begins with frame 12 (filled with 13), not frame 0.
  const first = jb.pull();
  assert.ok(Math.abs(first[0] - 13) < 1e-6, "dropped sound never plays late");
  assert.equal(jb.lost, 0, "dropped frames are not counted as lost");
});

test("jitter buffer handles reset between calls", () => {
  const jb = new JitterBuffer();
  for (let i = 0; i < 6; i++) jb.push(frame(0), i, i * 20);
  assert.ok(jb.pull());
  assert.equal(jb.played, 1);
  jb.reset();
  assert.equal(jb.played, 0);
  assert.equal(jb.bufferMs, 0);
  assert.equal(jb.targetMs, 80);
  assert.equal(jb.pull(), null);
});

test("jitter buffer accepts 70,000 frames across the 16-bit wrap with no gap", () => {
  const jb = new JitterBuffer();
  let accepted = 0;
  for (let i = 0; i < 70000; i++) {
    const ok = jb.push(frame(i % 8), i & 0xffff, i * FRAME_MS);
    if (ok) accepted += 1;
    jb.pull();
  }
  assert.equal(accepted, 70000, "every frame after 65,536 is accepted");
  assert.equal(jb.received, 70000);
  assert.equal(jb.lost, 0);
  assert.equal(jb.lastSeq, 69999, "sequence keeps growing past the wrap");
  assert.ok(jb.played > 69000);
});

test("loss exactly at the wrap is counted as one concealed frame", () => {
  const noGap = new JitterBuffer();
  for (let i = 0; i <= 65537; i++) {
    assert.equal(noGap.push(frame(i % 8), i & 0xffff, i * FRAME_MS), true);
    noGap.pull();
  }
  assert.equal(noGap.lost, 0, "no gap across 65534, 65535, 0, 1");

  const oneLost = new JitterBuffer();
  for (let i = 0; i <= 65535; i++) {
    assert.equal(oneLost.push(frame(i % 8), i & 0xffff, i * FRAME_MS), true);
    oneLost.pull();
  }
  // Drain the buffer to the wrap boundary so the queue holds only 65534 and
  // 65535; wire frame 0 (unwrapped 65536) is lost and wire frame 1 arrives next.
  while (oneLost.expectedSeq < 65534) assert.ok(oneLost.pull(), "drain toward the wrap");
  assert.equal(oneLost.expectedSeq, 65534);
  assert.equal(oneLost.push(frame(1), 1, 65537 * FRAME_MS), true);
  assert.ok(oneLost.pull(), "plays 65534");
  assert.ok(oneLost.pull(), "plays 65535");
  assert.equal(oneLost.expectedSeq, 65536);
  assert.equal(oneLost.lost, 0, "no loss in 65534 and 65535");
  const concealed = oneLost.pull();
  assert.ok(concealed, "missing frame 0 is concealed");
  assert.equal(oneLost.lost, 1);
  assert.equal(oneLost.expectedSeq, 65537);
  const played = oneLost.pull();
  assert.ok(played, "the next real frame plays after the conceal");
  assert.equal(oneLost.expectedSeq, 65538);
  assert.equal(oneLost.lost, 1);
});

test("duplicate and old frames just after the wrap are still refused", () => {
  const jb = new JitterBuffer();
  for (let i = 0; i <= 65536; i++) {
    assert.equal(jb.push(frame(i % 8), i & 0xffff, i * FRAME_MS), true);
    jb.pull();
  }
  assert.equal(jb.lastSeq, 65536);
  const received = jb.received;
  assert.equal(jb.push(frame(0), 0xffff, 65537 * FRAME_MS), false, "frame 65535 is old");
  assert.equal(jb.push(frame(0), 0xfffe, 65537 * FRAME_MS), false, "frame 65534 is old");
  assert.equal(jb.push(frame(0), 0, 65537 * FRAME_MS), false, "frame 0 is a duplicate");
  assert.equal(jb.received, received);
  assert.equal(jb.lastSeq, 65536);
  assert.equal(jb.push(frame(1), 1, 65537 * FRAME_MS), true, "frame 1 after wrap is next");
});

test("reset clears the unwrapped sequence so a new call can start anywhere", () => {
  const jb = new JitterBuffer();
  for (let i = 0; i <= 65536; i++) {
    assert.equal(jb.push(frame(i % 8), i & 0xffff, i * FRAME_MS), true);
    jb.pull();
  }
  jb.reset();
  assert.equal(jb.push(frame(0), 65534, 0), true);
  assert.equal(jb.push(frame(1), 65535, 20), true);
  assert.equal(jb.push(frame(2), 0, 40), true);
  assert.equal(jb.lastSeq, 65536);
  assert.equal(jb.push(frame(3), 65535, 60), false, "duplicate after reset is refused");

  jb.reset();
  assert.equal(jb.push(frame(0), 5, 0), true, "fresh call starting at any seq");
  assert.equal(jb.lastSeq, 5);
});
