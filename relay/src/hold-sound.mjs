// Hold and waiting music heard by the caller.
// One small module with one function: makeHoldFrame(index) returns the 20 ms
// PCMU frame for that position in the loop. The tune is built once at load;
// nothing is made per call or per frame.
import { SOUND_FRAME_BYTES, encodeUlawInt16 } from "./contract.mjs";

export const HOLD_LOOP_FRAMES = 800; // 16 s at 20 ms per frame

const SAMPLE_RATE = 8000;
const FRAME_SAMPLES = SOUND_FRAME_BYTES; // 160 samples = 20 ms
const AMPLITUDE = 0.08; // peaks at 0.08; average about 12 dB below staff speech (-13.5 dB)
const SECOND_HARMONIC = 0.08; // a little warmth; stays soft like a sine
const PEAK_NORMALIZE = 1 + SECOND_HARMONIC;
const ATTACK_SAMPLES = 64; // 8 ms soft attack
const RELEASE_SAMPLES = 240; // 30 ms soft release

// Our own short tune, step = 10 frames (200 ms). "-" holds the note before it.
const MELODY = [
  "E5", "G5", "A5", "G5", "E5", "D5", "C5", "-",
  "E5", "G5", "C6", "A5", "G5", "E5", "D5", "-",
  "D5", "E5", "G5", "E5", "D5", "C5", "A4", "-",
  "C5", "D5", "E5", "G5", "A5", "G5", "E5", "-",
  "G5", "A5", "C6", "A5", "G5", "E5", "D5", "-",
  "E5", "G5", "A5", "C6", "D6", "C6", "A5", "-",
  "G5", "E5", "G5", "A5", "G5", "E5", "D5", "-",
  "C5", "E5", "G5", "E5", "D5", "C5", "C5", "-",
  "E5", "G5", "C6", "G5", "A5", "G5", "E5", "D5",
  "C5", "D5", "E5", "G5", "A5", "C6", "C6", "-",
];
const STEP_FRAMES = 10;

const NOTE_HZ = {
  A4: 440.0,
  C5: 523.251,
  D5: 587.33,
  E5: 659.255,
  G5: 783.991,
  A5: 880.0,
  C6: 1046.502,
  D6: 1174.659,
};

function parseNotes() {
  const notes = [];
  for (const token of MELODY) {
    if (token === "-") {
      if (notes.length) notes[notes.length - 1].steps += 1;
      continue;
    }
    const hz = NOTE_HZ[token];
    if (!hz || hz < 300 || hz > 1200) throw new Error(`bad note ${token}`);
    notes.push({ hz, steps: 1 });
  }
  const total = notes.reduce((sum, note) => sum + note.steps * STEP_FRAMES, 0);
  if (total !== HOLD_LOOP_FRAMES) throw new Error(`melody is ${total} frames, expected ${HOLD_LOOP_FRAMES}`);
  return notes;
}

function buildTuneFrames() {
  const frames = [];
  for (const note of parseNotes()) {
    const length = note.steps * STEP_FRAMES * FRAME_SAMPLES;
    const releaseStart = Math.max(ATTACK_SAMPLES + 1, length - RELEASE_SAMPLES);
    let sampleIndex = 0;
    for (let f = 0; f < note.steps * STEP_FRAMES; f += 1) {
      const out = Buffer.alloc(SOUND_FRAME_BYTES, 0xff);
      for (let i = 0; i < FRAME_SAMPLES; i += 1) {
        const n = sampleIndex++;
        let envelope = 1;
        if (n < ATTACK_SAMPLES) {
          envelope = 0.5 - 0.5 * Math.cos((Math.PI * n) / (ATTACK_SAMPLES - 1));
        } else if (n >= releaseStart) {
          const left = length - 1 - n;
          envelope =
            left <= 0
              ? 0
              : 0.5 - 0.5 * Math.cos((Math.PI * left) / (length - 1 - releaseStart));
        }
        const t = n / SAMPLE_RATE;
        const phase = 2 * Math.PI * note.hz * t;
        const wave = (Math.sin(phase) + SECOND_HARMONIC * Math.sin(2 * phase)) / PEAK_NORMALIZE;
        const sample = AMPLITUDE * envelope * wave;
        out[i] = encodeUlawInt16(Math.round(sample * 32767));
      }
      frames.push(out);
    }
  }
  return frames;
}

const TUNE_FRAMES = buildTuneFrames();

// Return one 20 ms PCMU frame for the given hold/waiting frame index. The tune
// loops exactly every HOLD_LOOP_FRAMES frames; frame 0 starts at zero.
export function makeHoldFrame(holdFrameIndex) {
  const index = Number.isFinite(holdFrameIndex) ? Math.abs(Math.trunc(holdFrameIndex)) : 0;
  return TUNE_FRAMES[index % TUNE_FRAMES.length];
}
