// Softphone relay live proof (contract ccv1).
// Default (no --call): smoke test against the hosted relay, no Telnyx call placed.
// With --call: one real proof call from Call Control app 1000000000000000001
// (+12028675300) to the AI test assistant (+12028675302), <= 2 min, webhook to
// the proof's own tunnel, hung up by this script and checked to 0 active calls.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION, hmacHex, makeBrowserToken, signControlHeaders, summarizeMs,
} from "../../relay/src/contract.mjs";
import { connectWs } from "./lib/ws.mjs";
import { writeWav8kFromUlaw } from "./lib/audio.mjs";
import { startLiveHost } from "./live-host.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const HOME = process.env.HOME;
const ROOT = "/path/to/cc-swarm";
const EVIDENCE_DIR = path.join(ROOT, "reports/softphone/evidence");
const LIVE_DIR = path.join(EVIDENCE_DIR, "live");
const LOGS_DIR = path.join(ROOT, "logs");
const AUDIO_DIR = path.join(EVIDENCE_DIR, "audio");
const FAKE_MIC = path.join(AUDIO_DIR, "fake-mic-amber.wav");
const LEDGER_FILE = path.join(LOGS_DIR, "round88-proof-calls.json");
const HOSTED_BASE = "https://audio-relay.example.com";
const CALL_LIMIT = 6;
const COST_LIMIT_USD = 2;
const MINUTE_COST_USD = 0.17;
const CONNECTION_ID = "1000000000000000001";
const FROM_NUMBER = "+12028675300";
const AI_NUMBER = "+12028675302";
const ASSISTANT_ID = "assistant-00000000-0000-4000-8000-000000000021";

const args = process.argv.slice(2);
const flags = new Set(args.filter((a) => a.startsWith("--") && !a.includes("=")));
const kv = Object.fromEntries(
  args.filter((a) => a.startsWith("--") && a.includes("=")).map((a) => [a.slice(2, a.indexOf("=")), a.slice(a.indexOf("=") + 1)]),
);
const DO_CALL = flags.has("--call");
const SKIP_STALLS = flags.has("--no-stalls");
const RELAY_MODE = kv.relay || "hosted";
const LABEL = kv.label || ("call-" + new Date().toISOString().replace(/[-:.TZ]/g, "").slice(4, 14));
const MAX_CALL_SECONDS = Math.max(30, Math.min(115, Number(kv["max-seconds"] || 100)));
const SECRET = fs.readFileSync(path.join(HOME, ".config/cc-swarm/softphone-relay-secret"), "utf8").trim();
const API_KEY = fs.readFileSync(path.join(HOME, ".config/telnyx/api_key"), "utf8").trim();

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const nowSec = () => Math.floor(Date.now() / 1000);
const checks = [];
function check(cond, name, detail = "") {
  checks.push({ name, pass: Boolean(cond), detail });
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  return Boolean(cond);
}
async function waitFor(fn, timeoutMs, label, every = 100) {
  const start = Date.now();
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try { const v = await fn(); if (v) return v; } catch (e) { lastErr = e; }
    await sleep(every);
  }
  throw new Error("timeout waiting for " + label + (lastErr ? " (" + (lastErr.message || lastErr) + ")" : ""));
}

function etNow() {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/New_York", hour12: false, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit",
  }).formatToParts(new Date());
  const o = Object.fromEntries(parts.map((p) => [p.type, p.value]));
  return { date: `${o.year}-${o.month}-${o.day}`, hour: Number(o.hour), minute: Number(o.minute), label: `${o.year}-${o.month}-${o.day} ${o.hour}:${o.minute} ET` };
}
function readLedger() {
  try { return JSON.parse(fs.readFileSync(LEDGER_FILE, "utf8")); } catch { return []; }
}
function writeLedger(rows) {
  fs.writeFileSync(LEDGER_FILE, JSON.stringify(rows, null, 2));
  try { fs.chmodSync(LEDGER_FILE, 0o600); } catch { /* ignore */ }
}

async function telnyx(method, p, body) {
  const r = await fetch("https://api.telnyx.com/v2" + p, {
    method,
    headers: { Authorization: "Bearer " + API_KEY, ...(body !== undefined ? { "content-type": "application/json" } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(25000),
  });
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return { status: r.status, json, text };
}

function whisper(wavFile, outDir) {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(outDir, { recursive: true });
    const p = spawn("/opt/homebrew/bin/whisper", [
      wavFile, "--model", "base", "--output_format", "txt", "--output_dir", outDir,
      "--language", "en", "--fp16", "False", "--verbose", "False",
    ], { stdio: ["ignore", "ignore", "pipe"] });
    let err = "";
    p.stderr.on("data", (d) => { err += d.toString(); if (err.length > 4000) err = err.slice(-2000); });
    p.on("error", reject);
    p.on("close", (code) => {
      const base = path.basename(wavFile).replace(/\.wav$/i, "");
      const txt = path.join(outDir, base + ".txt");
      if (code === 0 && fs.existsSync(txt)) resolve(fs.readFileSync(txt, "utf8").trim());
      else reject(new Error("whisper failed code=" + code + " " + err.slice(-300)));
    });
  });
}

function startTunnel(targetUrl, logPath) {
  return new Promise((resolve, reject) => {
    const fd = fs.openSync(logPath, "a");
    const proc = spawn("cloudflared", ["tunnel", "--url", targetUrl, "--no-autoupdate"], {
      stdio: ["ignore", "ignore", "pipe"],
    });
    let resolved = false;
    let stopped = false;
    let buf = "";
    const timer = setTimeout(() => {
      if (!resolved) { resolved = true; reject(new Error("cloudflared tunnel timeout: " + buf.slice(-300))); }
    }, 30000);
    proc.stderr.on("data", (d) => {
      const s = d.toString();
      if (stopped) return;
      buf += s;
      try { fs.writeSync(fd, s); } catch { /* ignore */ }
      const m = buf.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m && !resolved) {
        resolved = true;
        clearTimeout(timer);
        resolve({ url: m[0], proc, fd, stop: () => { stopped = true; try { proc.kill("SIGTERM"); } catch { /* ignore */ } try { fs.closeSync(fd); } catch { /* ignore */ } } });
      }
    });
    proc.on("error", (e) => { if (!resolved) { resolved = true; clearTimeout(timer); reject(e); } });
    proc.on("exit", (code) => { if (!resolved) { resolved = true; clearTimeout(timer); reject(new Error("cloudflared exited " + code + ": " + buf.slice(-200))); } });
  });
}

function makeControl(controlBase, room) {
  return async function control(body) {
    const raw = JSON.stringify(body);
    const r = await fetch(`${controlBase}/v1/rooms/${encodeURIComponent(room)}/control`, {
      method: "POST",
      headers: { "content-type": "application/json", ...signControlHeaders(SECRET, raw) },
      body: raw,
      signal: AbortSignal.timeout(15000),
    });
    const text = await r.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* ignore */ }
    return { status: r.status, json, text };
  };
}
async function getStats(controlBase, room) {
  const ts = nowSec();
  const sig = hmacHex(SECRET, `${ts}.`);
  const r = await fetch(`${controlBase}/v1/rooms/${encodeURIComponent(room)}/stats`, {
    headers: { "x-cc-ts": String(ts), "x-cc-sig": sig },
    signal: AbortSignal.timeout(15000),
  });
  const text = await r.text();
  try { return JSON.parse(text); } catch { return { error: "bad_stats_json", status: r.status, text: text.slice(0, 200) }; }
}

async function connectBrowser(wssBase, room, token) {
  return connectWs(`${wssBase}/v1/browser/${encodeURIComponent(room)}`, { "Sec-WebSocket-Protocol": `${PROTOCOL_VERSION}, ${token}` });
}
function mintToken(room, user, name, tab, expOffset = 60) {
  return makeBrowserToken(SECRET, { room, user, name, tab, exp: nowSec() + expOffset, jti: crypto.randomUUID() });
}

function tokenize(text) {
  return String(text || "").toLowerCase().match(/[a-z0-9']+/g) || [];
}
const STOP = new Set(["this", "that", "with", "have", "your", "what", "just", "like", "about", "there", "here", "they", "them", "then", "than", "from", "will", "would", "could", "should", "hello", "yeah", "okay", "sure", "know", "want", "need", "right", "well", "good", "some", "very", "much", "more", "make", "made", "like", "time", "today", "thank", "thanks", "please", "sorry", "mean", "going", "really"]);

async function main() {
  fs.mkdirSync(LIVE_DIR, { recursive: true });
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const et = etNow();
  console.log(`mode=${DO_CALL ? "REAL_CALL" : "SMOKE"} relay=${RELAY_MODE} label=${LABEL} time=${et.label}`);
  if (DO_CALL) {
    if (et.hour >= 17) throw new Error("refused: after 5:00 PM ET");
    const ledger = readLedger();
    const spent = ledger.reduce((a, r) => a + (Number(r.estCostUsd) || 0), 0);
    if (ledger.length >= CALL_LIMIT) throw new Error(`refused: call limit reached (${ledger.length}/${CALL_LIMIT})`);
    if (spent + (MAX_CALL_SECONDS / 60) * MINUTE_COST_USD > COST_LIMIT_USD + 0.001) {
      throw new Error(`refused: cost guard spent=$${spent.toFixed(2)} next=$${((MAX_CALL_SECONDS / 60) * MINUTE_COST_USD).toFixed(2)} limit=$${COST_LIMIT_USD}`);
    }
    console.log(`ledger calls=${ledger.length}/${CALL_LIMIT} spent=$${spent.toFixed(2)}/${COST_LIMIT_USD}`);
  }

  const liveHost = await startLiveHost({ secret: SECRET, port: 0 });
  let tunnel = null;
  let relayProc = null;
  let relayLogFd = null;
  let browser = null;
  let page = null;
  let context = null;
  let controlBase = HOSTED_BASE;
  let wssBase = HOSTED_BASE.replace(/^https:/, "wss:");
  let pageBase = liveHost.base;
  let publicBase = null;
  let callControlId = null;
  let placedAt = null;
  let dialResponse = null;
  const room = `proof-${LABEL}-${crypto.randomBytes(4).toString("hex")}`;
  const state = { et, room, roomRedacted: room, label: LABEL };

  try {
    if (DO_CALL) {
      tunnel = await startTunnel(liveHost.base, path.join(LOGS_DIR, "round88-live-tunnel.log"));
      publicBase = tunnel.url;
      console.log("tunnel up " + publicBase.replace(/^https:\/\//, "https://") + " (webhook receiver)");
    }
    const healthRes = await fetch(controlBase + "/health", { signal: AbortSignal.timeout(15000) });
    const health = await healthRes.json().catch(() => null);
    check(healthRes.status === 200 && health && health.version === PROTOCOL_VERSION, "relay health 200 ccv1", JSON.stringify(health));

    if (RELAY_MODE === "local") {
      if (!tunnel) {
        tunnel = await startTunnel(liveHost.base, path.join(LOGS_DIR, "round88-live-tunnel.log"));
      }
      const relayPort = 8790;
      relayLogFd = fs.openSync(path.join(LOGS_DIR, "round88-live-local-relay.log"), "a");
      relayProc = spawn(process.execPath, [path.join(__dirname, "relay.mjs")], {
        env: {
          ...process.env,
          SOFTPHONE_PORT: String(relayPort),
          SOFTPHONE_RELAY_SECRET: SECRET,
          SOFTPHONE_PUBLIC_URL: tunnel.url,
          SOFTPHONE_APP_URL: tunnel.url,
          TELNYX_PUBLIC_KEY: kv["telnyx-public-key"] || process.env.TELNYX_PUBLIC_KEY || "",
        },
        stdio: ["ignore", relayLogFd, relayLogFd],
      });
      controlBase = `http://127.0.0.1:${relayPort}`;
      wssBase = tunnel.url.replace(/^https:/, "wss:");
      pageBase = tunnel.url;
      await waitFor(async () => (await fetch(controlBase + "/health")).status === 200, 8000, "local relay health");
      throw new Error("local relay mode not wired to live-host webhook receiver in this script; use hosted");
    }
    const control = makeControl(controlBase, room);

    // ---------- refusals (no call needed) ----------
    const refuseRoom = `proof-refuse-${crypto.randomBytes(4).toString("hex")}`;
    // Telnyx bad signature: valid address k, garbage signature
    {
      const exp = nowSec() + 18000;
      const k = hmacHex(SECRET, `telnyx|${refuseRoom}|${exp}`);
      let res = null;
      try {
        const ws = await connectWs(`${wssBase}/v1/telnyx/${encodeURIComponent(refuseRoom)}?exp=${exp}&k=${k}`, {
          "telnyx-timestamp": String(nowSec()),
          "telnyx-signature-ed25519": Buffer.alloc(64, 7).toString("base64"),
        });
        try { ws.destroy(); } catch { /* ignore */ }
        res = { ok: true };
      } catch (e) { res = { status: e.statusCode, body: e.body }; }
      check(res.status === 401 && String(res.body || "").includes("bad_sig"), "refuse Telnyx bad signature", `status=${res.status} body=${String(res.body || "").slice(0, 60)}`);
    }
    // Browser expired token
    {
      const tok = mintToken(refuseRoom, "u1", "U1", "refuse", -5);
      let res = null;
      try { const ws = await connectBrowser(wssBase, refuseRoom, tok); try { ws.destroy(); } catch { /* ignore */ } res = { ok: true }; }
      catch (e) { res = { status: e.statusCode, body: e.body }; }
      check(res.status === 401 && String(res.body || "").includes("expired_token"), "refuse browser expired token", `status=${res.status} body=${String(res.body || "").slice(0, 60)}`);
    }
    // Browser reused token
    {
      const tok = mintToken(refuseRoom, "u2", "U2", "refuse");
      let firstOk = false;
      let firstWs = null;
      try { firstWs = await connectBrowser(wssBase, refuseRoom, tok); firstOk = true; } catch { firstOk = false; }
      if (firstWs) { try { firstWs.close(1000); } catch { /* ignore */ } await sleep(150); }
      let res = null;
      try { const ws = await connectBrowser(wssBase, refuseRoom, tok); try { ws.destroy(); } catch { /* ignore */ } res = { ok: true }; }
      catch (e) { res = { status: e.statusCode, body: e.body }; }
      check(firstOk && res.status === 401 && String(res.body || "").includes("reused_token"), "refuse browser reused token", `first=${firstOk ? "accepted" : "failed"} second=${res.status} ${String(res.body || "").slice(0, 60)}`);
      // close refuse room
      try { await makeControl(controlBase, refuseRoom)({ v: 1, talk: [], consult: [], listen: [], hold: false, end: true }); } catch { /* ignore */ }
    }

    // ---------- browser ----------
    browser = await chromium.launch({
      executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      headless: true,
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        `--use-file-for-fake-audio-capture=${FAKE_MIC}`,
        "--autoplay-policy=no-user-gesture-required",
        "--no-sandbox",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
      ],
    });
    context = await browser.newContext({ permissions: ["microphone"] });
    const pageErrors = [];
    async function openPage(user, tab) {
      const token = mintToken(room, user, "Maya Chen", tab, 60);
      const relayParam = RELAY_MODE === "hosted" ? `&relay=${encodeURIComponent(wssBase)}` : "";
      const url = `${pageBase}/proof/room.html#room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}${relayParam}`;
      const p = await context.newPage();
      p.on("pageerror", (e) => pageErrors.push(String(e)));
      p.on("console", (m) => { if (m.type() === "error") pageErrors.push("console: " + m.text()); });
      const navAt = Date.now();
      await p.goto(url, { waitUntil: "domcontentloaded" });
      await p.waitForFunction(() => window.__proof && window.__proof.state().ready === true, null, { timeout: 20000 });
      const st = await p.evaluate(() => window.__proof.state());
      return { page: p, navAt, readyAt: Date.now(), state: st, user, tab };
    }
    page = await openPage("maya", "live-1");
    check(page.state.wsOpen === true && page.state.wsProtocol === PROTOCOL_VERSION, "browser connected to relay with ccv1 subprotocol", `proto=${page.state.wsProtocol} relay=${wssBase}`);

    if (!DO_CALL) {
      // Smoke: talk mode, pings, mute message, stats, then end.
      const c = await control({ v: 1, talk: ["maya"], consult: [], listen: [], hold: false, end: false, proofMarks: true });
      check(c.status === 200 && c.json && c.json.ok === true, "control v1 talk:[maya]", c.text.slice(0, 80));
      await waitFor(async () => { const s = await page.page.evaluate(() => window.__proof.state()); return s.lastState && s.lastState.mode === "talk"; }, 5000, "state talk");
      const ping = await page.page.evaluate(() => window.__proof.pingRun(10, 50));
      check(ping.count === 10 && ping.medianMs != null, "browser ping/pong over relay", `median=${ping.medianMs}ms worst=${ping.worstMs}ms`);
      const pre = await page.page.evaluate(() => window.__proof.state());
      await page.page.evaluate(() => window.__proof.mute());
      await sleep(500);
      const post = await page.page.evaluate(() => window.__proof.state());
      check(post.muted === true && post.framesWhileMuted > 0, "mute stops capture sending", `framesWhileMuted=${post.framesWhileMuted} tx=${pre.txCount}->${post.txCount}`);
      await sleep(400);
      const st = await getStats(controlBase, room);
      check(st && st.stats && st.stats.browserConnections === 1 && st.stats.muteCount === 1, "hosted stats show browser + mute", `browserConnections=${st.stats && st.stats.browserConnections} muteCount=${st.stats && st.stats.muteCount} pings=${st.stats && st.stats.pings}`);
      await control({ v: 2, talk: ["maya"], consult: [], listen: [], hold: false, end: true });
      await waitFor(async () => { const s = await page.page.evaluate(() => window.__proof.state()); return s.wsCloseCode != null || s.wsOpen === false; }, 3000, "browser close after end", 100).catch(() => {});
      await sleep(200);
      const endState = await page.page.evaluate(() => window.__proof.state());
      check(endState.wsCloseCode === 4000 || endState.bye === "ended", "control end closes browser 4000 with bye", `close=${endState.wsCloseCode} bye=${endState.bye}`);
      fs.writeFileSync(path.join(LIVE_DIR, "hosted-smoke.json"), JSON.stringify({ at: new Date().toISOString(), relay: wssBase, health, checks, pageErrors, stats: st }, null, 2));
      console.log(`SMOKE allPass=${checks.every((c) => c.pass)} checks=${checks.filter((c) => c.pass).length}/${checks.length}`);
      return;
    }

    // ---------- real proof call ----------
    const c1 = await control({ v: 1, talk: ["maya"], consult: [], listen: [], hold: false, end: false, proofMarks: true });
    check(c1.status === 200 && c1.json && c1.json.ok === true, "control v1 talk:[maya] proofMarks", c1.text.slice(0, 80));
    await waitFor(async () => { const s = await page.page.evaluate(() => window.__proof.state()); return s.lastState && s.lastState.mode === "talk"; }, 5000, "state talk");

    const exp = nowSec() + 5 * 3600;
    const k = hmacHex(SECRET, `telnyx|${room}|${exp}`);
    const streamUrl = `${wssBase}/v1/telnyx/${encodeURIComponent(room)}?exp=${exp}&k=${k}`;
    const webhookUrl = `${publicBase}/webhooks/telnyx`;
    const dialBody = {
      connection_id: CONNECTION_ID,
      from: FROM_NUMBER,
      to: AI_NUMBER,
      stream_url: streamUrl,
      stream_track: "inbound_track",
      stream_bidirectional_mode: "rtp",
      stream_bidirectional_codec: "PCMU",
      stream_bidirectional_target_legs: "self",
      webhook_url: webhookUrl,
    };
    placedAt = Date.now();
    const dial = await telnyx("POST", "/calls", dialBody);
    dialResponse = { status: dial.status, call_control_id: dial.json?.data?.call_control_id || null, error: dial.status >= 400 ? (dial.json?.errors || dial.text.slice(0, 300)) : null };
    callControlId = dialResponse.call_control_id;
    console.log(`dial status=${dial.status} call_control_id=${callControlId || "(none)"}`);
    if (!callControlId) {
      throw new Error("dial failed: " + JSON.stringify(dialResponse.error));
    }
    const ledger = readLedger();
    const ledgerRow = { label: LABEL, room, call_control_id: callControlId, placedAt, at: new Date().toISOString(), estCostUsd: 0, outcome: "in_progress" };
    ledger.push(ledgerRow);
    writeLedger(ledger);

    // Wait for Telnyx media websocket + start frame.
    const ready = await waitFor(async () => {
      const st = await getStats(controlBase, room);
      return st && st.telnyxConnected && st.telnyxReady ? st : null;
    }, 30000, "telnyx stream ready", 250);
    const readyAt = Date.now();
    console.log(`telnyx stream ready after ${readyAt - placedAt}ms tracks=${JSON.stringify(ready.mediaFormat || ready.media_format || null)} rejects=${JSON.stringify(ready.rejects || {})}`);

    // Wait for audio both ways.
    await waitFor(async () => {
      const s = await page.page.evaluate(() => window.__proof.state());
      return s.rxCount >= 30 && s.txCount >= 50;
    }, 15000, "two-way audio frames", 150);

    // 1) browser<->relay ping RTT
    const ping = await page.page.evaluate(() => window.__proof.pingRun(20, 50));

    // 2) playback delay baseline + jitter buffer depth
    await page.page.evaluate(() => window.__proof.resetStats());
    await sleep(2500);
    const statsBase = await page.page.evaluate(() => window.__proof.stats());

    // 3) relay->Telnyx mark after media frame
    const relayMid = await getStats(controlBase, room);

    // 4) mute stops browser audio at once
    const preMuteRelay = await getStats(controlBase, room);
    await page.page.evaluate(() => window.__proof.mute());
    await sleep(700);
    const muteState = await page.page.evaluate(() => window.__proof.state());
    const postMuteRelay = await getStats(controlBase, room);
    const muteGapMs = muteState.muteClickAt != null && muteState.lastTxAtBeforeMute != null
      ? Number((muteState.muteClickAt - muteState.lastTxAtBeforeMute).toFixed(2)) : null;
    check(muteState.muted === true && muteState.txCount === muteState.txBeforeMute,
      "mute stops browser sending at once", `tx at mute click=${muteState.txBeforeMute} after 700ms=${muteState.txCount}, lastTx→click gap=${muteGapMs}ms, capture frames discarded while muted=${muteState.framesAfterMuteClick}`);
    check(postMuteRelay.stats.clearSent > preMuteRelay.stats.clearSent && postMuteRelay.stats.muteCount === preMuteRelay.stats.muteCount + 1,
      "relay sees mute and sends clear to Telnyx", `muteCount ${preMuteRelay.stats.muteCount}->${postMuteRelay.stats.muteCount}, clearSent ${preMuteRelay.stats.clearSent}->${postMuteRelay.stats.clearSent}, relay frames after mute=${postMuteRelay.stats.browserFramesAfterMuteArrived}`);
    await page.page.evaluate(() => window.__proof.unmute());
    await sleep(450);
    const postUnmute = await page.page.evaluate(() => window.__proof.state());
    check(postUnmute.txCount > muteState.txCount, "unmute resumes sending", `tx ${muteState.txCount}->${postUnmute.txCount}, unmuteToTx=${postUnmute.unmuteToTxMs}ms`);

    // 5) injected stalls 200 ms and 1 s; delay returns to normal
    async function stallRun(ms) {
      await page.page.evaluate(() => window.__proof.resetStats());
      await sleep(1800);
      const before = await page.page.evaluate(() => window.__proof.stats());
      await page.page.evaluate((n) => window.__proof.stall(n), ms);
      await sleep(Math.max(600, ms + 300));
      const during = await page.page.evaluate(() => window.__proof.stats());
      await sleep(3000);
      const after = await page.page.evaluate(() => window.__proof.stats());
      return { ms, before, during, after };
    }
    let stall200 = null;
    let stall1000 = null;
    if (!SKIP_STALLS) {
      stall200 = await stallRun(200);
      stall1000 = await stallRun(1000);
      for (const st of [stall200, stall1000]) {
        const b = st.before.delayMedianMs, a = st.after.delayMedianMs;
        const ok = a != null && b != null && a <= Math.max(b * 1.5 + 10, b + 25) && st.after.depthMaxMs <= 200 && st.after.droppedFrames >= st.before.droppedFrames;
        check(ok, `stall ${st.ms}ms: delay returns to normal`, `median before=${b}ms during=${st.during.delayMedianMs}ms after=${a}ms; depthMax after=${st.after.depthMaxMs}ms; dropped=${st.before.droppedFrames}->${st.after.droppedFrames}; received=${st.after.receivedFrames}`);
      }
    } else {
      console.log("SKIP injected stalls (--no-stalls: clean delay measurement)");
    }

    // Save first-tab audio before closing.
    const rx1B64 = await page.page.evaluate(() => window.__proof.dumpAudio("rx"));
    const tx1B64 = await page.page.evaluate(() => window.__proof.dumpAudio("tx"));
    const stateBeforeClose = await page.page.evaluate(() => window.__proof.state());
    const rx1 = Buffer.from(rx1B64, "base64");
    const tx1 = Buffer.from(tx1B64, "base64");

    // 6) close tab, reopen with fresh single-use token; sound comes back
    const closedAt = Date.now();
    await page.page.close();
    await sleep(350);
    page = await openPage("maya", "live-2");
    const reopened = page;
    const firstSound = await waitFor(async () => {
      const s = await reopened.page.evaluate(() => window.__proof.state());
      return s.rxCount >= 12 ? s : null;
    }, 12000, "sound back after reopen", 100);
    const soundBackAt = Date.now();
    const reopenEvidence = {
      closedAt, reopenedReadyMs: reopened.readyAt - closedAt, soundBackMs: soundBackAt - closedAt,
      firstRxAt: firstSound.firstRxAt, firstPlayAt: firstSound.firstPlayAt, rxCount: firstSound.rxCount,
    };
    check(firstSound.rxCount >= 12 && soundBackAt - closedAt < 12000, "reopened tab brings sound back",
      `ready in ${reopened.readyAt - closedAt}ms, first audio in ${soundBackAt - closedAt}ms (rx=${firstSound.rxCount})`);
    await sleep(1500);
    const stateAfterReopen = await reopened.page.evaluate(() => window.__proof.state());

    // 7) relay drops Telnyx socket with 4000; Telnyx should reconnect to same address
    const preDropRelay = await getStats(controlBase, room);
    const dropAt = Date.now();
    const vNext = preDropRelay.v + 1;
    const cd = await control({ v: vNext, talk: ["maya"], consult: [], listen: [], hold: false, end: false, proofMarks: true, dropTelnyx: 4000 });
    check(cd.status === 200 && cd.json && cd.json.ok === true, "control dropTelnyx:4000 accepted", cd.text.slice(0, 80));
    let reconnectRelay = null;
    let reconnectMs = null;
    try {
      reconnectRelay = await waitFor(async () => {
        const st = await getStats(controlBase, room);
        if (st && st.telnyxConnected && st.telnyxReady && st.stats.telnyxConnections > preDropRelay.stats.telnyxConnections) {
          reconnectMs = Date.now() - dropAt;
          return st;
        }
        return null;
      }, 15000, "telnyx reconnect", 150);
    } catch (e) {
      console.log("reconnect wait ended: " + e.message);
    }
    const postReconnectState = await reopened.page.evaluate(() => window.__proof.state());
    if (reconnectRelay) {
      const rxBefore = postReconnectState.rxCount;
      await sleep(2200);
      const sAfter = await reopened.page.evaluate(() => window.__proof.state());
      check(sAfter.rxCount > rxBefore, "audio continues after Telnyx reconnect",
        `reconnect in ${reconnectMs}ms, connections=${reconnectRelay.stats.telnyxConnections}, rx ${rxBefore}->${sAfter.rxCount}`);
    } else {
      const st = await getStats(controlBase, room);
      check(false, "Telnyx reconnects after relay closes socket with 4000", `no reconnect within 15s; connections=${st.stats.telnyxConnections} connected=${st.telnyxConnected} ready=${st.telnyxReady} closeCodes=${JSON.stringify(st.stats.telnyxCloseCodes)}`);
    }

    // Save second-tab audio + relay stats.
    const rx2B64 = await reopened.page.evaluate(() => window.__proof.dumpAudio("rx"));
    const rx2 = Buffer.from(rx2B64, "base64");
    const relayFinal = await getStats(controlBase, room);
    const finalPageState = await reopened.page.evaluate(() => window.__proof.state());
    const rxAll = Buffer.concat([rx1, rx2]);
    const rxWav = path.join(LIVE_DIR, `${LABEL}-browser-heard.wav`);
    const txWav = path.join(LIVE_DIR, `${LABEL}-browser-sent.wav`);
    writeWav8kFromUlaw(rxWav, rxAll);
    writeWav8kFromUlaw(txWav, tx1);
    fs.writeFileSync(path.join(LIVE_DIR, `${LABEL}-browser-heard.ulaw`), rxAll);

    // Hang up the call and confirm 0 active calls.
    let hangupStatus = null;
    let activeCalls = null;
    try {
      const h = await telnyx("POST", `/calls/${encodeURIComponent(callControlId)}/actions/hangup`, {});
      hangupStatus = h.status;
    } catch (e) { hangupStatus = "error: " + (e.message || e); }
    const endedAt = Date.now();
    try {
      activeCalls = await waitFor(async () => {
        const r = await telnyx("GET", `/connections/${CONNECTION_ID}/active_calls`);
        const list = r.json?.data ?? r.json?.active_calls ?? [];
        return Array.isArray(list) && list.length === 0 ? list : null;
      }, 25000, "0 active calls", 500);
    } catch { activeCalls = null; }
    const activeCheck = await telnyx("GET", `/connections/${CONNECTION_ID}/active_calls`);
    const activeList = activeCheck.json?.data ?? activeCheck.json?.active_calls ?? [];
    check(activeList.length === 0, "call hung up and 0 active calls", `hangupStatus=${hangupStatus} active=${activeList.length}`);

    // End room (closes browser 4000 and Telnyx 1000).
    const ce = await control({ v: vNext + 1, talk: ["maya"], consult: [], listen: [], hold: false, end: true });
    await sleep(600);

    // AI transcript.
    const durationSec = Number(((endedAt - placedAt) / 1000).toFixed(1));
    let convId = null;
    let aiMessages = [];
    let aiConversations = [];
    const deadline = Date.now() + 30000;
    while (Date.now() < deadline) {
      const r = await telnyx("GET", "/ai/conversations?page[size]=50");
      const rows = (r.json?.data || []).filter((c) => Date.parse(c.created_at || 0) >= placedAt - 8000);
      aiConversations = rows.map((c) => ({ id: c.id, created_at: c.created_at, metadata: c.metadata }));
      const cand = rows
        .filter((c) => c.metadata?.assistant_id === ASSISTANT_ID || String(JSON.stringify(c.metadata || {})).includes(AI_NUMBER))
        .sort((a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0))[0];
      if (cand) {
        convId = cand.id;
        const m = await telnyx("GET", `/ai/conversations/${encodeURIComponent(convId)}/messages?page[size]=100`);
        aiMessages = (m.json?.data || []).map((x) => ({ role: x.role, text: String(x.text || ""), sent_at: x.sent_at || x.created_at || null }));
        const userText = aiMessages.filter((x) => x.role === "user").map((x) => x.text).join(" ").toLowerCase();
        if (/amber|penguin|lantern|harbor/.test(userText)) break;
      }
      await sleep(1500);
    }
    const aiUserText = aiMessages.filter((x) => x.role === "user").map((x) => x.text).join("\n");
    const aiAssistantText = aiMessages.filter((x) => x.role === "assistant").map((x) => x.text).join("\n");
    const aiHeard = /amber/i.test(aiUserText) && /(penguin|lantern|harbor|amber)/i.test(aiUserText) && /penguin|lantern|harbor|seven|carries/i.test(aiUserText);
    check(aiHeard, "AI transcript contains fake-microphone words (amber penguin/lanterns)", `conv=${convId} userText=${JSON.stringify(aiUserText.slice(0, 220))}`);

    // Whisper transcripts.
    let rxTranscript = "";
    let txTranscript = "";
    let whisperError = null;
    try {
      rxTranscript = await whisper(rxWav, path.join(LIVE_DIR, "whisper"));
      txTranscript = await whisper(txWav, path.join(LIVE_DIR, "whisper"));
    } catch (e) { whisperError = String(e.message || e); }
    fs.writeFileSync(path.join(LIVE_DIR, `${LABEL}-browser-heard.txt`), rxTranscript + "\n");
    fs.writeFileSync(path.join(LIVE_DIR, `${LABEL}-browser-sent.txt`), txTranscript + "\n");
    const rxLower = rxTranscript.toLowerCase();
    const significantAiWords = [...new Set(tokenize(aiAssistantText).filter((w) => w.length >= 4 && !STOP.has(w)))];
    const rxMatchedAiWords = significantAiWords.filter((w) => rxLower.includes(w));
    const rxHasAiSpeech = rxLower.trim().length > 0 && (rxMatchedAiWords.length > 0 || /jordan|bluebird|test|phone|code|word|hello|hi\b/.test(rxLower));
    check(rxHasAiSpeech, "browser received audio: whisper transcript matches AI speech",
      `rxTranscript=${JSON.stringify(rxTranscript.slice(0, 240))} matchedAIWords=${JSON.stringify(rxMatchedAiWords.slice(0, 8))} assistantText=${JSON.stringify(aiAssistantText.slice(0, 160))}`);
    check(/amber/i.test(txTranscript) && /(penguin|lantern|harbor)/i.test(txTranscript), "fake microphone recorded in browser TX (whisper)", txTranscript.slice(0, 200));

    const markRtt = relayMid.stats.markRtt;
    const markEchoes = relayMid.stats.telnyxEvents ? relayMid.stats.telnyxEvents.mark : null;
    check(relayMid.stats.marksSent > 0, "relay sent marks right after media frames", `marksSent=${relayMid.stats.marksSent} echoed=${markEchoes} rtt=${JSON.stringify(markRtt)}`);
    const markPass = markRtt && markRtt.count > 0 && markRtt.medianMs != null;
    check(markPass, "relay→Telnyx mark RTT measured", markPass ? `count=${markRtt.count} median=${markRtt.medianMs}ms worst=${markRtt.worstMs}ms` : `no mark echoes (sent=${relayMid.stats.marksSent} echoed=${markEchoes})`);

    const relayAfterReopen = await getStats(controlBase, room);
    const appEvents = liveHost.appEvents.slice();
    const webhooks = liveHost.webhooks.slice();

    const playbackBase = {
      delayMedianMs: statsBase.delayMedianMs, delayP95Ms: statsBase.delayP95Ms, delayWorstMs: statsBase.delayWorstMs,
      depthMaxMs: statsBase.depthMaxMs, droppedFrames: statsBase.droppedFrames, receivedFrames: statsBase.receivedFrames, sampleRate: statsBase.sampleRate,
    };
    const measuredSumMs = (ping.medianMs || 0) + (markPass ? markRtt.medianMs : 0) + (statsBase.depthMaxMs || 0);
    const evidence = {
      at: new Date().toISOString(), label: LABEL, relay: RELAY_MODE, relayBaseRedacted: wssBase, room,
      mode: "real-call", et, checks,
      call: {
        call_control_id: callControlId, from: FROM_NUMBER, to: AI_NUMBER, connection_id: CONNECTION_ID,
        dial_status: dialResponse.status, dialResponse: dialResponse.error ? dialResponse.error : "ok",
        placedAt, readyAt, readyAfterMs: readyAt - placedAt, endedAt, durationSec,
        hangupStatus, activeCallsAfterHangup: activeList.length,
        streamFields: { stream_track: "inbound_track", stream_bidirectional_mode: "rtp", stream_bidirectional_codec: "PCMU", stream_bidirectional_target_legs: "self", stream_url: "wss://<relay>/v1/telnyx/<room>?exp=...&k=<redacted>" },
        webhook_url: webhookUrl,
      },
      transcripts: {
        browserHeardWhisper: rxTranscript, browserSentWhisper: txTranscript, whisperError,
        aiConversationId: convId, aiMessages,
        aiUserText, aiAssistantText,
      },
      delay: {
        browserToRelayRttMs: ping,
        relayToTelnyxMarkMs: markRtt,
        marksSent: relayMid.stats.marksSent, markEchoes,
        jitterBuffer: { depthMaxMs: statsBase.depthMaxMs, delayMedianMs: statsBase.delayMedianMs, delayP95Ms: statsBase.delayP95Ms, delayWorstMs: statsBase.delayWorstMs },
        measuredSumMs: Number(measuredSumMs.toFixed(2)),
        unmeasured: [
          "browser capture AudioWorklet + resample to 8 kHz (device input to first WS frame)",
          "relay to Telnyx network transit for our speech (mark only measures return path after queued media finishes)",
          "Telnyx media pipeline / codec and AI STT (speech to AI transcript)",
          "AI speech synthesis + Telnyx outbound media queue",
          "Telnyx to relay network transit and jitter (outside mark echo)",
          "relay to browser network transit and WebSocket framing",
          "browser playback AudioWorklet scheduling / audio device output latency (playback delay stats cover only jitter buffer queue delay)",
        ],
      },
      stalls: SKIP_STALLS ? { skipped: true, reason: "--no-stalls clean delay run" } : {
        "200": { before: stall200.before.delayMedianMs, during: stall200.during.delayMedianMs, after: stall200.after.delayMedianMs, depthMaxAfter: stall200.after.depthMaxMs, droppedBefore: stall200.before.droppedFrames, droppedAfter: stall200.after.droppedFrames },
        "1000": { before: stall1000.before.delayMedianMs, during: stall1000.during.delayMedianMs, after: stall1000.after.delayMedianMs, depthMaxAfter: stall1000.after.depthMaxMs, droppedBefore: stall1000.before.droppedFrames, droppedAfter: stall1000.after.droppedFrames },
      },
      mute: {
        gapMs: muteGapMs, framesSentAtMuteClick: muteState.txBeforeMute, framesSentAfter700ms: muteState.txCount,
        browserCaptureFramesDiscardedWhileMuted: muteState.framesAfterMuteClick, txAfterUnmute: postUnmute.txCount,
        unmuteToTxMs: postUnmute.unmuteToTxMs,
        relayClearSentBefore: preMuteRelay.stats.clearSent, relayClearSentAfter: postMuteRelay.stats.clearSent,
        relayMuteCountBefore: preMuteRelay.stats.muteCount, relayMuteCountAfter: postMuteRelay.stats.muteCount,
        relayBrowserFramesAfterMuteArrived: postMuteRelay.stats.browserFramesAfterMuteArrived,
      },
      reopen: reopenEvidence,
      reconnect: {
        closeCodeRequested: 4000, reconnectMs, connected: reconnectRelay ? Boolean(reconnectRelay.telnyxConnected) : false,
        connectionsBefore: preDropRelay.stats.telnyxConnections,
        connectionsAfter: reconnectRelay ? reconnectRelay.stats.telnyxConnections : (relayFinal.stats.telnyxConnections),
        closeCodes: relayFinal.stats.telnyxCloseCodes,
        pageStateAfter: { rxCount: postReconnectState.rxCount, lastState: postReconnectState.lastState },
      },
      relayStats: {
        beforeDrop: preDropRelay.stats, final: relayFinal.stats,
        rejects: relayFinal.rejects, telnyxConnections: relayFinal.stats.telnyxConnections,
      },
      browser: { stateBeforeClose, stateAfterReopen, finalPageState, pageErrors },
      webhooks, appEvents, appEventRejects: liveHost.appEventRejects, aiConversations,
      audioFiles: { browserHeardWav: rxWav, browserHeardBytesUlaw: rxAll.length, browserSentWav: txWav, browserSentBytesUlaw: tx1.length },
      checksSummary: { pass: checks.filter((x) => x.pass).length, fail: checks.filter((x) => !x.pass).length, total: checks.length },
    };
    const evidenceFile = path.join(LIVE_DIR, `${LABEL}-proof.json`);
    fs.writeFileSync(evidenceFile, JSON.stringify(evidence, null, 2));

    // Finalize ledger row.
    const rows = readLedger().map((r) => r.call_control_id === callControlId
      ? { ...r, endedAt, durationSec, estCostUsd: Number(((durationSec / 60) * MINUTE_COST_USD).toFixed(3)), outcome: checks.every((c) => c.pass) ? "pass" : "fail", failCount: checks.filter((c) => !c.pass).length, evidence: evidenceFile }
      : r);
    writeLedger(rows);

    console.log(`SUMMARY allPass=${checks.every((c) => c.pass)} checks=${checks.filter((c) => c.pass).length}/${checks.length} call=${LABEL} duration=${durationSec}s call_control_id=${callControlId} evidence=${evidenceFile}`);
    console.log(`MEASURED pingMedian=${ping.medianMs}ms pingWorst=${ping.worstMs}ms markMedian=${markRtt && markRtt.medianMs}ms markWorst=${markRtt && markRtt.worstMs}ms jitterDepthMax=${statsBase.depthMaxMs}ms jitterDelayMedian=${statsBase.delayMedianMs}ms sum=${measuredSumMs.toFixed(1)}ms`);
    console.log(`TRANSCRIPTS browserHeard=${JSON.stringify(rxTranscript.slice(0, 160))} aiUser=${JSON.stringify(aiUserText.slice(0, 140))}`);
    if (!checks.every((c) => c.pass)) console.log("FAILED: " + JSON.stringify(checks.filter((c) => !c.pass)));
    if (!checks.every((c) => c.pass)) process.exitCode = 1;
  } finally {
    // Always try to hang up and confirm 0 active calls.
    if (DO_CALL && callControlId) {
      try {
        const active = await telnyx("GET", `/connections/${CONNECTION_ID}/active_calls`);
        const list = active.json?.data ?? active.json?.active_calls ?? [];
        if (Array.isArray(list) && list.some((c) => c.call_control_id === callControlId)) {
          await telnyx("POST", `/calls/${encodeURIComponent(callControlId)}/actions/hangup`, {});
        }
      } catch { /* ignore */ }
      try {
        await waitFor(async () => {
          const r = await telnyx("GET", `/connections/${CONNECTION_ID}/active_calls`);
          const list = r.json?.data ?? r.json?.active_calls ?? [];
          return Array.isArray(list) && list.length === 0;
        }, 15000, "cleanup 0 active calls", 400);
      } catch { console.error("WARNING: active calls not confirmed 0 during cleanup"); }
      try { await makeControl(controlBase, room)({ v: 999, talk: [], consult: [], listen: [], hold: false, end: true }); } catch { /* ignore */ }
    }
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    try { if (tunnel) tunnel.stop(); } catch { /* ignore */ }
    try { if (relayProc) relayProc.kill("SIGTERM"); } catch { /* ignore */ }
    try { if (relayLogFd != null) fs.closeSync(relayLogFd); } catch { /* ignore */ }
    try { await liveHost.close(); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error("LIVE_PROOF_FAILED", err && err.stack ? err.stack : err);
  process.exitCode = 1;
});
