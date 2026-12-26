// Real-app headless Chrome check for the background tab ticker.
// Boots the real Next.js app in demo mode (no Telnyx key, no .env), freezes
// the page's own setTimeout/setInterval to once a minute, disables SSE, and
// proves that presence heartbeats, workspace refreshes, and an incoming call
// ring keep working on the shared worker ticker.
//
// Run: node tests/softphone-client/ticker-real.mjs
// Optional: PLAYWRIGHT_CORE_PATH, CHROMIUM_PATH, SOFTPHONE_APP_PORT.

import http from "node:http";
import crypto from "node:crypto";
import net from "node:net";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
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

// Minimal relay: accepts the browser WebSocket for a room and answers pings.
// Media frames are counted but no media is injected for this check.
function startRelay(secret) {
  const connections = [];
  const sockets = new Set();
  const usedJti = new Set();

  function verifyToken(token, room) {
    const dot = String(token || "").indexOf(".");
    if (dot <= 0 || dot !== token.lastIndexOf(".")) return { ok: false };
    const first = token.slice(0, dot);
    const expected = crypto.createHmac("sha256", secret).update("browser|" + first).digest();
    let got;
    try {
      got = Buffer.from(token.slice(dot + 1), "base64url");
    } catch {
      return { ok: false };
    }
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) return { ok: false };
    let payload;
    try {
      payload = JSON.parse(Buffer.from(first, "base64url").toString("utf8"));
    } catch {
      return { ok: false };
    }
    if (!payload || payload.room !== room) return { ok: false };
    if (!(payload.exp > Date.now() / 1000)) return { ok: false };
    if (usedJti.has(payload.jti)) return { ok: false };
    return { ok: true, payload };
  }

  const server = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, version: "ticker-test" }));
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
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    const room = decodeURIComponent(match[1]);
    const verified = verifyToken(protocols[1], room);
    if (!verified.ok) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    usedJti.add(verified.payload.jti);
    sockets.add(socket);
    socket.on("error", () => {});
    socket.on("close", () => sockets.delete(socket));
    const accept = crypto.createHash("sha1").update(key + WS_GUID).digest("base64");
    socket.write(
      "HTTP/1.1 101 Switching Protocols\r\n" +
        "Upgrade: websocket\r\n" +
        "Connection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${accept}\r\n` +
        "Sec-WebSocket-Protocol: ccv1\r\n\r\n",
    );
    const conn = { room, user: verified.payload.user, openedAt: Date.now(), frames: 0, buf: Buffer.alloc(0), socket };
    connections.push(conn);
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
          try {
            socket.end(encodeWsFrame(0x8, Buffer.alloc(0)));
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
          if (msg && msg.t === "ping" && !socket.destroyed) {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({ t: "pong", at: msg.at }), "utf8")));
          }
          continue;
        }
        if (opcode === 0x2) conn.frames += 1;
      }
    });
  });

  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = server.address().port;
      resolve({
        port,
        origin: `http://127.0.0.1:${port}`,
        connections,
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

const TIMER_STUB = `
(() => {
  const realSetTimeout = window.setTimeout.bind(window);
  const realSetInterval = window.setInterval.bind(window);
  window.__timerStubCalls = { setTimeout: 0, setInterval: 0 };
  window.__timerStubActive = true;
  window.setTimeout = function (fn, ms, ...args) {
    window.__timerStubCalls.setTimeout += 1;
    const delay = Math.max(Number(ms) || 0, 60000);
    return realSetTimeout(fn, delay, ...args);
  };
  window.setInterval = function (fn, ms, ...args) {
    window.__timerStubCalls.setInterval += 1;
    const delay = Math.max(Number(ms) || 0, 60000);
    return realSetInterval(fn, delay, ...args);
  };
  class NoEventSource {
    constructor() {
      this.onopen = null;
      this.onmessage = null;
      this.onerror = null;
    }
    close() {}
  }
  window.EventSource = NoEventSource;
})();
`;

async function main() {
  const secret = crypto.randomBytes(24).toString("hex");
  const relay = await startRelay(secret);
  const appPort = process.env.SOFTPHONE_APP_PORT
    ? Number(process.env.SOFTPHONE_APP_PORT)
    : await freePort();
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
  const nextBin = path.join(ROOT, "node_modules/next/dist/bin/next");
  const app = spawn(
    process.execPath,
    [nextBin, "dev", "--hostname", "127.0.0.1", "-p", String(appPort), "--webpack"],
    {
      cwd: ROOT,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    },
  );
  const appLogs = [];
  const collect = (chunk) => {
    appLogs.push(chunk.toString("utf8"));
    if (appLogs.length > 80) appLogs.shift();
  };
  app.stdout.on("data", collect);
  app.stderr.on("data", collect);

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
        "--autoplay-policy=no-user-gesture-required",
      ],
    });
    const context = await browser.newContext({
      viewport: { width: 1280, height: 900 },
      permissions: ["microphone"],
    });
    const page = await context.newPage();
    const pageErrors = [];
    const consoleErrors = [];
    let signedIn = false;
    page.on("pageerror", (e) => pageErrors.push(String(e.message || e)));
    page.on("console", (m) => {
      if (m.type() === "error" && signedIn) consoleErrors.push(m.text());
    });

    const stateRequests = [];
    const presenceRequests = [];
    page.on("request", (req) => {
      const url = req.url();
      if (req.method() === "GET" && url.endsWith("/api/state")) stateRequests.push(Date.now());
      if (req.method() === "POST" && url.endsWith("/api/softphone/presence")) {
        let body = null;
        try {
          body = JSON.parse(req.postData() || "null");
        } catch {}
        presenceRequests.push({ at: Date.now(), body });
      }
    });

    // Freeze page timers and disable SSE before any app script runs.
    await page.addInitScript(TIMER_STUB);
    await page.goto(appUrl, { waitUntil: "domcontentloaded" });
    const pass = page.locator('input[type="password"]').first();
    await pass.waitFor({ state: "visible", timeout: 20000 });
    // Turn the ringer on for Maya so the incoming offer also plays sound.
    await page.evaluate(() => {
      try {
        localStorage.setItem("aie.ringer.enabled.agt_maya", "1");
      } catch {}
    });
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
    signedIn = true;

    // Confirm the page timers really are frozen: a 10 ms page timeout cannot fire.
    const timerStub = await page.evaluate(() => ({
      active: window.__timerStubActive === true,
    }));
    check("page timer stub is installed", timerStub.active);
    await page.evaluate(() => {
      window.__frozenProbe = false;
      setTimeout(() => {
        window.__frozenProbe = true;
      }, 10);
    });
    await sleep(350);
    check(
      "page setTimeout(10) is frozen to once a minute",
      (await page.evaluate(() => window.__frozenProbe === true)) === false,
    );

    // The worker script is served by the app with a JavaScript content type
    // and the app's security headers; the browser actually starts it below.
    const workerInfo = await page.evaluate(async () => {
      const res = await fetch("/softphone/ticker-worker.js", { cache: "no-store" });
      return {
        status: res.status,
        type: res.headers.get("content-type") || "",
        nosniff: res.headers.get("x-content-type-options") || "",
        permissions: res.headers.get("permissions-policy") || "",
        text: await res.text(),
      };
    });
    check(
      "ticker worker file is served as JavaScript with security headers",
      workerInfo.status === 200 &&
        /javascript/i.test(workerInfo.type) &&
        workerInfo.nosniff === "nosniff" &&
        /microphone=\(self\)/.test(workerInfo.permissions) &&
        workerInfo.text.includes("postMessage"),
      `status=${workerInfo.status} type=${workerInfo.type}`,
    );

    // Start the phone (one click on the header chip then the panel action).
    const chip = page.locator(".sp-chip").first();
    await chip.waitFor({ state: "visible", timeout: 8000 });
    await chip.click();
    await page.locator(".sp-panel button.sp-action").first().click();
    await page.locator('.sp-chip[data-status="ready"]').first().waitFor({ timeout: 20000 });
    check("phone ready after Start phone", true);
    const readyAt = Date.now();

    // Presence heartbeat: with page timers frozen, wait for the 20 s heartbeat.
    let seenPresence = presenceRequests.length;
    let lastPresenceAt = presenceRequests[seenPresence - 1]?.at ?? readyAt;
    let heartbeat = null;
    let heartbeatGap = 0;
    const refreshStart = stateRequests.length;
    const heartbeatDeadline = Date.now() + 26000;
    while (Date.now() < heartbeatDeadline) {
      if (presenceRequests.length > seenPresence) {
        const next = presenceRequests[seenPresence];
        seenPresence = presenceRequests.length;
        const gap = next.at - lastPresenceAt;
        lastPresenceAt = next.at;
        if (gap >= 15000) {
          heartbeat = next;
          heartbeatGap = gap;
          break;
        }
      }
      await sleep(200);
    }
    check(
      "presence heartbeat posted while page timers are frozen",
      Boolean(heartbeat),
      heartbeat ? `gap=${heartbeatGap}ms` : "no heartbeat within 26s",
    );
    if (heartbeat) {
      check(
        "presence heartbeat rate is still about 20 s",
        heartbeatGap >= 17000 && heartbeatGap <= 23500,
        `gap=${heartbeatGap}ms`,
      );
      check(
        "presence heartbeat carries the chosen person and ready state",
        heartbeat.body?.agentId === "agt_maya" && heartbeat.body?.ready === true,
        JSON.stringify(heartbeat.body),
      );
    }

    // Workspace refresh: check the /api/state polls kept their 800 ms pace
    // fallback while SSE was off and page timers were frozen.
    const refreshes = stateRequests.slice(refreshStart);
    let maxGap = 0;
    for (let i = 1; i < refreshes.length; i += 1) {
      maxGap = Math.max(maxGap, refreshes[i] - refreshes[i - 1]);
    }
    check(
      "workspace refresh kept polling while page timers are frozen",
      refreshes.length >= 15 && maxGap < 3000,
      `requests=${refreshes.length} maxGap=${maxGap}ms window=${Date.now() - readyAt}ms`,
    );

    // Incoming call: with SSE off the offer is seen only by the ticker refresh.
    const clickAt = Date.now();
    await page.getByRole("button", { name: /^Start practice call$/i }).first().click();
    const answer = page.getByRole("button", { name: /^Answer$/ }).first();
    await answer.waitFor({ state: "visible", timeout: 5000 });
    const ringMs = Date.now() - clickAt;
    check("incoming call rings within 5 s while page timers are frozen", ringMs < 5000, `${ringMs}ms`);
    const ringText = await page.locator("body").innerText();
    check("incoming offer shows on screen", /Incoming call/i.test(ringText));
    await sleep(300);
    const title = await page.title();
    check("title announces incoming call", /Incoming call/i.test(title), title);
    const audioState = await page.evaluate(() => {
      const el = document.querySelector("audio");
      return el
        ? { exists: true, paused: el.paused, loop: el.loop, readyState: el.readyState, src: el.getAttribute("src") || "" }
        : { exists: false };
    });
    check(
      "ring sound is playing for the incoming offer",
      audioState.exists && audioState.paused === false && audioState.loop === true,
      JSON.stringify(audioState),
    );
    const timerEnd = await page.evaluate(() => ({
      active: window.__timerStubActive === true,
      calls: window.__timerStubCalls,
      probe: window.__frozenProbe === true,
    }));
    check(
      "page timers stayed frozen during the whole run",
      timerEnd.active && timerEnd.probe === false,
      JSON.stringify(timerEnd.calls),
    );

    check("no page errors", pageErrors.length === 0, pageErrors.slice(0, 2).join(" | "));
    const unexpectedConsole = consoleErrors.filter(
      (text) => !/favicon|Failed to load resource.*404/i.test(text),
    );
    check("no console errors", unexpectedConsole.length === 0, unexpectedConsole.slice(0, 2).join(" | "));
  } finally {
    if (browser) await browser.close().catch(() => {});
    try {
      process.kill(-app.pid, "SIGTERM");
    } catch {
      try {
        app.kill("SIGTERM");
      } catch {}
    }
    await new Promise((resolve) => {
      const timer = setTimeout(() => {
        try {
          process.kill(-app.pid, "SIGKILL");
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

  console.log(`\nTicker real-app check: ${passes.length} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log("App log tail:\n" + appLogs.join("").split("\n").slice(-14).join("\n"));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
