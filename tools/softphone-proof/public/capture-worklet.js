// Capture AudioWorklet: mono mic -> resample to 8 kHz -> G.711 PCMU -> 20 ms (160 byte) frames.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.step = sampleRate / 8000;
    this.pos = 0;
    this.history = 0;
    this.outBuf = new Uint8Array(160);
    this.outLen = 0;
  }

  encodeSample(v) {
    let sample = Math.max(-1, Math.min(1, v));
    sample = sample < 0 ? Math.round(sample * 32768) : Math.round(sample * 32767);
    let sign = (sample >> 8) & 0x80;
    if (sign) sample = -sample;
    if (sample > 32635) sample = 32635;
    sample += 0x84;
    let exp = 7;
    for (let mask = 0x4000; (sample & mask) === 0 && exp > 0; exp--, mask >>= 1) { /* find exponent */ }
    const mant = (sample >> (exp + 3)) & 0x0f;
    return (~(sign | (exp << 4) | mant)) & 0xff;
  }

  process(inputs, outputs) {
    const input = inputs[0];
    const ch0 = input && input[0];
    if (!ch0) return true;
    const L = ch0.length;
    let mono = ch0;
    if (input.length > 1) {
      mono = new Float32Array(L);
      for (let c = 0; c < input.length; c++) {
        const ch = input[c];
        for (let i = 0; i < L; i++) mono[i] += ch[i] / input.length;
      }
    }
    let pos = this.pos;
    while (pos < L - 1) {
      const k = Math.floor(pos);
      const frac = pos - k;
      const s0 = k < 0 ? this.history : mono[k];
      const s1 = k + 1 >= L ? mono[L - 1] : mono[k + 1];
      const v = s0 + (s1 - s0) * frac;
      this.outBuf[this.outLen++] = this.encodeSample(v);
      if (this.outLen === 160) {
        this.port.postMessage({ type: "frame", data: this.outBuf });
        this.outBuf = new Uint8Array(160);
        this.outLen = 0;
      }
      pos += this.step;
    }
    this.pos = pos - L;
    this.history = mono[L - 1];
    const out = outputs[0] && outputs[0][0];
    if (out) out.fill(0);
    return true;
  }
}

registerProcessor("capture-processor", CaptureProcessor);
