// Real browser run for recording (point 5).
// Three Playwright windows (admin, supervisor, agent) against a local Next dev
// server on 127.0.0.1:3190, fake Telnyx on 3191, the real softphone relay on
// 3192 and a local fake S3 bucket on 3193. No real Telnyx traffic, no live
// numbers, no real bucket and made-up people only.
//
// Journey: admin turns recording + transcripts on in Setup through the switch;
// an inbound call reaches Maya; she answers; the call bar shows Recording and
// Pause; she pauses and resumes; she hangs up and saves the outcome; a signed
// call.recording.saved webhook stores the file path and a transcript is put in
// the bucket; the supervisor opens History, sees the audio player and the
// transcript; the agent is refused. Screenshots at 1440x900 and 375x812 in
// light and dark go to .build/shots/.
//
// Run: node scripts/recording-in-browser.mjs
import { createRequire } from "node:module";
import { generateKeyPairSync, sign, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { closeSync, openSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { once } from "node:events";
import http from "node:http";
import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createFakeTelnyxServer } from "../tools/fake-telnyx/server.mjs";
import { connectWs, signEd25519 } from "../tools/softphone-proof/lib/ws.mjs";

const require = createRequire(import.meta.url);
const { chromium } = require("/private/var/folders/j9/xfb8qs090v9fpry7hygf3ccr0000gn/T/opencode/ui-refinement/node_modules/playwright-core");

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const BUILD = path.join(ROOT, ".build");
const SHOTS = path.join(BUILD, "shots");
const APP_PORT = 3190;
const FAKE_PORT = 3191;
const RELAY_PORT = 3192;
const S3_PORT = 3193;
const ORIGIN = `http://127.0.0.1:${APP_PORT}`;
const RELAY = `http://127.0.0.1:${RELAY_PORT}`;
const S3_URL = `http://127.0.0.1:${S3_PORT}`;
const SERVICE = "+12028675300";
const CALLER = "+12028675301";
const BUCKET = "care-bucket";
const REGION = "us-central-1";
const CONNECTION = "conn_fake_qa_0001";
const RELAY_SECRET = "rec-secret-" + randomBytes(8).toString("hex");
const SETUP_PASSWORD = "rec-setup-password-" + randomBytes(4).toString("hex");
const DB_PATH = path.join(BUILD, "recording-browser.sqlite");
const NEXT_LOG = path.join(BUILD, "recording-next.log");
const RELAY_LOG = path.join(BUILD, "recording-relay.log");
const PAGE_VERSION = "dev";
const WORK_TITLE = "My work · Contact Center";

const PEOPLE = {
  admin: { username: "dana", display_name: "Dana Reyes", role: "admin", staff_id: "", password: "rec-admin-pass-1" },
  supervisor: { username: "priya", display_name: "Priya Shah", role: "supervisor", staff_id: "agt_priya", password: "rec-supervisor-pass-1" },
  agent1: { username: "maya", display_name: "Maya Chen", role: "agent", staff_id: "agt_maya", password: "rec-agent-pass-1" },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const checks = [];
const results = { startedAt: new Date().toISOString(), checks: [], shots: [], notes: [] };
function check(name, ok, detail = "") {
  const text = typeof detail === "string" ? detail : JSON.stringify(detail);
  checks.push({ name, ok: Boolean(ok), detail: text });
  results.checks.push({ name, ok: Boolean(ok), detail: text });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${text ? " :: " + text.slice(0, 500) : ""}`);
  if (!ok) throw new Error(`check failed: ${name} ${text.slice(0, 1200)}`);
  return true;
}
function note(name, detail) {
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

// ---- Local fake S3 bucket (path-style /care-bucket/<path>) ----
const s3Files = new Map();
const s3Requests = [];
const s3Server = http.createServer(async (req, res) => {
  const url = new URL(req.url, S3_URL);
  s3Requests.push({ method: req.method, path: url.pathname });
  const prefix = `/${BUCKET}/`;
  if (!url.pathname.startsWith(prefix)) {
    res.statusCode = 404;
    res.end("<Error><Code>NoSuchBucket</Code></Error>");
    return;
  }
  const key = decodeURIComponent(url.pathname.slice(prefix.length));
  if (req.method === "PUT") {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = Buffer.concat(chunks);
    s3Files.set(key, body);
    res.statusCode = 200;
    res.end();
    return;
  }
  if (req.method === "HEAD") {
    const body = s3Files.get(key);
    if (!body) { res.statusCode = 404; res.end(); return; }
    res.setHeader("Content-Length", String(body.length));
    res.statusCode = 200;
    res.end();
    return;
  }
  if (req.method === "GET") {
    const body = s3Files.get(key);
    if (!body) { res.statusCode = 404; res.end("<Error><Code>NoSuchKey</Code></Error>"); return; }
    res.setHeader("Content-Type", "application/octet-stream");
    res.setHeader("Content-Length", String(body.length));
    res.statusCode = 200;
    res.end(body);
    return;
  }
  if (req.method === "DELETE") {
    s3Files.delete(key);
    res.statusCode = 204;
    res.end();
    return;
  }
  res.statusCode = 405;
  res.end();
});
await new Promise((resolve) => s3Server.listen(S3_PORT, "127.0.0.1", resolve));

// ---- Fake Telnyx ----
const fake = await createFakeTelnyxServer({
  port: FAKE_PORT,
  webhookTarget: `${ORIGIN}/api/telnyx/voice/webhook`,
  webhookSigner,
  storageCredentials: {
    [CONNECTION]: {
      backend: "s3-generic",
      configuration: { backend: "s3-generic", bucket: BUCKET, region: REGION },
    },
  },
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
        const delivered = await fake.deliverPending({ target: WEBHOOK, signer: webhookSigner });
        for (const result of delivered ?? []) {
          if (!result.ok) {
            deliveryErrors.push({
              status: result.status, eventType: result.eventType, eventId: result.eventId,
              error: result.error ?? null, at: Date.now(),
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
  CC_BUILD_VERSION: "recording-browser",
  CC_PERSON_LOGIN: "1",
  CC_SESSION_SECRET: "rec-session-secret-" + randomBytes(8).toString("hex"),
  CC_OPERATOR_PASSWORD: SETUP_PASSWORD,
  TELNYX_API_KEY: "test-key",
  TELNYX_API_BASE_URL: `http://127.0.0.1:${FAKE_PORT}/v2`,
  TELNYX_PUBLIC_KEY: publicKeyBase64,
  TELNYX_CONNECTION_ID: CONNECTION,
  TELNYX_FROM_NUMBER: SERVICE,
  SOFTPHONE_RELAY_URL: RELAY,
  SOFTPHONE_RELAY_SECRET: RELAY_SECRET,
  APP_PUBLIC_URL: ORIGIN,
  CC_FEATURE_SUPERVISOR_ACTIONS: "1",
  CC_TRANSFERS: "1",
  CC_BUSY_LINES: "1",
  CC_CALLBACKS: "1",
  CC_RECORDING_BUCKET: BUCKET,
  CC_RECORDING_REGION: REGION,
  CC_RECORDING_ENDPOINT: S3_URL,
};
let nextChild = null;
function spawnNext() {
  nextChild = spawn(nextBin, ["dev", "--webpack", "--hostname", "127.0.0.1", "--port", String(APP_PORT)], {
    cwd: ROOT, env: nextEnv, stdio: ["ignore", nextFd, nextFd], detached: true,
  });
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

// ---- Fake Telnyx streamer (one per call leg) ----
const streams = new Map();
const PCMU_FRAME = Buffer.alloc(160, 0x7f);
const nowSec = () => Math.floor(Date.now() / 1000);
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
  const ws = await connectWs(url, headers);
  const rec = { key: streamKey(call), callControlId: call.call_control_id, ws, closed: false, timer: null };
  streams.set(rec.key, rec);
  ws.on("message", (data, isBinary) => {
    if (isBinary) return;
    let m;
    try { m = JSON.parse(String(data)); } catch { return; }
    if (m.event === "mark" && m.mark?.name) {
      try { ws.sendText(JSON.stringify({ event: "mark", mark: { name: m.mark.name } })); } catch {}
    }
  });
  ws.on("close", () => { rec.closed = true; });
  ws.sendText(JSON.stringify({ event: "connected", stream_id: "rec-" + call.call_control_id }));
  ws.sendText(JSON.stringify({
    event: "start", stream_id: "rec-" + call.call_control_id,
    start: { media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 } },
  }));
  rec.timer = setInterval(() => {
    if (rec.closed) return;
    try { ws.sendText(JSON.stringify({ event: "media", media: { payload: PCMU_FRAME.toString("base64") } })); } catch {}
  }, 20);
  rec.timer.unref?.();
  return rec;
}
function stopStream(rec, why) {
  if (!rec || rec.closed) return;
  rec.closed = true;
  if (rec.timer) clearInterval(rec.timer);
  try { rec.ws.close(1000, why || "done"); } catch { try { rec.ws.destroy?.(); } catch {} }
}
async function syncStreams() {
  for (const call of fake.calls.values()) {
    const live = call.stream_url && call.state !== "hangup";
    if (live) {
      const key = streamKey(call);
      if (!streams.has(key)) {
        try { await startStream(call); } catch {}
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
      PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR,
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
      return (await r.json()).ok === true;
    } catch { return false; }
  }, 10000, 100);
}

// ---- Browser ----
let browser = null;
const pages = {};
const allErrors = [];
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
  const page = await context.newPage();
  const errs = [];
  page.on("pageerror", (e) => { const t = `${role} pageerror: ${e.message}`; errs.push(t); allErrors.push(t); });
  page.on("console", (m) => {
    if (m.type() !== "error") return;
    const loc = m.location?.()?.url || "";
    if (m.text().includes("401") && loc.includes("/api/auth/me")) return;
    const t = `${role} console: ${m.text().slice(0, 300)}`; errs.push(t); allErrors.push(t);
  });
  page.on("response", (r) => {
    if (r.status() >= 500) { const t = `${role} http ${r.status()} ${r.url().replace(ORIGIN, "")}`; errs.push(t); allErrors.push(t); }
  });
  pages[role] = { role, context, page, errs };
  return pages[role];
}
async function signInWithUi(role, tempPassword) {
  const { page } = pages[role];
  const p = PEOPLE[role];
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
  await page.fill('input[name="new_password"]', p.password);
  await page.fill('input[name="confirm_password"]', p.password);
  await page.getByRole("button", { name: "Save password" }).click();
  await until(`${role} workspace loaded`, async () => {
    return page.evaluate(() => Boolean(document.querySelector(".cc[data-theme]") && document.querySelector(".sheet") && document.title.includes("Contact Center")));
  }, 30000, 150);
  return pages[role].context;
}
async function apiPost(pathname, body, role = "admin") {
  const res = await pages[role].context.request.post(ORIGIN + pathname, {
    data: body, headers: { "content-type": "application/json" },
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: res.status(), ok: res.ok(), data };
}
async function apiGet(pathname, role = "supervisor") {
  const res = await pages[role].context.request.get(ORIGIN + pathname, {
    headers: { "x-cc-page-version": PAGE_VERSION },
  });
  const text = await res.text();
  if (!res.ok()) throw new Error(`GET ${pathname} ${res.status()} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}
async function apiState() { return apiGet("/api/state", "admin"); }
async function snapshot() { return (await apiState()).snapshot ?? {}; }

// ---- UI helpers ----
async function pageText(role) {
  return pages[role].page.evaluate(() => (document.body?.innerText || "").replace(/\s+/g, " ").slice(0, 6000));
}
async function waitUi(role, label, fn, timeout = 15000, arg = null) {
  return until(`${role} ${label}`, async () => {
    try { return await pages[role].page.evaluate(fn, arg); } catch { return null; }
  }, timeout, 120);
}
async function clickRole(role, locator, opts = {}) {
  await pages[role].page.locator(locator).first().click(opts);
}
async function gotoPage(role, hash, title, timeout = 20000) {
  const { page } = pages[role];
  const base = String(title || "").replace(/ · Contact Center$/, "");
  const broken = await page.evaluate(() =>
    location.href.startsWith("chrome-error://") || !document.querySelector(".cc[data-theme]"),
  ).catch(() => true);
  if (broken) {
    await page.goto(ORIGIN + "/" + hash, { waitUntil: "domcontentloaded" }).catch(() => {});
  } else {
    await page.evaluate((h) => { history.replaceState(null, "", h); location.hash = h; window.dispatchEvent(new HashChangeEvent("hashchange")); }, hash);
  }
  await waitUi(role, `title ${base}`, (t) => document.title === t || document.title === "Incoming call · Contact Center", timeout, `${base} · Contact Center`);
  await sleep(200);
}
async function startPhone(role) {
  const { page } = pages[role];
  const panel = page.locator('section.sp-panel[aria-label="Phone setup"]');
  if (!(await panel.isVisible().catch(() => false))) {
    await page.locator("button.sp-chip").click();
  }
  await panel.waitFor({ state: "visible", timeout: 10000 });
  const start = panel.getByRole("button", { name: "Start phone", exact: true });
  try { await start.click({ timeout: 4000 }); } catch {}
  await until(`${role} phone ready`, async () => {
    return page.evaluate(() => document.querySelector('button.sp-chip[data-status="ready"]') !== null);
  }, 25000, 150);
  const close = page.locator('section.sp-panel[aria-label="Phone setup"] button', { hasText: "Close" });
  if (await close.count()) await close.first().click().catch(() => {});
}
async function setStatus(role, agentId, status) {
  const { page } = pages[role];
  await page.selectOption('select[aria-label="Availability"]', status);
  await until(`${agentId} ${status}`, async () => {
    const snap = await snapshot();
    return snap.agents?.find((a) => a.id === agentId)?.status === status;
  }, 12000, 100);
}
async function setTheme(role, theme) {
  const { page } = pages[role];
  const current = await page.evaluate(() => document.querySelector(".cc")?.getAttribute("data-theme"));
  if (current === theme) return;
  await page.selectOption('select[aria-label="Theme"]', theme);
  await page.waitForFunction((t) => document.querySelector(".cc")?.getAttribute("data-theme") === t, theme, { timeout: 5000 });
  await sleep(100);
}
async function shot(role, name, opts = {}) {
  const { page } = pages[role];
  const themes = opts.themes ?? ["light", "dark"];
  const sizes = opts.sizes ?? [[1440, 900, "1440"], [375, 812, "375"]];
  for (const theme of themes) {
    await setTheme(role, theme);
    for (const [w, h, tag] of sizes) {
      await page.setViewportSize({ width: w, height: h });
      await sleep(160);
      await page.evaluate((sel) => {
        const main = document.querySelector("main");
        if (main) main.scrollTop = 0;
        window.scrollTo(0, 0);
        if (sel) document.querySelector(sel)?.scrollIntoView({ block: "start" });
      }, opts.scrollSelector ?? null);
      await sleep(opts.wait ?? 200);
      const info = await page.evaluate(() => ({
        title: document.title,
        docW: document.documentElement.scrollWidth,
        bodyW: document.body.scrollWidth,
        innerW: window.innerWidth,
      }));
      const file = path.join(SHOTS, `${name}-${theme}-${tag}.png`);
      await page.screenshot({ path: file, fullPage: false });
      const row = { shot: `${name}-${theme}-${tag}`, file, theme, ...info };
      results.shots.push(row);
      check(`no sideways scroll ${name} ${theme} ${tag}`, info.docW <= info.innerW + 1 && info.bodyW <= info.innerW + 1, row);
    }
  }
  await page.setViewportSize({ width: 1440, height: 900 });
  await setTheme(role, "light");
  await sleep(140);
}

// ---- Local DB helpers (harness side only; same SQLite file the app uses) ----
function withDb(fn) {
  const db = new DatabaseSync(DB_PATH);
  try { db.exec("pragma busy_timeout = 5000"); return fn(db); } finally { db.close(); }
}
function recordingRows(callId) {
  return withDb((db) => db.prepare("select * from call_recordings where call_id = ?").all(callId));
}
function markTranscriptReady(id, transcriptPath) {
  withDb((db) => db.prepare("update call_recordings set transcript_status = 'ready', transcript_path = ? where id = ?").run(transcriptPath, id));
}
function readRecordingRow(id) {
  return withDb((db) => db.prepare("select * from call_recordings where id = ?").get(id));
}

// ---- Small made-up audio ----
function makeWav(seconds = 3, rate = 8000) {
  const frames = Math.round(seconds * rate);
  const dataBytes = frames * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVEfmt ", 8, "ascii");
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);
  for (let f = 0; f < frames; f += 1) {
    buf.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * f) / rate) * 5000), 44 + f * 2);
  }
  return buf;
}

async function postSignedWebhook(eventType, payload, id) {
  const rawBody = JSON.stringify({
    data: {
      record_type: "event",
      event_type: eventType,
      id,
      occurred_at: new Date().toISOString(),
      payload,
    },
    meta: { attempt: 1 },
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const signature = webhookSigner({ timestamp, rawBody });
  const res = await fetch(WEBHOOK, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "telnyx-signature-ed25519": signature,
      "telnyx-timestamp": timestamp,
    },
    body: rawBody,
  });
  return { status: res.status, text: await res.text() };
}

// ---- Shutdown ----
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(autoPump);
  clearInterval(streamPoller);
  for (const rec of streams.values()) stopStream(rec, "shutdown");
  streams.clear();
  try { if (browser) await browser.close(); } catch {}
  try { killNextNow(); } catch {}
  try { if (relayProc) relayProc.kill("SIGTERM"); } catch {}
  try { await fake.close(); } catch {}
  try { await new Promise((resolve) => s3Server.close(resolve)); } catch {}
  try { closeSync(nextFd); } catch {}
  try { closeSync(relayFd); } catch {}
}

async function main() {
  await startRelay();
  spawnNext();
  const ready = await waitHealth(300);
  if (!ready) throw new Error("app did not become ready; see " + NEXT_LOG);
  console.log(`READY app=${ORIGIN} next=${nextChild?.pid} relay=${relayProc?.pid} s3=${S3_URL}`);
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
  for (const role of ["admin", "supervisor", "agent1"]) await newRoleContext(role);

  // ---- People setup through the admin's real session ----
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
  const tempPasswords = {};
  for (const role of ["supervisor", "agent1"]) {
    const p = PEOPLE[role];
    const out = await apiPost("/api/people", {
      kind: "create", username: p.username, display_name: p.display_name,
      role: p.role, staff_id: p.staff_id,
    });
    check(`person ${role} added`, out.ok && Boolean(out.data?.temp_password), `${out.status} ${JSON.stringify(out.data).slice(0, 200)}`);
    tempPasswords[role] = out.data.temp_password;
  }
  {
    const { page } = pages.admin;
    await page.goto(ORIGIN + "/", { waitUntil: "domcontentloaded" });
    await until("admin workspace loaded", async () => page.evaluate(() => Boolean(document.querySelector(".cc[data-theme]") && document.querySelector(".sheet"))), 30000, 150);
  }
  for (const role of ["supervisor", "agent1"]) await signInWithUi(role, tempPasswords[role]);
  check("three windows signed in", true, Object.keys(pages).map((r) => `${r}:${pages[r].page.url()}`).join(" "));
  for (const role of Object.keys(PEOPLE)) {
    const res = await pages[role].context.request.get(ORIGIN + "/api/auth/me");
    const me = await res.json().catch(() => null);
    check(`${role} session is ${PEOPLE[role].username}`, me?.person?.username === PEOPLE[role].username, JSON.stringify(me?.person || me).slice(0, 200));
  }

  // ---- Bring the agent's browser phone online; supervisor stays Away ----
  await startPhone("agent1");
  await gotoPage("supervisor", "#work", WORK_TITLE);
  await setStatus("supervisor", "agt_priya", "Away");
  await gotoPage("agent1", "#work", WORK_TITLE);
  await setStatus("agent1", "agt_maya", "Available");

  // ---- Setup: admin sees the Call recording box and turns the switch on ----
  await gotoPage("admin", "#setup", "Setup · Contact Center");
  await until("recording settings visible", async () => {
    const txt = await pageText("admin");
    return /Call recording/.test(txt) && /Record calls/.test(txt) && /Save recording settings/.test(txt);
  }, 15000, 150);
  const setupBefore = await pages.admin.page.evaluate(() => {
    const box = document.querySelector("section.recording-settings");
    if (!box) return null;
    const label = (text) => Array.from(box.querySelectorAll("label.check")).find((el) => (el.textContent || "").includes(text)) || null;
    const input = (text) => label(text)?.querySelector("input") || null;
    return {
      text: (box.textContent || "").replace(/\s+/g, " ").trim().slice(0, 300),
      storageGuard: /Recording cannot be turned on yet/.test(document.body.innerText),
      record: Boolean(input("Record calls")),
      recordDisabled: Boolean(input("Record calls")?.disabled),
      transcriptsDisabled: Boolean(input("Make transcripts")?.disabled),
      recordChecked: Boolean(input("Record calls")?.checked),
    };
  });
  check("Setup shows Call recording with storage ready", setupBefore && setupBefore.record && !setupBefore.recordDisabled, setupBefore);
  check("Setup shows no recording storage warning", setupBefore && !setupBefore.storageGuard, setupBefore);
  check("recording switch starts off", setupBefore && !setupBefore.recordChecked && !setupBefore.transcriptsDisabled, setupBefore);
  const recForm = pages.admin.page.locator("section.recording-settings form.stackform");
  await recForm.locator("label.check", { hasText: "Record calls" }).locator("input").check();
  await recForm.locator("label.check", { hasText: "Make transcripts" }).locator("input").check();
  await recForm.getByRole("button", { name: "Save recording settings" }).click();
  await until("recording settings saved text", async () => {
    const txt = await pages.admin.page.locator("section.recording-settings").innerText();
    return /Recording settings saved\./.test(txt) && !/could not be saved/i.test(txt);
  }, 15000, 120);
  const savedSettings = await apiGet("/api/recordings/settings", "admin");
  check("recording and transcripts are on after Save",
    savedSettings?.settings?.recordCalls === true && savedSettings?.settings?.transcriptsEnabled === true,
    { recordCalls: savedSettings?.settings?.recordCalls, transcriptsEnabled: savedSettings?.settings?.transcriptsEnabled, canRecord: savedSettings?.settings?.canRecord });
  await shot("admin", "setup-recording", { scrollSelector: "section.recording-settings" });
  await gotoPage("admin", "#privacy", "Privacy · Contact Center");
  const privacyCopy = await waitUi("admin", "privacy recording card", () => {
    const txt = (document.body?.innerText || "").replace(/\s+/g, " ");
    return /An admin can turn call recording/.test(txt) && !/Product calls do not use recording/.test(txt) ? txt.slice(0, 400) : null;
  });
  check("Privacy describes recording as an admin setting", Boolean(privacyCopy), privacyCopy || "");
  await shot("admin", "privacy-recording", {});

  // ---- Inbound call reaches Maya; she answers ----
  const fakeCall = fake.simulateInboundCall({ from: CALLER, to: SERVICE, connection_id: CONNECTION });
  const cc = fakeCall.call_control_id;
  await until("gather shown", async () => Boolean(fake.calls.get(cc)?.gather), 15000, 80);
  fake.pressDigits(cc, "1");
  const offered = await until("offered to Maya", async () => {
    const state = await apiState();
    const call = (state.snapshot?.calls ?? []).find(
      (c) => c.caller_number === CALLER && c.queue_id === "q_intake" && c.state === "agent_ringing",
    );
    return call && call.offered_agent_id === "agt_maya" ? call : null;
  }, 15000, 100);
  check("call is ringing for Maya only", offered.offered_agent_id === "agt_maya", { id: offered.id, state: offered.state });
  await waitUi("agent1", "answer button visible", () => Boolean(document.querySelector("section.callbar button.answer")));
  await clickRole("agent1", "section.callbar button.answer");
  const bridged = await until("Maya bridged", async () => {
    const state = await apiState();
    const call = (state.snapshot?.calls ?? []).find((c) => c.caller_number === CALLER);
    return call && call.state === "bridged" && call.agent_id === "agt_maya" && call.connected_at ? call : null;
  }, 20000, 120);
  const callId = bridged.id;
  check("Maya owns the bridged call", bridged.agent_id === "agt_maya" && bridged.queue_id === "q_intake", { id: callId, state: bridged.state });

  // ---- Call bar shows Recording and Pause; pause then resume ----
  await until("recording on in state and call bar", async () => {
    const state = await apiState();
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    const dom = await pages.agent1.page.evaluate(() => {
      const el = document.querySelector("section.callbar .rec-state");
      return el ? { status: el.getAttribute("data-recording"), text: (el.textContent || "").replace(/\s+/g, " ").trim(), buttons: Array.from(el.querySelectorAll("button")).map((b) => b.textContent.trim()) } : null;
    });
    return call?.recording?.status === "on" && dom?.status === "on" && /Recording/.test(dom.text) && dom.buttons.includes("Pause recording")
      ? { recording: call.recording, dom } : null;
  }, 15000, 120);
  const liveRec = await pages.agent1.page.evaluate(() => {
    const el = document.querySelector("section.callbar .rec-state");
    return { status: el?.getAttribute("data-recording"), text: (el?.textContent || "").replace(/\s+/g, " ").trim() };
  });
  check("call bar shows Recording with Pause recording", /Recording/.test(liveRec.text) && /Pause recording/.test(liveRec.text), liveRec);
  await shot("agent1", "call-recording", {});

  await clickRole("agent1", "section.callbar .rec-state button");
  const pausedRec = await until("recording paused in state and call bar", async () => {
    const state = await apiState();
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    const dom = await pages.agent1.page.evaluate(() => {
      const el = document.querySelector("section.callbar .rec-state");
      return el ? { status: el.getAttribute("data-recording"), text: (el.textContent || "").replace(/\s+/g, " ").trim(), buttons: Array.from(el.querySelectorAll("button")).map((b) => b.textContent.trim()) } : null;
    });
    return call?.recording?.status === "paused" && call?.recording?.staff_paused === true &&
      dom?.status === "paused" && /Paused/.test(dom.text) && dom.buttons.includes("Resume recording")
      ? { recording: call.recording, dom } : null;
  }, 15000, 120);
  check("call bar shows Paused with Resume recording", /Paused/.test(pausedRec.dom.text) && /Resume recording/.test(pausedRec.dom.text) && pausedRec.dom.status === "paused", pausedRec.dom);
  await shot("agent1", "call-paused", {});

  await clickRole("agent1", "section.callbar .rec-state button");
  await until("recording resumed", async () => {
    const state = await apiState();
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call?.recording?.status === "on" && call?.recording?.staff_paused === false;
  }, 15000, 120);
  note("record commands", fake.commands.filter((c) => String(c.type).startsWith("record_")).map((c) => c.type));

  // ---- Hang up and finish wrap-up so the call reaches History ----
  await clickRole("agent1", "section.callbar button.hangup");
  await until("call ended", async () => {
    const state = await apiState();
    const call = (state.snapshot?.calls ?? []).find((c) => c.id === callId);
    return call && call.state === "ended" && call.ended_at ? call : null;
  }, 15000, 100);
  await waitUi("agent1", "wrap-up visible", () => Boolean(document.querySelector("form.notes button.primary")));
  await pages.agent1.page.locator("form.notes label.pick", { hasText: "Resolved" }).first().click();
  await clickRole("agent1", "form.notes button.primary");
  await until("call finished and agent free", async () => {
    const state = await apiState();
    const live = (state.snapshot?.calls ?? []).some((c) => c.id === callId);
    const agent = state.snapshot?.agents?.find((a) => a.id === "agt_maya");
    return !live && agent?.status === "Available" ? state : null;
  }, 15000, 120);
  results.callId = callId;

  // ---- Recording row, saved webhook, audio file and transcript ----
  const row = await until("call_recordings row written", async () => {
    return recordingRows(callId)[0] || null;
  }, 15000, 120);
  check("recording row was minted by the answer turn", /^rec_/.test(String(row.id)) && Boolean(row.client_state), { id: row.id, status: row.status, wanted: row.transcript_wanted });
  check("transcript was wanted for this call", Number(row.transcript_wanted) === 1, { wanted: row.transcript_wanted });
  const fakeCallNow = fake.calls.get(cc);
  const fakeRecording = fakeCallNow?.recording;
  check("fake Telnyx has the stopped recording", Boolean(fakeRecording) && fakeRecording.status === "stopped", fakeRecording ? { id: fakeRecording.id, status: fakeRecording.status, leg: fakeRecording.call_leg_id } : null);
  const wavKey = "recordings/browser-way.wav";
  const wav = makeWav(3, 8000);
  const transcriptKey = `transcripts/${row.id}.json`;
  const transcriptDoc = {
    version: 1,
    engine: "deepgram/nova-3-medical",
    seconds: 3,
    turns: [
      { start: 0.2, end: 1.1, speaker: "caller", text: "Hello, I need to book a visit." },
      { start: 1.4, end: 2.6, speaker: "staff", text: "Sure, let me help with that." },
    ],
  };
  s3Files.set(wavKey, wav);
  s3Files.set(transcriptKey, Buffer.from(JSON.stringify(transcriptDoc), "utf8"));
  markTranscriptReady(row.id, transcriptKey);
  const now = Date.now();
  const savedPayload = {
    client_state: row.client_state,
    call_leg_id: fakeRecording.call_leg_id,
    call_session_id: fakeRecording.call_session_id,
    recording_id: fakeRecording.id,
    recording_started_at: new Date(now - 8000).toISOString(),
    recording_ended_at: new Date(now).toISOString(),
    recording_urls: { wav: `s3://${BUCKET}/${wavKey}` },
  };
  const webhook = await postSignedWebhook("call.recording.saved", savedPayload, "evt-browser-saved-1");
  check("signed call.recording.saved accepted", webhook.status === 200, { status: webhook.status, body: webhook.text.slice(0, 200) });
  const completed = await until("recording row completed", async () => {
    const current = readRecordingRow(row.id);
    return current && current.status === "completed" && current.bucket_path ? current : null;
  }, 10000, 120);
  check("saved webhook stored path and kept transcript ready",
    completed.bucket_path === wavKey && completed.transcript_status === "ready" && completed.transcript_path === transcriptKey,
    { status: completed.status, bucket_path: completed.bucket_path, transcript_status: completed.transcript_status });
  const recordCommands = fake.commands.filter((c) => String(c.type).startsWith("record_")).map((c) => c.type);
  check("record commands are start, pause, resume and no stop",
    JSON.stringify(recordCommands) === JSON.stringify(["record_start", "record_pause", "record_resume"]), recordCommands);

  // ---- Supervisor History: player and transcript ----
  await gotoPage("supervisor", "#history", "History · Contact Center");
  const rowIndex = (
    await until("supervisor history has the call row", async () => {
      const index = await pages.supervisor.page.evaluate((id) => {
        const rows = [...document.querySelectorAll("details.record")];
        return rows.findIndex((r) => (r.textContent || "").includes(id));
      }, callId);
      return index >= 0 ? { index } : null;
    }, 15000, 150)
  ).index;
  const rowLoc = pages.supervisor.page.locator("details.record").nth(rowIndex);
  await rowLoc.locator("summary").click();
  await waitUi("supervisor", "recording block with player", () => {
    const open = document.querySelector("details.record[open]");
    if (!open) return false;
    const audio = open.querySelector('audio[aria-label="Call recording"]');
    return Boolean(audio && /\/api\/recordings\/.+\/playback$/.test(audio.getAttribute("src") || "")) &&
      Boolean(Array.from(open.querySelectorAll("button")).find((b) => /Show transcript/.test(b.textContent || "")));
  }, 15000);
  const histInfo = await pages.supervisor.page.evaluate(() => {
    const open = document.querySelector("details.record[open]");
    const audio = open?.querySelector('audio[aria-label="Call recording"]');
    return {
      text: (open?.textContent || "").replace(/\s+/g, " ").trim().slice(0, 360),
      src: audio?.getAttribute("src") || null,
      audioControls: Boolean(audio?.controls),
      deleteButton: Array.from(open?.querySelectorAll("button") || []).some((b) => /Delete recording/.test(b.textContent || "")),
    };
  });
  check("History shows the recording player and no delete button for a supervisor",
    Boolean(histInfo.src) && histInfo.audioControls && /Recording/.test(histInfo.text) && /Recorded/.test(histInfo.text) && !histInfo.deleteButton,
    histInfo);
  const playback = await pages.supervisor.context.request.get(`${ORIGIN}/api/recordings/${encodeURIComponent(row.id)}/playback`, {
    headers: { Range: "bytes=0-255" },
  });
  const playbackBody = await playback.body();
  check("supervisor playback route returns audio bytes",
    (playback.status() === 206 || playback.status() === 200) && playbackBody.length > 0 && playbackBody.subarray(0, 4).toString() === "RIFF",
    { status: playback.status(), bytes: playbackBody.length, type: playback.headers()["content-type"] });
  await rowLoc.getByRole("button", { name: "Show transcript" }).click();
  await waitUi("supervisor", "transcript lines shown", () => {
    const open = document.querySelector("details.record[open]");
    const lines = open ? open.querySelectorAll("ol.transcript li") : [];
    const txt = open ? (open.textContent || "") : "";
    return lines.length >= 2 && /Caller:/.test(txt) && /Staff:/.test(txt) && /Hello, I need to book a visit\./.test(txt) && /Sure, let me help with that\./.test(txt);
  }, 15000);
  const transcriptInfo = await pages.supervisor.page.evaluate(() => {
    const open = document.querySelector("details.record[open]");
    return {
      turns: Array.from(open?.querySelectorAll("ol.transcript li") || []).map((li) => (li.textContent || "").replace(/\s+/g, " ").trim()),
      times: Array.from(open?.querySelectorAll(".transcript-time") || []).map((el) => (el.textContent || "").trim()),
    };
  });
  check("transcript shows caller and staff turns with times",
    transcriptInfo.turns.length === 2 && transcriptInfo.times.join(",") === "0:00,0:01", transcriptInfo);
  await shot("supervisor", "history-recording", { scrollSelector: "details.record[open]" });

  // ---- Agent is refused the recording in History and at the API ----
  await gotoPage("agent1", "#history", "History · Contact Center");
  const agentRow = await until("agent history has the call row", async () => {
    const info = await pages.agent1.page.evaluate((id) => {
      const rowEl = [...document.querySelectorAll("details.record")].find((r) => (r.textContent || "").includes(id));
      if (!rowEl) return null;
      return {
        text: (rowEl.textContent || "").replace(/\s+/g, " ").trim(),
        audio: Boolean(rowEl.querySelector("audio")),
        transcript: Boolean(Array.from(rowEl.querySelectorAll("button")).find((b) => /Show transcript/.test(b.textContent || ""))),
      };
    }, callId);
    return info || null;
  }, 15000, 150);
  check("agent History shows no recording player or transcript",
    !agentRow.audio && !agentRow.transcript && !/\bRecording\b/.test(agentRow.text), { audio: agentRow.audio, transcript: agentRow.transcript, text: agentRow.text.slice(0, 240) });
  const refusedList = await pages.agent1.context.request.get(`${ORIGIN}/api/recordings?callId=${encodeURIComponent(callId)}`);
  check("agent cannot list recordings", refusedList.status() === 403, { status: refusedList.status() });
  const refusedTranscript = await pages.agent1.context.request.get(`${ORIGIN}/api/recordings/${encodeURIComponent(row.id)}/transcript`);
  check("agent cannot read the transcript", refusedTranscript.status() === 403, { status: refusedTranscript.status() });

  // ---- No console errors, no failed webhooks, no extra record commands ----
  check("no console errors or 5xx responses", allErrors.length === 0, allErrors.slice(0, 5));
  check("no failed webhook deliveries", deliveryErrors.length === 0 && !pumpError, { deliveryErrors: deliveryErrors.slice(0, 3), pumpError });
  note("s3 requests", s3Requests.map((r) => `${r.method} ${r.path}`));
  note("final state", await snapshot().then((s) => ({ calls: s.calls?.length ?? 0, agents: (s.agents ?? []).map((a) => `${a.id}:${a.status}`) })));
}

let exitCode = 0;
try {
  await main();
} catch (error) {
  exitCode = 1;
  console.error("RECORDING_BROWSER_FAILED", error?.stack || error);
  results.failure = String(error?.stack || error);
  try {
    const tail = readFileSync(NEXT_LOG, "utf8").slice(-3000);
    console.error("LOG_TAIL", tail);
  } catch {}
  try {
    console.error("ERRORS", JSON.stringify(allErrors.slice(0, 20), null, 2));
  } catch {}
} finally {
  results.finishedAt = new Date().toISOString();
  results.ok = exitCode === 0;
  results.errors = allErrors;
  try { writeFileSync(path.join(BUILD, "recording-browser-results.json"), JSON.stringify(results, null, 2)); } catch {}
  await shutdown();
  await sleep(250);
  process.exit(exitCode);
}
