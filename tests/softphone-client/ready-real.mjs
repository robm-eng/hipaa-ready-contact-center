// Real-app headless Chrome check for the slow-site "Starting phone" fix.
// Boots the real Next.js app in demo mode (no Telnyx key, no .env) against a
// small local relay, signs in as Maya, and checks:
//   1. A slow presence answer shows "Starting phone"; Call stays disabled and
//      says why; the phone turns Ready only after the site confirms.
//   2. A Call refused once with 409 SOFTPHONE_NOT_READY sends presence again
//      and retries once by itself; the call then dials.
//   3. A Call refused twice shows the site's own message next to the button
//      and does not dial.
//   4. Leaving the page sends a presence release beacon for this person.
//
// Run: node tests/softphone-client/ready-real.mjs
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
const NOT_READY_MESSAGE = "Your phone is not ready. Allow the microphone and try again.";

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

function freePort(min = 3191, max = 3198) {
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
  const sockets = new Set();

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
    if (got.length !== expected.length || !crypto.timingSafeEqual(got, expected)) {
      return { ok: false };
    }
    let payload;
    try {
      payload = JSON.parse(Buffer.from(first, "base64url").toString("utf8"));
    } catch {
      return { ok: false };
    }
    if (!payload || payload.room !== room) return { ok: false };
    if (!(payload.exp > Date.now() / 1000)) return { ok: false };
    return { ok: true, payload };
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, version: "ready-real-test" }));
      return;
    }
    const control = /^\/v1\/rooms\/([^/]+)\/control$/.exec(url.pathname);
    if (req.method === "POST" && control) {
      for await (const _chunk of req);
      controls.push({ room: decodeURIComponent(control[1]), at: Date.now() });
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
    const conn = { room, user: verified.payload.user, frames: 0, buf: Buffer.alloc(0), closed: false };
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
          if (msg && msg.t === "ping" && !socket.destroyed && socket.writable) {
            socket.write(encodeWsFrame(0x1, Buffer.from(JSON.stringify({ t: "pong", at: msg.at }), "utf8")));
          }
          continue;
        }
        if (opcode === 0x2) conn.frames += 1;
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
        controls,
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

async function finishWrapUp(page) {
  await page.locator(".callbar").getByRole("button", { name: /^Hang up$/ }).first().click();
  await page.locator('input[type="radio"][name="outcome"]').first().waitFor({ state: "visible", timeout: 8000 });
  await page.locator('input[type="radio"][name="outcome"]').first().check();
  await page.getByRole("button", { name: /^Finish wrap-up$/ }).first().click();
  await page.waitForFunction(() => !/Finish wrap-up/i.test(document.body.innerText), null, {
    timeout: 10000,
  });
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
    let signedIn = false;
    page.on("pageerror", (e) => pageErrors.push(String(e.message || e)));
    page.on("console", (m) => {
      if (m.type() !== "error") return;
      const text = m.text();
      // Before sign-in the workspace briefly probes /api/state and gets 401.
      if (!signedIn && /401 \(Unauthorized\)/.test(text)) return;
      // The two deliberate 409 refusals log one failed-resource line each.
      if (/409 \(Conflict\)/.test(text)) return;
      consoleErrors.push(text);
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
    signedIn = true;
    check("workspace opened as Maya", /Maya/.test(await page.locator("body").innerText()));

    // ---- 1. Slow site answer: Starting phone, Call blocked with reason ----
    let presenceSlow = true;
    let presenceRequests = 0;
    const presenceBodies = [];
    await page.route("**/api/softphone/presence", async (route) => {
      const req = route.request();
      if (req.method() === "GET") return route.continue();
      presenceRequests += 1;
      let body = null;
      try {
        body = req.postDataJSON();
      } catch {}
      presenceBodies.push(body);
      const response = await route.fetch();
      if (presenceSlow) await sleep(1500);
      await route.fulfill({ response });
    });

    const dial = page.locator('input[aria-label="Phone number or contact"]').first();
    await dial.waitFor({ state: "visible", timeout: 8000 });
    await dial.fill("+14155550199");

    const chip = page.locator(".sp-chip").first();
    await chip.waitFor({ state: "visible", timeout: 8000 });
    await chip.click();
    const startButton = page.locator(".sp-panel button.sp-action").first();
    await startButton.waitFor({ state: "visible", timeout: 5000 });
    await startButton.click();

    await page.waitForFunction(
      () => document.querySelector(".sp-panel")?.getAttribute("data-status") === "starting",
      null,
      { timeout: 5000 },
    );
    const startingText = await page.locator(".sp-panel").innerText();
    check("slow presence answer shows Starting phone", /Starting phone/.test(startingText), startingText.split("\n").slice(0, 4).join(" | "));
    const chipStatusDuring = await chip.getAttribute("data-status");
    check("header chip shows starting, not ready", chipStatusDuring === "starting", String(chipStatusDuring));

    const callButton = page.locator(".dial-line button.primary").first();
    await sleep(500);
    check("still Starting after 500 ms while the site has not answered", (await chip.getAttribute("data-status")) === "starting");
    check("Call is disabled while starting", await callButton.isDisabled());
    const startingReason = await page.locator(".call-error[role='status']").first().innerText();
    check("starting reason is shown next to Call", /The phone is starting/.test(startingReason), startingReason);

    await page.waitForFunction(
      () => document.querySelector(".sp-chip")?.getAttribute("data-status") === "ready",
      null,
      { timeout: 12000 },
    );
    const readyText = await page.locator(".sp-panel").innerText();
    check("phone turns Ready only after the site answers", /Ready for calls/.test(readyText));
    check("Call is enabled after confirmation", !(await callButton.isDisabled()));
    presenceSlow = false;

    // ---- 2. One refusal: presence resend and one automatic retry ----
    let outboundCalls = 0;
    let refuseOutbound = 1;
    let allowOutbound = false;
    await page.route("**/api/calls", async (route) => {
      const req = route.request();
      if (req.method() !== "POST") return route.continue();
      const url = new URL(req.url());
      if (url.pathname !== "/api/calls") return route.continue();
      let body = null;
      try {
        body = req.postDataJSON();
      } catch {}
      if (body?.action !== "outbound") return route.continue();
      outboundCalls += 1;
      if (refuseOutbound > 0) {
        refuseOutbound -= 1;
        await route.fulfill({
          status: 409,
          contentType: "application/json",
          body: JSON.stringify({ error: NOT_READY_MESSAGE, code: "SOFTPHONE_NOT_READY" }),
        });
        return;
      }
      allowOutbound = true;
      return route.continue();
    });
    const presenceBeforeRefusal = presenceRequests;
    await callButton.click();
    await page.waitForFunction(
      () => /Calling|Connected/i.test(document.querySelector(".callbar")?.innerText || ""),
      null,
      { timeout: 10000 },
    );
    check("refused Call retries once by itself and dials", outboundCalls === 2, `outbound posts=${outboundCalls}`);
    check("presence was resent before the retry", presenceRequests > presenceBeforeRefusal, `presence before=${presenceBeforeRefusal} after=${presenceRequests}`);
    check("a resent presence carried ready:true for Maya", presenceBodies.slice(presenceBeforeRefusal).some((b) => b?.ready === true && b?.agentId === "agt_maya"));

    await page.waitForFunction(
      () => /Connected/i.test(document.querySelector(".callbar")?.innerText || ""),
      null,
      { timeout: 12000 },
    );
    check("retried outgoing call connects", /Connected/i.test(await page.locator(".callbar").innerText()));
    check("no error message left after the retry succeeded", (await page.locator(".call-error[role='alert']").count()) === 0);
    check("the retry path used the real dial gate", allowOutbound);
    await finishWrapUp(page);

    // ---- 3. Refused twice: site message shown next to Call, no dial ----
    outboundCalls = 0;
    refuseOutbound = 2;
    allowOutbound = false;
    await dial.fill("+14155550199");
    await callButton.click();
    await page.locator(".call-error[role='alert']").first().waitFor({ state: "visible", timeout: 8000 });
    await sleep(400);
    const refusal = await page.locator(".call-error[role='alert']").first().innerText();
    check("refused twice stops after one retry", outboundCalls === 2, `outbound posts=${outboundCalls}`);
    check("site refusal message shows on screen", refusal.includes(NOT_READY_MESSAGE), refusal);
    check("no call bar appears after a refused Call", (await page.locator(".callbar").count()) === 0 || !/Calling|Connected/i.test(await page.locator(".callbar").innerText()));

    // A later Call works once the site allows it.
    refuseOutbound = 0;
    await callButton.click();
    await page.waitForFunction(
      () => /Connected/i.test(document.querySelector(".callbar")?.innerText || ""),
      null,
      { timeout: 12000 },
    );
    check("Call works again after the refusal clears", outboundCalls === 3, `outbound posts=${outboundCalls}`);
    await finishWrapUp(page);

    // ---- 4. Leaving the page releases presence for this person ----
    await page.route("**/api/softphone/presence", (route) => {
      if (route.request().method() === "GET") return route.continue();
      return route.continue();
    });
    await page.evaluate(() => {
      window.__beacons = [];
      const real = navigator.sendBeacon.bind(navigator);
      navigator.sendBeacon = (url, data) => {
        try {
          window.__beacons.push({ url: String(url), size: data?.size ?? 0, at: Date.now(), kind: data?.type || typeof data });
          if (data instanceof Blob) {
            const entry = window.__beacons[window.__beacons.length - 1];
            const reader = new FileReader();
            reader.onload = () => {
              entry.text = String(reader.result || "");
            };
            reader.readAsText(data);
          }
        } catch {}
        return real(url, data);
      };
    });
    const releaseRequest = page.waitForRequest(
      (req) => req.url().includes("/api/softphone/presence") && req.method() === "POST" && (req.postData() || "").includes('"release":true'),
      { timeout: 5000 },
    ).catch(() => null);
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false })));
    const release = await releaseRequest;
    let releaseBody = null;
    if (release) {
      try {
        releaseBody = release.postDataJSON();
      } catch {}
    }
    check("pagehide sends a presence release beacon", Boolean(release), release ? releaseBody && JSON.stringify(releaseBody) : "no request seen");
    check(
      "release says ready:false for Maya",
      releaseBody?.release === true && releaseBody?.ready === false && releaseBody?.agentId === "agt_maya",
      JSON.stringify(releaseBody),
    );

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

  console.log(`\nReady-app softphone check: ${passes.length} passed, ${failures.length} failed`);
  if (failures.length) {
    console.log("App log tail:\n" + appLogs.join("").split("\n").slice(-12).join("\n"));
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(error.stack || error);
  process.exitCode = 1;
});
