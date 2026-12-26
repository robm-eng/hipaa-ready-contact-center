import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { CLIPS, CLIP_IDS, clipWords } from "../lib/clips.mjs";
import * as clipsModule from "../lib/clips.mjs";
import * as linesModule from "../lib/lines.mjs";
import {
  FRAME_MS,
  STANDIN_DIR,
  generateClips,
  loadVoiceService,
  pcm16ToUlaw,
  parseWavPcm16,
} from "../scripts/make-clips.mjs";
import { SOUND_FRAME_BYTES, decodeUlawTable } from "../relay/src/contract.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const FIXED_IDS = [
  "callback_offer",
  "type_number_offer",
  "callback_already",
  "callback_hangup_ask",
  "callback_confirm",
  "callback_confirm_prompt",
  "type_number_prompt",
  "number_not_ok",
  "closing",
  "after_hours",
  "line_full",
  "no_staff",
  "no_staff_offer",
  "no_staff_type_offer",
  "overflow_notice",
  "apology",
];

function expectedIds() {
  const ids = [];
  for (let n = 1; n <= 20; n++) ids.push(`position_${n}`);
  for (let d = 0; d <= 9; d++) ids.push(String(d));
  ids.push(...FIXED_IDS);
  return ids;
}

function makeWav({ audioFormat = 1, channels = 1, sampleRate = 8000, bitsPerSample = 16, pcm, extraChunk = false } = {}) {
  const parts = [];
  const fmt = Buffer.alloc(16);
  fmt.writeUInt16LE(audioFormat, 0);
  fmt.writeUInt16LE(channels, 2);
  fmt.writeUInt32LE(sampleRate, 4);
  fmt.writeUInt32LE(sampleRate * channels * (bitsPerSample / 8), 8);
  fmt.writeUInt16LE(channels * (bitsPerSample / 8), 12);
  fmt.writeUInt16LE(bitsPerSample, 14);
  parts.push(Buffer.from("fmt "), u32(fmt.length), fmt);
  if (extraChunk) {
    const note = Buffer.from("standin");
    parts.push(Buffer.from("LIST"), u32(note.length), note, Buffer.alloc(note.length % 2));
  }
  const data = Buffer.from(pcm ?? []);
  parts.push(Buffer.from("data"), u32(data.length), data, Buffer.alloc(data.length % 2));
  const body = Buffer.concat(parts);
  const riff = Buffer.alloc(12);
  riff.write("RIFF", 0);
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write("WAVE", 8);
  return Buffer.concat([riff, body]);
}

function u32(value) {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(value, 0);
  return b;
}

test("clip list has one entry per design id and the design words", () => {
  assert.deepEqual([...CLIP_IDS].sort(), expectedIds().sort());
  for (const id of CLIP_IDS) {
    assert.equal(typeof CLIPS[id], "string", id);
    assert.ok(CLIPS[id].trim().length > 0, id);
    assert.equal(clipWords(id), CLIPS[id]);
  }
  assert.equal(clipWords("missing"), null);

  for (let n = 1; n <= 20; n++) {
    assert.equal(CLIPS[`position_${n}`], `You are number ${n} in line.`);
  }
  assert.deepEqual(
    ["0", "1", "2", "3", "4", "5", "6", "7", "8", "9"].map((d) => CLIPS[d]),
    ["Zero", "One", "Two", "Three", "Four", "Five", "Six", "Seven", "Eight", "Nine"],
  );
  assert.equal(CLIPS.callback_offer, "To ask for a call back, press 1.");
  assert.match(CLIPS.type_number_offer, /press 1 to type a number for a call back/i);
  assert.equal(CLIPS.callback_already, "We already have a call back for this number.");
  assert.match(CLIPS.callback_confirm, /We will call you back at the number you are calling from/);
  assert.match(CLIPS.callback_confirm_prompt, /Press 1 to accept/);
  assert.match(CLIPS.callback_confirm_prompt, /Press 2 to try again/);
  assert.equal(CLIPS.type_number_prompt, "Enter the number you would like us to call, then press pound.");
  assert.match(CLIPS.callback_hangup_ask, /hang up/i);
  assert.match(CLIPS.after_hours, /closed/i);
  assert.match(CLIPS.line_full, /full/i);
  assert.equal(CLIPS.no_staff, "No one is signed in to take your call right now.");
  assert.doesNotMatch(CLIPS.no_staff, /press|call back|callback/i);
  assert.match(CLIPS.no_staff_offer, /press 1/i);
  assert.match(CLIPS.no_staff_type_offer, /type a number/i);
  assert.match(CLIPS.overflow_notice, /another line/i);
  assert.match(CLIPS.apology, /sorry/i);
});

test("clip words live in one list in lib/lines.mjs and lib/clips.mjs re-exports it", () => {
  assert.equal(clipsModule.CLIPS, linesModule.CLIPS);
  assert.equal(clipsModule.CLIP_IDS, linesModule.CLIP_IDS);
  assert.equal(clipsModule.clipWords, linesModule.clipWords);
  assert.equal(linesModule.CLIPS.after_hours, "Our office is currently closed.");
  assert.equal(linesModule.CLIPS.line_full, "Our line is full right now.");
  assert.equal(linesModule.CLIPS.no_staff, "No one is signed in to take your call right now.");
  assert.equal(linesModule.CLIPS.callback_offer, "To ask for a call back, press 1.");
  assert.equal(linesModule.CLIPS.callback_confirm, "We will call you back at the number you are calling from.");
});

test("stand-in output folder is git-ignored and marked stand-in", async () => {
  const rel = path.relative(ROOT, STANDIN_DIR);
  assert.equal(rel, path.join("relay", "clips", "standin"));
  const ignored = await readFile(path.join(ROOT, ".gitignore"), "utf8");
  assert.match(ignored, /^relay\/clips\/standin\/$/m);
});

test("PCM16 to u-law conversion is correct, pads to 20 ms frames, and rejects odd bytes", () => {
  const zero = pcm16ToUlaw(Buffer.from([0, 0]), { padFrames: false });
  assert.deepEqual([...zero], [0xff]);

  const samples = [0, 1, -1, 1000, -1000, 12000, -12000, 32767, -32768];
  const pcm = Buffer.alloc(samples.length * 2);
  samples.forEach((value, i) => pcm.writeInt16LE(value, i * 2));
  const ulaw = pcm16ToUlaw(pcm, { padFrames: false });
  assert.equal(ulaw.length, samples.length);
  const decode = decodeUlawTable();
  for (let i = 0; i < samples.length; i++) {
    const tolerance = Math.max(80, Math.abs(samples[i]) * 0.12);
    assert.ok(Math.abs(decode[ulaw[i]] - samples[i]) <= tolerance, `sample ${samples[i]} decoded ${decode[ulaw[i]]}`);
  }

  const padded = pcm16ToUlaw(Buffer.alloc(4));
  assert.equal(padded.length, SOUND_FRAME_BYTES);
  assert.ok(padded.subarray(0, 2).equals(Buffer.from([0xff, 0xff])));
  assert.ok(padded.subarray(2).every((b) => b === 0xff));

  const exact = pcm16ToUlaw(Buffer.alloc(SOUND_FRAME_BYTES * 2), { padFrames: false });
  assert.equal(exact.length, SOUND_FRAME_BYTES);
  assert.equal(pcm16ToUlaw(Buffer.alloc(SOUND_FRAME_BYTES * 2)).length, SOUND_FRAME_BYTES);

  assert.throws(() => pcm16ToUlaw(Buffer.from([1, 2, 3])), /even byte length/);
});

test("WAVE parsing finds 8 kHz mono 16-bit PCM, skips other chunks, and refuses other formats", () => {
  const pcm = Buffer.from([1, 2, 3, 4, 5, 6]);
  assert.ok(parseWavPcm16(makeWav({ pcm })).equals(pcm));
  assert.ok(parseWavPcm16(makeWav({ pcm, extraChunk: true })).equals(pcm));
  assert.throws(() => parseWavPcm16(Buffer.from("not a wav")), /RIFF WAVE/);
  assert.throws(() => parseWavPcm16(makeWav({ pcm, sampleRate: 16000 })), /8 kHz mono 16-bit PCM/);
  assert.throws(() => parseWavPcm16(makeWav({ pcm, channels: 2 })), /8 kHz mono 16-bit PCM/);
  assert.throws(() => parseWavPcm16(makeWav({ pcm, bitsPerSample: 8 })), /8 kHz mono 16-bit PCM/);
  assert.throws(() => parseWavPcm16(makeWav({ pcm, audioFormat: 3 })), /8 kHz mono 16-bit PCM/);
  assert.throws(() => parseWavPcm16(makeWav({ pcm: Buffer.alloc(0) })), /no PCM data/);
});

test("generateClips writes stand-in raw u-law clips and a marked manifest using the swapped voice service", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cc-clips-test-"));
  try {
    const calls = [];
    const voiceService = {
      name: "test-voice",
      async synthesizeClip({ id, words }) {
        calls.push({ id, words });
        if (id === "position_1") return Buffer.from([0, 0, 0, 0]); // 2 u-law bytes -> padded to 160
        return Buffer.alloc(SOUND_FRAME_BYTES * 2 - 8); // 152 samples -> 160 u-law bytes exactly
      },
    };
    const manifest = await generateClips({
      outDir: tmp,
      voiceService,
      only: ["position_1", "callback_offer"],
    });
    assert.deepEqual(calls, [
      { id: "position_1", words: CLIPS.position_1 },
      { id: "callback_offer", words: CLIPS.callback_offer },
    ]);
    assert.equal(manifest.standin, true);
    assert.equal(manifest.service, "test-voice");
    assert.equal(manifest.format, "ulaw-8khz-mono");
    assert.equal(manifest.frame_bytes, SOUND_FRAME_BYTES);
    assert.equal(manifest.frame_ms, FRAME_MS);
    assert.deepEqual(manifest.clips.map((c) => c.id), ["position_1", "callback_offer"]);
    assert.deepEqual(manifest.clips[0], {
      id: "position_1",
      words: CLIPS.position_1,
      file: "position_1.ulaw",
      bytes: 160,
      frames: 1,
      standin: true,
    });
    assert.equal(manifest.clips[1].bytes, SOUND_FRAME_BYTES);

    const first = await readFile(path.join(tmp, "position_1.ulaw"));
    assert.equal(first.length, 160);
    assert.ok(first.equals(pcm16ToUlaw(Buffer.from([0, 0, 0, 0]))));
    const second = await readFile(path.join(tmp, "callback_offer.ulaw"));
    assert.equal(second.length, 160);
    const saved = JSON.parse(await readFile(path.join(tmp, "manifest.json"), "utf8"));
    assert.deepEqual(saved, manifest);
    const readme = await readFile(path.join(tmp, "README.txt"), "utf8");
    assert.match(readme, /STAND-IN CLIPS ONLY/);
    assert.match(readme, /not staff recordings/);
    assert.match(readme, /must not/i);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("generateClips refuses unknown only ids, odd PCM, empty audio, bad clip ids, and missing services", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cc-clips-test-"));
  try {
    const good = { name: "fake", synthesizeClip: () => Buffer.alloc(4) };
    await assert.rejects(() => generateClips({ outDir: tmp, voiceService: null }), /voiceService/);
    await assert.rejects(() => generateClips({ outDir: tmp, voiceService: good, only: ["nope"] }), /Unknown clip id/);
    await assert.rejects(
      () => generateClips({
        outDir: tmp,
        voiceService: { name: "odd", synthesizeClip: () => Buffer.from([1, 2, 3]) },
        clips: { odd: "Odd" },
      }),
      /even byte length/,
    );
    await assert.rejects(
      () => generateClips({
        outDir: tmp,
        voiceService: { name: "empty", synthesizeClip: () => Buffer.alloc(0) },
        clips: { empty: "Empty" },
      }),
      /empty audio/,
    );
    await assert.rejects(
      () => generateClips({
        outDir: tmp,
        voiceService: good,
        clips: { "../escape": "Bad" },
      }),
      /Bad clip id/,
    );
    await assert.rejects(
      () => generateClips({
        outDir: tmp,
        voiceService: { name: "text", synthesizeClip: () => "not pcm" },
        clips: { text: "Text" },
      }),
      /PCM buffer/,
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test("mac-say is the swappable default service and unknown service modules fail clearly", async () => {
  const say = await loadVoiceService("mac-say", { voice: "Samantha", rate: 170 });
  assert.equal(say.name, "mac-say:Samantha");
  assert.equal(typeof say.synthesizeClip, "function");
  await assert.rejects(() => loadVoiceService("/definitely/not/a/voice-service.mjs"), /Cannot find module|ERR_MODULE_NOT_FOUND/);
  const tmp = await mkdtemp(path.join(os.tmpdir(), "cc-clips-svc-"));
  try {
    const file = path.join(tmp, "service.mjs");
    await writeFile(file, "export default () => ({ name: 'swapped', synthesizeClip: () => Buffer.alloc(4) });\n");
    const swapped = await loadVoiceService(file);
    assert.equal(swapped.name, "swapped");
    const bad = path.join(tmp, "bad.mjs");
    await writeFile(bad, "export default () => ({ name: 'bad' });\n");
    await assert.rejects(() => loadVoiceService(bad), /synthesizeClip/);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});
