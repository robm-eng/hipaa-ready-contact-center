// One full contact-center day in a real browser.
// Four Playwright windows (admin, supervisor, agent1, agent2) against a local
// Next dev server on 127.0.0.1:3170, fake Telnyx on 3171, and the real
// softphone relay on 3172. No real Telnyx traffic, no live numbers, made-up
// people and numbers only. Steps a-h are checked in all four windows and in
// the relay's signed room stats. Screenshots at 1440x900 and 375x812 go to
// .build/shots-day/.
//
// Run: node scripts/day-in-browser.mjs
import { createRequire } from "node:module";
import { generateKeyPairSync, sign, randomBytes, randomUUID } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, readFileSync, statSync, rmSync, openSync, mkdirSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeTelnyxServer } from "../../tools/fake-telnyx/server.mjs";
import { connectWs, signEd25519 } from "../../tools/softphone-proof/lib/ws.mjs";
import { hmacHex } from "../../relay/src/contract.mjs";
import { encodePcmu } from "../../lib/softphone-client/pcmu.mjs";
import { createOldDatabase } from "../../tests/changeover-fixture.mjs";
import { runChangeover } from "../../scripts/changeover.mjs";
import { createLocalAdapter } from "../../scripts/changeover-db.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("/private/var/folders/j9/xfb8qs090v9fpry7hygf3ccr0000gn/T/opencode/ui-refinement/node_modules/playwright-core");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "../..");
const BUILD = path.join(ROOT, ".build");
const SMOKE = process.env.DAY_SMOKE === "1";
const DAY_ONLY = String(process.env.DAY_ONLY ?? "").trim();
const DAY_SETTING = String(process.env.DAY_SETTING ?? "on").trim().toLowerCase();
if (!["on", "release"].includes(DAY_SETTING)) throw new Error(`Unknown DAY_SETTING ${DAY_SETTING}`);
const RELEASE = DAY_SETTING === "release";
const PRODUCTION = RELEASE;
const ALL_STEPS = RELEASE ? ["r"] : ["a", "b", "c", "d", "e", "f", "g", "h", "supervise"];
const REQUESTED_STEPS = DAY_ONLY
  ? DAY_ONLY.split(",").map((s) => s.trim().toLowerCase()).filter(Boolean)
  : ALL_STEPS.slice();
for (const id of REQUESTED_STEPS) {
  if (!ALL_STEPS.includes(id)) throw new Error(`Unknown DAY_ONLY step ${id}`);
}
const DAY_TAG = String(process.env.DAY_TAG ?? (REQUESTED_STEPS.includes("supervise") ? "supervise" : "")).trim().replace(/[^a-zA-Z0-9_-]/g, "");
const fileTag = DAY_TAG ? `-${DAY_TAG}` : "";
const PORT_BASE = Number(process.env.DAY_PORT_BASE) > 0
  ? Number(process.env.DAY_PORT_BASE)
  : REQUESTED_STEPS.includes("supervise")
    ? 3160
    : 3170;
const APP_PORT = Number(process.env.DAY_APP_PORT || PORT_BASE);
const FAKE_PORT = Number(process.env.DAY_FAKE_PORT || (APP_PORT + 1));
const RELAY_PORT = Number(process.env.DAY_RELAY_PORT || (APP_PORT + 2));
const ORIGIN = `http://127.0.0.1:${APP_PORT}`;
const RELAY = `http://127.0.0.1:${RELAY_PORT}`;
const SHOTS = process.env.DAY_SHOTS_DIR
  ? path.resolve(ROOT, process.env.DAY_SHOTS_DIR)
  : REQUESTED_STEPS.includes("supervise")
    ? path.join(BUILD, "pictures")
    : path.join(BUILD, "shots-day");
const SERVICE = "+12028675300";
const RELAY_SECRET = "day-secret-" + randomBytes(8).toString("hex");
const SETUP_PASSWORD = "day-setup-password-" + randomBytes(4).toString("hex");
const DB_PATH = path.join(BUILD, `day-browser${fileTag}.sqlite`);
const NEXT_LOG = path.join(BUILD, `day-next${fileTag}.log`);
const RELAY_LOG = path.join(BUILD, `day-relay${fileTag}.log`);
const RESULTS_PATH = path.join(BUILD, `day-browser-results${fileTag}.json`);
const SUPERVISION_ON = process.env.CC_SUPERVISION === "1" || REQUESTED_STEPS.includes("supervise");
const PAGE_VERSION = "dev";
const BUILD_LOG = path.join(BUILD, "day-build.log");

const OUTSIDE = "+12028675399";
const CALLERS = Array.from({ length: 9 }, (_, i) => `+1202867530${i + 1}`);
const PEOPLE = {
  admin: { username: "dana", display_name: "Dana Reyes", role: "admin", staff_id: "", password: "day-admin-pass-1" },
  supervisor: { username: "priya", display_name: "Priya Shah", role: "supervisor", staff_id: "agt_priya", password: "day-supervisor-pass-1" },
  agent1: { username: "maya", display_name: "Maya Chen", role: "agent", staff_id: "agt_maya", password: "day-agent-pass-1" },
  agent2: { username: "luis", display_name: "Luis Ortega", role: "agent", staff_id: "agt_luis", password: "day-agent-pass-2" },
  supervisor2: { username: "owen", display_name: "Owen Blake", role: "supervisor", staff_id: "agt_owen", password: "day-supervisor-pass-2" },
};
const AGENTS = { admin: null, supervisor: "agt_priya", agent1: "agt_maya", agent2: "agt_luis", supervisor2: "agt_owen" };
const WORK_TITLE = "My work · Contact Center";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const notes = [];
const redactedSightings = [];
let redactedChecked = 0;
function recordRedactedText(raw, role, where) {
  if (!raw) return;
  redactedChecked += 1;
  if (raw.includes("[redacted]")) {
    const at = raw.indexOf("[redacted]");
    redactedSightings.push({
      role,
      where,
      excerpt: raw.slice(Math.max(0, at - 80), at + 120).replace(/\s+/g, " "),
    });
  }
}
async function scanRedacted(page, role, where) {
  const raw = await page.evaluate(() => document.body?.innerText || "").catch(() => "");
  recordRedactedText(raw, role, where);
}
const results = { startedAt: new Date().toISOString(), checks: [], shots: [], notes: [], steps: {} };
function check(name, ok, detail = "") {
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ name, ok: Boolean(ok), detail: text });
  results.checks.push({ name, ok: Boolean(ok), detail: text });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${text ? " :: " + text.slice(0, 500) : ""}`);
  if (!ok) throw new Error(`check failed: ${name} ${text.slice(0, 1200)}`);
  return true;
}
function note(name, detail) {
  notes.push({ name, detail });
  results.notes.push({ name, detail });
  console.log(`NOTE ${name} :: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
}
async function until(label, fn, timeout = 15000, interval = 100) {
  const started = Date.now();
  let last = null;
  let lastError = null;
  while (Date.now() - started < timeout) {
    try {
      last = await fn();
      lastError = null;
      if (last) return last;
    } catch (error) {
      lastError = error;
    }
    await sleep(interval);
  }
  throw new Error(`timeout ${label}${lastError ? " (" + lastError.message + ")" : ""} last=${JSON.stringify(last)?.slice(0, 600)}`);
}

// ---- Fresh files ----
for (const suffix of ["", "-wal", "-shm", "-journal"]) {
  try { rmSync(DB_PATH + suffix, { force: true }); } catch {}
  try { rmSync(NEXT_LOG + suffix, { force: true }); } catch {}
}
rmSync(SHOTS, { recursive: true, force: true });
mkdirSync(SHOTS, { recursive: true });

// ---- Keys ----
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const der = publicKey.export({ type: "spki", format: "der" });
const publicKeyBase64 = der.subarray(der.length - 32).toString("base64");
const webhookSigner = ({ timestamp, rawBody }) =>
  sign(null, Buffer.from(`${timestamp}|${rawBody}`), privateKey).toString("base64");

// ---- Fake Telnyx ----
const fake = await createFakeTelnyxServer({
  port: FAKE_PORT,
  webhookTarget: `${ORIGIN}/api/telnyx/voice/webhook`,
  webhookSigner,
});
const WEBHOOK = `${ORIGIN}/api/telnyx/voice/webhook`;
let pumpChain = Promise.resolve();
let pumpCount = 0;
let pumpError = null;
let pumpPaused = false;
const deliveryErrors = [];
function pump() {
  if (pumpPaused) return Promise.resolve();
  pumpChain = pumpChain.then(async () => {
    if (pumpPaused) return;
    try {
      let guard = 0;
      while (fake.webhooks.length && guard < 100) {
        if (pumpPaused) return;
        guard += 1;
        const results = await fake.deliverPending({ target: WEBHOOK, signer: webhookSigner });
        for (const result of results ?? []) {
          if (!result.ok) {
            deliveryErrors.push({
              status: result.status, eventType: result.eventType, eventId: result.eventId,
              error: result.error ?? null, at: Date.now(),
              body: typeof result.body === "string" ? result.body.slice(0, 240) : result.body ?? null,
            });
          }
        }
        pumpCount += 1;
        await sleep(15);
      }
    } catch (error) {
      pumpError = String(error?.message || error);
    }
  });
  return pumpChain;
}
const autoPump = setInterval(() => { void pump(); }, 100);

// ---- Real relay ----
const relayFd = openSync(RELAY_LOG, "w");
let relayProc = null;

// ---- Next dev ----
const nextFd = openSync(NEXT_LOG, "w");
const nextBin = path.join(ROOT, "node_modules", ".bin", "next");
const nextEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  TMPDIR: process.env.TMPDIR,
  NEXT_TELEMETRY_DISABLED: "1",
  CC_LOCAL_DB_PATH: DB_PATH,
  CC_BUILD_VERSION: "day-browser",
  CC_PERSON_LOGIN: "1",
  CC_SESSION_SECRET: "day-session-secret-" + randomBytes(8).toString("hex"),
  CC_OPERATOR_PASSWORD: SETUP_PASSWORD,
  TELNYX_API_KEY: "test-key",
  TELNYX_API_BASE_URL: `http://127.0.0.1:${FAKE_PORT}/v2`,
  TELNYX_PUBLIC_KEY: publicKeyBase64,
  TELNYX_CONNECTION_ID: "conn_fake_qa_0001",
  TELNYX_FROM_NUMBER: SERVICE,
  SOFTPHONE_RELAY_URL: RELAY,
  SOFTPHONE_RELAY_SECRET: RELAY_SECRET,
  APP_PUBLIC_URL: ORIGIN,
  CC_TRANSFERS: RELEASE ? "0" : "1",
  CC_BUSY_LINES: RELEASE ? "0" : "1",
  CC_SUPERVISION: SUPERVISION_ON ? "1" : "0",
  CC_CALLBACKS: RELEASE ? "0" : "1",
};
function setNextEnv(patch) {
  Object.assign(nextEnv, patch);
}
let nextChild = null;
function buildProductionSite() {
  const fd = openSync(BUILD_LOG, "w");
  const env = { ...process.env, CC_BUILD_VERSION: "day-browser" };
  for (const key of Object.keys(env)) {
    if (/^TELNYX_|^CC_LOCAL_DB_PATH$|^PORT$|^HOST$|^NODE_ENV$/.test(key)) delete env[key];
  }
  const result = spawnSync("npm", ["run", "build"], { cwd: ROOT, env, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  if (result.status !== 0) throw new Error("production build failed; see " + BUILD_LOG + "\n" + readTail(BUILD_LOG, 2000));
}
function spawnNext() {
  if (PRODUCTION) {
    nextChild = spawn(process.execPath, [path.join(ROOT, "server.mjs")], {
      cwd: ROOT,
      env: { ...nextEnv, NODE_ENV: "production", PORT: String(APP_PORT), HOST: "127.0.0.1" },
      stdio: ["ignore", nextFd, nextFd],
      detached: true,
    });
  } else {
    nextChild = spawn(nextBin, ["dev", "--webpack", "--hostname", "127.0.0.1", "--port", String(APP_PORT)], {
      cwd: ROOT, env: nextEnv, stdio: ["ignore", nextFd, nextFd], detached: true,
    });
  }
  return nextChild;
}
function killNextNow() {
  if (!nextChild) return;
  try { process.kill(-nextChild.pid, "SIGKILL"); } catch { try { nextChild.kill("SIGKILL"); } catch {} }
  nextChild = null;
}
async function waitHealth(tries = 300) {
  for (let i = 0; i < tries; i += 1) {
    try {
      const response = await fetch(`${ORIGIN}/health`, { signal: AbortSignal.timeout(3000) });
      if (response.ok) return true;
    } catch {}
    await sleep(500);
  }
  return false;
}
async function stopNext() {
  pumpPaused = true;
  if (!nextChild) return { ok: true, already: true };
  const current = nextChild;
  nextChild = null;
  try { process.kill(-current.pid, "SIGTERM"); } catch { try { current.kill("SIGTERM"); } catch {} }
  const exited = await Promise.race([
    once(current, "exit").then(() => true),
    sleep(3000).then(() => false),
  ]);
  if (!exited) {
    try { process.kill(-current.pid, "SIGKILL"); } catch { try { current.kill("SIGKILL"); } catch {} }
    await Promise.race([once(current, "exit"), sleep(1500)]);
  }
  for (let i = 0; i < 60; i += 1) {
    try { await fetch(`${ORIGIN}/health`, { signal: AbortSignal.timeout(800) }); await sleep(100); } catch { break; }
  }
  return { ok: true, exited, pid: current.pid };
}
async function startNext() {
  if (nextChild) return { ok: true, already: true };
  spawnNext();
  const ready = await waitHealth(300);
  pumpPaused = false;
  void pump();
  return { ok: ready, pid: nextChild?.pid ?? null };
}

// ---- Signed relay stats ----
const nowSec = () => Math.floor(Date.now() / 1000);
async function roomStats(room) {
  const ts = nowSec();
  const sig = hmacHex(RELAY_SECRET, `${ts}.`);
  const r = await fetch(`${RELAY}/v1/rooms/${encodeURIComponent(room)}/stats`, {
    headers: { "x-cc-ts": String(ts), "x-cc-sig": sig },
    signal: AbortSignal.timeout(5000),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`roomStats ${room} ${r.status} ${text}`);
  return JSON.parse(text);
}
async function safeRoomStats(room) {
  try { return await roomStats(room); } catch { return null; }
}

// ---- Fake Telnyx streamers (caller leg and @outside leg) ----
const streams = new Map();
const streamEvents = [];
const PCMU_FRAME = Buffer.alloc(160, 0xff);
const toneFrames = new Map();
const callerTones = new Map();
function toneFrame(hz) {
  const freq = Number(hz) || 0;
  if (!freq) return PCMU_FRAME;
  if (!toneFrames.has(freq)) {
    const samples = new Float32Array(160);
    for (let i = 0; i < 160; i += 1) {
      samples[i] = 0.28 * Math.sin((2 * Math.PI * freq * i) / 8000);
    }
    toneFrames.set(freq, Buffer.from(encodePcmu(samples)));
  }
  return toneFrames.get(freq);
}
function streamKey(call) {
  return `${call.call_control_id}|${call.stream_url}`;
}
async function startStream(call) {
  const url = call.stream_url;
  const ts = nowSec();
  const headers = {
    "telnyx-timestamp": String(ts),
    "telnyx-signature-ed25519": signEd25519(privateKey, `${ts}|${url}`),
  };
  const isOutside = /(?:^|[?&])stream=%40outside|(?:^|[?&])stream=@outside/.test(url);
  const ws = await connectWs(url, headers);
  const rec = {
    key: streamKey(call), callControlId: call.call_control_id, url, isOutside,
    ws, closed: false, timer: null, sent: 0, startedAt: Date.now(),
    toneHz: callerTones.get(call.call_control_id) || 0, rx: [],
  };
  streams.set(rec.key, rec);
  streamEvents.push({ what: "open", isOutside, callControlId: call.call_control_id, at: Date.now() });
  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    let m;
    try { m = JSON.parse(String(data)); } catch { return; }
    const at = Date.now();
    if (m.event === "media" && m.media?.payload) {
      const pcm = Buffer.from(m.media.payload, "base64");
      if (rec.rx.length < 60000) rec.rx.push({ at, event: "media", pcm });
      return;
    }
    rec.rx.push({ at, event: m.event || "other" });
    if (m.event === "mark" && m.mark?.name) {
      try { ws.sendText(JSON.stringify({ event: "mark", mark: { name: m.mark.name } })); } catch {}
    }
  });
  ws.on("close", (code) => {
    rec.closed = true;
    streamEvents.push({ what: "close", code, isOutside, callControlId: call.call_control_id, at: Date.now() });
  });
  ws.sendText(JSON.stringify({ event: "connected", stream_id: "day-" + call.call_control_id }));
  ws.sendText(JSON.stringify({
    event: "start", stream_id: "day-" + call.call_control_id,
    start: { media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 } },
  }));
  rec.timer = setInterval(() => {
    if (rec.closed) return;
    try {
      const payload = toneFrame(rec.toneHz).toString("base64");
      ws.sendText(JSON.stringify({ event: "media", media: { payload } }));
      rec.sent += 1;
    } catch {}
  }, 20);
  rec.timer.unref?.();
  return rec;
}
function stopStream(rec, why) {
  if (!rec || rec.closed) return;
  rec.closed = true;
  if (rec.timer) clearInterval(rec.timer);
  try { rec.ws.close(1000, why || "done"); } catch { try { rec.ws.destroy?.(); } catch {} }
  streamEvents.push({ what: "stop", why: why || "done", isOutside: rec.isOutside, callControlId: rec.callControlId, at: Date.now() });
}
async function syncStreams() {
  for (const call of fake.calls.values()) {
    // Outgoing media waits until the fake answers, so outside_sound is not
    // posted before the call is actually answered.
    const outgoingUnanswered = call.direction === "outgoing" && !call.answered_at;
    const live = call.stream_url && call.state !== "hangup" && !outgoingUnanswered;
    if (live) {
      const key = streamKey(call);
      if (!streams.has(key)) {
        try {
          await startStream(call);
        } catch (error) {
          streamEvents.push({ what: "open_failed", error: String(error?.message || error), callControlId: call.call_control_id, at: Date.now() });
        }
      }
    }
  }
  for (const [key, rec] of [...streams]) {
    const call = fake.calls.get(rec.callControlId);
    if (!call || call.state === "hangup" || !call.stream_url || streamKey(call) !== key) {
      stopStream(rec, "call_gone");
      streams.delete(key);
    }
  }
}
const streamPoller = setInterval(() => { void syncStreams().catch(() => {}); }, 60);

// ---- Relay process ----
async function startRelay() {
  relayProc = spawn(process.execPath, [path.join(ROOT, "tools/softphone-proof/relay.mjs")], {
    cwd: ROOT,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      SOFTPHONE_PORT: String(RELAY_PORT),
      SOFTPHONE_RELAY_SECRET: RELAY_SECRET,
      SOFTPHONE_APP_URL: ORIGIN,
      TELNYX_PUBLIC_KEY: publicKeyBase64,
      SOFTPHONE_LOCAL_ADAPTER: "1",
    },
    stdio: ["ignore", relayFd, relayFd],
  });
  await until("relay health", async () => {
    try {
      const r = await fetch(`${RELAY}/health`, { signal: AbortSignal.timeout(1500) });
      if (!r.ok) return false;
      const j = await r.json();
      return j.ok === true;
    } catch { return false; }
  }, 10000, 100);
}
async function stopRelay() {
  if (!relayProc) return { ok: true, already: true };
  const current = relayProc;
  relayProc = null;
  try { current.kill("SIGTERM"); } catch {}
  const exited = await Promise.race([
    once(current, "exit").then(() => true),
    sleep(3000).then(() => false),
  ]);
  if (!exited) {
    try { current.kill("SIGKILL"); } catch {}
    await Promise.race([once(current, "exit"), sleep(1500)]);
  }
  for (let i = 0; i < 40; i += 1) {
    try { await fetch(`${RELAY}/health`, { signal: AbortSignal.timeout(500) }); await sleep(100); } catch { break; }
  }
  for (const rec of streams.values()) stopStream(rec, "relay_stopped");
  streams.clear();
  return { ok: true, exited, pid: current.pid };
}
async function restartRelay() {
  await stopRelay();
  await startRelay();
  return { ok: true, pid: relayProc?.pid ?? null };
}

// ---- Browser ----
let browser = null;
const pages = {};
const allErrors = [];
// Known network noise that is itself proof of a check (for example the 401 a
// removed session gets). Only the named role and message fragment drop out.
function ignoreConsoleError(role, needle) {
  const drop = (list) => {
    for (let i = list.length - 1; i >= 0; i -= 1) {
      if (String(list[i]).startsWith(`${role} `) && String(list[i]).includes(needle)) list.splice(i, 1);
    }
  };
  if (pages[role]) drop(pages[role].errs);
  drop(allErrors);
}
const ctxOpts = {
  viewport: { width: 1440, height: 900 },
  reducedMotion: "reduce",
  permissions: ["microphone"],
};
async function newRoleContext(role) {
  const context = await browser.newContext(ctxOpts);
  await context.addInitScript(() => {
    try { localStorage.setItem("cc-theme", "light"); } catch {}
  });
  await context.addInitScript(() => {
    // Fake microphone: an oscillator at window.__micTone so sound going out
    // from this window has a known frequency. Counts every microphone ask.
    window.__micCalls = 0;
    window.__micTone = 0;
    window.__micNodes = [];
    try {
      const md = navigator.mediaDevices;
      const original = md?.getUserMedia?.bind(md);
      window.__realGetUserMedia = Boolean(original);
      if (md) {
        Object.defineProperty(md, "getUserMedia", {
          configurable: true,
          value: async function fakeGetUserMedia() {
            window.__micCalls += 1;
            const AC = window.AudioContext || window.webkitAudioContext;
            if (!window.__fakeMicCtx) window.__fakeMicCtx = new AC();
            const ctx = window.__fakeMicCtx;
            try { await ctx.resume(); } catch {}
            const osc = ctx.createOscillator();
            const gain = ctx.createGain();
            const hz = Number(window.__micTone) || 0;
            osc.type = "sine";
            osc.frequency.value = hz || 400;
            gain.gain.value = hz ? 0.3 : 0;
            const dest = ctx.createMediaStreamDestination();
            osc.connect(gain);
            gain.connect(dest);
            osc.start();
            window.__micNodes.push({ osc, gain, dest });
            window.__micDest = dest;
            return dest.stream;
          },
        });
      }
    } catch {}
  });
  const page = await context.newPage();
  const errs = [];
  const sockets = [];
  page.on("websocket", (ws) => {
    let room = "";
    try {
      const u = new URL(ws.url());
      if (!u.href.startsWith(`ws://127.0.0.1:${RELAY_PORT}/`)) return;
      const m = u.pathname.match(/\/v1\/browser\/([^/]+)/);
      room = m ? decodeURIComponent(m[1]) : "";
    } catch { return; }
    const rec = { socket: sockets.length + 1, url: ws.url(), room, openedAt: Date.now(), closedAt: null, sent: [], received: [], texts: [] };
    sockets.push(rec);
    const capture = (dir) => (payload) => {
      const at = Date.now();
      if (typeof payload === "string") {
        let msg = null;
        try { msg = JSON.parse(payload); } catch { msg = payload; }
        if (rec.texts.length < 5000) rec.texts.push({ dir, at, msg });
        return;
      }
      const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
      if (bytes.length === 168 && bytes[0] === 1) {
        const list = dir === "out" ? rec.sent : rec.received;
        if (list.length < 30000) {
          list.push({ at, seq: bytes.readUInt16BE(2), pcm: Buffer.from(bytes.subarray(8, 168)) });
        }
      }
    };
    ws.on("framesent", (event) => capture("out")(event.payload));
    ws.on("framereceived", (event) => capture("in")(event.payload));
    ws.on("close", () => { rec.closedAt = Date.now(); });
  });
  page.on("pageerror", (e) => { const t = `${role} pageerror: ${e.message}`; errs.push(t); allErrors.push(t); });
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const loc = m.location?.()?.url || "";
    // The signed-out sign-in screen asks /api/auth/me once and expects 401.
    if (m.text().includes("401") && loc.includes("/api/auth/me")) return;
    const t = `${role} console: ${m.text().slice(0, 300)}`; errs.push(t); allErrors.push(t);
  });
  page.on("response", (r) => {
    if (r.status() >= 500) { const t = `${role} http ${r.status()} ${r.url().replace(ORIGIN, "")}`; errs.push(t); allErrors.push(t); }
  });
  pages[role] = { role, context, page, errs, sockets, width: 1440, height: 900 };
  return pages[role];
}

async function signInWithUi(role, tempPassword, opts = {}) {
  const { page, context } = pages[role];
  const p = PEOPLE[role];
  // The sign-in screen fetches /api/auth/bootstrap in useEffect once React has
  // hydrated; clicking before that submits the raw form as a GET reload.
  for (let attempt = 0; attempt < 3; attempt++) {
    const boot = page.waitForResponse((r) => r.url().includes("/api/auth/bootstrap"), { timeout: 20000 }).catch(() => null);
    await page.goto(ORIGIN + "/", { waitUntil: "domcontentloaded" });
    await page.waitForSelector('input[name="username"]', { timeout: 30000 });
    await boot;
    await page.waitForFunction(() => {
      const form = document.querySelector("form");
      const el = document.querySelector('input[name="username"]');
      return Boolean(
        form && Object.keys(form).some((k) => k.startsWith("__reactProps$")) &&
        el && Object.keys(el).some((k) => k.startsWith("__reactProps$")),
      );
    }, { timeout: 15000 });
    await sleep(250);
    await page.fill('input[name="username"]', p.username);
    await page.fill('input[name="password"]', tempPassword);
    await sleep(80);
    await page.getByRole("button", { name: "Sign in" }).click();
    try {
      await page.waitForSelector('input[name="new_password"]', { timeout: 8000 });
      break;
    } catch (error) {
      if (attempt === 2) throw error;
    }
  }
  await page.waitForFunction(() => {
    const el = document.querySelector('input[name="new_password"]');
    return Boolean(el && Object.keys(el).some((k) => k.startsWith("__reactProps$")));
  }, { timeout: 10000 });
  await sleep(100);
  if (typeof opts.beforeChangePassword === "function") {
    await opts.beforeChangePassword(page, role);
  }
  await page.fill('input[name="new_password"]', p.password);
  await page.fill('input[name="confirm_password"]', p.password);
  await page.getByRole("button", { name: "Save password" }).click();
  await until(`${role} workspace loaded`, async () => {
    return page.evaluate(() => Boolean(document.querySelector(".cc[data-theme]") && document.querySelector(".sheet") && document.title.includes("Contact Center")));
  }, 30000, 150);
  return context;
}

let apiAdminContext = null;
async function adminApiContext() {
  if (apiAdminContext) return apiAdminContext;
  const ctx = await browser.newContext();
  const res = await ctx.request.post(ORIGIN + "/api/auth/sign-in", {
    data: { username: PEOPLE.admin.username, password: PEOPLE.admin.password },
    headers: { "content-type": "application/json" },
  });
  if (!res.ok()) {
    const text = await res.text().catch(() => "");
    await ctx.close().catch(() => {});
    throw new Error(`admin API sign-in ${res.status()} ${text.slice(0, 180)}`);
  }
  apiAdminContext = ctx;
  return ctx;
}
async function apiGet(pathname) {
  let res = await pages.admin.context.request.get(ORIGIN + pathname, {
    headers: { "x-cc-page-version": PAGE_VERSION },
  });
  if (res.status() === 401) {
    // Step h signs all four browser windows out through the screen. The
    // checks after that still need a read-only admin session.
    const ctx = await adminApiContext();
    res = await ctx.request.get(ORIGIN + pathname, {
      headers: { "x-cc-page-version": PAGE_VERSION },
    });
  }
  const text = await res.text();
  if (!res.ok()) throw new Error(`GET ${pathname} ${res.status()} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
async function apiPost(pathname, body, role = "admin") {
  const res = await (pages[role]?.context ?? pages.admin.context).request.post(ORIGIN + pathname, {
    data: body, headers: { "content-type": "application/json" },
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status(), ok: res.ok(), data };
}
async function apiState() {
  return apiGet("/api/state");
}
async function snapshot() {
  return (await apiState()).snapshot ?? {};
}
async function fakeCalls() {
  return [...fake.calls.values()];
}

// ---- UI helpers ----
async function pageText(role) {
  const raw = await pages[role].page.evaluate(() => document.body?.innerText || "");
  recordRedactedText(raw, role, "page text");
  return raw.replace(/\s+/g, " ").slice(0, 4000);
}
async function waitUi(role, label, fn, timeout = 15000, arg = null) {
  return until(`${role} ${label}`, async () => {
    try { return await pages[role].page.evaluate(fn, arg); } catch { return null; }
  }, timeout, 120);
}
async function waitIdle(role, label = "no call", timeout = 10000) {
  return until(`${role} ${label}`, async () => {
    try {
      return await pages[role].page.evaluate(() => {
        const bar = document.querySelector("section.callbar");
        return Boolean(bar && bar.classList.contains("idle") && !bar.querySelector("button"));
      });
    } catch { return false; }
  }, timeout, 120);
}
async function clickRole(role, locator, opts = {}) {
  const { page } = pages[role];
  await page.locator(locator).first().click(opts);
}
async function waitTitle(role, title, timeout = 20000) {
  return waitUi(role, `title ${title}`, (t) => document.title === t, timeout, title);
}
async function gotoPage(role, hash, title) {
  const { page } = pages[role];
  const base = String(title || "").replace(/ · Contact Center$/, "");
  // A page that tried to reload while Next was restarting can be left on the
  // browser's connection error screen; load the app again instead of only
  // changing the hash on that error document.
  const broken = await page.evaluate(() =>
    location.href.startsWith("chrome-error://") || !document.querySelector(".cc[data-theme]"),
  ).catch(() => true);
  if (broken) {
    await page.goto(ORIGIN + "/" + hash, { waitUntil: "domcontentloaded" }).catch(() => {});
  } else {
    await page.evaluate((h) => { history.replaceState(null, "", h); location.hash = h; window.dispatchEvent(new HashChangeEvent("hashchange")); }, hash);
  }
  // A ringing offer flashes the tab title to "Incoming call"; the page
  // itself is still the requested one, so accept either title.
  await waitUi(role, `title ${base}`, (t) => document.title === t || document.title === "Incoming call · Contact Center", 20000, `${base} · Contact Center`);
  await sleep(180);
  await scanRedacted(page, role, `page ${hash}`);
}
async function startPhone(role) {
  const { page } = pages[role];
  const panel = page.locator('section.sp-panel[aria-label="Phone setup"]');
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator("button.sp-chip").click();
  }
  await panel.waitFor({ state: "visible", timeout: 10000 });
  const start = panel.getByRole("button", { name: "Start phone", exact: true });
  try {
    await start.click({ timeout: 4000 });
  } catch {
    // Auto-start or a returning phone already moved past the idle action.
  }
  await until(`${role} phone ready`, async () => {
    return page.evaluate(() => document.querySelector('button.sp-chip[data-status="ready"]') !== null);
  }, 25000, 150);
  // Close the setup panel so it does not block later screenshots.
  const close = page.locator('section.sp-panel[aria-label="Phone setup"] button', { hasText: "Close" });
  if (await close.count()) await close.first().click().catch(() => {});
}

// ---- Screenshots (1440x900 and 375x812) ----
let stepActive = false;
let shotLimit = 6;
async function applyShotTheme(page, theme) {
  const matches = () => page.evaluate(
    (t) => document.querySelector(".cc[data-theme]")?.getAttribute("data-theme") === t,
    theme,
  ).catch(() => false);
  await page.evaluate((t) => {
    try { localStorage.setItem("cc-theme", t); } catch {}
    try { window.dispatchEvent(new StorageEvent("storage", { key: "cc-theme", newValue: t })); } catch {}
  }, theme);
  const select = page.locator('select[aria-label="Theme"]');
  if (await select.count()) {
    await select.selectOption(theme).catch(() => {});
  } else {
    try {
      await page.waitForFunction(
        (t) => document.querySelector(".cc[data-theme]")?.getAttribute("data-theme") === t,
        theme,
        { timeout: 2500 },
      );
    } catch {
      // Screens without the theme listener (for example an error page) need a reload.
      if (!(await matches())) await page.reload({ waitUntil: "domcontentloaded" }).catch(() => {});
    }
  }
  await page.waitForFunction(
    (t) => document.querySelector(".cc[data-theme]")?.getAttribute("data-theme") === t,
    theme,
    { timeout: 10000 },
  ).catch(() => {});
  await sleep(120);
}
async function shotRole(role, name, opts = {}) {
  const { page } = opts.page ? { page: opts.page } : pages[role];
  const dir = opts.dir ? path.resolve(ROOT, opts.dir) : SHOTS;
  mkdirSync(dir, { recursive: true });
  const sizes = opts.size === "1440" ? [[1440, 900, "1440"]]
    : opts.size === "375" ? [[375, 812, "375"]]
    : [[1440, 900, "1440"], [375, 812, "375"]];
  const maxShots = RELEASE ? 600 : shotLimit;
  if (stepActive && shotBudget + sizes.length > maxShots) {
    check(`step picture budget (max ${maxShots} per step) at ${name}-${role}`, false, `${shotBudget}+${sizes.length}`);
  }
  shotBudget += sizes.length;
  if (opts.hash) await gotoPage(role, opts.hash, opts.title || "Setup");
  if (opts.theme) await applyShotTheme(page, opts.theme);
  await page.evaluate(() => window.scrollTo(0, 0));
  await sleep(opts.wait ?? 180);
  const themeSuffix = opts.theme ? `-${opts.theme}` : "";
  for (const [w, h, tag] of sizes) {
    await page.setViewportSize({ width: w, height: h });
    await sleep(140);
    if (opts.scrollSelector) {
      await page.evaluate((sel) => document.querySelector(sel)?.scrollIntoView({ block: "center" }), opts.scrollSelector);
      await sleep(80);
    }
    const base = `${name}-${role}${themeSuffix}-${tag}`;
    await scanRedacted(page, role, `shot ${base}`);
    const info = await page.evaluate(() => ({
      title: document.title,
      docW: document.documentElement.scrollWidth,
      bodyW: document.body.scrollWidth,
      innerW: window.innerWidth,
    }));
    const file = path.join(dir, `${base}.png`);
    await page.screenshot({ path: file, fullPage: false });
    const row = { shot: base, file, title: info.title, overflow: info.docW > info.innerW + 1 || info.bodyW > info.innerW + 1, ...info };
    results.shots.push(row);
    if (row.overflow) check(`no sideways scroll ${name} ${role} ${tag}`, false, JSON.stringify(row));
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await sleep(120);
}
async function shots(name, opts = {}) {
  for (const role of ["admin", "supervisor", "agent1", "agent2"]) {
    await shotRole(role, name, typeof opts === "function" ? opts(role) : opts);
  }
}
async function shotBoth(role, name, opts = {}) {
  await shotRole(role, name, { ...opts, theme: "light" });
  await shotRole(role, name, { ...opts, theme: "dark" });
}

// ---- Day API for steps ----
function inbound(from, opts = {}) {
  return fake.simulateInboundCall({
    from, to: SERVICE, connection_id: "conn_fake_qa_0001", ...opts,
  });
}
function waitFake(label, pred, timeout = 15000) {
  return until(label, async () => {
    const hit = [...fake.calls.values()].find(pred);
    return hit || null;
  }, timeout, 80);
}
function waitGather(callControlId, timeout = 15000) {
  return waitFake(`gather ${callControlId}`, (c) => c.call_control_id === callControlId && c.gather, timeout);
}
async function waitState(label, pred, timeout = 15000, interval = 100) {
  return until(label, async () => {
    const state = await apiState();
    const out = pred(state);
    return out ? (typeof out === "object" ? out : state) : null;
  }, timeout, interval);
}
async function finishedState() {
  return apiGet("/api/calls/finished");
}
async function auditEntries() {
  return (await apiGet("/api/audit?limit=500")).entries ?? [];
}
async function restartNext() {
  await stopNext();
  const started = await startNext();
  if (!started.ok) throw new Error("Next did not restart");
  return started;
}
function openDayDb() {
  const db = new DatabaseSync(DB_PATH);
  try { db.exec("pragma busy_timeout = 5000"); } catch {}
  return db;
}
function readCenterRecord(key) {
  const db = openDayDb();
  try {
    const row = db.prepare("select value from center_records where key = ?").get(key);
    return row ? JSON.parse(row.value) : null;
  } finally { db.close(); }
}
function writeCenterRecord(key, value) {
  const db = openDayDb();
  try {
    db.prepare("insert into center_records(key, value) values(?, ?) on conflict(key) do update set value = excluded.value")
      .run(key, JSON.stringify(value));
  } finally { db.close(); }
}
function updateCenterRecord(key, fn) {
  const current = readCenterRecord(key);
  if (current == null) throw new Error(`missing record ${key}`);
  const next = fn(current);
  writeCenterRecord(key, next);
  return next;
}
function listCenterRecords(prefix = "") {
  const db = openDayDb();
  try {
    return db.prepare("select key, value from center_records where key like ?")
      .all(prefix + "%")
      .map((row) => ({ key: row.key, value: JSON.parse(row.value) }));
  } finally {
    db.close();
  }
}
async function reloadAll() {
  for (const role of Object.keys(pages)) {
    const { page } = pages[role];
    await page.goto(ORIGIN + "/", { waitUntil: "domcontentloaded" });
  }
  for (const role of Object.keys(pages)) {
    await until(`${role} reloaded`, async () => {
      try {
        return await pages[role].page.evaluate(() => Boolean(document.querySelector(".cc[data-theme]") && document.querySelector(".sheet") && document.title.includes("Contact Center")));
      } catch { return false; }
    }, 30000, 150);
  }
}
async function setStatus(role, agentId, status) {
  const { page } = pages[role];
  await page.selectOption('select[aria-label="Availability"]', status);
  await waitState(`${agentId} ${status}`, async (state) => state.snapshot?.agents?.find((a) => a.id === agentId)?.status === status, 12000, 100);
}
function wsFrames(role, { dir = "in", since = 0, room = null, socket = null } = {}) {
  const out = [];
  for (const rec of pages[role]?.sockets ?? []) {
    if (room != null && rec.room !== room) continue;
    if (socket != null && rec.socket !== socket) continue;
    const list = dir === "out" ? rec.sent : rec.received;
    for (const f of list) {
      if (f.at >= since) out.push({ at: f.at, seq: f.seq, pcm: f.pcm, socket: rec.socket, room: rec.room });
    }
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}
function wsTexts(role, { since = 0, room = null, dir = null } = {}) {
  const out = [];
  for (const rec of pages[role]?.sockets ?? []) {
    if (room != null && rec.room !== room) continue;
    for (const t of rec.texts) {
      if (t.at < since) continue;
      if (dir && t.dir !== dir) continue;
      out.push({ ...t, socket: rec.socket, room: rec.room });
    }
  }
  out.sort((a, b) => a.at - b.at);
  return out;
}
function wsSocketInfo(role, room = null) {
  return (pages[role]?.sockets ?? [])
    .filter((rec) => room == null || rec.room === room)
    .map((rec) => ({
      socket: rec.socket, room: rec.room, openedAt: rec.openedAt, closedAt: rec.closedAt,
      sent: rec.sent.length, received: rec.received.length, texts: rec.texts.length,
    }));
}
function callerStreams(cc) {
  return [...streams.values()].filter((rec) => rec.callControlId === cc && !rec.isOutside);
}
function setCallerTone(cc, hz) {
  const freq = Number(hz) || 0;
  callerTones.set(cc, freq);
  for (const rec of streams.values()) {
    if (rec.callControlId === cc && !rec.isOutside) rec.toneHz = freq;
  }
  return callerStreams(cc).length;
}
function callerRx(cc, { since = 0 } = {}) {
  const frames = [];
  const events = [];
  for (const rec of callerStreams(cc)) {
    for (const ev of rec.rx) {
      if (ev.at < since) continue;
      if (ev.event === "media") frames.push({ at: ev.at, pcm: ev.pcm });
      else events.push({ at: ev.at, event: ev.event });
    }
  }
  frames.sort((a, b) => a.at - b.at);
  events.sort((a, b) => a.at - b.at);
  return { frames, events };
}
async function setMicTone(role, hz) {
  const freq = Number(hz) || 0;
  await pages[role].page.evaluate((f) => {
    window.__micTone = f;
    for (const node of window.__micNodes || []) {
      try {
        node.osc.frequency.value = f || 400;
        node.gain.gain.value = f ? 0.3 : 0;
      } catch {}
    }
  }, freq);
}
async function micCalls(role) {
  try { return await pages[role].page.evaluate(() => window.__micCalls || 0); } catch { return -1; }
}

let auditMark = 0;
let shotBudget = 0;
async function endChecks(stepId) {
  const label = `step ${stepId}`;
  // 1. No open legs in the fake.
  await until(`${label} fake legs closed`, async () => {
    for (const call of fake.calls.values()) {
      if (call.state !== "hangup" && !call.ended_at) return false;
    }
    return true;
  }, 8000, 100).catch(() => {});
  const openFake = [...fake.calls.values()].filter((c) => c.state !== "hangup" && !c.ended_at);
  check(`${label}: no open legs in the fake`, openFake.length === 0, openFake.map((c) => ({ cc: c.call_control_id, state: c.state, to: c.to, from: c.from })));

  // 2. Nobody Busy without a call.
  const snap = await snapshot();
  const activeStates = new Set(["ringing", "offered", "bridged", "held", "queued", "dialing", "consulting", "transferring", "joining", "handed_off", "wrapup"]);
  const busyWithout = (snap.agents ?? []).filter((agent) => {
    if (agent.status !== "Busy") return false;
    return !(snap.calls ?? []).some((call) => call.agent_id === agent.id && !["ended", "cancelled"].includes(call.state));
  });
  check(`${label}: nobody Busy without a call`, busyWithout.length === 0, busyWithout.map((a) => ({ id: a.id, status: a.status, pending: a.pending_status })));
  const unresolved = (snap.calls ?? []).filter((call) => call.state === "ended" && call.connected_at && !call.disposition);
  check(`${label}: no connected call ended without an outcome`, unresolved.length === 0, unresolved.map((c) => ({ id: c.id, agent: c.agent_id, outcome: c.outcome ?? null })));

  // 3. History rows right.
  const fin = await finishedState();
  const byId = new Map();
  const duplicateHistory = [];
  for (const row of fin.calls ?? []) {
    if (byId.has(row.id)) duplicateHistory.push(row.id);
    byId.set(row.id, row);
  }
  check(`${label}: history rows have unique ids`, duplicateHistory.length === 0, duplicateHistory);
  const mismatched = [];
  const missing = [];
  for (const call of snap.calls ?? []) {
    if (call.state !== "ended" || !call.disposition) continue;
    const row = byId.get(call.id);
    if (!row) { missing.push(call.id); continue; }
    for (const field of ["disposition", "agent_id", "queue_id", "connected_at", "ended_at"]) {
      if ((row[field] ?? null) !== (call[field] ?? null)) {
        mismatched.push({ id: call.id, field, snapshot: call[field] ?? null, history: row[field] ?? null });
      }
    }
  }
  check(`${label}: finished history has every disposed call`, missing.length === 0, missing);
  check(`${label}: finished history matches live calls`, mismatched.length === 0, mismatched);
  const malformed = (fin.calls ?? []).filter((row) => !row.id || !row.created_at || row.state === "queued" || row.state === "ringing" && !row.ended_at);
  check(`${label}: no malformed finished rows`, malformed.length === 0, malformed.map((r) => r.id));

  // 4. Audit has the person.
  const entries = await auditEntries();
  const fresh = entries.filter((entry) => Number(entry.id) > auditMark);
  const maxId = entries.reduce((max, entry) => Math.max(max, Number(entry.id) || 0), auditMark);
  const badAudit = fresh.filter((entry) => !entry.action || !entry.created_at || (entry.user_id != null && !/^person_/.test(String(entry.user_id))));
  check(`${label}: audit rows are well formed`, badAudit.length === 0, badAudit.map((e) => ({ id: e.id, action: e.action, user_id: e.user_id })));
  const expected = day.expectAudit.slice();
  const missingAudit = expected.filter((want) => !fresh.some((entry) => entry.action === want.action && (!want.userId || entry.user_id === want.userId)));
  check(`${label}: audit has expected actions with the person`, missingAudit.length === 0, missingAudit);
  const personAudit = fresh.some((entry) => entry.user_id != null && /^person_/.test(String(entry.user_id)));
  check(`${label}: audit has the person`, personAudit, { fresh: fresh.length, actions: [...new Set(fresh.map((e) => e.action))] });
  auditMark = maxId;

  // 5. No console errors and no failed rows.
  const errs = Object.keys(pages).flatMap((role) => pages[role].errs);
  check(`${label}: no console errors or 5xx responses`, errs.length === 0 && allErrors.length === 0, errs.slice(0, 6));
  check(`${label}: no failed webhook deliveries`, deliveryErrors.length === 0 && !pumpError, { deliveryErrors: deliveryErrors.slice(0, 3), pumpError });
  const failedRows = [
    ...(snap.callbacks ?? []).filter((c) => c.status === "failed").map((c) => `callback:${c.id}`),
    ...(snap.calls ?? []).filter((c) => c.state === "failed" || c.failure_reason === "failed").map((c) => `call:${c.id}`),
  ];
  check(`${label}: no failed rows`, failedRows.length === 0, failedRows);
  const dupCommands = fake.commands.filter((c) => c.type === "duplicate_ignored").length;
  check(`${label}: no duplicate commands`, dupCommands === 0, dupCommands);
  results.steps[stepId] = { ...(results.steps[stepId] ?? {}), finishedAt: new Date().toISOString(), ok: true, shots: shotBudget };
}

const day = {
  ORIGIN, RELAY, DB_PATH, SHOTS, SERVICE, OUTSIDE, CALLERS, PEOPLE, AGENTS, WORK_TITLE, DAY_SETTING, RELEASE, PRODUCTION, SETUP_PASSWORD,
  sleep, check, note, until, pages, fake, results,
  inbound, pressDigits: (cc, digit) => fake.pressDigits(cc, digit), simulateAnswer: (cc) => fake.simulateAnswer(cc), simulateHangup: (cc, cause = "normal_clearing") => fake.simulateHangup(cc, cause),
  waitFake, waitGather, waitState, apiGet, apiPost, apiState, snapshot, fakeCalls,
  finishedState, auditEntries, roomStats, safeRoomStats,
  pageText, waitUi, waitIdle, clickRole, waitTitle, gotoPage, startPhone, shotRole, shots,
  restartNext, stopNext, startNext, reloadAll, setStatus, signInAgain: signInWithUi, ignoreConsoleError,
  stopRelay, restartRelay, setNextEnv, shotBoth,
  readCenterRecord, writeCenterRecord, updateCenterRecord, listCenterRecords,
  wsFrames, wsTexts, wsSocketInfo, setCallerTone, callerRx, setMicTone, micCalls,
  expectAudit: [],
  get auditMark() { return auditMark; },
  get shotBudget() { return shotBudget; },
  get shotLimit() { return shotLimit; },
  resetShotBudget() { shotBudget = 0; },
  bumpShotBudget(n) { shotBudget += n; },
  setShotLimit(n) { shotLimit = Number(n) || 6; },
  setStepActive(value) { stepActive = Boolean(value); },
};

// ---- Shutdown ----
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(autoPump);
  clearInterval(streamPoller);
  for (const rec of streams.values()) stopStream(rec, "shutdown");
  streams.clear();
  try { if (apiAdminContext) await apiAdminContext.close(); } catch {}
  try { if (browser) await browser.close(); } catch {}
  try { killNextNow(); } catch {}
  try { if (relayProc) relayProc.kill("SIGTERM"); } catch {}
  try { await fake.close(); } catch {}
  try { closeSync(nextFd); } catch {}
  try { closeSync(relayFd); } catch {}
}


async function prepareReleaseDatabase() {
  const fixture = createOldDatabase(DB_PATH);
  const adapter = createLocalAdapter(DB_PATH);
  try {
    const report = await runChangeover({
      adapter,
      apply: true,
      env: { ...nextEnv, CC_LOCAL_DB_PATH: DB_PATH },
    });
    results.oldDb = {
      oldUsers: report.old?.counts?.users ?? null,
      oldCalls: report.old?.counts?.runtime_calls ?? null,
      oldCallbacks: report.old?.counts?.runtime_callbacks ?? null,
      records: report.counts?.total ?? null,
      from: report.sourceCommit ?? null,
      fixtureFinishedId: fixture.finishedId,
    };
    console.log("CHANGEOVER", JSON.stringify(results.oldDb));
  } finally {
    await adapter.close();
  }
}

async function main() {
  if (PRODUCTION && process.env.DAY_SKIP_BUILD !== "1") {
    console.log("BUILD production site");
    buildProductionSite();
  }
  if (RELEASE) await prepareReleaseDatabase();
  await startRelay();
  spawnNext();
  const ready = await waitHealth(300);
  if (!ready) throw new Error("app did not become ready; see " + NEXT_LOG);
  await until("harness ping", async () => fake.requests.length >= 0 || true, 2000, 50);
  console.log(`READY app=${ORIGIN} next=${nextChild?.pid} relay=${relayProc?.pid}`);
  browser = await chromium.launch({
    executablePath: "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    headless: true,
    args: [
      "--autoplay-policy=no-user-gesture-required",
      "--use-fake-device-for-media-stream",
      "--use-fake-ui-for-media-stream",
      "--no-sandbox",
    ],
  });
  const wantOwen = REQUESTED_STEPS.includes("supervise");
  const extraRoles = wantOwen ? ["supervisor2"] : [];
  for (const role of ["admin", "supervisor", "agent1", "agent2", ...extraRoles]) await newRoleContext(role);

  if (RELEASE) {
    // Release day starts on an old-style database after changeover, so the
    // first admin and every later person are created through the real screens
    // in step r.
    if (SMOKE) {
      console.log("RELEASE_SMOKE", JSON.stringify({ oldDb: results.oldDb, errors: allErrors }));
      return;
    }
  } else {
    // ---- People setup through the admin's real session cookie ----
    const adminCtx = pages.admin.context;
    const first = await adminCtx.request.post(ORIGIN + "/api/auth/first-admin", {
      data: {
        setup_password: SETUP_PASSWORD,
        username: PEOPLE.admin.username,
        display_name: PEOPLE.admin.display_name,
        password: PEOPLE.admin.password,
      },
      headers: { "content-type": "application/json" },
    });
    const firstText = await first.text();
    check("first admin created", first.ok(), `${first.status()} ${firstText.slice(0, 200)}`);
    check("first admin person returned", JSON.parse(firstText)?.person?.role === "admin", firstText.slice(0, 160));
    const tempPasswords = {};
    for (const role of ["supervisor", "agent1", "agent2", ...extraRoles]) {
      const p = PEOPLE[role];
      const out = await apiPost("/api/people", {
        kind: "create", username: p.username, display_name: p.display_name, role: p.role, staff_id: p.staff_id,
      });
      check(`person ${role} added`, out.ok && Boolean(out.data?.temp_password), `${out.status} ${JSON.stringify(out.data).slice(0, 240)}`);
      tempPasswords[role] = out.data.temp_password;
    }

  // The first-admin POST set the admin's session cookie in this window. Open
  // the workspace in that same real browser tab.
  {
    const { page } = pages.admin;
    await page.goto(ORIGIN + "/", { waitUntil: "domcontentloaded" });
    await until("admin workspace loaded", async () => page.evaluate(() => Boolean(document.querySelector(".cc[data-theme]") && document.querySelector(".sheet"))), 30000, 150);
  }
  for (const role of ["supervisor", "agent1", "agent2", ...extraRoles]) {
    await signInWithUi(role, tempPasswords[role]);
  }
  check(`${Object.keys(pages).length} windows signed in`, true, Object.keys(pages).map((r) => `${r}:${pages[r].page.url()}`).join(" "));

  // Every role sees its own identity.
  for (const role of ["admin", "supervisor", "agent1", "agent2", ...extraRoles]) {
    const res = await pages[role].context.request.get(ORIGIN + "/api/auth/me");
    const me = await res.json().catch(() => null);
    check(`${role} session is ${PEOPLE[role].username}`, me?.person?.username === PEOPLE[role].username, JSON.stringify(me?.person || me).slice(0, 220));
  }

  // Bring agents online with the browser phone. In the supervision step the
  // supervisor never starts a browser phone: listening alone must not ask the
  // browser for a microphone.
  if (!wantOwen) await startPhone("supervisor");
  await startPhone("agent1");
  await startPhone("agent2");
  // Supervisors are staff members too (agt_priya, agt_owen); keep them out of
  // call routing by default.
  for (const [role, staffId] of [["supervisor", "agt_priya"], ...(wantOwen ? [["supervisor2", "agt_owen"]] : [])]) {
    const { page } = pages[role];
    await page.selectOption('select[aria-label="Availability"]', "Away");
    await until(`${role} Away`, async () => (await snapshot()).agents?.find((a) => a.id === staffId)?.status === "Away", 10000, 120);
  }
  // Agents must be Available for routing.
  for (const [role, agentId] of [["agent1", "agt_maya"], ["agent2", "agt_luis"]]) {
    const { page } = pages[role];
    await page.selectOption('select[aria-label="Availability"]', "Available");
    await until(`${role} Available`, async () => (await snapshot()).agents?.find((a) => a.id === agentId)?.status === "Available", 10000, 120);
  }

    const st = await apiState();
    console.log("STATE_KEYS", JSON.stringify({ mode: st.mode, liveReady: st.liveReady, viewer: st.viewer, agents: (st.snapshot?.agents ?? []).map((a) => ({ id: a.id, status: a.status })), softphone: st.softphone, lines: st.snapshot?.queues?.map((q) => q.id) }));
    console.log("PEOPLE_STAFF", JSON.stringify(st.snapshot?.staff ?? st.snapshot?.agents));

  }

  if (SMOKE) {
    await shotRole("agent1", "smoke-agent1", { wait: 300 });
    await shotRole("admin", "smoke-admin", { scrollSelector: "section.access-people", wait: 300 });
    console.log("SMOKE_OK", JSON.stringify({ errors: allErrors }));
    return;
  }

  // Steps a-h: one file per step, each makes its own callers.
  auditMark = RELEASE
    ? 0
    : (await auditEntries()).reduce((max, entry) => Math.max(max, Number(entry.id) || 0), 0);
  for (const id of REQUESTED_STEPS) {
    console.log(`\n=== STEP ${id} ===`);
    const startedAt = new Date().toISOString();
    results.steps[id] = { startedAt };
    day.expectAudit = [];
    shotBudget = 0;
    shotLimit = 6;
    stepActive = true;
    const mod = await import(`./step-${id}.mjs`);
    await mod.run(day);
    stepActive = false;
    await endChecks(id);
    results.steps[id].ok = true;
  }
  check(
    "no [redacted] is ever on screen",
    redactedSightings.length === 0 && redactedChecked > 0,
    { checked: redactedChecked, sightings: redactedSightings.slice(0, 12) },
  );
}

export async function runDay() {
  let exitCode = 0;
  try {
    await main();
  } catch (error) {
    exitCode = 1;
    console.error("DAY_FAILED", error?.stack || error);
    results.failure = String(error?.stack || error);
    stepActive = false;
    shotBudget = 0;
    try {
      await shots("failure");
      console.error("ERRORS", JSON.stringify(allErrors.slice(0, 30), null, 2));
      console.error("LOG_TAIL", readTail(NEXT_LOG, 3000));
    } catch {}
  } finally {
    results.finishedAt = new Date().toISOString();
    results.errors = allErrors;
    results.checks = checks;
    results.notes = notes;
    results.stats = {
      pumpCount, pumpError, deliveryErrors,
      duplicateCommands: fake.commands.filter((c) => c.type === "duplicate_ignored").length,
      commandTypes: fake.commands.reduce((acc, c) => { acc[c.type] = (acc[c.type] ?? 0) + 1; return acc; }, {}),
      requests: fake.requests.length,
      streamEvents: streamEvents.slice(-80),
    };
    try { writeFileSync(RESULTS_PATH, JSON.stringify(results, null, 2)); } catch {}
    await shutdown();
    await sleep(250);
    process.exit(exitCode);
  }
}

function readTail(file, maxChars = 3000) {
  try { return readFileSync(file, "utf8").slice(-maxChars); } catch { return ""; }
}
