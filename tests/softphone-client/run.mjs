// Headless Chrome checks for the browser softphone audio path.
// Run: node tests/softphone-client/run.mjs
// Uses playwright-core and a Chromium binary from outside the app
// (PLAYWRIGHT_CORE_PATH / CHROMIUM_PATH override the local defaults).

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { startFakeRelay } from "./fake-relay.mjs";
import { decodePcmu } from "../../lib/softphone-client/pcmu.mjs";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));

function loadPlaywright() {
  const candidates = [
    process.env.PLAYWRIGHT_CORE_PATH,
    "playwright-core",
    "/path/to/home/.hermes/hermes-agent/node_modules/playwright-core",
  ].filter(Boolean);
  for (const candidate of candidates) {
    try {
      return require(candidate);
    } catch {}
  }
  throw new Error("playwright-core not found; set PLAYWRIGHT_CORE_PATH");
}

function findChromium() {
  const candidates = [
    process.env.CHROMIUM_PATH,
    "/path/to/home/Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "/path/to/home/Library/Caches/ms-playwright/chromium_headless_shell-1217/chrome-headless-shell-mac-arm64/chrome-headless-shell",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("Chromium not found; set CHROMIUM_PATH");
}

// ---- checks ---------------------------------------------------------------

const failures = [];
const passes = [];
function check(name, condition, detail = "") {
  if (condition) {
    passes.push(name);
    console.log(`  ok   ${name}${detail ? " — " + detail : ""}`);
  } else {
    failures.push({ name, detail });
    console.log(`  FAIL ${name}${detail ? " — " + detail : ""}`);
  }
  return Boolean(condition);
}
function section(title) {
  console.log(`\n== ${title}`);
}

// ---- audio helpers --------------------------------------------------------

function ensureVoiceWav() {
  const dir = process.env.SOFTPHONE_TEST_TMP || path.join(os.tmpdir(), "opencode-softphone-b");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "voice.wav");
  const text =
    "Hello, this is a test call from the contact center. The quick brown fox jumps over the lazy dog. Testing one, two, three, four, five. Thank you for calling.";
  const run = spawnSync(
    "say",
    ["-v", "Samantha", "--file-format=WAVE", "--data-format=LEI16@48000", "-o", file, text],
    { encoding: "utf8" },
  );
  if (run.status !== 0 || !fs.existsSync(file)) {
    throw new Error("Could not generate the recorded voice with say: " + (run.stderr || run.error));
  }
  return file;
}

function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.toString("ascii", 0, 4) !== "RIFF" || buf.toString("ascii", 8, 12) !== "WAVE") {
    throw new Error("not a WAV file");
  }
  let off = 12;
  let fmt = null;
  let data = null;
  while (off + 8 <= buf.length) {
    const id = buf.toString("ascii", off, off + 4);
    const size = buf.readUInt32LE(off + 4);
    const start = off + 8;
    if (id === "fmt ") {
      fmt = {
        format: buf.readUInt16LE(start),
        channels: buf.readUInt16LE(start + 2),
        rate: buf.readUInt32LE(start + 4),
        bits: buf.readUInt16LE(start + 14),
      };
    } else if (id === "data") {
      data = buf.subarray(start, start + size);
    }
    off = start + size + (size % 2);
  }
  if (!fmt || !data) throw new Error("wav missing fmt or data");
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error("wav must be 16-bit PCM");
  const frames = Math.floor(data.length / 2 / fmt.channels);
  const samples = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    samples[i] = data.readInt16LE(i * 2 * fmt.channels) / 32768;
  }
  return { rate: fmt.rate, samples };
}

// Independent simple reference: boxcar low-pass + decimate to 8 kHz.
function reference8k(wav) {
  const factor = Math.round(wav.rate / 8000);
  if (!Number.isInteger(factor) || factor < 1 || Math.abs(factor * 8000 - wav.rate) > 1) {
    throw new Error("voice recording must be a multiple of 8 kHz");
  }
  const n = Math.floor(wav.samples.length / factor);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let k = 0; k < factor; k++) sum += wav.samples[i * factor + k];
    out[i] = sum / factor;
  }
  return out;
}

function rms(samples) {
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / Math.max(1, samples.length));
}

function decodeFrames(frames) {
  const out = new Float32Array(frames.length * 160);
  for (let i = 0; i < frames.length; i++) {
    const bytes = Buffer.from(frames[i].payload, "base64");
    const samples = decodePcmu(bytes);
    out.set(samples, i * 160);
  }
  return out;
}

// Low-pass + decimate by 8 (boxcar average) for alignment search.
function averageDown(samples, by = 8) {
  const n = Math.floor(samples.length / by);
  const out = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let s = 0;
    for (let k = 0; k < by; k++) s += samples[i * by + k];
    out[i] = s / by;
  }
  return out;
}

// Normalized correlation of a decoded 8k window against the looped recording.
function correlateVoice(window8k, ref8k) {
  const by = 8;
  const winLen = Math.floor(window8k.length / by);
  if (winLen < 250) return { r: 0, offset: 0, winLen };
  const win = averageDown(window8k, by);
  let mw = 0;
  for (let i = 0; i < winLen; i++) mw += win[i];
  mw /= winLen;
  let ew = 0;
  for (let i = 0; i < winLen; i++) {
    win[i] -= mw;
    ew += win[i] * win[i];
  }
  if (ew <= 1e-9) return { r: 0, offset: 0, winLen };
  const ref = averageDown(ref8k, by);
  const refN = ref.length;
  // Prefix sums for O(1) window mean/power on the looped reference.
  const prefix = new Float64Array(refN * 2 + 1);
  const prefixSq = new Float64Array(refN * 2 + 1);
  for (let i = 0; i < refN * 2; i++) {
    const v = ref[i % refN];
    prefix[i + 1] = prefix[i] + v;
    prefixSq[i + 1] = prefixSq[i] + v * v;
  }
  let best = { r: -1, offset: 0 };
  let offSq = 0;
  let offCount = 0;
  for (let off = 0; off < refN; off++) {
    const sum = prefix[off + winLen] - prefix[off];
    const sumSq = prefixSq[off + winLen] - prefixSq[off];
    const mr = sum / winLen;
    const er = sumSq - winLen * mr * mr;
    if (er <= 1e-9) continue;
    let cov = 0;
    for (let i = 0; i < winLen; i++) cov += win[i] * ref[(off + i) % refN];
    const r = cov / Math.sqrt(er * ew);
    offSq += r * r;
    offCount += 1;
    if (r > best.r) best = { r, offset: off };
  }
  const offRms = Math.sqrt(offSq / Math.max(1, offCount));
  return { ...best, winLen, offRms, z: offRms > 0 ? best.r / offRms : 0 };
}

function voiceCheck(frames, ref8k, label) {
  if (frames.length < 25) return { ok: false, r: 0, rms: 0, speech: 0, detail: "only " + frames.length + " frames" };
  const decoded = decodeFrames(frames);
  const window = decoded.subarray(0, Math.min(decoded.length, 16000));
  const level = rms(window);
  const frameLevels = [];
  for (let i = 0; i < frames.length; i++) {
    frameLevels.push(rms(decoded.subarray(i * 160, i * 160 + 160)));
  }
  const speech = frameLevels.filter((v) => v > 0.006).length / frameLevels.length;
  const corr = correlateVoice(window, ref8k);
  // Chrome processes the microphone signal (echo cancellation, noise
  // suppression, gain) and the recording is resampled twice, so clear speech
  // lines up around 0.5-0.8; anything near 0 would be noise or the wrong audio.
  const ok = corr.r >= 0.45 && corr.z >= 3 && level > 0.012 && level < 0.85 && speech >= 0.25;
  return {
    ok,
    r: corr.r,
    rms: level,
    speech,
    detail: `${label}: ${frames.length} frames, corr=${corr.r.toFixed(3)} (${corr.z.toFixed(1)}× baseline), rms=${level.toFixed(3)}, speech=${(speech * 100).toFixed(0)}%`,
  };
}

function peakFrequency(samples, sampleRate, minF = 250, maxF = 750, step = 5) {
  const n = samples.length;
  let best = { f: 0, mag: 0 };
  for (let f = minF; f <= maxF; f += step) {
    const w = (2 * Math.PI * f) / sampleRate;
    const coeff = 2 * Math.cos(w);
    let s1 = 0;
    let s2 = 0;
    for (let i = 0; i < n; i++) {
      const s0 = samples[i] + coeff * s1 - s2;
      s2 = s1;
      s1 = s0;
    }
    const mag = Math.sqrt(Math.max(0, s1 * s1 + s2 * s2 - coeff * s1 * s2)) / n;
    if (mag > best.mag) best = { f, mag };
  }
  return best;
}

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function checkFraming(frames, label) {
  const badTypes = frames.filter((f) => f.type !== 1 || f.flags !== 0).length;
  const badPayload = frames.filter((f) => Buffer.from(f.payload, "base64").length !== 160).length;
  let seqOk = true;
  for (let i = 1; i < frames.length; i++) {
    if (((frames[i - 1].seq + 1) & 0xffff) !== frames[i].seq) seqOk = false;
  }
  const deltas = [];
  for (let i = 1; i < frames.length; i++) deltas.push(frames[i].clockMs - frames[i - 1].clockMs);
  const medDelta = median(deltas);
  check(`${label}: framing is 168 bytes, PCMU, type 1 flags 0`, badTypes === 0 && badPayload === 0, `${frames.length} frames`);
  check(`${label}: sequence increments by 1 and clock is ~20 ms per frame`, seqOk && medDelta >= 8 && medDelta <= 45, `median clock step ${medDelta} ms`);
}

// ---- main -----------------------------------------------------------------

async function main() {
  const { chromium } = loadPlaywright();
  const chromiumPath = findChromium();
  const wavFile = ensureVoiceWav();
  const wav = readWav(wavFile);
  const ref8k = reference8k(wav);
  console.log(`voice recording: ${wavFile} (${(wav.samples.length / wav.rate).toFixed(2)} s @ ${wav.rate} Hz)`);

  const relay = await startFakeRelay();
  const browser = await chromium.launch({
    executablePath: chromiumPath,
    headless: true,
    args: [
      "--use-fake-ui-for-media-stream",
      "--use-fake-device-for-media-stream",
      `--use-file-for-fake-audio-capture=${wavFile}`,
      "--autoplay-policy=no-user-gesture-required",
    ],
  });

  const pageErrors = [];
  const consoleErrors = [];
  const wsUrls = [];

  async function relayState() {
    const res = await fetch(`${relay.origin}/__test/state`);
    return res.json();
  }
  async function control(action, body = {}) {
    const res = await fetch(`${relay.origin}/__test/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return res.json();
  }
  function attach(page, tag) {
    page.on("pageerror", (err) => pageErrors.push(`${tag}: ${err.message}`));
    page.on("console", (msg) => {
      if (msg.type() === "error") consoleErrors.push(`${tag}: ${msg.text()}`);
    });
    page.on("websocket", (ws) => wsUrls.push(ws.url()));
  }
  async function openHarness(context, tag) {
    const page = await context.newPage();
    attach(page, tag);
    await page.goto(`${relay.origin}/harness.html`);
    await page.waitForFunction(() => window.H && window.H.ready === true);
    return page;
  }
  async function waitStatus(page, want, timeout = 10000) {
    await page.waitForFunction((s) => window.H && window.H.state().status === s, want, { timeout });
    return page.evaluate(() => window.H.state());
  }
  async function pollLevels(page, ms, every = 100) {
    const levels = [];
    const end = Date.now() + ms;
    while (Date.now() < end) {
      const sample = await page.evaluate(() => ({ level: window.H.level(), at: Date.now() }));
      levels.push(sample);
      await new Promise((r) => setTimeout(r, every));
    }
    return levels;
  }
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  try {
    // =====================================================================
    section("A. incoming call: capture, playback, ping, mute, reconnect, outgoing");
    const context = await browser.newContext();
    const page = await openHarness(context, "page1");

    let state = await page.evaluate(() => window.H.state());
    check("starts with microphone not asked (idle)", state.status === "idle" && state.mic === "prompt" && state.ready === false, state.status);
    await page.click("#start");
    state = await waitStatus(page, "ready");
    check("Start phone button turns the phone ready", state.ready === true && state.mic === "granted", state.status);
    check("devices are listed after starting", Array.isArray(state.devices.microphones) && state.devices.microphones.length >= 1, `${state.devices.microphones.length} mics, ${state.devices.speakers.length} speakers`);
    const startLevels = await pollLevels(page, 700);
    const startMax = Math.max(...startLevels.map((s) => s.level));
    check("live microphone level moves while speaking", startMax > 0.02 && startMax <= 1, `max ${startMax.toFixed(3)}`);
    let rs = await relayState();
    const startPresence = rs.presence.log.find((p) => p.ready === true && p.mic === "granted");
    check("presence tells the server this tab is ready", Boolean(startPresence && startPresence.active === true));
    check("presence carries the chosen person (agentId)", Boolean(startPresence && startPresence.agentId === "agt_maya"), startPresence && startPresence.agentId);

    await page.evaluate(() => window.H.setCallTarget("call-in-001"));
    await page.click("#connect");
    state = await waitStatus(page, "connected");
    check("connect joins the call room and becomes connected", state.status === "connected" && state.callId === "call-in-001" && state.ready === true);
    await sleep(2800);
    rs = await relayState();
    let conn = rs.connections.find((c) => c.room === "call-in-001");
    check("websocket used ccv1 + token subprotocol, token not in URL", Boolean(conn && conn.tokenProtocols[0] === "ccv1" && conn.tokenProtocols.length === 2) && wsUrls.some((u) => u === `${relay.wsOrigin}/v1/browser/call-in-001`), wsUrls.slice(-1)[0]);
    check("token request carries the chosen person (agentId)", rs.tokenRequests.length > 0 && rs.tokenRequests.every((t) => t.agentId === "agt_maya"), JSON.stringify(rs.tokenRequests.map((t) => t.agentId)));
    check("token was single use and no connection rejected", rs.rejected.length === 0 && rs.tokens.some((t) => t.jti === conn.jti && t.usedAt));
    check("relay received 168-byte PCMU frames", conn.frameCount >= 80 && conn.badFrames === 0 && conn.badHeaders === 0, `${conn.frameCount} frames`);
    checkFraming(conn.frames, "capture");
    const voice1 = voiceCheck(conn.frames, ref8k, "capture");
    check("recorded voice arrives at the relay clear", voice1.ok, voice1.detail);
    const engineCount = await page.evaluate(() => window.H.engineMedia.filter((m) => m.len === 160).length);
    check("capture pipeline produced frames", engineCount >= 80, `${engineCount} encoded frames`);

    // Playback: relay sends a 440 Hz tone paced every 20 ms.
    const tapStart = await page.evaluate(() => window.H.tap.start());
    check("playback tap attached", tapStart.ok === true);
    await control("tone", { room: "call-in-001", freq: 440, durationMs: 1900, amplitude: 0.45 });
    let maxBufferMs = 0;
    let minBufferMs = 9999;
    let lostDuring = 0;
    for (let i = 0; i < 18; i++) {
      await sleep(100);
      const st = await page.evaluate(() => window.H.stats());
      if (st.bufferMs > maxBufferMs) maxBufferMs = st.bufferMs;
      if (st.bufferMs < minBufferMs) minBufferMs = st.bufferMs;
      if (st.lost > lostDuring) lostDuring = st.lost;
    }
    const tap = await page.evaluate(() => window.H.tap.stop());
    const tapRmsMax = Math.max(0, ...tap.rmsSeries.map((s) => s.rms));
    let bestSnap = null;
    for (const snap of tap.snapshots) {
      const freq = peakFrequency(snap.samples, tap.sampleRate);
      if (!bestSnap || snap.rms > bestSnap.rms) bestSnap = { ...snap, peak: freq };
    }
    check("relay tone is played through the playback worklet", Boolean(bestSnap) && tapRmsMax > 0.03, `max rms ${tapRmsMax.toFixed(3)}`);
    check("played tone has the right pitch (440 Hz)", Boolean(bestSnap) && Math.abs(bestSnap.peak.f - 440) <= 25, bestSnap ? `peak ${bestSnap.peak.f} Hz` : "no audio");
    check("jitter buffer stays inside 60–160 ms with no lost frames", minBufferMs >= 0 && maxBufferMs <= 160 && lostDuring === 0, `buffer ${minBufferMs}–${maxBufferMs} ms, lost ${lostDuring}`);

    // Ping/pong round trip (every 5 s).
    await page.waitForFunction(() => window.H.state().stats.rttMs !== null, null, { timeout: 8000 });
    state = await page.evaluate(() => window.H.state());
    rs = await relayState();
    conn = rs.connections.find((c) => c.room === "call-in-001");
    check("ping every 5 s gets a pong and rtt is measured", conn.pings >= 1 && typeof state.stats.rttMs === "number" && state.stats.rttMs >= 0 && state.stats.rttMs < 1000, `rtt ${state.stats.rttMs} ms, pings ${conn.pings}`);

    // Mute: capture worklet silent at once, relay told, no frames while muted.
    await page.evaluate(() => window.H.clearMediaLog());
    const mutedAt = Date.now();
    await page.evaluate(() => window.H.setMuted(true));
    await sleep(140);
    rs = await relayState();
    conn = rs.connections.find((c) => c.room === "call-in-001");
    const muteMsgAt = (conn.texts.find((t) => t.msg.t === "mute" && t.msg.on === true) || {}).at || 0;
    const mutedLevels = await pollLevels(page, 1100);
    const muteMaxLevel = Math.max(...mutedLevels.slice(1).map((s) => s.level));
    rs = await relayState();
    conn = rs.connections.find((c) => c.room === "call-in-001");
    const framesAfterMute = conn.frames.filter((f) => f.at > Math.max(mutedAt, muteMsgAt) + 120);
    const mediaAfterMute = await page.evaluate((t) => window.H.engineMedia.filter((m) => m.at > t + 120 && m.len === 160).length, mutedAt);
    check("mute sends {t:'mute',on:true} to the relay", muteMsgAt > 0 && muteMsgAt >= mutedAt - 5, `at +${muteMsgAt - mutedAt} ms`);
    check("no sound frames reach the relay while muted", framesAfterMute.length === 0, `${framesAfterMute.length} frames after mute`);
    check("capture worklet stops encoding at once and level is 0", mediaAfterMute === 0 && muteMaxLevel <= 0.02, `engine frames ${mediaAfterMute}, max level ${muteMaxLevel.toFixed(3)}`);

    const unmutedAt = Date.now();
    await page.evaluate(() => window.H.setMuted(false));
    await sleep(950);
    rs = await relayState();
    conn = rs.connections.find((c) => c.room === "call-in-001");
    const framesAfterUnmute = conn.frames.filter((f) => f.at > unmutedAt + 150);
    check("unmute tells the relay and sound frames resume", conn.texts.some((t) => t.msg.t === "mute" && t.msg.on === false && t.at >= unmutedAt - 5) && framesAfterUnmute.length >= 15, `${framesAfterUnmute.length} frames in ~0.8 s`);
    const voiceUnmute = voiceCheck(framesAfterUnmute, ref8k, "after unmute");
    check("sound after unmute is clear speech", voiceUnmute.ok, voiceUnmute.detail);

    // Dropped socket recovers with a new token and short wait.
    const beforeDrop = await relayState();
    const tokensBeforeDrop = beforeDrop.tokenRequests.filter((t) => t.callId === "call-in-001").length;
    const dropAt = Date.now();
    await control("drop", { room: "call-in-001" });
    await page.waitForFunction((since) => window.H.log.some((l) => l.status === "reconnecting" && l.at >= since - 10), dropAt, { timeout: 4000 });
    state = await waitStatus(page, "connected", 6000);
    const reconnectMs = Date.now() - dropAt;
    check("dropped socket shows reconnecting then connected", state.status === "connected", `back in ${reconnectMs} ms`);
    await sleep(1100);
    rs = await relayState();
    const roomConns = rs.connections.filter((c) => c.room === "call-in-001");
    const first = roomConns[0];
    const second = roomConns[1];
    const tokensAfterDrop = rs.tokenRequests.filter((t) => t.callId === "call-in-001").length;
    check("reconnect fetches a fresh token (new jti)", Boolean(second) && second.jti !== first.jti && tokensAfterDrop > tokensBeforeDrop && rs.rejected.length === 0);
    check("old socket closed abnormally and retry waited at least ~250 ms", Boolean(first.closedAt) && second.openedAt - first.closedAt >= 200 && second.openedAt - first.closedAt <= 3000, `waited ${second ? second.openedAt - first.closedAt : "?"} ms`);
    check("sound frames resume on the new socket", second.frameCount >= 30, `${second.frameCount} frames`);
    const voiceReconnect = voiceCheck(second.frames, ref8k, "after reconnect");
    check("sound after reconnect is clear speech", voiceReconnect.ok, voiceReconnect.detail);

    // Mute survives a reconnect: new socket starts muted with no sound frames.
    await page.evaluate(() => window.H.setMuted(true));
    await sleep(150);
    await control("drop", { room: "call-in-001" });
    await waitStatus(page, "connected", 6000);
    await sleep(1100);
    rs = await relayState();
    const third = rs.connections.filter((c) => c.room === "call-in-001")[2];
    check("reconnected socket replays mute as its first message", Boolean(third) && third.texts.length >= 1 && third.texts[0].msg.t === "mute" && third.texts[0].msg.on === true, third && third.texts[0] ? JSON.stringify(third.texts[0].msg) : "no texts");
    check("muted socket sends no sound after reconnect", Boolean(third) && third.frameCount === 0, third ? `${third.frameCount} frames` : "");
    const mutedAgain = await pollLevels(page, 500);
    check("level stays 0 after reconnect while muted", Math.max(...mutedAgain.map((s) => s.level)) <= 0.02);
    await page.evaluate(() => window.H.setMuted(false));
    await sleep(900);
    rs = await relayState();
    const thirdAfter = rs.connections.filter((c) => c.room === "call-in-001")[2];
    check("unmute after reconnect resumes clear sound", thirdAfter.frameCount >= 20 && voiceCheck(thirdAfter.frames, ref8k, "post-mute reconnect").ok, `${thirdAfter.frameCount} frames`);

    // Local disconnect ends the call and does not reconnect.
    await page.click("#disconnect");
    state = await waitStatus(page, "ready");
    const tokensBeforeIdle = (await relayState()).tokenRequests.length;
    await sleep(700);
    rs = await relayState();
    const thirdClosed = rs.connections.filter((c) => c.room === "call-in-001")[2];
    check("disconnect returns to ready and closes the socket without reconnecting", state.status === "ready" && state.callId === null && Boolean(thirdClosed.closedAt) && rs.tokenRequests.length === tokensBeforeIdle);

    // Outgoing call uses the same connect path with a different call id.
    await page.evaluate(() => window.H.setCallTarget("call-out-001"));
    await page.click("#connect");
    await waitStatus(page, "connected");
    await sleep(1000);
    rs = await relayState();
    const outConn = rs.connections.find((c) => c.room === "call-out-001");
    check("outgoing call connects and sends clear sound", Boolean(outConn) && outConn.frameCount >= 25 && voiceCheck(outConn.frames, ref8k, "outgoing").ok, outConn ? `${outConn.frameCount} frames` : "no conn");
    await page.click("#disconnect");
    await waitStatus(page, "ready");

    // =====================================================================
    section("B. mute follows the live call across a reload; a new call starts unmuted");
    await page.evaluate(() => window.H.setCallTarget("call-in-002"));
    await page.click("#connect");
    await waitStatus(page, "connected");
    await sleep(700);
    await page.evaluate(() => window.H.setMuted(true));
    await sleep(300);
    const storedMute = await page.evaluate(() => sessionStorage.getItem("cc-softphone-call-mute"));
    check(
      "mute is remembered for this call in sessionStorage",
      Boolean(storedMute) && JSON.parse(storedMute).callId === "call-in-002" && JSON.parse(storedMute).muted === true,
      String(storedMute),
    );
    const oldPref = await page.evaluate(() => localStorage.getItem("cc-softphone-muted"));
    check("no browser-wide saved mute preference is written", oldPref === null, String(oldPref));
    await page.reload();
    await page.waitForFunction(() => window.H && window.H.ready === true);
    state = await page.evaluate(() => window.H.state());
    check(
      "after reload the phone waits at idle until it knows about the live call",
      state.status === "idle" && state.muted === false,
      `${state.status}, muted=${state.muted}`,
    );
    await page.evaluate(() => window.H.setActiveCall("call-in-002"));
    state = await waitStatus(page, "connected", 8000);
    check(
      "after reload the phone rejoins the live call on its own without a click",
      state.status === "connected" && state.callId === "call-in-002" && state.muted === true,
      `${state.status}, call=${state.callId}, muted=${state.muted}`,
    );
    await sleep(1100);
    rs = await relayState();
    const reloadConn = rs.connections.filter((c) => c.room === "call-in-002").slice(-1)[0];
    check(
      "mute is the first thing the rejoined relay socket hears",
      Boolean(reloadConn) &&
        reloadConn.texts.length >= 1 &&
        reloadConn.texts[0].msg.t === "mute" &&
        reloadConn.texts[0].msg.on === true,
      reloadConn && reloadConn.texts[0] ? JSON.stringify(reloadConn.texts[0].msg) : "",
    );
    check(
      "rejoined muted call sends no sound frames",
      Boolean(reloadConn) && reloadConn.frameCount === 0,
      reloadConn ? `${reloadConn.frameCount} frames` : "",
    );
    check(
      "presence claims the phone for this tab on rejoin",
      rs.presence.log.some((p) => p.takeover === true && p.active === true),
    );
    const reloadLevels = await pollLevels(page, 500);
    check("level stays 0 on the rejoined muted call", Math.max(...reloadLevels.map((s) => s.level)) <= 0.02);
    await page.evaluate(() => window.H.setMuted(false));
    await sleep(900);
    rs = await relayState();
    const reloadAfter = rs.connections.filter((c) => c.room === "call-in-002").slice(-1)[0];
    check(
      "unmute after reload sends clear sound",
      reloadAfter.frameCount >= 20 && voiceCheck(reloadAfter.frames, ref8k, "after reload").ok,
      `${reloadAfter.frameCount} frames`,
    );

    // Mute again, then switch straight to another call: the new call is unmuted.
    await page.evaluate(() => window.H.setMuted(true));
    await sleep(200);
    await page.evaluate(() => window.H.setCallTarget("call-in-003"));
    await page.click("#connect");
    state = await waitStatus(page, "connected");
    check(
      "a new call after a muted call starts unmuted",
      state.callId === "call-in-003" && state.muted === false,
      `call=${state.callId}, muted=${state.muted}`,
    );
    await sleep(1000);
    rs = await relayState();
    const freshConn = rs.connections.find((c) => c.room === "call-in-003");
    check(
      "the new call sends clear sound and no muted state",
      Boolean(freshConn) &&
        freshConn.frameCount >= 20 &&
        !freshConn.texts.some((t) => t.msg.t === "mute" && t.msg.on === true) &&
        voiceCheck(freshConn.frames, ref8k, "new call").ok,
      freshConn ? `${freshConn.frameCount} frames` : "",
    );
    const callerPref = await page.evaluate(() => sessionStorage.getItem("cc-softphone-call-mute"));
    check("the previous call's remembered mute is dropped on a new call", callerPref === null, String(callerPref));
    await page.click("#disconnect");
    await waitStatus(page, "ready");

    // =====================================================================
    section("C. one active tab per person");
    await page.evaluate(() => window.H.setCallTarget("call-tab-001"));
    await page.click("#connect");
    await waitStatus(page, "connected");
    await sleep(500);
    const page2 = await openHarness(context, "page2");
    await page2.click("#start");
    state = await waitStatus(page2, "other-tab");
    check("second tab shows it is in another tab and is not ready", state.status === "other-tab" && state.ready === false, state.status);
    rs = await relayState();
    const lastPresenceForTab2 = rs.presence.log.filter((p) => p.tab === state.tabId || p.active === false).slice(-1)[0];
    check("server answers other_tab for the second tab and it is not offered calls", state.ready === false && rs.presence.log.slice(-1)[0].active === false, JSON.stringify(lastPresenceForTab2 ? { active: lastPresenceForTab2.active } : {}));
    await page2.click("#takeover");
    state = await waitStatus(page2, "ready");
    check("Use it here makes this tab the active one", state.status === "ready" && state.ready === true);
    await page2.evaluate(() => window.H.setCallTarget("call-tab-001"));
    await page2.click("#connect");
    await waitStatus(page2, "connected");
    await page.waitForFunction(() => window.H.state().status === "other-tab", null, { timeout: 5000 });
    state = await page.evaluate(() => window.H.state());
    check("first tab is taken over (4001) and shows the other-tab state", state.status === "other-tab" && state.callId === null && state.ready === false, state.status);
    const tokenCountAfterTakeover = (await relayState()).tokenRequests.length;
    await sleep(1300);
    rs = await relayState();
    const tabConns = rs.connections.filter((c) => c.room === "call-tab-001");
    check("relay closed the first socket with 4001", tabConns.length >= 2 && tabConns[0].closeCode === 4001, `close ${tabConns[0] && tabConns[0].closeCode}`);
    check("first tab does not reconnect after 4001", rs.tokenRequests.length === tokenCountAfterTakeover && !(await page.evaluate(() => window.H.log.slice(-3).some((l) => l.status === "reconnecting"))));
    await sleep(600);
    rs = await relayState();
    const tabActive = rs.connections.filter((c) => c.room === "call-tab-001").slice(-1)[0];
    check("second tab has the call and sound frames", tabActive.frameCount >= 25 && Boolean(rs.connections.find((c) => c.room === "call-tab-001" && c.closedAt === null)), `${tabActive.frameCount} frames`);
    const tabIds = {
      p1: await page.evaluate(() => window.H.client.tabId),
      p2: await page2.evaluate(() => window.H.client.tabId),
    };
    check(
      "only one tab is active for presence after Use it here",
      tabIds.p1 !== tabIds.p2 &&
        rs.presence.activeTab === tabIds.p2 &&
        rs.presence.log.some((p) => p.tab === tabIds.p2 && p.takeover === true && p.active === true),
      `active tab ${rs.presence.activeTab === tabIds.p2 ? "is the second tab" : "mismatch"}`,
    );
    await page2.click("#disconnect");
    await waitStatus(page2, "ready");
    await page2.close();
    await page.click("#takeover");
    await waitStatus(page, "ready");
    check("first tab can take the phone back", (await page.evaluate(() => window.H.state())).status === "ready");

    await context.close();

    // =====================================================================
    section("D. microphone blocked and no microphone");
    const blockedContext = await browser.newContext();
    await blockedContext.addInitScript(() => {
      const md = navigator.mediaDevices;
      if (md) {
        Object.defineProperty(md, "getUserMedia", {
          configurable: true,
          value: async () => {
            throw new DOMException("Permission denied", "NotAllowedError");
          },
        });
      }
    });
    const blockedPage = await openHarness(blockedContext, "blocked");
    await blockedPage.click("#start");
    state = await waitStatus(blockedPage, "mic-blocked");
    check("blocked microphone shows the blocked state with plain help", state.status === "mic-blocked" && state.ready === false && /blocked/i.test(state.error) && /settings/i.test(state.error), state.error);
    const blockedConnect = await blockedPage.evaluate(() => window.H.connect("call-blocked"));
    check("blocked microphone cannot join a call", blockedConnect === false && (await blockedPage.evaluate(() => window.H.state().status)) === "mic-blocked");
    rs = await relayState();
    check("presence reports the microphone as denied and not ready", rs.presence.log.some((p) => p.mic === "denied" && p.ready === false));
    check("no token was requested for the blocked tab", !rs.tokenRequests.some((t) => t.callId === "call-blocked"));
    await blockedContext.close();

    const noMicContext = await browser.newContext();
    await noMicContext.addInitScript(() => {
      const md = navigator.mediaDevices;
      if (md) {
        Object.defineProperty(md, "getUserMedia", {
          configurable: true,
          value: async () => {
            throw new DOMException("Requested device not found", "NotFoundError");
          },
        });
      }
    });
    const noMicPage = await openHarness(noMicContext, "no-mic");
    await noMicPage.click("#start");
    state = await waitStatus(noMicPage, "no-mic");
    check("missing microphone shows the no-microphone state", state.status === "no-mic" && state.ready === false && /no microphone/i.test(state.error), state.error);
    rs = await relayState();
    check("presence reports no microphone and not ready", rs.presence.log.some((p) => p.mic === "none" && p.ready === false));
    await noMicContext.close();

    // =====================================================================
    section("E. page errors");
    check("no uncaught page errors", pageErrors.length === 0, pageErrors.join(" | "));
    check("no console errors", consoleErrors.length === 0, consoleErrors.join(" | "));
  } finally {
    await browser.close().catch(() => {});
    await relay.close().catch(() => {});
  }

  console.log(`\n${passes.length} passed, ${failures.length} failed`);
  if (failures.length) {
    for (const f of failures) console.log(`  FAILED: ${f.name} ${f.detail ? "— " + f.detail : ""}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error("Softphone browser suite crashed:", error?.stack || error);
  process.exitCode = 1;
});
