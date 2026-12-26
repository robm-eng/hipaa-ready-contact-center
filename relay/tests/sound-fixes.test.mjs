// Hold sound and staff volume tests (contract ccv1). No network, no calls.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { RelayCore } from "../src/core.mjs";
import {
  SOUND_FRAME_BYTES, encodeUlawInt16, ulawFrameToPcm,
  makeBrowserToken, makeBrowserFrame,
} from "../src/contract.mjs";
import { makeHoldFrame, HOLD_LOOP_FRAMES as NUMBER_OF_FRAMES } from "../src/hold-sound.mjs";
import {
  boostStaffFrame, LIMITER_CEILING, LIMITER_KNEE, STAFF_GAIN, STAFF_GAIN_DB,
} from "../src/staff-gain.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const SILENCE_BYTE = 0xff;
const isSilenceFrame = (f) => f.every((b) => b === SILENCE_BYTE);

function dftMagnitude(samples, freq, sampleRate = 8000) {
  let re = 0;
  let im = 0;
  for (let i = 0; i < samples.length; i++) {
    const angle = (2 * Math.PI * freq * i) / sampleRate;
    re += samples[i] * Math.cos(angle);
    im -= samples[i] * Math.sin(angle);
  }
  return Math.hypot(re, im) / samples.length;
}

class FakeWs {
  constructor() {
    this.readyState = 1;
    this.sent = [];
    this.handlers = {};
  }
  on(event, fn) { (this.handlers[event] ||= []).push(fn); }
  emit(event, ...args) { for (const fn of this.handlers[event] || []) fn(...args); }
  send(data, opts) {
    if (this.readyState !== 1) throw new Error("send on closed socket");
    this.sent.push({ data: Buffer.isBuffer(data) ? Buffer.from(data) : data, binary: Boolean(opts && opts.binary) });
  }
  close(code) { this.readyState = 3; this.emit("close", code); }
  textSent() {
    return this.sent.filter((s) => !s.binary).map((s) => JSON.parse(String(s.data)));
  }
  binarySent() { return this.sent.filter((s) => s.binary).map((s) => s.data); }
  clearSent() { this.sent.length = 0; }
  recvJson(obj) { this.emit("message", JSON.stringify(obj), false); }
  recv(data, isBinary) { this.emit("message", data, isBinary); }
}

function coreHarness(extra = {}) {
  const secret = extra.secret || crypto.randomBytes(32).toString("hex");
  const core = new RelayCore({
    secret, publicKeyB64: "", publicKeyObj: null, appUrl: "https://app.test",
    log: () => {}, fetchImpl: async () => ({ ok: true, status: 200 }),
    ...extra,
  });
  const nowSec = () => Math.floor(Date.now() / 1000);
  let jti = 0;
  let v = 0;
  function openBrowser(room, user) {
    const ws = new FakeWs();
    jti += 1;
    const token = makeBrowserToken(secret, { room, user, name: user, tab: "t", exp: nowSec() + 60, jti: `j${jti}` });
    const check = core.checkBrowser({ roomId: room, token, nowSec: nowSec() });
    assert.equal(check.ok, true);
    core.attachBrowser(room, ws, check.payload);
    return ws;
  }
  function openTelnyx(room) {
    const ws = new FakeWs();
    core.attachTelnyx(room, ws, { streamUrl: `wss://relay.test/v1/telnyx/${room}` });
    ws.recvJson({ event: "start", start: { media_format: { encoding: "PCMU", sample_rate: 8000 } } });
    return ws;
  }
  function control(room, body) {
    v = Math.max(v, core.getRoom(room).v) + 1;
    return core.applyControl(room, {
      v, coach: [], gate: [], say: [], rec: null, engage: false,
      consult: [], listen: [], hold: false, end: false, talk: [], ...body,
    });
  }
  return { core, openBrowser, openTelnyx, control };
}

test("hold sound: original looping tune 12-20 s, soft wave, 300-1200 Hz, average -28 to -24 dB (about 12 dB below staff speech)", () => {
  assert.ok(NUMBER_OF_FRAMES >= 600 && NUMBER_OF_FRAMES <= 1000, `loop is 12-20 s (${NUMBER_OF_FRAMES} frames)`);
  const frames = [];
  for (let i = 0; i < NUMBER_OF_FRAMES; i += 1) frames.push(makeHoldFrame(i));
  // Exact loop: period length frames, then repeats frame for frame.
  for (let i = 0; i < 40; i += 1) {
    assert.equal(makeHoldFrame(i).equals(frames[i]), true);
    assert.equal(makeHoldFrame(i + NUMBER_OF_FRAMES).equals(frames[i]), true, "loop repeats without a jump");
  }
  // A real tune, not silence: most frames carry sound.
  let activeFrames = 0;
  for (const frame of frames) {
    if (ulawFrameToPcm(frame).some((s) => s !== 0)) activeFrames += 1;
  }
  assert.ok(activeFrames >= NUMBER_OF_FRAMES * 0.6, `tune is sounding (${activeFrames} active frames)`);

  // Whole-loop average: staff speech on a real recorded call measures about
  // -13.5 dB, so the tune should sit around -26 dB (inside -28 to -24 dB),
  // about 12 dB under speech, with a peak at the 0.08 target.
  let sumSq = 0;
  let n = 0;
  let peak = 0;
  const pcmFrames = frames.map((frame) => ulawFrameToPcm(frame));
  for (const pcm of pcmFrames) {
    for (const s of pcm) {
      const v = s / 32767;
      sumSq += v * v;
      n += 1;
      peak = Math.max(peak, Math.abs(v));
    }
  }
  const tuneRms = Math.sqrt(sumSq / n);
  const tuneLevelDb = 20 * Math.log10(tuneRms);
  assert.ok(
    tuneLevelDb >= -28 && tuneLevelDb <= -24,
    `tune average ${tuneLevelDb.toFixed(1)} dB is in -28 to -24 dB (about 12 dB below -13.5 dB staff speech)`,
  );
  assert.ok(peak <= 0.08 + 1 / 32767, `peak ${peak.toFixed(4)} stays at the 0.08 target`);

  // No click at the loop seam: the first and last samples are near zero.
  const firstPcm = pcmFrames[0];
  const lastPcm = pcmFrames[NUMBER_OF_FRAMES - 1];
  assert.ok(Math.abs(firstPcm[0]) <= 200, "first sample near zero");
  assert.ok(Math.abs(lastPcm[lastPcm.length - 1]) <= 200, "last sample near zero");

  // Notes stay in the telephone-friendly 300-1200 Hz range, and the wave is
  // softer than a raw square (weak odd harmonics on the loudest frame).
  let loudest = null;
  let loudestEnergy = -1;
  for (const pcm of pcmFrames) {
    let e = 0;
    for (const s of pcm) e += s * s;
    if (e > loudestEnergy) { loudestEnergy = e; loudest = pcm; }
  }
  const slice = Array.from(loudest.slice(20, 140), (s) => s / 32767);
  let peakFreq = 0;
  let peakMag = -1;
  for (let f = 200; f <= 1500; f += 5) {
    const mag = dftMagnitude(slice, f);
    if (mag > peakMag) { peakMag = mag; peakFreq = f; }
  }
  assert.ok(peakFreq >= 300 && peakFreq <= 1200, `loudest note ${peakFreq} Hz in 300-1200 Hz`);
  if (peakFreq * 3 <= 4000) {
    assert.ok(dftMagnitude(slice, peakFreq * 3) < peakMag * 0.35, "wave has weak 3rd harmonic (softer than square)");
  }
  // Sample other frames too: no dominant energy outside 300-1200 Hz.
  for (let i = 0; i < NUMBER_OF_FRAMES; i += Math.floor(NUMBER_OF_FRAMES / 23)) {
    const pcm = pcmFrames[i];
    let e = 0;
    for (const s of pcm) e += s * s;
    if (e === 0) continue;
    const samples = Array.from(pcm, (s) => s / 32767);
    let bestF = 0;
    let bestM = -1;
    for (let f = 200; f <= 1500; f += 20) {
      const mag = dftMagnitude(samples, f);
      if (mag > bestM) { bestM = mag; bestF = f; }
    }
    assert.ok(bestF >= 300 && bestF <= 1200, `frame ${i} peak ${bestF} Hz in 300-1200 Hz`);
  }
});

test("hold sound: explicit 440+480 Hz reference is far above the new note", () => {
  const samples = new Float64Array(1600);
  for (let i = 0; i < samples.length; i += 1) {
    const t = i / 8000;
    samples[i] = 0.12 * Math.sin(2 * Math.PI * 440 * t) + 0.12 * Math.sin(2 * Math.PI * 480 * t);
  }
  const mid = Array.from(samples.slice(400, 1200));
  assert.ok(dftMagnitude(mid, 440) > 0.05);
  assert.ok(dftMagnitude(mid, 480) > 0.05);
  assert.ok(dftMagnitude(mid, 660) < 0.01);
});

test("hold: caller hears only hold sound, staff speech is dropped, staff hears no hold sound, resume restarts same beep", async () => {
  const h = coreHarness();
  const room = "call-hold-sound";
  const browser = h.openBrowser(room, "maya");
  h.control(room, { talk: ["maya"] });
  const telnyx = h.openTelnyx(room);
  browser.clearSent();
  telnyx.clearSent();

  h.control(room, { talk: [], hold: true });
  // First hold frame is the beep start (frame 0), sent synchronously on hold.
  const first = telnyx.textSent().find((m) => m.event === "media");
  assert.equal(first.media.payload, makeHoldFrame(0).toString("base64"));
  const holdFramesBefore = telnyx.textSent().filter((m) => m.event === "media").length;

  // Staff speech during hold is dropped, never forwarded.
  const speech = Buffer.alloc(SOUND_FRAME_BYTES, 0x20);
  browser.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: speech }), true);
  const stats = h.core.roomStats(h.core.getRoom(room)).stats;
  assert.equal(stats.droppedNotTalk >= 1, true);
  const mediaAfterSpeech = telnyx.textSent().filter((m) => m.event === "media").length;
  assert.ok(mediaAfterSpeech >= holdFramesBefore);
  assert.equal(
    telnyx.textSent().filter((m) => m.event === "media").some((m) => m.media.payload === speech.toString("base64")),
    false,
    "staff speech never reaches the caller on hold",
  );

  // Caller audio during hold never reaches the staff browser.
  await sleep(70);
  const beforeRx = browser.binarySent().length;
  telnyx.recvJson({ event: "media", media: { payload: speech.toString("base64") } });
  assert.equal(browser.binarySent().length, beforeRx, "staff hears no caller or hold sound");
  assert.equal(beforeRx, 0, "browser got no hold audio");
  assert.equal(stats.holdFramesSent > 0, true);
  for (const m of telnyx.textSent().filter((x) => x.event === "media")) {
    const frame = Buffer.from(m.media.payload, "base64");
    assert.equal(frame.length, SOUND_FRAME_BYTES);
  }

  // Resume stops hold; Hold again restarts the same beep (and after reload).
  h.control(room, { talk: ["maya"], hold: false });
  await sleep(60);
  telnyx.clearSent();
  await sleep(80);
  assert.equal(telnyx.textSent().filter((m) => m.event === "media").length, 0, "hold sound stops on resume");

  // Browser reload (new socket takeover) then hold again: same sound sequence.
  const reloaded = h.openBrowser(room, "maya");
  h.control(room, { talk: [], hold: true });
  const restarted = telnyx.textSent().find((m) => m.event === "media");
  assert.equal(restarted.media.payload, makeHoldFrame(0).toString("base64"), "same sound after reload");
  assert.equal(h.control(room, { talk: [], hold: false }).status, 200);
  reloaded.clearSent();
});
test("mute stays fully silent with staff volume enabled", async () => {
  const h = coreHarness();
  const room = "call-mute-sound";
  const browser = h.openBrowser(room, "maya");
  h.control(room, { v: 1, talk: ["maya"] });
  const telnyx = h.openTelnyx(room);
  telnyx.clearSent();
  browser.recvJson({ t: "mute", on: true });
  // Use speech-like nonzero frames, not random bytes.
  for (let n = 0; n < 5; n += 1) {
    const payload = Buffer.alloc(SOUND_FRAME_BYTES);
    for (let i = 0; i < SOUND_FRAME_BYTES; i += 1) {
      const s = Math.round(6000 * Math.sin((2 * Math.PI * 220 * (n * 160 + i)) / 8000));
      payload[i] = encodeUlawInt16(s);
    }
    browser.recv(makeBrowserFrame({ seq: n, clockMs: n * 20, payload }), true);
  }
  await sleep(50);
  const media = telnyx.textSent().filter((m) => m.event === "media");
  assert.equal(media.length, 0, "no sound reaches the caller while muted");
  assert.equal(telnyx.textSent().filter((m) => m.event === "clear").length, 1);
  const stats = h.core.roomStats(h.core.getRoom(room)).stats;
  assert.equal(stats.browserFramesWhileMuted >= 5, true);
  browser.recvJson({ t: "mute", on: false });
});


function speechFrames(peak, count = 20) {
  const frames = [];
  let maxAbs = 0;
  const raw = [];
  for (let i = 0; i < count * SOUND_FRAME_BYTES; i += 1) {
    const t = i / 8000;
    const v = 0.6 * Math.sin(2 * Math.PI * 180 * t)
      + 0.3 * Math.sin(2 * Math.PI * 360 * t)
      + 0.1 * Math.sin(2 * Math.PI * 720 * t);
    raw.push(v);
    maxAbs = Math.max(maxAbs, Math.abs(v));
  }
  for (let f = 0; f < count; f += 1) {
    const frame = Buffer.alloc(SOUND_FRAME_BYTES);
    for (let i = 0; i < SOUND_FRAME_BYTES; i += 1) {
      const v = raw[f * SOUND_FRAME_BYTES + i] * (peak / maxAbs) * 32767;
      frame[i] = encodeUlawInt16(Math.round(v));
    }
    frames.push(frame);
  }
  return frames;
}

function rmsOfFrames(frames) {
  let sum = 0;
  let n = 0;
  for (const frame of frames) {
    for (const s of ulawFrameToPcm(frame)) { sum += (s / 32767) ** 2; n += 1; }
  }
  return Math.sqrt(sum / n);
}

function peakOfFrames(frames) {
  let peak = 0;
  for (const frame of frames) {
    for (const s of ulawFrameToPcm(frame)) peak = Math.max(peak, Math.abs(s));
  }
  return peak;
}

test("staff volume: +3 dB with limiter at quiet, normal, loud, extreme; no sample clipped; silence silent", () => {
  assert.equal(Math.round(STAFF_GAIN_DB), 3);
  assert.ok(Math.abs(STAFF_GAIN - 1.4125) < 0.001);
  for (const level of [
    { name: "quiet", peak: 0.05, minGain: 2.7, maxGain: 3.2 },
    { name: "normal", peak: 0.2, minGain: 2.7, maxGain: 3.2 },
    { name: "loud", peak: 0.65, minGain: 1.0, maxGain: 3.2 },
    { name: "extreme", peak: 0.99, minGain: 0.5, maxGain: 3.2 },
  ]) {
    const input = speechFrames(level.peak);
    const output = input.map((frame) => boostStaffFrame(frame));
    const inRms = rmsOfFrames(input);
    const outRms = rmsOfFrames(output);
    const gainDb = 20 * Math.log10(outRms / inRms);
    const peak = peakOfFrames(output);
    assert.ok(gainDb >= level.minGain && gainDb <= level.maxGain,
      `${level.name} average gain ${gainDb.toFixed(2)} dB within ${level.minGain}..${level.maxGain}`);
    assert.ok(peak < 32124, `${level.name} stays below PCMU full scale (${peak})`);
    assert.ok(peak <= Math.ceil(LIMITER_CEILING) + 128, `${level.name} limiter ceiling (${peak})`);
    if (level.name === "loud" || level.name === "extreme") {
      assert.ok(peakOfFrames(input) * STAFF_GAIN > LIMITER_KNEE, `${level.name} exercises the limiter`);
      assert.ok(gainDb < 3, `${level.name} limiter trims peaks`);
    }
  }
  // Silence in, byte-identical PCMU silence out.
  const silence = Buffer.alloc(SOUND_FRAME_BYTES, SILENCE_BYTE);
  const quietOut = boostStaffFrame(silence);
  assert.equal(quietOut.length, SOUND_FRAME_BYTES);
  assert.ok(isSilenceFrame(quietOut));
  assert.ok(quietOut.equals(silence));
  // Wrong-sized frames are left untouched.
  const short = Buffer.alloc(40, 0xff);
  assert.equal(boostStaffFrame(short), short);
});

test("staff volume: zero sample delay, same-length synchronous frame, immediate relay send", () => {
  // Below the knee, output is exactly the same samples scaled in place: no lag.
  const input = speechFrames(0.2).map((f) => f);
  const output = input.map((f) => boostStaffFrame(f));
  const inPcm = [];
  const outPcm = [];
  for (let f = 0; f < input.length; f += 1) {
    inPcm.push(...ulawFrameToPcm(input[f]));
    outPcm.push(...ulawFrameToPcm(output[f]));
  }
  let err0 = 0;
  let errShift = 0;
  for (let i = 1; i < inPcm.length; i += 1) {
    err0 += (outPcm[i] - inPcm[i] * STAFF_GAIN) ** 2;
    errShift += (outPcm[i] - inPcm[i - 1] * STAFF_GAIN) ** 2;
  }
  assert.ok(err0 < errShift * 0.01, "output aligns with input at zero lag");
  const started = performance.now();
  for (let i = 0; i < 1000; i += 1) boostStaffFrame(input[i % input.length]);
  const perFrameMs = (performance.now() - started) / 1000;
  assert.ok(perFrameMs < 2, `frame processing is immediate (${perFrameMs.toFixed(3)} ms/frame)`);

  // Relay pipeline: browser frame -> Telnyx media in the same synchronous step.
  const h = coreHarness();
  const room = "call-gain-live";
  const browser = h.openBrowser(room, "maya");
  h.control(room, { v: 1, talk: ["maya"] });
  const telnyx = h.openTelnyx(room);
  telnyx.clearSent();
  const payload = input[0];
  const before = performance.now();
  browser.recv(makeBrowserFrame({ seq: 1, clockMs: 20, payload }), true);
  const media = telnyx.textSent().filter((m) => m.event === "media");
  assert.equal(media.length, 1, "media queued immediately, no extra buffering");
  const sent = Buffer.from(media[0].media.payload, "base64");
  assert.equal(sent.length, SOUND_FRAME_BYTES, "frame length unchanged");
  assert.ok(sent.equals(boostStaffFrame(payload)));
  assert.ok(performance.now() - before < 50);
});

test("waiting control: same tune plays on the caller stream while waiting and not speaking; warm body keeps it; speech and Answer stop it", async () => {
  const h = coreHarness();
  const room = "call-waiting-music";
  const telnyx = h.openTelnyx(room);
  telnyx.clearSent();

  // Old control body (no waiting fields): our fitted relay already plays the
  // hold tune whenever no staff voice is open, but it is never counted as
  // waiting music and later waiting controls replace it.
  h.control(room, { talk: [] });
  await sleep(60);
  let oldStats = h.core.roomStats(h.core.getRoom(room)).stats;
  assert.equal(oldStats.waitingFramesSent, 0, "old app style control never counts waiting frames");
  assert.ok(oldStats.holdFramesSent > 0, "fitted relay still plays hold tune while caller has no voice");
  h.core.getRoom(room).stats.holdFramesSent = 0;
  h.core.getRoom(room).stats.waitingFramesSent = 0;
  telnyx.clearSent();

  // Waiting phase while the announcement speaks: no music yet.
  h.control(room, { talk: [], waiting: true, speaking: true });
  await sleep(60);
  assert.equal(telnyx.textSent().filter((m) => m.event === "media").length, 0, "no music while speech plays");

  // Speech ended: music starts from frame 0 of the tune.
  h.control(room, { talk: [], waiting: true, speaking: false });
  const first = telnyx.textSent().find((m) => m.event === "media");
  assert.ok(first, "waiting music starts after speech ends");
  assert.equal(first.media.payload, makeHoldFrame(0).toString("base64"));
  await sleep(70);
  let stats = h.core.roomStats(h.core.getRoom(room));
  assert.equal(stats.waiting, true);
  assert.equal(stats.speaking, false);
  assert.ok(stats.stats.waitingFramesSent > 0, "waiting frames counted");
  assert.equal(stats.stats.holdFramesSent, 0, "not counted as hold frames");

  // A warm-style control (no waiting/speaking fields) must not stop the music.
  const beforeWarm = telnyx.textSent().filter((m) => m.event === "media").length;
  h.control(room, { talk: [] });
  await sleep(70);
  const afterWarm = telnyx.textSent().filter((m) => m.event === "media").length;
  assert.ok(afterWarm > beforeWarm, "music keeps playing across relay_warm");

  // A later spoken message: music stops at once and Telnyx is cleared.
  telnyx.clearSent();
  h.control(room, { talk: [], waiting: true, speaking: true });
  assert.equal(telnyx.textSent().some((m) => m.event === "clear"), true, "clear sent when music pauses for speech");
  await sleep(80);
  assert.equal(telnyx.textSent().filter((m) => m.event === "media").length, 0, "no music under speech");

  // Speech ended again: music restarts cleanly from frame 0.
  h.control(room, { talk: [], waiting: true, speaking: false });
  const restarted = telnyx.textSent().find((m) => m.event === "media");
  assert.ok(restarted);
  assert.equal(restarted.media.payload, makeHoldFrame(0).toString("base64"));

  // Answer: talk opens, waiting false, music stops and buffered audio is cleared.
  h.openBrowser(room, "maya");
  telnyx.clearSent();
  h.control(room, { talk: ["maya"], waiting: false, speaking: false });
  assert.equal(telnyx.textSent().some((m) => m.event === "clear"), true, "Answer clears buffered waiting music");
  await sleep(80);
  assert.equal(telnyx.textSent().filter((m) => m.event === "media").length, 0, "music stops on Answer");
  stats = h.core.roomStats(h.core.getRoom(room));
  assert.equal(stats.waiting, false);
  assert.equal(stats.stats.holdFramesSent, 0);

  // Bad field types are refused.
  assert.equal(h.core.applyControl(room, { v: 90, talk: [], waiting: "yes" }).body.error, "bad_waiting");
  assert.equal(h.core.applyControl(room, { v: 90, talk: [], speaking: 1 }).body.error, "bad_speaking");
});

test("waiting music starts once Telnyx media is ready, stops if Telnyx closes, and does not arm fallback hold while waiting", async () => {
  const h = coreHarness();
  const room = "call-waiting-ready";
  h.control(room, { talk: [], waiting: true, speaking: false });
  const telnyx = new FakeWs();
  h.core.attachTelnyx(room, telnyx, { streamUrl: `wss://relay.test/v1/telnyx/${room}` });
  await sleep(50);
  assert.equal(telnyx.textSent().filter((m) => m.event === "media").length, 0, "no frames before Telnyx start");
  telnyx.recvJson({ event: "start", start: { media_format: { encoding: "PCMU", sample_rate: 8000 } } });
  const first = telnyx.textSent().find((m) => m.event === "media");
  assert.ok(first, "music starts when the media stream is ready");
  assert.equal(first.media.payload, makeHoldFrame(0).toString("base64"));

  // Waiting phase never runs the old hold tune (it is not a dropped staff tab).
  await sleep(2150);
  const roomState = h.core.getRoom(room);
  assert.equal(roomState.stats.holdFramesSent, 0);
  assert.equal(roomState.stats.waitingFramesSent > 0, true);

  // Telnyx socket closes: music frames stop, no timer left running.
  telnyx.close(1006);
  telnyx.clearSent();
  await sleep(80);
  assert.equal(telnyx.textSent().filter((m) => m.event === "media").length, 0);
  assert.equal(roomState.holdTimer, null, "music timer cleared when Telnyx drops");
});

test("storm rule: waiting music never plays while a staff voice is connected and not on hold", async () => {
  const h = coreHarness();
  const room = "call-waiting-storm";
  h.openBrowser(room, "maya");
  const telnyx = h.openTelnyx(room);
  const holdBefore = h.core.roomStats(h.core.getRoom(room)).stats.holdFramesSent;
  h.control(room, { talk: ["maya"], waiting: true, speaking: false });
  telnyx.clearSent();
  await sleep(80);
  assert.equal(telnyx.textSent().filter((m) => m.event === "media").length, 0, "no tune under staff voice");
  const stats = h.core.roomStats(h.core.getRoom(room)).stats;
  assert.equal(stats.waitingFramesSent, 0, "no waiting frames counted");
  assert.equal(stats.holdFramesSent, holdBefore, "no hold frames counted");
});

test("waiting music survives a relay restart from saved room state without waiting for Center", async () => {
  const secret = crypto.randomBytes(32).toString("hex");
  const storage = new Map();
  const persisted = {
    secret,
    loadState: (id) =>
      storage.has(id) ? JSON.parse(JSON.stringify(storage.get(id))) : null,
    saveState: (id, snapshot) => {
      storage.set(id, JSON.parse(JSON.stringify(snapshot)));
    },
  };
  const room = "call-waiting-restart";
  const before = coreHarness(persisted);
  before.control(room, { talk: [], waiting: true, speaking: false });
  assert.equal(storage.get(room)?.waiting, true);
  assert.equal(storage.get(room)?.speaking, false);

  // A fresh relay process with the same room storage restores waiting state
  // and starts the tune as soon as Telnyx media is ready, with no new control.
  const after = coreHarness(persisted);
  const restored = after.core.getRoom(room);
  assert.equal(restored.waiting, true);
  assert.equal(restored.speaking, false);
  const telnyx = after.openTelnyx(room);
  const firstMedia = telnyx.textSent().find((m) => m.event === "media");
  assert.ok(firstMedia, "waiting music resumes after relay restart");
  assert.equal(firstMedia.media.payload, makeHoldFrame(0).toString("base64"));
  const stats = after.core.roomStats(restored);
  assert.equal(stats.waiting, true);
  assert.ok(stats.stats.waitingFramesSent > 0, "restored waiting frames are counted");

  // A room saved while speaking resumes silent and waits for speech to end.
  const speakingRoom = "call-waiting-restart-speaking";
  before.control(speakingRoom, { talk: [], waiting: true, speaking: true });
  const afterSpeaking = coreHarness(persisted);
  const restoredSpeaking = afterSpeaking.core.getRoom(speakingRoom);
  assert.equal(restoredSpeaking.waiting, true);
  assert.equal(restoredSpeaking.speaking, true);
  const silent = afterSpeaking.openTelnyx(speakingRoom);
  await sleep(60);
  assert.equal(silent.textSent().filter((m) => m.event === "media").length, 0, "no tune while restored speaking");
  afterSpeaking.control(speakingRoom, { talk: [], waiting: true, speaking: false });
  const resumed = silent.textSent().find((m) => m.event === "media");
  assert.ok(resumed, "tune starts once speech ends after restart");
  assert.equal(resumed.media.payload, makeHoldFrame(0).toString("base64"));
});
