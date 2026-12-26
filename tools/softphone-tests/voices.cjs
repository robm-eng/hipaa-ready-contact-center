// Voice files made with the macOS `say` command. Each file says words the AI
// could not guess, so a transcript proves the other side heard them.
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

const VOICE_DIR = path.join(__dirname, "voices");

// 48 kHz mono 16-bit WAV works for Chrome's fake microphone and is easy to
// resample to 8 kHz PCMU for the scripted caller.
const VOICES = {
  caller_a: "My caller word is pelican copper marigold. Can you hear me? Pelican copper marigold.",
  caller_b: "My caller word is lantern violet compass. Can you hear me? Lantern violet compass.",
  caller_greeting: "Hello, this is Jordan calling to test the phone.",
  // Staff mic files loop while the fake microphone runs, so keep them dense:
  // almost no gap where a mute/hold silence test could look quiet by accident.
  staff_maya:
    "Are you there? My staff word is redwood silver kettle. Redwood silver kettle. Can you hear me clearly? Redwood silver kettle. I am still here. Redwood silver kettle.",
  staff_luis:
    "Are you there? My staff word is canyon maple rocket. Canyon maple rocket. Can you hear me clearly? Canyon maple rocket. I am still here. Canyon maple rocket.",
  staff_priya:
    "Are you there? My staff word is jungle amber pencil. Jungle amber pencil. Can you hear me clearly? Jungle amber pencil. I am still here. Jungle amber pencil.",
  staff_owen:
    "Are you there? My staff word is walnut orange ladder. Walnut orange ladder. Can you hear me clearly? Walnut orange ladder. I am still here. Walnut orange ladder.",
  // Live mode: one short sentence with the code words, then 3 s of silence so
  // the AI caller hears the end of the sentence and transcribes it.
  staff_maya_live: "My staff word is redwood silver kettle.",
  staff_luis_live: "My staff word is canyon maple rocket.",
  staff_priya_live: "My staff word is jungle amber pencil.",
  staff_owen_live: "My staff word is walnut orange ladder.",
};

// Seconds of silence appended after the spoken text for each live voice.
const PAD_SILENCE_SEC = {
  staff_maya_live: 3,
  staff_luis_live: 3,
  staff_priya_live: 3,
  staff_owen_live: 3,
};

const SAY_VOICE = process.env.SOFTPHONE_SAY_VOICE || "Samantha";
const SAY_RATE = process.env.SOFTPHONE_SAY_RATE || "170";

function wavPath(name) {
  return path.join(VOICE_DIR, name + ".wav");
}

function haveCommand(name) {
  try {
    execFileSync("which", [name], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

function haveTools() {
  return haveCommand("ffmpeg") && (haveCommand("say") || haveCommand("ffmpeg"));
}

function makeVoice(name, text) {
  fs.mkdirSync(VOICE_DIR, { recursive: true });
  const aiff = path.join(VOICE_DIR, `.${name}.aiff`);
  const wav = wavPath(name);
  const padSec = PAD_SILENCE_SEC[name] || 0;
  const filterArgs = padSec > 0 ? ["-af", `apad=pad_dur=${padSec}`] : [];
  if (haveCommand("say")) {
    try {
      execFileSync("say", ["-v", SAY_VOICE, "-r", SAY_RATE, "-o", aiff, text], { stdio: "pipe", timeout: 60000 });
      execFileSync(
        "ffmpeg",
        ["-y", "-loglevel", "error", "-i", aiff, ...filterArgs, "-ar", "48000", "-ac", "1", "-sample_fmt", "s16", wav],
        { stdio: "pipe", timeout: 60000 },
      );
    } finally {
      try {
        fs.unlinkSync(aiff);
      } catch {}
    }
    return wav;
  }
  // Linux CI has ffmpeg but not macOS say. A short tone is enough for the
  // local fake Telnyx caller path; live speech checks still need real voices.
  const duration = padSec > 0 ? 1 + padSec : 2;
  execFileSync(
    "ffmpeg",
    ["-y", "-loglevel", "error", "-f", "lavfi", "-i", `sine=frequency=440:duration=${duration}`, "-ar", "48000", "-ac", "1", "-sample_fmt", "s16", wav],
    { stdio: "pipe", timeout: 60000 },
  );
  return wav;
}

function ensureVoice(name, { regenerate = false } = {}) {
  if (!VOICES[name]) throw new Error("Unknown voice " + name);
  const file = wavPath(name);
  if (regenerate || !fs.existsSync(file) || fs.statSync(file).size < 1000) {
    if (!haveCommand("ffmpeg")) throw new Error("ffmpeg is needed to make voice files");
    makeVoice(name, VOICES[name]);
  }
  return file;
}

function ensureVoices() {
  const out = {};
  for (const name of Object.keys(VOICES)) out[name] = ensureVoice(name);
  return out;
}

module.exports = { VOICE_DIR, VOICES, wavPath, ensureVoice, ensureVoices, makeVoice };
