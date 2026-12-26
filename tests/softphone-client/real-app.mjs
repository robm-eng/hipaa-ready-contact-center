// Real-app headless Chrome check for the softphone version 1 ring flow.
// Boots the real Next.js app in demo mode (no Telnyx key, no .env) against a
// small local relay that applies the browser WebSocket contract, opens the
// workspace as Maya, starts the browser phone, simulates an incoming call, and
// checks that the offer rings, Answer is clicked, and the call connects.
//
// Run: node tests/softphone-client/real-app.mjs
// Optional: PLAYWRIGHT_CORE_PATH, CHROMIUM_PATH, SOFTPHONE_APP_PORT.

import http from "node:http";
import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, "../..");
const WS_GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const OPERATOR_PASSWORD = "local-test-password";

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
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/path/to/home/Library/Caches/ms-playwright/chromium-1217/chrome-mac-arm64/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing",
    "/path/to/home/Library/Caches/ms-playwright/chromium_headless_shell-1217/chrome-headless-shell-mac-arm64/chrome-headless-shell",
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  throw new Error("Chromium not found; set CHROMIUM_PATH");
}

function ensureVoiceWav() {
  const dir = process.env.SOFTPHONE_TEST_TMP || path.join(os.tmpdir(), "opencode-softphone-b");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "voice.wav");
  if (fs.existsSync(file)) return file;
  const text = "Hello, this is a test call from the contact center. Testing one, two, three.";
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

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function freePort(min = 3171, max = 3190) {
  return new Promise(async (resolve, reject) => {
    for (let port = min; port <= max; port += 1) {
      const ok = await new Promise((done) => {
        const srv = net.createServer();
        srv.once("error", () => done(false));
        srv.listen(port, "127.0.0.1", () => srv.close(() => done(true)));
      });
      if (ok) return resolve(port);
    }
    reject(new Error("no free port"));
  });
}

// ---- Checks ---------------------------------------------------------------

const passes = [];
const failures = [];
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

// ---- Small relay for the real app (control + browser WebSocket) ------------

function encodeWsFrame(opcode, payload) {
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.alloc(2);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  header[0] = 0x80 | (opcode & 0x0f);
  return Buffer.concat([header, payload]);
}

function startRelay(secret) {
  const controls = [];
  const connections = [];
  const usedJti = new Set();
  const rejected = [];
  const sockets = new Set();

  function verifyToken(token, room) {
    const dot = String(token || "").indexOf(".");
    if (dot <= 0 || dot !== token.lastIndexOf(".")) return { ok: false, reason: "bad_token" };
    const first = token.slice(0, dot);
    const expected = crypto.createHmac("sha256", secret).update("browser|" + first).digest();
    let got;
    try {
      got = Buffer.from(token.slice(dot + 1), "base64url");
    } catch {
      return { ok: false, reason: "bad_signature" };
    }
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) {
      return { ok: false, reason: "bad_signature" };
    }
    let payload;
    try {
      payload = JSON.parse(Buffer.from(first, "base64url").toString("utf8"));
    } catch {
      return { ok: false, reason: "bad_payload" };
    }
    if (!payload || payload.room !== room) return { ok: false, reason: "room_mismatch" };
    if (!(payload.exp > Date.now() / 1000)) return { ok: false, reason: "expired" };
    if (usedJti.has(payload.jti)) return { ok: false, reason: "jti_reused" };
    return { ok: true, payload };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: "real-app-test" }));
      return;
    }
    const control = /^\/v1\/rooms\/([^/]+)\/control$/.exec(url.pathname);
    if (req.method === "POST" && control) {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = null;
      try {
        body = JSON.parse(raw);
      } catch {}
      const ts = req.headers["x-cc-ts"];
      const sig = req.headers["x-cc-sig"];
      const expected = crypto
        .createHmac("sha256", secret)
        .update(`${ts}.${raw}`)
        .digest("hex");
      const sigOk = typeof sig === "string" && sig.length === expected.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected));
      controls.push({ room: decodeURIComponent(control[1]), at: Date.now(), body, sigOk });
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "not_found" }));
  });

  server.on("upgrade", (req, socket) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const match = /^\/v1\/browser\/([^/]+)$/.exec(url.pathname);
    const protocols = String(req.headers["sec-websocket-protocol"] || "")
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const key = req.headers["sec-websocket-key"];
    if (!match || !key || protocols[0] !== "ccv1" || protocols.length < 2) {
      rejected.push("protocol");
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const room = decodeURIComponent(match[1]);
    const verified = verifyToken(protocols[1], room);
    if (!verified.ok) {
      rejected.push(verified.reason);
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    usedJti.add(verified.payload.jti);
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        "Sec-WebSocket-Protocol: ccv1\r\n\r\n",
    );
    const conn = {
      room,
      user: verified.payload.user,
      name: verified.payload.name,
      tab: verified.payload.tab,
      openedAt: Date.now(),
      frames: 0,
      badFrames: 0,
      texts: [],
      buf: Buffer.alloc(0),
      socket,
      closed: false,
    };
    connections.push(conn);
    const sendJson = (value) => {
      if (!socket.destroyed && socket.writable) {
        socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify(value), "utf8")));
      }
    };
    socket.on("data", (chunk) => {
      conn.buf = conn.buf.length ? Buffer.concat([conn.buf, chunk]) : chunk;
      for (;;) {
        if (conn.buf.length < 2) return;
        const b0 = conn.buf[0];
        const b1 = conn.buf[1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (conn.buf.length < 4) return;
          len = conn.buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (conn.buf.length < 10) return;
          len = Number(conn.buf.readBigUInt64BE(2));
          offset = 10;
        }
        let mask = null;
        if (masked) {
          if (conn.buf.length < offset + 4) return;
          mask = conn.buf.subarray(offset, offset + 4);
          offset += 4;
        }
        if (conn.buf.length < offset + len) return;
        const payload = Buffer.from(conn.buf.subarray(offset, offset + len));
        conn.buf = conn.buf.subarray(offset + len);
        if (masked) for (let i = 0; i < payload.length; i += 1) payload[i] ^= mask[i & 3];
        if (opcode === 0x8) {
          conn.closed = true;
          try {
            socket.end();
          } catch {}
          return;
        }
        if (opcode === 0x9) {
          if (!socket.destroyed) socket.write(encodeWsFrame(0xa, payload));
          continue;
        }
        if (opcode === 0x1) {
          let msg = null;
          try {
            msg = JSON.parse(payload.toString("utf8"));
          } catch {}
          conn.texts.push(msg);
          if (msg && msg.t === "ping") sendJson({ t: "pong", at: msg.at });
          continue;
        }
        if (opcode === 0x2) {
          if (payload.length !== 168 || payload[0] !== 1 || payload[1] !== 0) conn.badFrames += 1;
          else conn.frames += 1;
        }
      }
    });
    socket.on("close", () => {
      conn.closed = true;
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        origin: `http://127.0.0.1:${port}`,
        wsOrigin: `ws://127.0.0.1:${port}`,
        controls,
        connections,
        rejected,
        close: async () => {
          for (const socket of sockets) {
            try {
              socket.destroy();
            } catch {}
          }
          await new Promise((done) => server.close(done));
        },
      });
    });
  });
}

async function waitHttp(url, timeoutMs = 45000) {
  const start = Date.now();
  let last = "";
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(1500) });
      if (res.ok) return true;
      last = "status " + res.status;
    } catch (error) {
      last = String(error?.message || error);
    }
    await sleep(200);
  }
  throw new Error(`not healthy: ${url} (${last})`);
}

async function main() {
  const voice = ensureVoiceWav();
  const secret = crypto.randomBytes(24).toString("hex");
  const relay = await startRelay(secret);
  const appPort = process.env.SOFTPHONE_APP_PORT ? Number(process.env.SOFTPHONE_APP_PORT) : await freePort();
  const appUrl = `http://127.0.0.1:${appPort}`;
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("TELNYX_")) delete env[key];
  }
  Object.assign(env, {
    SOFTPHONE_RELAY_URL: relay.origin,
    SOFTPHONE_RELAY_SECRET: secret,
    CC_LOCAL_DB_PATH: ":memory:",
    CC_OPERATOR_PASSWORD: OPERATOR_PASSWORD,
    NEXT_TELEMETRY_DISABLED: "1",
  });
  const app = spawn("npm", ["run", "dev", "--", "--webpack", "-p", String(appPort)], {
    cwd: ROOT,
    env,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const appLogs = [];
  app.stdout.on("data", (c) => {
    appLogs.push(c.toString("utf8"));
    if (appLogs.length > 80) appLogs.shift();
  });
  app.stderr.on("data", (c) => {
    appLogs.push(c.toString("utf8"));
    if (appLogs.length > 80) appLogs.shift();
  });

  let browser = null;
  try {
    await waitHttp(appUrl + "/health", 60000);
    check("real app is healthy in demo mode", true, appUrl);

    const { chromium } = loadPlaywright();
    browser = await chromium.launch({
      headless: true,
      executablePath: findChromium(),
      args: [
        "--use-fake-ui-for-media-stream",
        "--use-fake-device-for-media-stream",
        "--use-file-for-fake-audio-capture=" + voice,
        "--autoplay-policy=no-user-gesture-required",
        "--disable-background-timer-throttling",
        "--disable-renderer-backgrounding",
        "--disable-backgrounding-occluded-windows",
      ],
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      permissions: ["microphone"],
    });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    page.on("pageerror", (e) => pageErrors.push(String(e.message || e)));
    page.on("console", (m) => {
      if (m.type() === "error") consoleErrors.push(m.text());
    });

    // Sign in through the operator gate.
    await page.goto(appUrl, { waitUntil: "domcontentloaded" });
    const pass = page.locator('input[type="password"]').first();
    await pass.waitFor({ state: "visible", timeout: 20000 });
    await pass.fill(OPERATOR_PASSWORD);
    await page.getByRole("button", { name: /^Sign in$/i }).first().click();
    const availability = page.locator('select[aria-label="Availability" i]').first();
    await availability.waitFor({ state: "visible", timeout: 30000 });
    const agentSelect = page.locator('select[aria-label="Agent" i]').first();
    if ((await agentSelect.count()) > 0 && (await agentSelect.isVisible().catch(() => false))) {
      await agentSelect.selectOption("agt_maya").catch(() => {});
      await sleep(400);
    }
    check("workspace opened as Maya", /Maya/.test(await page.locator("body").innerText()));

    // Start the phone (one click on the header chip then the panel action).
    const chip = page.locator(".sp-chip").first();
    await chip.waitFor({ state: "visible", timeout: 8000 });
    check("phone chip starts not asked yet", (await chip.getAttribute("data-status")) === "idle");
    await chip.click();
    await page.locator(".sp-panel button.sp-action").first().click();
    await page.waitForFunction(
      () => document.querySelector(".sp-chip")?.getAttribute("data-status") === "ready",
      null,
      { timeout: 20000 },
    );
    check("phone ready after Start phone", true);

    // Simulate an incoming demo call; the offer must ring with Answer.
    await page.getByRole("button", { name: /^Start practice call$/i }).first().click();
    const answer = page.getByRole("button", { name: /^Answer$/ }).first();
    await answer.waitFor({ state: "visible", timeout: 12000 });
    const ringText = await page.locator("body").innerText();
    check("incoming offer shows on screen", /Incoming call/i.test(ringText));
    check("caller name and line show while ringing", /Jordan Alvarez/.test(ringText) && /General Support|Intake/i.test(ringText));
    check("no Hang up while the call only rings", (await page.getByRole("button", { name: /^Hang up$/ }).count()) === 0);
    await sleep(250);
    const title = await page.title();
    check("title announces incoming call", /Incoming call/i.test(title), title);

    // The tab connects to the room early so sound starts fast.
    let early = false;
    for (let i = 0; i < 40 && !early; i += 1) {
      early = relay.connections.some((c) => c.user === "agt_maya");
      if (!early) await sleep(100);
    }
    check("browser connects to the room on ring", early, `connections=${relay.connections.length}`);

    // Click Answer; the call bar shows Connecting then Connected once bridged.
    const callId = relay.connections.find((c) => c.user === "agt_maya")?.room || "";
    await page.evaluate(() => {
      window.__spSeenConnecting = false;
      const start = Date.now();
      const timer = setInterval(() => {
        const bar = document.querySelector(".callbar");
        if (bar && /Connecting/i.test(bar.innerText)) window.__spSeenConnecting = true;
        if (Date.now() - start > 8000) clearInterval(timer);
      }, 10);
    });
    await answer.click();
    await page.waitForFunction(
      () => /Connected/i.test(document.querySelector(".callbar")?.innerText || ""),
      null,
      { timeout: 12000 },
    );
    const connectedText = await page.locator(".callbar").innerText();
    check("call connects after Answer", /Connected/i.test(connectedText));
    check("no Answer button after Answer", (await page.getByRole("button", { name: /^Answer$/ }).count()) === 0);
    check("Hang up is available on the connected call", (await page.locator(".callbar").getByRole("button", { name: /^Hang up$/ }).count()) > 0);
    const sawConnecting = await page.evaluate(() => window.__spSeenConnecting);
    check("Connecting shown after Answer before connected", Boolean(sawConnecting));
    await sleep(300);
    const st = await page.evaluate(async () => {
      const res = await fetch("/api/state", { cache: "no-store" });
      return res.ok ? res.json() : null;
    });
    const call = st?.snapshot?.calls?.find((c) => c.id === callId);
    check("engine says the call is bridged to Maya", call?.state === "bridged" && call?.agent_id === "agt_maya", `state=${call?.state} agent=${call?.agent_id}`);
    const talk = relay.controls.filter((c) => c.room === callId && Array.isArray(c.body?.talk) && c.body.talk.includes("agt_maya"));
    check("relay received signed talk control for Maya", talk.length > 0 && relay.controls.every((c) => c.sigOk), `controls=${relay.controls.length}`);
    let frames = relay.connections.reduce((n, c) => n + c.frames, 0);
    for (let i = 0; i < 30 && frames === 0; i += 1) {
      await sleep(100);
      frames = relay.connections.reduce((n, c) => n + c.frames, 0);
    }
    check("browser sound frames reach the relay after Answer", frames > 0, `frames=${frames}`);
    check("no malformed sound frames", relay.connections.every((c) => c.badFrames === 0));

    // An outgoing demo call shows Calling with Hang up, then connects.
    await page.locator(".callbar").getByRole("button", { name: /^Hang up$/ }).first().click();
    await page.locator('input[type="radio"][name="outcome"]').first().waitFor({ state: "visible", timeout: 8000 });
    await page.locator('input[type="radio"][name="outcome"]').first().check();
    await page.getByRole("button", { name: /^Finish wrap-up$/ }).first().click();
    await page.waitForFunction(
      () => !/Finish wrap-up/i.test(document.body.innerText),
      null,
      { timeout: 10000 },
    );
    const dial = page.locator('input[aria-label="Phone number or contact"]').first();
    await dial.waitFor({ state: "visible", timeout: 8000 });
    await dial.fill("+14155550199");
    await page.getByRole("button", { name: /^Call\b/i }).first().click();
    await page.waitForFunction(
      () => /Calling/i.test(document.querySelector(".callbar")?.innerText || ""),
      null,
      { timeout: 6000 },
    );
    const callingText = await page.locator(".callbar").innerText();
    const hangupWhileCalling = await page.locator(".callbar").getByRole("button", { name: /^Hang up$/ }).count();
    check("outgoing call shows Calling with Hang up", /Calling/i.test(callingText) && hangupWhileCalling > 0, callingText.replace(/\s+/g, " ").slice(0, 80));
    await page.waitForFunction(
      () => /Connected/i.test(document.querySelector(".callbar")?.innerText || ""),
      null,
      { timeout: 12000 },
    );
    check("outgoing call connects", /Connected/i.test(await page.locator(".callbar").innerText()));
    await page.locator(".callbar").getByRole("button", { name: /^Hang up$/ }).first().click();
    await page.locator('input[type="radio"][name="outcome"]').first().waitFor({ state: "visible", timeout: 8000 });
    await page.locator('input[type="radio"][name="outcome"]').first().check();
    await page.getByRole("button", { name: /^Finish wrap-up$/ }).first().click();
    await page.waitForFunction(
      () => !/Finish wrap-up/i.test(document.body.innerText),
      null,
      { timeout: 10000 },
    );
    await sleep(300);
    const finalState = await page.evaluate(async () => {
      const res = await fetch("/api/state", { cache: "no-store" });
      return res.ok ? res.json() : null;
    });
    const open = (finalState?.snapshot?.calls || []).filter((c) => !["ended", "transferred"].includes(c.state));
    check("no lines left open after wrap-up", open.length === 0, `open=${open.length}`);
    check("no page errors", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));
    check("no console errors", consoleErrors.length === 0, consoleErrors.slice(0, 2).join(" | "));
  } finally {
    if (browser) await browser.close().catch(() => {});
    try {
      app.kill("SIGTERM");
    } catch {}
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          app.kill("SIGKILL");
        } catch {}
        resolve();
      }, 2500);
      app.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
    await relay.close();
  }

  console.log(`\nReal-app softphone check: ${passes.length} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log("App log tail:\n" + appLogs.join("").split("\n").slice(-12).join("\n"));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
