// Adaptive jitter buffer for 20 ms PCM frames (160 samples at 8 kHz).
// The target is the 95th percentile of arrival lateness over the last 2.5 s
// (arrival time minus the frame's nominal 20 ms slot, relative to the fastest
// recent frame), kept between 4 frames (80 ms) and 8 frames (160 ms). A real
// underrun adds one frame at once for 2.5 s and starts a fresh spread window.
// One trim rule: once the queue has stayed over target for a full second, the
// quietest queued frame is dropped, at most one every 200 ms, and is not
// counted as loss. Priming holds two extra frames for the worklet's first
// request; missing frames are concealed with a fading copy of the last good
// frame; overflow past the cap drops the oldest sound.

export const FRAME_SAMPLES = 160;
export const FRAME_MS = 20;
export const MIN_TARGET_FRAMES = 4; // 80 ms
export const MAX_TARGET_FRAMES = 8; // 160 ms
const PRIME_PREFETCH_FRAMES = 2; // worklet asks for 2 frames on first need
const SPREAD_WINDOW_MS = 2500;
const LATE_PERCENTILE = 0.95;
const UNDERRUN_HOLD_MS = 2500;
const TRIM_AFTER_MS = 1000;
const TRIM_INTERVAL_MS = 200;

function copyFrame(samples) {
  const out = new Float32Array(FRAME_SAMPLES);
  if (samples) {
    const n = Math.min(samples.length, FRAME_SAMPLES);
    for (let i = 0; i < n; i++) out[i] = samples[i];
  }
  return out;
}

function frameRms(samples) {
  if (!samples || samples.length === 0) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

export class JitterBuffer {
  constructor({ minFrames = MIN_TARGET_FRAMES, maxFrames = MAX_TARGET_FRAMES } = {}) {
    if (maxFrames < minFrames) throw new Error("maxFrames must be >= minFrames");
    this.minFrames = minFrames;
    this.maxFrames = maxFrames;
    this.reset();
  }

  reset() {
    this.targetFrames = this.minFrames;
    this.queue = [];
    this.primed = false;
    this.started = false;
    this.expectedSeq = null;
    this.lastSeq = null;
    this.rawSeq = null;
    this.lastArrivalMs = null;
    this.lastFrame = null;
    this.concealStage = 0;
    this.gain = 1;
    this.lateness = [];
    this.overSince = null;
    this.lastTrimMs = -Infinity;
    this.skipped = 0;
    this.underrunBoost = 0;
    this.underrunExpireMs = 0;
    this.lost = 0;
    this.dropped = 0;
    this.underruns = 0;
    this.concealed = 0;
    this.received = 0;
    this.played = 0;
    this.trimmed = 0;
  }

  get bufferMs() {
    return this.queue.length * FRAME_MS;
  }

  get targetMs() {
    return this.targetFrames * FRAME_MS;
  }

  _growTarget() {
    this.underrunBoost = Math.min(this.maxFrames, this.underrunBoost + 1);
    this.underrunExpireMs = (this.lastArrivalMs ?? 0) + UNDERRUN_HOLD_MS;
    // A real underrun is a discontinuity in lateness; start a fresh spread
    // window so the stall itself does not pin the base target at the cap.
    this.lateness = [];
    this._recomputeTarget();
  }

  _recordArrival(seq, nowMs) {
    if (nowMs == null) return;
    this.lastArrivalMs = nowMs;
    if (seq != null) {
      this.lateness.push({ at: nowMs, late: nowMs - seq * FRAME_MS });
      const cutoff = nowMs - SPREAD_WINDOW_MS;
      while (this.lateness.length && this.lateness[0].at < cutoff) this.lateness.shift();
    }
    if (this.underrunBoost > 0 && nowMs > this.underrunExpireMs) {
      this.underrunBoost -= 1;
      this.underrunExpireMs = nowMs + UNDERRUN_HOLD_MS;
    }
    this._recomputeTarget();
  }

  _recomputeTarget() {
    let base = this.minFrames;
    if (this.lateness.length) {
      let minLate = Infinity;
      for (const s of this.lateness) if (s.late < minLate) minLate = s.late;
      const rel = this.lateness.map((s) => s.late - minLate).sort((a, b) => a - b);
      const idx = Math.min(rel.length - 1, Math.floor(LATE_PERCENTILE * (rel.length - 1)));
      base = Math.max(this.minFrames, Math.min(this.maxFrames, Math.ceil(rel[idx] / FRAME_MS)));
    }
    this.targetFrames = Math.max(this.minFrames, Math.min(this.maxFrames, base + this.underrunBoost));
  }

  // Add one frame of 160 Float32 samples. seq and nowMs are optional but
  // should be given in real use (they drive loss detection and spread stats).
  push(samples, seq = null, nowMs = null) {
    if (!samples) return false;
    // The relay sends a 16-bit sequence that wraps every 65,536 frames
    // (~21.85 minutes at 20 ms). Unwrap it once here into a growing number
    // using the signed 16-bit difference from the last accepted frame, so
    // expectedSeq, lastSeq, loss counts and the queue all stay ordinary
    // increasing numbers. Duplicates and old frames map below lastSeq and are
    // refused by the checks below.
    let rawSeq = null;
    if (seq != null) {
      rawSeq = seq & 0xffff;
      if (this.rawSeq != null) {
        const delta = ((rawSeq - this.rawSeq + 32768) & 0xffff) - 32768;
        seq = this.lastSeq + delta;
      }
    }
    // Already played, concealed, dropped on purpose or duplicate: refuse.
    if (seq != null && ((this.expectedSeq != null && seq < this.expectedSeq) || (this.lastSeq != null && seq <= this.lastSeq))) {
      return false;
    }
    if (seq != null) {
      if (this.rawSeq == null) this.rawSeq = rawSeq;
      this.lastSeq = seq;
      this.rawSeq = rawSeq;
    }
    if (this.expectedSeq == null && seq != null) this.expectedSeq = seq;
    this._recordArrival(seq, nowMs);
    this.queue.push({ seq, samples: copyFrame(samples), rms: frameRms(samples) });
    this.received += 1;

    // Never hold more than the maximum delay; drop the oldest sound.
    while (this.queue.length > this.maxFrames) {
      const gone = this.queue.shift();
      this.dropped += 1;
      if (this.expectedSeq != null && gone.seq != null && this.expectedSeq <= gone.seq) {
        this.expectedSeq = gone.seq + 1;
      }
    }
    return true;
  }

  _conceal() {
    const out = new Float32Array(FRAME_SAMPLES);
    this.concealed += 1;
    if (this.lastFrame && this.concealStage < 6) {
      const g0 = this.gain;
      const g1 = this.gain * 0.5;
      for (let i = 0; i < FRAME_SAMPLES; i++) {
        out[i] = this.lastFrame[i] * (g0 + (g1 - g0) * (i / FRAME_SAMPLES));
      }
      this.gain = g1;
    }
    this.concealStage += 1;
    return out;
  }

  // Once the queue has stayed over target for a full second, drop the
  // quietest queued frame, at most one every 200 ms. Runs before a pull, so
  // keep one frame above target to leave the target queued after the pull.
  _trim(nowMs) {
    if (nowMs == null) return;
    if (this.queue.length <= this.targetFrames) {
      this.overSince = null;
      return;
    }
    if (this.overSince == null) this.overSince = nowMs;
    if (nowMs - this.overSince < TRIM_AFTER_MS || nowMs - this.lastTrimMs < TRIM_INTERVAL_MS) return;
    if (this.queue.length <= this.targetFrames + 1) return;
    let best = 0;
    for (let i = 1; i < this.queue.length; i++) {
      if (this.queue[i].rms < this.queue[best].rms) best = i;
    }
    const gone = this.queue.splice(best, 1)[0];
    this.trimmed += 1;
    this.lastTrimMs = nowMs;
    if (gone.seq != null) {
      if (best === 0) this.expectedSeq = Math.max(this.expectedSeq ?? 0, gone.seq + 1);
      else this.skipped += 1;
    }
  }

  // Return the next 20 ms of audio to play, or null if playback has not
  // started yet (still filling the first target).
  pull() {
    if (!this.primed) {
      // On the very first fill the worklet asks for two 20 ms frames, so prime
      // with those two frames on top of the target; after an underrun the
      // worklet already holds a concealed frame and refills at target.
      const need = this.started
        ? this.targetFrames
        : Math.min(this.maxFrames, this.targetFrames + PRIME_PREFETCH_FRAMES);
      if (this.queue.length >= need) this.primed = true;
      else if (!this.started) return null;
      else return this._conceal();
    }

    if (this.started) this._trim(this.lastArrivalMs);

    if (this.queue.length === 0) {
      // Ran dry while playing: grow the buffer at once and conceal the gap.
      this.underruns += 1;
      this._growTarget();
      this.primed = false;
      if (!this.started) return null;
      return this._conceal();
    }

    const head = this.queue[0];
    if (this.expectedSeq != null && head.seq != null) {
      // Frames dropped on purpose ahead of the queue are skipped silently;
      // genuinely missing frames are concealed.
      while (head.seq > this.expectedSeq && this.skipped > 0) {
        this.skipped -= 1;
        this.expectedSeq += 1;
      }
      if (head.seq > this.expectedSeq) {
        this.lost += 1;
        this.expectedSeq += 1;
        return this._conceal();
      }
    }

    this.queue.shift();
    this.expectedSeq = head.seq != null ? head.seq + 1 : this.expectedSeq;
    this.started = true;
    this.lastFrame = head.samples;
    this.concealStage = 0;
    this.gain = 1;
    this.played += 1;
    return head.samples;
  }
}
