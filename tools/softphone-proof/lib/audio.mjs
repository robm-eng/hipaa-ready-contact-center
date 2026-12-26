// Audio helpers for the proof harness: WAV read/write, resample to 8 kHz, G.711 PCMU.
import fs from "node:fs";

export function ulawEncodeInt16(sample) {
  let sign = (sample >> 8) & 0x80;
  let s = sign ? -sample : sample;
  if (s > 32635) s = 32635;
  s += 0x84;
  let exp = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exp > 0; exp--, mask >>= 1) { /* find exponent */ }
  const mant = (s >> (exp + 3)) & 0x0f;
  return (~(sign | (exp << 4) | mant)) & 0xff;
}

const DECODE_TABLE = new Int16Array(256);
for (let u = 0; u < 256; u++) {
  const b = ~u & 0xff;
  const sign = b & 0x80;
  const exp = (b >> 4) & 0x07;
  const mant = b & 0x0f;
  let s = ((mant << 3) + 0x84) << exp;
  s -= 0x84;
  DECODE_TABLE[u] = sign ? -s : s;
}

export function ulawDecodeInt16(byte) {
  return DECODE_TABLE[byte & 0xff];
}

export function readWavPcm16(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a RIFF/WAVE file: " + file);
  }
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const body = off + 8;
    if (id === "fmt ") {
      fmt = {
        audioFormat: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bitsPerSample: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      data = buf.subarray(body, Math.min(buf.length, body + size));
    }
    off = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error("missing fmt or data chunk");
  if (fmt.audioFormat !== 1 || fmt.bitsPerSample !== 16) throw new Error(`unsupported wav format ${fmt.audioFormat}/${fmt.bitsPerSample}`);
  const channels = fmt.channels;
  const frames = Math.floor(data.length / (2 * channels));
  const samples = new Int16Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += data.readInt16LE((i * channels + c) * 2);
    samples[i] = Math.round(sum / channels);
  }
  return { sampleRate: fmt.sampleRate, channels, samples };
}

export function resampleTo8k(samples, inRate) {
  if (inRate === 8000) return Int16Array.from(samples);
  const ratio = inRate / 8000;
  const outLen = Math.floor(samples.length / ratio);
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.floor(pos);
    const frac = pos - i0;
    const s0 = samples[Math.min(i0, samples.length - 1)];
    const s1 = samples[Math.min(i0 + 1, samples.length - 1)];
    out[i] = Math.round(s0 + (s1 - s0) * frac);
  }
  return out;
}

export function encodeUlawFrames(pcm8k) {
  const frames = [];
  for (let off = 0; off < pcm8k.length; off += 160) {
    const frame = Buffer.alloc(160, 0xff);
    for (let i = 0; i < 160 && off + i < pcm8k.length; i++) frame[i] = ulawEncodeInt16(pcm8k[off + i]);
    frames.push(frame);
  }
  return frames;
}

export function decodeUlawToPcm16(ulawBytes) {
  const out = new Int16Array(ulawBytes.length);
  for (let i = 0; i < ulawBytes.length; i++) out[i] = DECODE_TABLE[ulawBytes[i] & 0xff];
  return out;
}

export function writeWav8kFromUlaw(file, ulawBytes) {
  const pcm = decodeUlawToPcm16(ulawBytes);
  const dataSize = pcm.length * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt32LE(16000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < pcm.length; i++) buf.writeInt16LE(pcm[i], 44 + i * 2);
  fs.writeFileSync(file, buf);
  return pcm.length;
}

export function wavFileToUlawFrames(file) {
  const { sampleRate, samples } = readWavPcm16(file);
  const pcm8k = resampleTo8k(samples, sampleRate);
  return encodeUlawFrames(pcm8k);
}

export function summarize(list) {
  if (!list || !list.length) return { count: 0, medianMs: null, p95Ms: null, worstMs: null, minMs: null };
  const sorted = list.slice().sort((a, b) => a - b);
  const pick = (p) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  return {
    count: sorted.length,
    minMs: Number(sorted[0].toFixed(2)),
    medianMs: Number(sorted[Math.floor(sorted.length / 2)].toFixed(2)),
    p95Ms: Number(pick(0.95).toFixed(2)),
    worstMs: Number(sorted[sorted.length - 1].toFixed(2)),
  };
}
