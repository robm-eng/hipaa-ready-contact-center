// Proof-only local HTTP host: serves the proof page, receives Telnyx webhooks
// (webhook_url on the proof dial) and signed relay->app events.
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { verifyControlHeaders } from "../../relay/src/contract.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, "public");

const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
};

export function startLiveHost({ secret, host = "127.0.0.1", port = 0 } = {}) {
  const webhooks = [];
  const appEvents = [];
  const appEventRejects = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const p = u.pathname;
    const chunks = [];
    req.on("data", (d) => chunks.push(d));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      if (req.method === "POST" && (p === "/webhooks/telnyx" || p === "/api/proof/webhook")) {
        let body = null;
        try { body = JSON.parse(raw || "{}"); } catch { body = null; }
        const data = body && body.data ? body.data : body || {};
        const row = {
          receivedAt: Date.now(),
          event_type: data.event_type || body?.event_type || null,
          call_control_id: data.payload?.call_control_id || null,
          call_leg_id: data.payload?.call_leg_id || null,
          stream_id: data.payload?.stream_id || null,
          reason: data.payload?.hangup_cause || data.payload?.reason || null,
        };
        webhooks.push(row);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "POST" && p === "/api/softphone/relay-events") {
        const v = verifyControlHeaders(secret, req.headers["x-cc-ts"], req.headers["x-cc-sig"], raw);
        if (!v.ok) {
          appEventRejects.push({ at: Date.now(), reason: v.reason });
          res.writeHead(401, { "content-type": "application/json" });
          res.end(JSON.stringify({ ok: false, error: v.reason }));
          return;
        }
        let body = null;
        try { body = JSON.parse(raw || "{}"); } catch { body = null; }
        appEvents.push({ ...(body || {}), receivedAt: Date.now() });
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ ok: true }));
        return;
      }
      if (req.method === "GET") {
        const map = {
          "/proof/room.html": "room.html",
          "/room.html": "room.html",
          "/proof/": "room.html",
          "/proof": "room.html",
          "/room": "room.html",
          "/page.js": "page.js",
          "/proof/page.js": "page.js",
          "/capture-worklet.js": "capture-worklet.js",
          "/proof/capture-worklet.js": "capture-worklet.js",
          "/playback-worklet.js": "playback-worklet.js",
          "/proof/playback-worklet.js": "playback-worklet.js",
        };
        const rel = map[p];
        if (rel) {
          try {
            const data = fs.readFileSync(path.join(PUBLIC_DIR, rel));
            res.writeHead(200, {
              "content-type": TYPES[path.extname(rel)] || "application/octet-stream",
              "cache-control": "no-store",
              "content-length": data.length,
            });
            res.end(data);
            return;
          } catch { /* fallthrough 404 */ }
        }
      }
      res.writeHead(404, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false, error: "not_found" }));
    });
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      const addr = server.address();
      resolve({
        port: addr.port,
        base: `http://${host}:${addr.port}`,
        webhooks,
        appEvents,
        appEventRejects,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const secret = process.env.SOFTPHONE_RELAY_SECRET || "";
  const h = await startLiveHost({ secret, port: Number(process.env.SOFTPHONE_HOST_PORT || 8791) });
  console.log("live_host_listening " + h.base);
}
