// G.711 PCMU codec, WAV helpers and loudness measurement for the softphone tests.
// Sound format everywhere: PCMU, 8 kHz, mono, 20 ms = 160 bytes.
"use strict";
const fs = require("node:fs");

const FRAME_BYTES = 160;
const FRAME_MS = 20;

// ---- G.711 mu-law tables ------------------------------------------------
function linearToUlaw(sample) {
  let sign = sample < 0 ? 0x80 : 0;
  let mag = sample < 0 ? -sample : sample;
  if (mag > 32635) mag = 32635;
  mag += 0x84;
  let exponent = 7;
  for (let mask = 0x4000; (mag & mask) === 0 && exponent > 0; exponent--, mask >>= 1) {}
  const mantissa = (mag >> (exponent + 3)) & 0x0f;
  return (~(sign | (exponent << 4) | mantissa)) & 0xff;
}

const ENCODE_TABLE = new Uint8Array(65536);
for (let i = 0; i < 65536; i++) {
  const s = i >= 32768 ? i - 65536 : i;
  ENCODE_TABLE[i] = linearToUlaw(s);
}

const DECODE_TABLE = new Int16Array(256);
for (let u = 0; u < 256; u++) {
  const inv = ~u & 0xff;
  const sign = inv & 0x80;
  const exponent = (inv >> 4) & 0x07;
  const mantissa = inv & 0x0f;
  let sample = ((mantissa << 3) + 0x84) << exponent;
  sample -= 0x84;
  DECODE_TABLE[u] = sign ? -sample : sample;
}

function encodeUlaw(int16) {
  const out = new Uint8Array(int16.length);
  for (let i = 0; i < int16.length; i++) {
    out[i] = ENCODE_TABLE[int16[i] & 0xffff];
  }
  return out;
}

function decodeUlaw(bytes) {
  const out = new Int16Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = DECODE_TABLE[bytes[i] & 0xff];
  return out;
}

function silenceFrame() {
  const frame = Buffer.alloc(FRAME_BYTES);
  frame.fill(0xff);
  return frame;
}

function floatToInt16(samples) {
  const out = new Int16Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    out[i] = Math.round(v * 32767);
  }
  return out;
}

function floatToPcmu(samples) {
  return Buffer.from(encodeUlaw(floatToInt16(samples)));
}

function pcmuToFloat(bytes) {
  const i16 = decodeUlaw(bytes);
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = i16[i] / 32768;
  return out;
}

function mixPcmu(frames) {
  const present = frames.filter(Boolean);
  if (present.length === 0) return null;
  if (present.length === 1) return Buffer.from(present[0]);
  const len = Math.min(...present.map((f) => f.length));
  const out = Buffer.alloc(len);
  for (let i = 0; i < len; i++) {
    let sum = 0;
    for (const f of present) sum += DECODE_TABLE[f[i] & 0xff];
    if (sum > 32767) sum = 32767;
    if (sum < -32768) sum = -32768;
    out[i] = ENCODE_TABLE[sum & 0xffff];
  }
  return out;
}

// ---- WAV ----------------------------------------------------------------
function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Not a WAV file: " + file);
  }
  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      data = buf.subarray(body, body + Math.min(size, buf.length - body));
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error("WAV missing fmt or data: " + file);
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error("Only 16-bit PCM WAV supported: " + file);
  const channels = fmt.channels;
  const frames = Math.floor(data.length / (2 * channels));
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += data.readInt16LE((i * channels + c) * 2);
    out[i] = sum / channels / 32768;
  }
  return { sampleRate: fmt.sampleRate, channels, samples: out };
}

function writeWav(file, samples, sampleRate) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const v = Math.max(-1, Math.min(1, samples[i]));
    data.writeInt16LE(Math.round(v * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  fs.writeFileSync(file, Buffer.concat([header, data]));
}


function parseWavChannels(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Not a WAV buffer");
  }
  let offset = 12;
  let fmt = null;
  let data = null;
  while (offset + 8 <= buf.length) {
    const id = buf.toString("ascii", offset, offset + 4);
    const size = buf.readUInt32LE(offset + 4);
    const body = offset + 8;
    if (id === "fmt ") {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === "data") {
      data = buf.subarray(body, body + Math.min(size, buf.length - body));
    }
    offset = body + size + (size % 2);
  }
  if (!fmt || !data) throw new Error("WAV missing fmt or data");
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error("Only 16-bit PCM WAV supported");
  const ch = Math.max(1, fmt.channels);
  const frames = Math.floor(data.length / (2 * ch));
  const channels = Array.from({ length: ch }, () => new Float32Array(frames));
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) channels[c][i] = data.readInt16LE((i * ch + c) * 2) / 32768;
  }
  return { sampleRate: fmt.sampleRate, channels: ch, channelData: channels };
}

function writeWavBuffer(samples, sampleRate) {
  return writeWavChannelsBuffer([samples], sampleRate);
}

function writeWavChannelsBuffer(channels, sampleRate) {
  const ch = Math.max(1, channels.length);
  const frames = channels[0].length;
  const data = Buffer.alloc(frames * ch * 2);
  for (let i = 0; i < frames; i++) {
    for (let c = 0; c < ch; c++) {
      const v = Math.max(-1, Math.min(1, channels[c][i] || 0));
      data.writeInt16LE(Math.round(v * 32767), (i * ch + c) * 2);
    }
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0, "ascii");
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8, "ascii");
  header.write("fmt ", 12, "ascii");
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(ch, 22);
  header.writeUInt32LE(sampleRate, 24);
  header.writeUInt32LE(sampleRate * 2 * ch, 28);
  header.writeUInt16LE(2 * ch, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36, "ascii");
  header.writeUInt32LE(data.length, 40);
  return Buffer.concat([header, data]);
}

function writeWavChannels(file, channels, sampleRate) {
  fs.writeFileSync(file, writeWavChannelsBuffer(channels, sampleRate));
}

// Resample with linear interpolation (fine for speech and tones in tests).
function resample(samples, fromRate, toRate) {
  if (fromRate === toRate) return Float32Array.from(samples);
  const ratio = toRate / fromRate;
  const length = Math.max(1, Math.round(samples.length * ratio));
  const out = new Float32Array(length);
  for (let i = 0; i < length; i++) {
    const src = i / ratio;
    const i0 = Math.floor(src);
    const i1 = Math.min(samples.length - 1, i0 + 1);
    const frac = src - i0;
    out[i] = (samples[i0] ?? 0) * (1 - frac) + (samples[i1] ?? 0) * frac;
  }
  return out;
}

// Encode a 48k/16k WAV into 8 kHz PCMU 160-byte frames (20 ms each).
function wavToPcmuFrames(file) {
  const wav = readWav(file);
  const at8k = resample(wav.samples, wav.sampleRate, 8000);
  const pcmu = floatToPcmu(at8k);
  const frames = [];
  for (let i = 0; i + FRAME_BYTES <= pcmu.length; i += FRAME_BYTES) {
    frames.push(Buffer.from(pcmu.subarray(i, i + FRAME_BYTES)));
  }
  return frames;
}

// ---- Loudness -----------------------------------------------------------
function windowRmsDb(samples, sampleRate, windowMs = 100) {
  const size = Math.max(1, Math.round((sampleRate * windowMs) / 1000));
  const windows = [];
  for (let i = 0; i + size <= samples.length; i += size) {
    let sum = 0;
    for (let j = 0; j < size; j++) {
      const v = samples[i + j];
      sum += v * v;
    }
    const rms = Math.sqrt(sum / size);
    windows.push({ startSample: i, db: rms > 1e-9 ? 20 * Math.log10(rms) : -120 });
  }
  return windows;
}

function frameRmsDb(pcmuFrames) {
  const out = [];
  for (const frame of pcmuFrames) {
    if (!frame || frame.length < FRAME_BYTES) continue;
    const f = pcmuToFloat(frame.subarray(0, FRAME_BYTES));
    let sum = 0;
    for (let i = 0; i < f.length; i++) sum += f[i] * f[i];
    const rms = Math.sqrt(sum / f.length);
    out.push(rms > 1e-9 ? 20 * Math.log10(rms) : -120);
  }
  return out;
}

// Loudest 100 ms window (dBFS) inside a slice [fromMs, toMs) of recorded frames.
function loudestDbInWindow(dbPerFrame, fromMs, toMs) {
  const a = Math.max(0, Math.floor(fromMs / FRAME_MS));
  const b = Math.min(dbPerFrame.length, Math.ceil(toMs / FRAME_MS));
  let max = -120;
  for (let i = a; i < b; i++) if (dbPerFrame[i] > max) max = dbPerFrame[i];
  return max;
}

module.exports = {
  FRAME_BYTES,
  FRAME_MS,
  encodeUlaw,
  decodeUlaw,
  floatToPcmu,
  pcmuToFloat,
  mixPcmu,
  silenceFrame,
  readWav,
  writeWav,
  parseWavChannels,
  writeWavBuffer,
  writeWavChannelsBuffer,
  writeWavChannels,
  resample,
  wavToPcmuFrames,
  windowRmsDb,
  frameRmsDb,
  loudestDbInWindow,
};
