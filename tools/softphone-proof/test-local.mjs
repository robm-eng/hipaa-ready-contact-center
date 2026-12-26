// Local no-call proof for the softphone relay (contract ccv1).
// Fake Telnyx WebSocket + headless Chrome with a recorded fake microphone + whisper transcripts.
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import {
  PROTOCOL_VERSION, hmacHex, makeBrowserToken, signControlHeaders, verifyControlHeaders, summarizeMs,
} from "../../relay/src/contract.mjs";
import { connectWs, signEd25519, rawPublicKeyB64 } from "./lib/ws.mjs";
import { wavFileToUlawFrames, writeWav8kFromUlaw } from "./lib/audio.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("playwright");
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = "/path/to/cc-swarm";
const EVIDENCE_DIR = path.join(ROOT, "reports/softphone/evidence");
const LOGS_DIR = path.join(ROOT, "logs");
const AUDIO_DIR = path.join(EVIDENCE_DIR, "audio");
const FAKE_MIC = path.join(AUDIO_DIR, "fake-mic-amber.wav");
const FAKE_TELNYX = path.join(AUDIO_DIR, "fake-telnyx-violet.wav");

const checks = [];
function check(cond, name, detail = "") {
  checks.push({ name, pass: Boolean(cond), detail });
  console.log(`${cond ? "PASS" : "FAIL"} ${name}${detail ? " — " + detail : ""}`);
  return Boolean(cond);
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => { const p = srv.address().port; srv.close(() => resolve(p)); });
    srv.on("error", reject);
  });
}

async function waitFor(fn, timeoutMs = 15000, label = "condition") {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try { if (await fn()) return true; } catch { /* retry */ }
    await sleep(50);
  }
  throw new Error("timeout waiting for " + label);
}

function whisper(wavFile, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const r = spawnSync("/opt/homebrew/bin/whisper", [
    wavFile, "--model", "base", "--output_format", "txt", "--output_dir", outDir,
    "--language", "en", "--fp16", "False", "--verbose", "False",
  ], { encoding: "utf8", timeout: 120000 });
  const base = path.basename(wavFile).replace(/\.wav$/i, "");
  const txt = path.join(outDir, base + ".txt");
  if (!fs.existsSync(txt)) throw new Error("whisper produced no transcript: " + (r.stderr || r.stdout || "").slice(0, 300));
  return fs.readFileSync(txt, "utf8").trim();
}

async function expectReject(name, fn, expectFragment) {
  try {
    await fn();
    return check(false, "refuse " + name, "unexpectedly accepted");
  } catch (err) {
    const status = err.statusCode || null;
    const body = err.body || String(err.message || err);
    const ok = status === 401 && (!expectFragment || body.includes(expectFragment));
    return check(ok, "refuse " + name, `status=${status} body=${JSON.stringify(String(body).slice(0, 80))}`);
  }
}

async function main() {
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true });
  fs.mkdirSync(LOGS_DIR, { recursive: true });
  const secret = crypto.randomBytes(32).toString("hex");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pubB64 = rawPublicKeyB64(publicKey);
  const relayPort = Number(process.env.SOFTPHONE_TEST_PORT || 0) || await freePort();
  const appPort = await freePort();
  const base = `http://127.0.0.1:${relayPort}`;
  const nowSec = () => Math.floor(Date.now() / 1000);

  // Fake app endpoint that receives signed relay events.
  const appEvents = [];
  const appServer = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && req.url === "/api/softphone/relay-events") {
        const v = verifyControlHeaders(secret, req.headers["x-cc-ts"], req.headers["x-cc-sig"], raw);
        if (!v.ok) { res.writeHead(401, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: false, error: v.reason })); return; }
        let body = null;
        try { body = JSON.parse(raw); } catch { /* ignore */ }
        appEvents.push({ ...body, validSig: true, receivedAt: Date.now() });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      res.writeHead(404); res.end("not found");
    });
  });
  await new Promise((r) => appServer.listen(appPort, "127.0.0.1", r));

  const relayLogPath = path.join(LOGS_DIR, "round88-local-relay.log");
  const relayLogFd = fs.openSync(relayLogPath, "w");
  let relayProc = null;
  let browser = null;
  const sockets = [];
  try {
    relayProc = spawn(process.execPath, [path.join(__dirname, "relay.mjs")], {
      env: {
        ...process.env,
        SOFTPHONE_PORT: String(relayPort),
        SOFTPHONE_RELAY_SECRET: secret,
        TELNYX_PUBLIC_KEY: pubB64,
        SOFTPHONE_PUBLIC_URL: base,
        SOFTPHONE_APP_URL: `http://127.0.0.1:${appPort}`,
      },
      stdio: ["ignore", relayLogFd, relayLogFd],
    });
    let health = null;
    await waitFor(async () => {
      const r = await fetch(`${base}/health`);
      if (r.status !== 200) return false;
      health = await r.json();
      return health.ok === true;
    }, 8000, "relay health");
    check(health.ok === true && health.version === PROTOCOL_VERSION, "health 200 ccv1", JSON.stringify(health));

    // ---- helpers ----
    const mint = (room, user, name, tab = "tab-1", expOffset = 60, jti = crypto.randomUUID()) => {
      const payload = { room, user, name, tab, exp: nowSec() + expOffset, jti };
      return makeBrowserToken(secret, payload);
    };
    const control = async (room, body, opts = {}) => {
      const raw = JSON.stringify(body);
      const ts = opts.ts ?? nowSec();
      const sig = opts.badSig ? "0".repeat(64) : hmacHex(opts.secret ?? secret, `${ts}.${raw}`);
      const r = await fetch(`${base}/v1/rooms/${encodeURIComponent(room)}/control`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-cc-ts": String(ts), "x-cc-sig": sig },
        body: raw,
      });
      let json = null;
      try { json = await r.json(); } catch { /* ignore */ }
      return { status: r.status, json };
    };
    const roomStats = async (room) => {
      const ts = nowSec();
      const sig = hmacHex(secret, `${ts}.`);
      const r = await fetch(`${base}/v1/rooms/${encodeURIComponent(room)}/stats`, {
        headers: { "x-cc-ts": String(ts), "x-cc-sig": sig },
      });
      return r.json();
    };
    const telnyxUrl = (room, expOffset = 18000) => {
      const exp = nowSec() + expOffset;
      const k = hmacHex(secret, `telnyx|${room}|${exp}`);
      return `ws://127.0.0.1:${relayPort}/v1/telnyx/${encodeURIComponent(room)}?exp=${exp}&k=${k}`;
    };
    const telnyxHeaders = (url, ts = nowSec(), wrongMsg = false) => ({
      "telnyx-timestamp": String(ts),
      "telnyx-signature-ed25519": signEd25519(privateKey, `${ts}|${url}${wrongMsg ? "x" : ""}`),
    });
    const browserReject = (room, token) => connectWs(`${base.replace("http:", "ws:")}/v1/browser/${encodeURIComponent(room)}`, {
      "Sec-WebSocket-Protocol": `${PROTOCOL_VERSION}, ${token}`,
    });

    // ---- refusal checks ----
    const rr = "refuse-room-1";
    const goodUrl = telnyxUrl(rr);
    await expectReject("telnyx bad signature", () => connectWs(goodUrl, telnyxHeaders(goodUrl, nowSec(), true)), "bad_sig");
    const staleTs = nowSec() - 400;
    await expectReject("telnyx stale timestamp", () => connectWs(goodUrl, telnyxHeaders(goodUrl, staleTs, false)), "stale_ts");
    const badKUrl = goodUrl.replace(/k=[0-9a-f]+/, "k=" + "0".repeat(64));
    await expectReject("telnyx bad k", () => connectWs(badKUrl, telnyxHeaders(badKUrl)), "bad_k");
    const expiredUrl = telnyxUrl(rr, -10);
    await expectReject("telnyx expired address", () => connectWs(expiredUrl, telnyxHeaders(expiredUrl)), "expired_or_bad_exp");

    await expectReject("browser bad token", () => browserReject(rr, "abc.def"), "bad_signature");
    await expectReject("browser expired token", () => browserReject(rr, mint(rr, "u1", "U1", "t1", -5)), "expired_token");
    await expectReject("browser room mismatch", () => browserReject("other-room", mint(rr, "u1", "U1")), "room_mismatch");
    const reused = mint(rr, "reuse-user", "Reuse");
    const firstConn = await browserReject(rr, reused);
    sockets.push(firstConn);
    check(true, "valid browser token accepted once", "protocol=" + firstConn.protocol);
    await expectReject("browser reused token", () => browserReject(rr, reused), "reused_token");

    let r = await control(rr, { v: 1, talk: [], consult: [], listen: [], hold: false, end: false }, { badSig: true });
    check(r.status === 401 && r.json && r.json.error === "bad_sig", "refuse control bad signature", JSON.stringify(r));
    r = await control(rr, { v: 1, talk: [], consult: [], listen: [], hold: false, end: false }, { ts: nowSec() - 120 });
    check(r.status === 401 && r.json && r.json.error === "stale_ts", "refuse control stale timestamp", JSON.stringify(r));

    // ---- fake Telnyx + browser audio ----
    const room = "local-" + Date.now().toString(36);
    const token = mint(room, "maya", "Maya Chen", "tab-proof");
    const pageUrl = `${base}/proof/room.html#room=${encodeURIComponent(room)}&token=${encodeURIComponent(token)}`;

    browser = await chromium.launch({
      executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
      headless: true,
      args: [
        "--use-fake-device-for-media-stream",
        "--use-fake-ui-for-media-stream",
        `--use-file-for-fake-audio-capture=${FAKE_MIC}`,
        "--autoplay-policy=no-user-gesture-required",
        "--no-sandbox",
      ],
    });
    const ctx = await browser.newContext({ permissions: ["microphone"] });
    const page = await ctx.newPage();
    const pageErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e)));
    page.on("console", (m) => { if (m.type() === "error") pageErrors.push("console: " + m.text()); });
    await page.goto(pageUrl, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => window.__proof && window.__proof.state().ready === true, null, { timeout: 15000 });
    const p0 = await page.evaluate(() => window.__proof.state());
    check(p0.wsOpen === true && p0.wsProtocol === "ccv1", "browser connected with ccv1 subprotocol", `proto=${p0.wsProtocol}`);

    // Fake Telnyx side
    const txWs = await connectWs(telnyxUrl(room), telnyxHeaders(telnyxUrl(room)));
    sockets.push(txWs);
    const telnyxRxFrames = [];
    const markEchoes = [];
    let telnyxClears = 0;
    txWs.on("message", (data, isBinary) => {
      if (isBinary) return;
      let m;
      try { m = JSON.parse(String(data)); } catch { return; }
      if (m.event === "media" && m.media && typeof m.media.payload === "string") {
        telnyxRxFrames.push({ at: Date.now(), payload: Buffer.from(m.media.payload, "base64") });
      } else if (m.event === "mark" && m.mark && m.mark.name) {
        markEchoes.push({ name: m.mark.name, at: Date.now() });
        txWs.sendText(JSON.stringify({ event: "mark", mark: { name: m.mark.name } }));
      } else if (m.event === "clear") {
        telnyxClears += 1;
      }
    });
    txWs.sendText(JSON.stringify({ event: "connected", stream_id: "local-proof" }));
    txWs.sendText(JSON.stringify({ event: "start", stream_id: "local-proof", start: { media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 } } }));

    r = await control(room, { v: 1, talk: ["maya"], consult: [], listen: [], hold: false, end: false, proofMarks: true });
    check(r.status === 200 && r.json && r.json.ok === true, "control v1 talk:[maya]", JSON.stringify(r.json));

    // Stream fake remote audio (violet phrase) to the browser.
    const remoteFrames = wavFileToUlawFrames(FAKE_TELNYX);
    let remoteSent = 0;
    let streamStopped = false;
    const streamTask = (async () => {
      // Loop the phrase so audio keeps arriving during mute, stall, reopen and
      // reconnect checks; the proof only needs the phrases to be recognizable.
      let i = 0;
      while (!streamStopped) {
        const frame = remoteFrames[i % remoteFrames.length];
        i += 1;
        txWs.sendText(JSON.stringify({ event: "media", media: { payload: frame.toString("base64") } }));
        remoteSent += 1;
        await sleep(20);
      }
    })();

    // Wait for audio both ways.
    await waitFor(async () => {
      const st = await page.evaluate(() => window.__proof.state());
      return st.rxCount >= 40 && st.txCount >= 60;
    }, 20000, "two-way audio");
    const ping1 = await page.evaluate(() => window.__proof.pingRun(20, 50));
    await sleep(700);
    const statsMid = await page.evaluate(() => window.__proof.stats());
    const relayMid = await roomStats(room);
    const browserState = await page.evaluate(() => window.__proof.state());

    // Mute stops browser audio at once (contract message format + relay drop).
    const preMuteTx = browserState.txCount;
    const preMuteRelay = await roomStats(room);
    await page.evaluate(() => window.__proof.mute());
    await sleep(450);
    const muteState = await page.evaluate(() => window.__proof.state());
    const postMuteRelay = await roomStats(room);
    check(muteState.muted === true && muteState.txCount === muteState.txBeforeMute, "mute stops sending at once", `tx at click ${muteState.txBeforeMute} -> ${muteState.txCount} after 450ms`);
    check(postMuteRelay.stats.muteCount === preMuteRelay.stats.muteCount + 1 && postMuteRelay.stats.clearSent > preMuteRelay.stats.clearSent,
      "mute sends clear to Telnyx", `clears ${preMuteRelay.stats.clearSent} -> ${postMuteRelay.stats.clearSent}`);
    const muteEvidence = {
      muteClickAt: muteState.muteClickAt, lastTxBeforeMutePerf: muteState.lastTxAtBeforeMute,
      gapMs: muteState.muteClickAt != null && muteState.lastTxAtBeforeMute != null ? Number((muteState.muteClickAt - muteState.lastTxAtBeforeMute).toFixed(2)) : null,
      txBeforeMute: muteState.txBeforeMute, txAfterMute: muteState.txCount, framesWhileMuted: muteState.framesWhileMuted,
      relayFramesAfterMuteArrived: postMuteRelay.stats.browserFramesAfterMuteArrived,
      relayMuteCount: postMuteRelay.stats.muteCount, relayClearSent: postMuteRelay.stats.clearSent,
    };
    await page.evaluate(() => window.__proof.unmute());
    await sleep(300);
    const postUnmuteState = await page.evaluate(() => window.__proof.state());
    check(postUnmuteState.txCount > preMuteTx, "unmute resumes sending", `tx ${muteState.txCount} -> ${postUnmuteState.txCount}`);

    // Injected stalls 200 ms and 1 s: delay returns to normal afterwards.
    const stallRuns = {};
    for (const ms of [200, 1000]) {
      await page.evaluate(() => window.__proof.resetStats());
      await sleep(1500);
      const before = await page.evaluate(() => window.__proof.stats());
      await page.evaluate((n) => window.__proof.stall(n), ms);
      await sleep(Math.max(600, ms + 300));
      const during = await page.evaluate(() => window.__proof.stats());
      await sleep(2500);
      const after = await page.evaluate(() => window.__proof.stats());
      stallRuns[ms] = { before, during, after };
      const ok = after.delayMedianMs != null && before.delayMedianMs != null
        && after.delayMedianMs <= Math.max(before.delayMedianMs * 1.5 + 10, before.delayMedianMs + 25)
        && after.depthMaxMs <= 200;
      check(ok, `stall ${ms}ms: delay returns to normal`,
        `median before=${before.delayMedianMs}ms during=${during.delayMedianMs}ms after=${after.delayMedianMs}ms depthMax=${after.depthMaxMs}ms dropped=${before.droppedFrames}->${after.droppedFrames}`);
    }

    // Relay drops Telnyx socket with 4000; same address reconnects.
    let txCloseCode = null;
    const txClosed = new Promise((resolve) => txWs.on("close", (code) => { txCloseCode = code; resolve(code); }));
    r = await control(room, { v: 2, talk: ["maya"], consult: [], listen: [], hold: false, end: false, proofMarks: true, dropTelnyx: 4000 });
    await Promise.race([txClosed, sleep(1500)]);
    check(txCloseCode === 4000, "relay drops Telnyx socket with code 4000", `code=${txCloseCode}`);
    const txWs2 = await connectWs(telnyxUrl(room), telnyxHeaders(telnyxUrl(room)));
    sockets.push(txWs2);
    const telnyxRx2 = [];
    txWs2.on("message", (data, isBinary) => {
      if (isBinary) return;
      let m; try { m = JSON.parse(String(data)); } catch { return; }
      if (m.event === "media" && m.media && m.media.payload) telnyxRx2.push(Buffer.from(m.media.payload, "base64"));
    });
    txWs2.sendText(JSON.stringify({ event: "connected", stream_id: "local-proof-2" }));
    txWs2.sendText(JSON.stringify({ event: "start", stream_id: "local-proof-2", start: { media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 } } }));
    await sleep(600);
    const relayAfterReconnect = await roomStats(room);
    const browserAfterReconnect = await page.evaluate(() => window.__proof.state());
    check(relayAfterReconnect.stats.telnyxConnections === 2 && browserAfterReconnect.lastState && browserAfterReconnect.lastState.caller === "connected",
      "Telnyx reconnects on same address; browser sees caller connected",
      `connections=${relayAfterReconnect.stats.telnyxConnections} caller=${browserAfterReconnect.lastState && browserAfterReconnect.lastState.caller}`);
    const txAfterReconnect = telnyxRx2.length;

    // Finish remote stream, collect audio.
    streamStopped = true;
    await streamTask;
    await sleep(600);
    const finalState = await page.evaluate(() => window.__proof.state());
    const rxB64 = await page.evaluate(() => window.__proof.dumpAudio("rx"));
    const txB64 = await page.evaluate(() => window.__proof.dumpAudio("tx"));
    const rxUlaw = Buffer.from(rxB64, "base64");
    const txUlaw = Buffer.from(txB64, "base64");
    const telnyxRxUlaw = Buffer.concat(telnyxRxFrames.map((f) => f.payload));
    const relayFinal = await roomStats(room);

    // Save evidence audio.
    const rxUlawFile = path.join(EVIDENCE_DIR, "local-browser-received.ulaw");
    const txUlawFile = path.join(EVIDENCE_DIR, "local-browser-sent.ulaw");
    const txSeenUlawFile = path.join(EVIDENCE_DIR, "local-telnyx-received.ulaw");
    fs.writeFileSync(rxUlawFile, rxUlaw);
    fs.writeFileSync(txUlawFile, txUlaw);
    fs.writeFileSync(txSeenUlawFile, telnyxRxUlaw);
    const rxWav = path.join(EVIDENCE_DIR, "local-browser-received.wav");
    const txWav = path.join(EVIDENCE_DIR, "local-browser-sent.wav");
    const txSeenWav = path.join(EVIDENCE_DIR, "local-telnyx-received.wav");
    writeWav8kFromUlaw(rxWav, rxUlaw);
    writeWav8kFromUlaw(txWav, txUlaw);
    writeWav8kFromUlaw(txSeenWav, telnyxRxUlaw);

    const whisperDir = path.join(EVIDENCE_DIR, "whisper-local");
    const rxTranscript = whisper(rxWav, whisperDir);
    const txTranscript = whisper(txWav, whisperDir);
    const txSeenTranscript = whisper(txSeenWav, whisperDir);
    const lower = (s) => s.toLowerCase();
    check(lower(rxTranscript).includes("violet") && lower(rxTranscript).includes("compass"), "browser hears fake Telnyx phrase (whisper)", rxTranscript);
    check(lower(txTranscript).includes("amber") && lower(txTranscript).includes("penguin"), "fake microphone phrase captured in browser (whisper)", txTranscript);
    check(lower(txSeenTranscript).includes("amber") && lower(txSeenTranscript).includes("penguin"), "relay delivers browser phrase to Telnyx side (whisper)", txSeenTranscript);

    const markRttValues = (relayMid.stats.markRttsMs || []).slice();
    const checksSummary = {
      ping: { count: ping1.count, medianMs: ping1.medianMs, p95Ms: ping1.p95Ms, worstMs: ping1.worstMs, rtts: ping1.rttsMs },
      playback: statsMid,
      markRtt: relayMid.stats.markRtt,
      markSent: relayMid.stats.marksSent,
      markEchoed: relayMid.stats.telnyxEvents.mark,
      remoteFramesSent: remoteSent,
      browserRxFrames: finalState.rxCount,
      browserTxFrames: finalState.txCount,
      telnyxRxFrames: telnyxRxFrames.length,
      telnyxRxFramesAfterReconnect: txAfterReconnect,
      rxAudioBytes: rxUlaw.length, txAudioBytes: txUlaw.length, txSeenBytes: telnyxRxUlaw.length,
      captureConstraints: finalState.captureConstraints,
      trackSettings: finalState.trackSettings,
      audioContextState: await page.evaluate(() => window.__proof.audioContextState()),
      sampleRate: await page.evaluate(() => window.__proof.sampleRate()),
      pageErrors,
      events: appEvents.slice(),
    };
    check(checksSummary.audioContextState === "running", "AudioContext running", String(checksSummary.audioContextState));
    check(relayMid.stats.markRtt.count > 0 && relayMid.stats.markRtt.medianMs != null, "relay→Telnyx mark after media frame measured",
      `count=${relayMid.stats.markRtt.count} median=${relayMid.stats.markRtt.medianMs}ms worst=${relayMid.stats.markRtt.worstMs}ms`);
    check(relayMid.stats.txFramesToBrowsers > 40 && relayMid.stats.rxMediaFrames > 40, "relay forwarded media both ways",
      `toBrowser=${relayMid.stats.txFramesToBrowsers} fromTelnyx=${relayMid.stats.rxMediaFrames} toTelnyx=${relayMid.stats.txMediaFrames}`);
    check(relayFinal.stats.invalidBrowserFrames === 0 && relayFinal.stats.rxWrongLen === 0, "all frames 160-byte PCMU contract format",
      `invalid=${relayFinal.stats.invalidBrowserFrames} wrongLen=${relayFinal.stats.rxWrongLen} chunkSizes=${JSON.stringify(relayFinal.stats.rxChunkSizes)}`);
    check(appEvents.some((e) => e.event === "telnyx_connected") && appEvents.some((e) => e.event === "staff_connected"),
      "signed relay→app events received", appEvents.map((e) => e.event).join(","));
    check(appEvents.every((e) => e.validSig === true), "all app events carried valid signature");

    const allPass = checks.every((c) => c.pass);
    const evidence = {
      at: new Date().toISOString(), mode: "local-fake-telnyx", relayPort, allPass,
      health, checks, refusalSummary: checks.filter((c) => c.name.startsWith("refuse")),
      browserState: { ...finalState, events: finalState.events.slice(-30) },
      transcripts: { browserReceived: rxTranscript, browserSent: txTranscript, telnyxSideReceived: txSeenTranscript },
      measurements: checksSummary,
      mute: muteEvidence,
      reconnect: { closeCode: txCloseCode, relayConnections: relayAfterReconnect.stats.telnyxConnections, framesAfterReconnect: txAfterReconnect },
      stalls: {
        "200": { before: stallRuns[200].before.delayMedianMs, during: stallRuns[200].during.delayMedianMs, after: stallRuns[200].after.delayMedianMs, depthMaxAfter: stallRuns[200].after.depthMaxMs },
        "1000": { before: stallRuns[1000].before.delayMedianMs, during: stallRuns[1000].during.delayMedianMs, after: stallRuns[1000].after.delayMedianMs, depthMaxAfter: stallRuns[1000].after.depthMaxMs },
      },
      relayStats: relayFinal.stats,
      relayRejects: relayFinal.rejects,
      pageErrors,
      appEvents,
    };
    fs.writeFileSync(path.join(EVIDENCE_DIR, "local-proof.json"), JSON.stringify(evidence, null, 2));
    console.log(`SUMMARY allPass=${allPass} checks=${checks.filter((c) => c.pass).length}/${checks.length} pingMedian=${ping1.medianMs}ms markMedian=${relayMid.stats.markRtt.medianMs}ms markWorst=${relayMid.stats.markRtt.worstMs}ms playbackDelayMedian=${statsMid.delayMedianMs}ms depthMax=${statsMid.depthMaxMs}ms`);
    if (!allPass) {
      console.log("FAILED CHECKS:", JSON.stringify(checks.filter((c) => !c.pass)));
      process.exitCode = 1;
    }
  } finally {
    try { if (browser) await browser.close(); } catch { /* ignore */ }
    for (const s of sockets) { try { s.destroy ? s.destroy() : s.close(); } catch { /* ignore */ } }
    try { if (relayProc) relayProc.kill("SIGTERM"); } catch { /* ignore */ }
    try { appServer.close(); } catch { /* ignore */ }
    try { fs.closeSync(relayLogFd); } catch { /* ignore */ }
  }
}

main().catch((err) => {
  console.error("TEST_LOCAL_FAILED", err && err.stack ? err.stack : err);
  try { fs.appendFileSync(path.join(LOGS_DIR, "round88-local-fail.log"), new Date().toISOString() + " " + (err && err.stack ? err.stack : String(err)) + "\n"); } catch { /* ignore */ }
  process.exitCode = 1;
});
