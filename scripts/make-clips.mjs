// Generates stand-in caller clips (raw 8 kHz PCMU, 20 ms frames) from the
// clip list. Default voice is the Mac `say` command; nothing here calls Telnyx.
// Output goes to the git-ignored relay/clips/standin/ folder and is clearly
// marked as stand-ins, not real staff voices.
//
// Usage:
//   node scripts/make-clips.mjs [--out relay/clips/standin] [--only id,id]
//     [--service mac-say | path/to/voice-service.mjs] [--voice Samantha] [--rate 170]
//
// A swapped service module exports createVoiceService(options) or a default
// function returning { name, synthesizeClip({ id, words }) } where the result
// is mono 8 kHz 16-bit signed little-endian PCM.
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { encodeUlawInt16, SOUND_FRAME_BYTES } from "../relay/src/contract.mjs";
import { CLIPS } from "../lib/clips.mjs";

const run = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const FRAME_MS = 20;
export const STANDIN_DIR = path.join(ROOT, "relay", "clips", "standin");

const CLIP_ID = /^[a-z0-9_]+$/;

export function pcm16ToUlaw(pcm, { padFrames = true } = {}) {
  const input = Buffer.isBuffer(pcm) ? pcm : Buffer.from(pcm ?? []);
  if (input.length % 2 !== 0) throw new Error("PCM16 input must have an even byte length");
  const out = Buffer.alloc(input.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = encodeUlawInt16(input.readInt16LE(i * 2));
  }
  if (!padFrames || out.length === 0) return out;
  const padded = Math.ceil(out.length / SOUND_FRAME_BYTES) * SOUND_FRAME_BYTES;
  if (padded === out.length) return out;
  const full = Buffer.alloc(padded, 0xff);
  out.copy(full);
  return full;
}

export function parseWavPcm16(wav) {
  const input = Buffer.isBuffer(wav) ? wav : Buffer.from(wav ?? []);
  if (input.length < 12 || input.toString("ascii", 0, 4) !== "RIFF" || input.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("Not a RIFF WAVE file");
  }
  let format = null;
  let data = null;
  let offset = 12;
  while (offset + 8 <= input.length) {
    const id = input.toString("ascii", offset, offset + 4);
    const size = input.readUInt32LE(offset + 4);
    const start = offset + 8;
    const end = Math.min(input.length, start + size);
    if (id === "fmt " && end - start >= 16) {
      format = {
        audioFormat: input.readUInt16LE(start),
        channels: input.readUInt16LE(start + 2),
        sampleRate: input.readUInt32LE(start + 4),
        bitsPerSample: input.readUInt16LE(start + 14),
      };
    } else if (id === "data") {
      data = Buffer.from(input.subarray(start, end));
    }
    offset = start + size + (size % 2);
  }
  if (!format) throw new Error("WAVE file has no fmt chunk");
  if (format.audioFormat !== 1 || format.channels !== 1 || format.bitsPerSample !== 16 || format.sampleRate !== 8000) {
    throw new Error(
      `WAVE must be 8 kHz mono 16-bit PCM (got ${format.sampleRate} Hz, ${format.channels} ch, ${format.bitsPerSample}-bit, format ${format.audioFormat})`,
    );
  }
  if (!data || data.length === 0) throw new Error("WAVE file has no PCM data");
  if (data.length % 2 !== 0) throw new Error("WAVE PCM data has an odd byte length");
  return data;
}

export function macSayVoiceService({ voice = "Samantha", rate = 170 } = {}) {
  return {
    name: `mac-say:${voice}`,
    async synthesizeClip({ id, words }) {
      const dir = await mkdtemp(path.join(os.tmpdir(), "cc-clips-"));
      const file = path.join(dir, `${id}.wav`);
      try {
        await run(
          "/usr/bin/say",
          ["-v", voice, "-r", String(rate), "--file-format=WAVE", "--data-format=LEI16@8000", "-o", file, words],
          { timeout: 60000 },
        );
        return parseWavPcm16(await readFile(file));
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}

export async function loadVoiceService(name = "mac-say", options = {}) {
  if (name === "mac-say") return macSayVoiceService(options);
  const resolved = path.resolve(name);
  const mod = await import(pathToFileURL(resolved).href);
  const factory = mod.createVoiceService ?? mod.default;
  if (typeof factory !== "function") {
    throw new Error(`Voice service ${name} must export createVoiceService() or a default function`);
  }
  const service = await factory(options);
  if (!service || typeof service.synthesizeClip !== "function") {
    throw new Error(`Voice service ${name} did not return synthesizeClip()`);
  }
  return service;
}

const STANDIN_README = `STAND-IN CLIPS ONLY

These files were generated locally by scripts/make-clips.mjs using a stand-in
voice (the Mac say command by default). They are for building and testing
only: they are not staff recordings, not approved caller audio, and must not
be published or shipped. Generate the real clips once with the chosen staff
voice before release.
`;

export async function generateClips({
  outDir = STANDIN_DIR,
  voiceService,
  clips = CLIPS,
  only = null,
} = {}) {
  if (!voiceService || typeof voiceService.synthesizeClip !== "function") {
    throw new Error("generateClips needs a voiceService with synthesizeClip()");
  }
  const allowed = only ? new Set(only) : null;
  if (allowed) {
    for (const id of allowed) {
      if (!(id in clips)) throw new Error(`Unknown clip id: ${id}`);
    }
  }
  const entries = Object.entries(clips).filter(([id]) => !allowed || allowed.has(id));
  await mkdir(outDir, { recursive: true });
  const manifest = {
    standin: true,
    service: voiceService.name ?? "custom",
    format: "ulaw-8khz-mono",
    frame_bytes: SOUND_FRAME_BYTES,
    frame_ms: FRAME_MS,
    clips: [],
  };
  for (const [id, words] of entries) {
    if (!CLIP_ID.test(id)) throw new Error(`Bad clip id: ${JSON.stringify(id)}`);
    const pcm = await voiceService.synthesizeClip({ id, words });
    if (!(Buffer.isBuffer(pcm) || pcm instanceof Uint8Array)) {
      throw new Error(`Voice service returned no PCM buffer for ${id}`);
    }
    const ulaw = pcm16ToUlaw(Buffer.from(pcm));
    if (ulaw.length === 0) throw new Error(`Voice service returned empty audio for ${id}`);
    await writeFile(path.join(outDir, `${id}.ulaw`), ulaw);
    manifest.clips.push({
      id,
      words,
      file: `${id}.ulaw`,
      bytes: ulaw.length,
      frames: ulaw.length / SOUND_FRAME_BYTES,
      standin: true,
    });
  }
  await writeFile(path.join(outDir, "README.txt"), STANDIN_README);
  await writeFile(path.join(outDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return manifest;
}

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith("--")) throw new Error(`Unexpected argument: ${arg}`);
    const key = arg.slice(2);
    if (key === "help") { opts.help = true; continue; }
    const value = argv[++i];
    if (value === undefined) throw new Error(`Missing value for --${key}`);
    opts[key] = value;
  }
  return opts;
}

const HELP = `Usage: node scripts/make-clips.mjs [options]

  --out <dir>       Output folder (default: relay/clips/standin, git-ignored)
  --only <ids>      Comma-separated clip ids to make
  --service <name>  mac-say (default) or a module path exporting createVoiceService(options)
  --voice <name>    Mac say voice (default: Samantha)
  --rate <wpm>      Mac say speaking rate (default: 170)
`;

async function main(argv) {
  const opts = parseArgs(argv);
  if (opts.help) {
    console.log(HELP);
    return;
  }
  const serviceName = opts.service ?? process.env.CLIPS_VOICE_SERVICE ?? "mac-say";
  const voiceService = await loadVoiceService(serviceName, {
    voice: opts.voice ?? "Samantha",
    rate: Number(opts.rate) || 170,
  });
  const outDir = opts.out ? path.resolve(opts.out) : STANDIN_DIR;
  const only = opts.only ? opts.only.split(",").map((x) => x.trim()).filter(Boolean) : null;
  const manifest = await generateClips({ outDir, voiceService, only });
  console.log(`Wrote ${manifest.clips.length} stand-in clips to ${path.relative(ROOT, outDir) || outDir}`);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
