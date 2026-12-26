// Playback AudioWorklet: G.711 PCMU 8 kHz frames -> small jitter buffer -> device rate.
// Starts at 60 ms (3 frames); caps at 160 ms (8 frames) and drops old audio down to 60 ms.
const FRAME = 160;
const FRAME_MS = 20;
const START_FRAMES = 3; // 60 ms
const MAX_FRAMES = 8; // 160 ms

const DECODE = new Float32Array(256);
for (let u = 0; u < 256; u++) {
  const b = ~u & 0xff;
  const sign = b & 0x80;
  const exp = (b >> 4) & 0x07;
  const mant = b & 0x0f;
  let sample = ((mant << 3) + 0x84) << exp;
  sample -= 0x84;
  DECODE[u] = (sign ? -sample : sample) / 32768;
}

class PlaybackProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.queue = [];
    this.cur = null;
    this.curPos = 0;
    this.playing = false;
    this.step8k = 8000 / sampleRate;
    this.stallUntil = 0;
    this.stallCount = 0;
    this.playedNotified = false;
    this.resetStats();
    this.port.onmessage = (e) => this.onMessage(e.data);
  }

  resetStats() {
    this.delays = [];
    this.received = 0;
    this.played = 0;
    this.dropped = 0;
    this.depthMaxMs = 0;
  }

  onMessage(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "frame") {
      const bytes = msg.data;
      if (!bytes || !bytes.length) return;
      for (let off = 0; off + FRAME <= bytes.length; off += FRAME) {
        const samples = new Float32Array(FRAME);
        for (let i = 0; i < FRAME; i++) samples[i] = DECODE[bytes[off + i]];
        this.queue.push({ samples, recvTime: currentTime });
        this.received += 1;
      }
      return;
    }
    if (msg.type === "stall") {
      const ms = Math.max(0, Number(msg.ms) || 0);
      this.stallUntil = Math.max(this.stallUntil, currentTime + ms / 1000);
      this.stallCount += 1;
      return;
    }
    if (msg.type === "resetStats") { this.resetStats(); return; }
    if (msg.type === "resetPipeline") {
      this.queue = [];
      this.cur = null;
      this.curPos = 0;
      this.playing = false;
      return;
    }
    if (msg.type === "stats") {
      this.postStats(msg.id);
    }
  }

  trimQueue() {
    // Over the cap, or while the output is stalled: drop old audio and keep the
    // newest START_FRAMES (60 ms) so delay returns to baseline instead of staying long.
    if (this.queue.length > MAX_FRAMES || currentTime < this.stallUntil) {
      while (this.queue.length > START_FRAMES) {
        this.queue.shift();
        this.dropped += 1;
      }
    }
  }

  trackDepth() {
    const d = this.queue.length * FRAME_MS;
    if (d > this.depthMaxMs) this.depthMaxMs = d;
  }

  recordDelay() {
    if (!this.cur) return;
    const d = Math.max(0, (currentTime - this.cur.recvTime) * 1000);
    this.delays.push(d);
    if (this.delays.length > 5000) this.delays.shift();
  }

  nextFrame() {
    const f = this.queue.shift();
    if (!f) {
      this.playing = false;
      this.cur = null;
      return false;
    }
    this.cur = f;
    this.curPos = 0;
    this.played += 1;
    this.recordDelay();
    if (!this.playedNotified) {
      this.playedNotified = true;
      this.port.postMessage({ type: "playing", wall: Date.now() });
    }
    return true;
  }

  process(inputs, outputs) {
    const out = outputs[0] && outputs[0][0];
    if (!out) return true;
    this.trackDepth();
    this.trimQueue();
    const stalled = currentTime < this.stallUntil;
    if (!this.playing && !this.cur && this.queue.length >= START_FRAMES) {
      this.playing = true;
      this.nextFrame();
    }
    for (let i = 0; i < out.length; i++) {
      if (stalled) {
        // Simulated output stall: emit silence, do not drain or advance the buffer.
        out[i] = 0;
        continue;
      }
      if (!this.playing && !this.cur && this.queue.length >= START_FRAMES) {
        this.playing = true;
        this.nextFrame();
      }
      if (!this.playing || !this.cur) {
        out[i] = 0;
        continue;
      }
      if (this.curPos >= FRAME) {
        if (!this.nextFrame()) {
          out[i] = 0;
          continue;
        }
      }
      const pos = this.curPos;
      const i0 = Math.floor(pos);
      const frac = pos - i0;
      const s0 = this.cur.samples[i0];
      const s1 = i0 + 1 < FRAME ? this.cur.samples[i0 + 1] : s0;
      out[i] = s0 + (s1 - s0) * frac;
      this.curPos += this.step8k;
    }
    return true;
  }

  postStats(id) {
    const arr = this.delays.slice().sort((a, b) => a - b);
    const pick = (p) => (arr.length ? arr[Math.min(arr.length - 1, Math.max(0, Math.ceil(p * arr.length) - 1))] : null);
    const median = arr.length ? arr[Math.floor(arr.length / 2)] : null;
    const depthNowMs = this.queue.length * FRAME_MS;
    this.port.postMessage({
      type: "statsResult",
      id,
      stats: {
        delayCount: arr.length,
        delayMedianMs: median,
        delayP95Ms: pick(0.95),
        delayWorstMs: arr.length ? arr[arr.length - 1] : null,
        depthNowMs,
        depthMaxMs: this.depthMaxMs,
        droppedFrames: this.dropped,
        receivedFrames: this.received,
        playedFrames: this.played,
        queueFrames: this.queue.length,
        playing: this.playing,
        stalled: currentTime < this.stallUntil,
        sampleRate,
        stallCount: this.stallCount,
      },
    });
  }
}

registerProcessor("playback-processor", PlaybackProcessor);
