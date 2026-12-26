// Browser softphone playback worklet.
// Plays 8 kHz mono frames sent from the main thread. Each 160-sample frame is
// resampled to the AudioContext rate into a pre-allocated circular buffer using
// cross-frame linear interpolation so the real-time audio thread performs zero
// per-frame allocations and avoids 50 Hz frame-boundary step discontinuities.

class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 8000;
    // Fixed 1-second circular buffer: eliminates dynamic allocations/GC on the audio thread.
    this.capacity = Math.max(4096, Math.ceil(sampleRate));
    this.ring = new Float32Array(this.capacity);
    this.readIdx = 0;
    this.writeIdx = 0;
    this.count = 0;
    this.carry = 0;
    this.hasPrev = false;
    this.prevSample = 0;
    this.lastNeedFrame = -1;
    this.frames = 0;
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === "frame" && msg.samples && msg.samples.length) {
        this._appendFrame(msg.samples);
      } else if (msg.type === "reset") {
        this.readIdx = 0;
        this.writeIdx = 0;
        this.count = 0;
        this.carry = 0;
        this.hasPrev = false;
        this.prevSample = 0;
        this.lastNeedFrame = -1;
      }
    };
  }

  _pushSample(value) {
    if (this.count >= this.capacity) {
      // Ring full: advance read pointer to drop oldest sample rather than allocating.
      this.readIdx = (this.readIdx + 1) % this.capacity;
      this.count = this.capacity - 1;
    }
    this.ring[this.writeIdx] = value;
    this.writeIdx = (this.writeIdx + 1) % this.capacity;
    this.count += 1;
  }

  _appendFrame(frame) {
    const len = frame.length;
    const step = 1 / this.ratio;
    let pos = this.carry;
    // Interpolate smoothly from the previous frame's final sample across the
    // boundary (positions < 0) and within the current frame (0 <= pos < len).
    while (pos < len) {
      let sample;
      if (pos < 0) {
        const frac = pos + 1;
        const a = this.hasPrev ? this.prevSample : frame[0];
        sample = a + (frame[0] - a) * frac;
      } else {
        const i = Math.floor(pos);
        const frac = pos - i;
        const a = frame[i];
        if (i + 1 < len) {
          sample = a + (frame[i + 1] - a) * frac;
        } else {
          // Stop just before the final sample's right-hand interval so the next
          // frame can interpolate cleanly from frame[len - 1] to nextFrame[0].
          break;
        }
      }
      this._pushSample(sample);
      pos += step;
    }
    this.prevSample = frame[len - 1];
    this.hasPrev = true;
    this.carry = pos - len;
  }

  _maybeNeed() {
    const target = sampleRate * 0.03; // keep about 30 ms queued locally
    const gap = sampleRate * 0.010;
    if (this.count < target && (this.lastNeedFrame < 0 || this.frames - this.lastNeedFrame >= gap)) {
      this.lastNeedFrame = this.frames;
      this.port.postMessage({ type: "need", buffered: this.count });
    }
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    if (!output || !output[0]) return true;
    const quantum = output[0].length;
    this._maybeNeed();
    const channels = output.length;
    const available = Math.min(quantum, this.count);
    for (let i = 0; i < available; i++) {
      const s = this.ring[this.readIdx];
      this.readIdx = (this.readIdx + 1) % this.capacity;
      for (let c = 0; c < channels; c++) output[c][i] = s;
    }
    this.count -= available;
    if (available < quantum) {
      for (let c = 0; c < channels; c++) output[c].fill(0, available, quantum);
    }
    this.frames += quantum;
    return true;
  }
}

registerProcessor("cc-playback", PlaybackProcessor);
