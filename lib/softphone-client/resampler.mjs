// Streaming device-rate -> 8 kHz resampler.
// A Blackman-windowed sinc low-pass runs FIRST (passband flat to 3.3 kHz,
// below -70 dB by 4 kHz) and the filtered signal is then decimated to 8 kHz
// at exact rational positions, so nothing above 4 kHz folds back into speech.

const OUTPUT_RATE = 8000;

export function gcd(a, b) {
  a = Math.abs(a);
  b = Math.abs(b);
  while (b) [a, b] = [b, a % b];
  return a || 1;
}

function blackman(x) {
  // x in -1..1
  return 0.42 + 0.5 * Math.cos(Math.PI * x) + 0.08 * Math.cos(2 * Math.PI * x);
}

export function createResampler(inputRate, outputRate = OUTPUT_RATE) {
  return new Resampler(inputRate, outputRate);
}

export class Resampler {
  constructor(inputRate, outputRate = OUTPUT_RATE) {
    if (!(inputRate > 0) || !(outputRate > 0)) {
      throw new Error("sample rates must be positive");
    }
    this.inputRate = Math.round(inputRate);
    this.outputRate = Math.round(outputRate);
    this.passthrough = this.inputRate === this.outputRate;
    const g = gcd(this.inputRate, this.outputRate);
    this.P = this.inputRate / g;
    this.Q = this.outputRate / g;

    // Passband to 3400 Hz, stopband from 4000 Hz (output Nyquist).
    const passHz = Math.min(3400, this.outputRate * 0.425);
    const stopHz = Math.min(4000, this.inputRate * 0.45, this.outputRate * 0.5);
    const transition = Math.max(50, stopHz - passHz);
    this.half = Math.max(8, Math.min(512, Math.ceil((2.75 * this.inputRate) / transition)));
    const fc = ((passHz + stopHz) / 2 / this.inputRate);
    this.fcNormalized = fc;

    // Precompute one phase of filter taps per fractional position when the
    // phase count is small (48k: 1 phase, 44.1k: 80 phases).
    this.phases = null;
    if (!this.passthrough && this.Q <= 512) {
      this.phases = new Array(this.Q);
      for (let q = 0; q < this.Q; q++) {
        this.phases[q] = this._designPhase(q / this.Q);
      }
    }
    this._lastPhase = { key: -1, taps: null };

    this.start = -this.half; // absolute input index of buf[0]
    this.buf = new Float32Array(this.half * 2 + 2048);
    this.buf.fill(0, 0, this.half);
    this.len = this.half;
    this.i0 = 0; // absolute input sample index of the current output position
    this.phase = 0; // numerator of fractional position, 0..Q-1

    // When passthrough, keep a tiny queue of pending samples.
    this.pending = this.passthrough ? new Float32Array(0) : null;
  }

  _designPhase(frac) {
    const half = this.half;
    const taps = new Float32Array(2 * half);
    const fcN = this.fcNormalized;
    let sum = 0;
    for (let t = -half + 1, k = 0; t <= half; t++, k++) {
      const d = t - frac;
      const x = 2 * fcN * d;
      const sinc = Math.abs(x) < 1e-12 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const w = Math.abs(d) >= half ? 0 : blackman(d / half);
      const c = 2 * fcN * sinc * w;
      taps[k] = c;
      sum += c;
    }
    if (sum !== 0) {
      for (let k = 0; k < taps.length; k++) taps[k] /= sum;
    }
    return taps;
  }

  _tapsForPhase(phaseNum) {
    if (this.phases) return this.phases[phaseNum];
    if (this._lastPhase.key === phaseNum) return this._lastPhase.taps;
    const taps = this._designPhase(phaseNum / this.Q);
    this._lastPhase = { key: phaseNum, taps };
    return taps;
  }

  _append(block) {
    if (this.len + block.length > this.buf.length) {
      let size = this.buf.length * 2;
      while (size < this.len + block.length) size *= 2;
      const next = new Float32Array(size);
      next.set(this.buf.subarray(0, this.len));
      this.buf = next;
    }
    this.buf.set(block, this.len);
    this.len += block.length;
  }

  _trim() {
    const keepFrom = this.i0 - this.half + 1;
    if (keepFrom > this.start) {
      const drop = Math.min(keepFrom - this.start, this.len);
      if (drop > 0) {
        this.buf.copyWithin(0, drop, this.len);
        this.len -= drop;
        this.start += drop;
      }
    }
  }

  // Push one block of Float32 samples at the device rate. Returns the 8 kHz
  // samples that are ready (usually about block.length * 8000 / inputRate).
  push(block) {
    if (!block || block.length === 0) return new Float32Array(0);
    if (this.passthrough) {
      return block instanceof Float32Array ? block.slice() : Float32Array.from(block);
    }
    this._append(block);
    const lastAbs = this.start + this.len - 1;
    const half = this.half;
    const buf = this.buf;
    // Upper bound on output count in this call.
    let out = new Float32Array(Math.ceil(block.length / (this.inputRate / this.outputRate)) + 4);
    let outLen = 0;
    while (this.i0 + half <= lastAbs) {
      // A trim may have moved buf; read fresh references.
      const b = this.buf;
      const base = this.i0 - this.start;
      const taps = this._tapsForPhase(this.phase);
      let sum = 0;
      const offset = base - half + 1;
      for (let k = 0; k < taps.length; k++) sum += b[offset + k] * taps[k];
      if (outLen === out.length) {
        const bigger = new Float32Array(out.length * 2);
        bigger.set(out);
        out = bigger;
      }
      out[outLen++] = sum;
      // Advance by P/Q input samples.
      let num = this.phase + this.P;
      const carry = Math.floor(num / this.Q);
      this.i0 += carry;
      this.phase = num - carry * this.Q;
      if (outLen % 64 === 0) this._trim();
    }
    this._trim();
    return outLen === out.length ? out : out.slice(0, outLen);
  }
}
