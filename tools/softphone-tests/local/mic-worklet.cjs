// Audio worklet for the local fixture app only: turns microphone audio into
// 20 ms (160 sample) 8 kHz frames and posts them to the page.
class MicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.frameSamples = Math.round(sampleRate * 0.02);
    this.buf = new Float32Array(this.frameSamples);
    this.fill = 0;
  }
  process(inputs) {
    const input = inputs[0];
    const ch = input && input[0];
    if (!ch) return true;
    for (let i = 0; i < ch.length; i++) {
      this.buf[this.fill++] = ch[i];
      if (this.fill === this.frameSamples) {
        const out = new Float32Array(160);
        for (let n = 0; n < 160; n++) {
          const a = Math.floor((n * this.frameSamples) / 160);
          const b = Math.max(a + 1, Math.floor(((n + 1) * this.frameSamples) / 160));
          let sum = 0;
          let count = 0;
          for (let j = a; j < b && j < this.frameSamples; j++) {
            sum += this.buf[j];
            count++;
          }
          out[n] = count ? sum / count : 0;
        }
        this.port.postMessage(out, [out.buffer]);
        this.fill = 0;
      }
    }
    return true;
  }
}
registerProcessor("mic-processor", MicProcessor);
