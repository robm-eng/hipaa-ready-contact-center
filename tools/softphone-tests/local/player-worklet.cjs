// Audio worklet for the local fixture app only: plays 8 kHz PCMU-decoded
// frames received from the relay, with a two-frame jitter prebuffer.
class PlayerProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.cur = null;
    this.pos = 0;
    this.started = false;
    this.port.onmessage = (event) => {
      const data = event.data;
      if (data && data.type === "audio" && data.samples) {
        this.queue.push(data.samples);
        if (this.queue.length > 30) this.queue.splice(0, this.queue.length - 30);
      } else if (data && data.type === "reset") {
        this.queue.length = 0;
        this.cur = null;
        this.pos = 0;
        this.started = false;
      }
    };
  }
  process(inputs, outputs) {
    const out = outputs[0][0];
    if (!out) return true;
    const step = 8000 / sampleRate;
    for (let i = 0; i < out.length; i++) {
      if (!this.cur) {
        if (!this.started) {
          if (this.queue.length >= 2) {
            this.started = true;
            this.cur = this.queue.shift();
            this.pos = 0;
          } else {
            out[i] = 0;
            continue;
          }
        } else {
          this.cur = this.queue.shift() || null;
          this.pos = 0;
          if (!this.cur) {
            out[i] = 0;
            continue;
          }
        }
      }
      const i0 = Math.floor(this.pos);
      const i1 = Math.min(this.cur.length - 1, i0 + 1);
      const frac = this.pos - i0;
      out[i] = (this.cur[i0] ?? 0) * (1 - frac) + (this.cur[i1] ?? 0) * frac;
      this.pos += step;
      if (this.pos >= this.cur.length) {
        this.cur = null;
        this.pos = 0;
      }
    }
    return true;
  }
}
registerProcessor("player-processor", PlayerProcessor);
