// Local Node proof host for the cc-audio-relay core (127.0.0.1 only).
// Implements softphone/CONTRACT.md: /v1/telnyx/{room}, /v1/browser/{room},
// POST /v1/rooms/{room}/control, GET /health, plus the proof page under /proof/.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { RelayCore } from "../../relay/src/core.mjs";
import { PROTOCOL_VERSION, verifyTelnyxAddress } from "../../relay/src/contract.mjs";
import { acceptUpgrade, rejectUpgrade, rawPublicKeyToObject } from "./lib/ws.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = process.env.SOFTPHONE_PROOF_STATIC_DIR || path.join(__dirname, "public");
const HOST = "127.0.0.1";
const PORT = Number(process.env.SOFTPHONE_PORT || 8790);
const SECRET = process.env.SOFTPHONE_RELAY_SECRET || "";
const PUBLIC_URL = (process.env.SOFTPHONE_PUBLIC_URL || "").replace(/\/+$/, "");
const APP_URL = process.env.SOFTPHONE_APP_URL || "";
const PUBKEY = process.env.TELNYX_PUBLIC_KEY || process.env.SOFTPHONE_TELNYX_PUBLIC_KEY || "";

if (!SECRET) { console.error("[relay] SOFTPHONE_RELAY_SECRET is required"); process.exit(2); }
let publicKeyObj = null;
if (PUBKEY) {
  try { publicKeyObj = rawPublicKeyToObject(PUBKEY); }
  catch (e) { console.error("[relay] bad TELNYX_PUBLIC_KEY: " + e.message); process.exit(2); }
}

const log = (msg) => console.log(`[relay] ${msg}`);
const core = new RelayCore({ secret: SECRET, publicKeyB64: PUBKEY, publicKeyObj, appUrl: APP_URL, log });
const LOCAL_ADAPTER = process.env.SOFTPHONE_LOCAL_ADAPTER === "1";

// Local rehearsal adapter: same shape as the stand-in relay's /local/stats so
// the existing softphone test scripts can inspect a real relay room.
function localReset() {
  for (const [id, room] of [...core.rooms]) {
    try { core.applyControl(id, { v: (Number(room.v) || 0) + 1, end: true }); } catch { /* ignore */ }
  }
  core.rooms.clear();
}

function localStats() {
  const now = Date.now();
  const rooms = {};
  for (const [id, room] of core.rooms) {
    const s = core.roomStats(room);
    rooms[id] = {
      version: s.version,
      v: s.v,
      ended: s.ended,
      endedAt: room.endedAt ?? null,
      createdAt: room.createdAt,
      control: { talk: s.talk, consult: s.consult, listen: s.listen, hold: s.hold },
      telnyx: s.telnyxConnected
        ? { connected: true, connectedAt: room.telnyx?.connectedAt ?? null }
        : { connected: false },
      telnyxHistory: [],
      browsers: [...room.browsers.values()].map((b) => ({
        user: b.user,
        name: b.name || b.user,
        tab: b.tab || "",
        muted: Boolean(b.muted),
        open: true,
      })),
      appEventsFailed: s.stats.appEventsFailed || 0,
      appEventsRejected: s.stats.appEventsRejected || 0,
      appEvents: (s.stats.appEvents || []).map((e) => ({ ...e })),
      metrics: {
        browserFramesIn: s.stats.rxMediaFrames || 0,
        browserFramesOut: s.stats.txFramesToBrowsers || 0,
        telnyxFramesIn: s.stats.rxMediaFrames || 0,
        telnyxFramesOut: s.stats.txMediaFrames || 0,
        droppedOldest: s.stats.droppedOldest || 0,
        browserToRelayMs: [],
        relayQueueMs: [],
        toTelnyxTotalMs: [],
        relayToBrowserMs: [],
        markRttsMs: s.stats.markRttsMs || [],
        holdToneFrames: s.stats.holdFramesSent || 0,
        holdFramesSent: s.stats.holdFramesSent || 0,
      },
      events: [],
    };
  }
  return { version: PROTOCOL_VERSION, now, rooms, rejects: { ...core.rejects } };
}

function httpJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, {
    "Content-Type": "application/json", "Cache-Control": "no-store", "Content-Length": body.length,
  });
  res.end(body);
}
function readBody(req, limit = 256 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (d) => {
      size += d.length;
      if (size > limit) { reject(new Error("body_too_large")); req.destroy(); return; }
      chunks.push(d);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}
function serveStatic(res, rel, type) {
  const full = path.join(PUBLIC_DIR, rel);
  if (!full.startsWith(PUBLIC_DIR)) { res.writeHead(404); res.end(); return; }
  let data;
  try { data = fs.readFileSync(full); } catch { res.writeHead(404); res.end(); return; }
  res.writeHead(200, { "Content-Type": type, "Cache-Control": "no-store", "Content-Length": data.length });
  res.end(data);
}

const server = http.createServer(async (req, res) => {
  try {
    const u = new URL(req.url, "http://127.0.0.1");
    const p = u.pathname;
    if (req.method === "GET" && p === "/health") {
      return httpJson(res, 200, { ok: true, version: PROTOCOL_VERSION, name: "cc-audio-relay", host: "local" });
    }
    if (LOCAL_ADAPTER && req.method === "POST" && p === "/local/reset") {
      await readBody(req).catch(() => {});
      localReset();
      return httpJson(res, 200, { ok: true });
    }
    if (LOCAL_ADAPTER && req.method === "GET" && p === "/local/stats") {
      return httpJson(res, 200, localStats());
    }
    if (req.method === "GET" && (p === "/proof/page.js" || p === "/page.js")) return serveStatic(res, "page.js", "application/javascript; charset=utf-8");
    if (req.method === "GET" && (p === "/proof/capture-worklet.js" || p === "/capture-worklet.js")) return serveStatic(res, "capture-worklet.js", "application/javascript; charset=utf-8");
    if (req.method === "GET" && (p === "/proof/playback-worklet.js" || p === "/playback-worklet.js")) return serveStatic(res, "playback-worklet.js", "application/javascript; charset=utf-8");
    if (req.method === "GET" && (p === "/proof/room.html" || p === "/proof/" || p === "/proof" || p === "/room.html" || p.startsWith("/room/"))) {
      return serveStatic(res, "room.html", "text/html; charset=utf-8");
    }
    const m = p.match(/^\/v1\/rooms\/([^/]+)\/(control|stats)$/);
    if (m) {
      const roomId = decodeURIComponent(m[1]);
      if (m[2] === "control" && req.method === "POST") {
        const raw = await readBody(req);
        const check = core.checkControl({ rawBody: raw, headers: req.headers });
        if (!check.ok) return httpJson(res, 401, { ok: false, error: check.reason });
        let body;
        try { body = JSON.parse(raw.toString("utf8") || "{}"); } catch { return httpJson(res, 400, { ok: false, error: "bad_json" }); }
        const out = core.applyControl(roomId, body);
        return httpJson(res, out.status, out.body);
      }
      if (m[2] === "stats" && (req.method === "GET" || req.method === "POST")) {
        const raw = req.method === "POST" ? await readBody(req) : Buffer.alloc(0);
        const check = core.checkControl({ rawBody: raw, headers: req.headers });
        if (!check.ok) return httpJson(res, 401, { ok: false, error: check.reason });
        const room = core.getRoom(roomId);
        return httpJson(res, 200, core.roomStats(room));
      }
    }
    httpJson(res, 404, { ok: false, error: "not_found" });
  } catch (err) {
    httpJson(res, 500, { ok: false, error: "server_error" });
  }
});

function candidateUrls(req) {
  const out = [];
  const host = req.headers.host || `127.0.0.1:${PORT}`;
  const xf = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim();
  const schemeFromHeader = xf === "https" ? "wss" : xf === "http" ? "ws" : null;
  if (PUBLIC_URL) out.push(PUBLIC_URL.replace(/^http:/, "ws:").replace(/^https:/, "wss:") + req.url);
  if (schemeFromHeader) out.push(`${schemeFromHeader}://${host}${req.url}`);
  out.push(`ws://${host}${req.url}`);
  return [...new Set(out)];
}

server.on("upgrade", (req, socket, head) => {
  const u = new URL(req.url, "http://127.0.0.1");
  const p = u.pathname;
  const mb = p.match(/^\/v1\/browser\/([^/]+)$/);
  if (mb) {
    const roomId = decodeURIComponent(mb[1]);
    const protos = String(req.headers["sec-websocket-protocol"] || "").split(",").map((s) => s.trim()).filter(Boolean);
    const hasV1 = protos.includes(PROTOCOL_VERSION);
    const token = protos.find((x) => x !== PROTOCOL_VERSION) || "";
    if (!hasV1 || !token) { core.bumpReject("browser_missing_token"); return rejectUpgrade(socket, 401, "missing_token"); }
    const check = core.checkBrowser({ roomId, token });
    if (!check.ok) return rejectUpgrade(socket, 401, check.reason);
    const conn = acceptUpgrade(req, socket, head, PROTOCOL_VERSION);
    if (!conn) return;
    core.attachBrowser(roomId, conn, check.payload);
    return;
  }
  const mt = p.match(/^\/v1\/telnyx\/([^/]+)$/);
  if (mt) {
    const roomId = decodeURIComponent(mt[1]);
    const exp = u.searchParams.get("exp");
    const k = u.searchParams.get("k");
    const addr = verifyTelnyxAddress(SECRET, roomId, exp, k);
    if (!addr.ok) { core.bumpReject("telnyx_" + addr.reason); return rejectUpgrade(socket, 401, addr.reason); }
    let ok = false;
    let lastReason = "bad_sig";
    for (const candidate of candidateUrls(req)) {
      const res = core.checkTelnyx({ roomId, url: candidate, headers: req.headers });
      if (res.ok) { ok = true; break; }
      lastReason = res.reason;
    }
    if (!ok) return rejectUpgrade(socket, 401, lastReason);
    const conn = acceptUpgrade(req, socket, head);
    if (!conn) return;
    const requestUrl = `ws://${req.headers.host || `127.0.0.1:${PORT}`}${req.url}`;
    core.attachTelnyx(roomId, conn, { streamUrl: requestUrl });
    return;
  }
  rejectUpgrade(socket, 404, "not_found");
});

server.listen(PORT, HOST, () => {
  log(`listening host=${HOST} port=${PORT} publicKey=${publicKeyObj ? "set" : "missing"} appUrl=${APP_URL ? "set" : "none"}`);
});

function shutdown() {
  try { server.close(); } catch { /* ignore */ }
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
