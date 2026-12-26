// Staff speech level for what the caller hears.
// The browser microphone already enables automaticGainControl, so this is one
// fixed +3 dB gain with a continuous soft-knee limiter (no second AGC, no
// clipping, no look-ahead delay). Applied in relay core at one place only.
import { SOUND_FRAME_BYTES, encodeUlawInt16, ulawFrameToPcm } from "./contract.mjs";

export const STAFF_GAIN_DB = 3;
export const STAFF_GAIN = 10 ** (STAFF_GAIN_DB / 20);
// Soft limiter: linear below the knee, smoothly approaches the ceiling above.
// The ceiling stays below PCMU full scale so no encoded sample ever clips.
export const LIMITER_KNEE = 0.72 * 32767;
export const LIMITER_CEILING = 0.95 * 32767;
const SOFT_RANGE = LIMITER_CEILING - LIMITER_KNEE;

export function boostStaffFrame(frame) {
  if (!frame || frame.length !== SOUND_FRAME_BYTES) return frame;
  const pcm = ulawFrameToPcm(frame);
  const out = Buffer.alloc(SOUND_FRAME_BYTES);
  for (let i = 0; i < SOUND_FRAME_BYTES; i++) {
    const x = pcm[i] * STAFF_GAIN;
    const level = x < 0 ? -x : x;
    let y = x;
    if (level > LIMITER_KNEE) {
      const limited = LIMITER_KNEE + SOFT_RANGE * Math.tanh((level - LIMITER_KNEE) / SOFT_RANGE);
      y = x < 0 ? -limited : limited;
    }
    out[i] = encodeUlawInt16(Math.round(y));
  }
  return out;
}
