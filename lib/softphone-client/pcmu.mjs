// G.711 PCMU (mu-law), 8 kHz mono. Pure functions; no browser globals.

export const BIAS = 0x84;
export const CLIP = 32635;

// Linear 16-bit PCM sample (-32768..32767) -> one mu-law byte.
export function encodeSample(sample) {
  let s = sample | 0;
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exp = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exp > 0; exp--, mask >>= 1) {}
  const mant = (s >> (exp + 3)) & 0x0f;
  return ~(sign | (exp << 4) | mant) & 0xff;
}

// One mu-law byte -> Float32 sample (-1..1).
export function decodeSample(byte) {
  return DECODE_FLOAT[byte & 0xff];
}

const DECODE_INT = new Int16Array(256);
const DECODE_FLOAT = new Float32Array(256);
for (let u = 0; u < 256; u++) {
  const b = ~u & 0xff;
  const sign = b & 0x80;
  const exp = (b >> 4) & 0x07;
  const mant = b & 0x0f;
  let s = ((mant << 3) + BIAS) << exp;
  s -= BIAS;
  const value = sign ? -s : s;
  DECODE_INT[u] = value;
  DECODE_FLOAT[u] = value / 32768;
}

export function decodeInt(byte) {
  return DECODE_INT[byte & 0xff];
}

// Float32 samples (-1..1) -> mu-law bytes.
export function encodePcmu(samples) {
  const out = new Uint8Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    let v = samples[i];
    if (v > 1) v = 1;
    else if (v < -1) v = -1;
    const linear = v < 0 ? Math.round(v * 32768) : Math.round(v * 32767);
    out[i] = encodeSample(linear);
  }
  return out;
}

// Mu-law bytes -> Float32 samples (-1..1).
export function decodePcmu(bytes) {
  const out = new Float32Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) out[i] = DECODE_FLOAT[bytes[i] & 0xff];
  return out;
}

// A mu-law byte that decodes to digital silence.
export const SILENCE_BYTE = encodeSample(0);
