// Browser softphone capture worklet.
// Collects the microphone signal into ~10 ms mono blocks for the main thread
// and reports a level. Mute is applied here, first: when muted no sound is
// sent at all, even before the network hears about it.

const BLOCK_SIZE = 480; // 10 ms at 48 kHz; any size works for the resampler

class CaptureProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.muted = false;
    this.buffer = new Float32Array(BLOCK_SIZE);
    this.filled = 0;
    this.port.onmessage = (event) => {
      const msg = event.data;
      if (!msg) return;
      if (msg.type === "mute") {
        this.muted = Boolean(msg.on);
        this.filled = 0;
        if (this.muted) this.port.postMessage({ type: "level", value: 0 });
      } else if (msg.type === "reset") {
        this.filled = 0;
      }
    };
  }

  process(inputs, outputs) {
    const output = outputs[0];
    if (output && output[0]) output[0].fill(0);
    if (this.muted) return true;
    const channel = inputs[0] && inputs[0][0];
    if (!channel || channel.length === 0) return true;
    let offset = 0;
    while (offset < channel.length) {
      const take = Math.min(BLOCK_SIZE - this.filled, channel.length - offset);
      this.buffer.set(channel.subarray(offset, offset + take), this.filled);
      this.filled += take;
      offset += take;
      if (this.filled >= BLOCK_SIZE) {
        const block = this.buffer;
        let sum = 0;
        for (let i = 0; i < block.length; i++) sum += block[i] * block[i];
        this.buffer = new Float32Array(BLOCK_SIZE);
        this.filled = 0;
        this.port.postMessage(
          { type: "block", samples: block, level: Math.sqrt(sum / block.length) },
          [block.buffer],
        );
      }
    }
    return true;
  }
}

registerProcessor("cc-capture", CaptureProcessor);
