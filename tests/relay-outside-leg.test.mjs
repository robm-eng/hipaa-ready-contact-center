// Relay proof host: a Telnyx stream address with stream=@outside must attach
// as the outside leg, not replace the caller leg.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import net from "node:net";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { hmacHex, signControlHeaders } from "../relay/src/contract.mjs";
import { connectWs, signEd25519, rawPublicKeyB64 } from "../tools/softphone-proof/lib/ws.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = srv.address().port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}

async function waitHealth(base, timeoutMs = 8000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      const res = await fetch(`${base}/health`);
      if (res.ok) return true;
    } catch { /* retry */ }
    await sleep(50);
  }
  return false;
}

function telnyxUrl(port, secret, room, stream) {
  const exp = Math.floor(Date.now() / 1000) + 120;
  const k = hmacHex(secret, `telnyx|${room}|${exp}`);
  const marker = stream ? `&stream=${encodeURIComponent(stream)}` : "";
  return `ws://127.0.0.1:${port}/v1/telnyx/${encodeURIComponent(room)}?exp=${exp}&k=${k}${marker}`;
}

function telnyxHeaders(privateKey, url) {
  const ts = String(Math.floor(Date.now() / 1000));
  return {
    "telnyx-timestamp": ts,
    "telnyx-signature-ed25519": signEd25519(privateKey, `${ts}|${url}`),
  };
}

async function signedStats(base, secret, room) {
  const headers = signControlHeaders(secret, "");
  const res = await fetch(`${base}/v1/rooms/${encodeURIComponent(room)}/stats`, { headers });
  assert.equal(res.status, 200);
  return res.json();
}

test("relay host attaches stream=@outside as the outside leg", async (t) => {
  const port = await freePort();
  const secret = crypto.randomBytes(24).toString("hex");
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  const pubB64 = rawPublicKeyB64(publicKey);
  const base = `http://127.0.0.1:${port}`;
  const child = spawn(process.execPath, [path.join(root, "tools/softphone-proof/relay.mjs")], {
    cwd: root,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      SOFTPHONE_PORT: String(port),
      SOFTPHONE_RELAY_SECRET: secret,
      TELNYX_PUBLIC_KEY: pubB64,
      SOFTPHONE_LOCAL_ADAPTER: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const sockets = [];
  t.after(() => {
    for (const ws of sockets) { try { ws.destroy(); } catch { /* ignore */ } }
    try { child.kill("SIGKILL"); } catch { /* ignore */ }
  });
  assert.equal(await waitHealth(base), true, "relay health");

  async function attach(room, stream) {
    const url = telnyxUrl(port, secret, room, stream);
    const ws = await connectWs(url, telnyxHeaders(privateKey, url));
    sockets.push(ws);
    ws.sendText(JSON.stringify({ event: "connected", stream_id: room }));
    ws.sendText(JSON.stringify({
      event: "start", stream_id: room,
      start: { media_format: { encoding: "PCMU", sample_rate: 8000, channels: 1 } },
    }));
    await sleep(80);
    return ws;
  }

  await attach("call_outside_leg", "@outside");
  const outsideStats = await signedStats(base, secret, "call_outside_leg");
  assert.equal(outsideStats.outsideConnected, true, "outside leg connected");
  assert.equal(outsideStats.outsideReady, true, "outside leg ready");
  assert.equal(outsideStats.telnyxConnected, false, "outside leg must not take the caller leg");
  assert.equal(outsideStats.telnyxReady, false, "caller leg must stay not ready");

  await attach("call_caller_leg", null);
  const callerStats = await signedStats(base, secret, "call_caller_leg");
  assert.equal(callerStats.telnyxConnected, true, "caller leg connected");
  assert.equal(callerStats.telnyxReady, true, "caller leg ready");
  assert.equal(callerStats.outsideConnected, false, "caller leg is not the outside leg");
});
