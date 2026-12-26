// Generates the two original incoming-call ringtone WAV files in
// public/sounds/. Run with: node scripts/make-ring-sounds.mjs
// These are simple synthesized alert tones made for this project (no third
// party recording or license). Mono, 16-bit PCM, 8000 Hz, 2 second loop.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const RATE = 8000;
const SECONDS = 2;
const SAMPLES = RATE * SECONDS;

function writeWav(file, samples) {
  const data = Buffer.alloc(samples.length * 2);
  for (let i = 0; i < samples.length; i++) {
    const value = Math.max(-1, Math.min(1, samples[i]));
    data.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); // PCM
  header.writeUInt16LE(1, 22); // mono
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  writeFileSync(file, Buffer.concat([header, data]));
}

function envelope(t, start, end, fade = 0.012) {
  if (t < start || t > end) return 0;
  const rise = Math.min(1, (t - start) / fade);
  const fall = Math.min(1, (end - t) / fade);
  return Math.min(rise, fall);
}

function classic() {
  const out = new Float32Array(SAMPLES);
  for (let i = 0; i < SAMPLES; i++) {
    const t = i / RATE;
    const ring =
      envelope(t, 0, 0.4) + envelope(t, 0.6, 1.0);
    if (!ring) continue;
    const tremolo = 0.82 + 0.18 * Math.sin(2 * Math.PI * 20 * t);
    const tone =
      0.5 * Math.sin(2 * Math.PI * 440 * t) +
      0.4 * Math.sin(2 * Math.PI * 480 * t) +
      0.1 * Math.sin(2 * Math.PI * 880 * t);
    out[i] = 0.32 * ring * tremolo * tone;
  }
  return out;
}

function chime() {
  const out = new Float32Array(SAMPLES);
  const hits = [0, 0.45];
  for (let i = 0; i < SAMPLES; i++) {
    const t = i / RATE;
    let value = 0;
    for (const start of hits) {
      const dt = t - start;
      if (dt < 0 || dt > 0.35) continue;
      const decay = Math.exp(-dt * 9);
      value +=
        decay *
        (0.55 * Math.sin(2 * Math.PI * 880 * dt) +
          0.3 * Math.sin(2 * Math.PI * 1318.5 * dt) +
          0.15 * Math.sin(2 * Math.PI * 1760 * dt));
    }
    out[i] = 0.32 * value * envelope(t, 0, 1.9, 0.02);
  }
  return out;
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const dir = path.join(root, "public", "sounds");
mkdirSync(dir, { recursive: true });
writeWav(path.join(dir, "ring-classic.wav"), classic());
writeWav(path.join(dir, "ring-chime.wav"), chime());
console.log("Wrote public/sounds/ring-classic.wav and public/sounds/ring-chime.wav");
