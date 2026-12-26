// Rooms must start without reading any secret; auth happens at fetch().
// Plain RelayCore, relay room and fetch handler tests. No network, no calls.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { RelayCore } from "../src/core.mjs";
import { RelayRoom, createEdgeHandler } from "../src/relay.mjs";
import { createConfigCache, readRelayConfig } from "../src/config-cache.mjs";
import { boostStaffFrame } from "../src/staff-gain.mjs";
import {
  makeBrowserToken, makeBrowserFrame, makeTelnyxAddress,
  signControlHeaders, verifyControlHeaders,
} from "../src/contract.mjs";

class FakeWs {
  constructor() {
    this.readyState = 1;
    this.sent = [];
    this.handlers = {};
  }
  on(event, fn) { (this.handlers[event] ||= []).push(fn); }
  emit(event, ...args) { for (const fn of this.handlers[event] || []) fn(...args); }
  send(data, opts) {
    if (this.readyState !== 1) throw new Error("send on closed socket");
    this.sent.push({ data: Buffer.isBuffer(data) ? Buffer.from(data) : data, binary: Boolean(opts && opts.binary) });
  }
  close(code, reason) { this.readyState = 3; this.closed = { code, reason }; this.emit("close", code); }
  recvJson(obj) { this.emit("message", JSON.stringify(obj), false); }
  recv(data, isBinary) { this.emit("message", data, isBinary); }
  textSent() {
    return this.sent.filter((s) => !s.binary).map((s) => {
      try { return JSON.parse(String(s.data)); } catch { return String(s.data); }
    });
  }
  binarySent() { return this.sent.filter((s) => s.binary).map((s) => s.data); }
}

function payloadFor(n) {
  const b = Buffer.alloc(160);
  for (let i = 0; i < 160; i++) b[i] = (n * 31 + i * 7) & 0xff;
  return b;
}

async function runRoomFlow(options, roomName) {
  const started = Date.now();
  const room = new RelayRoom({ id: roomName }, { log: () => {}, ...options });
  const browser = new FakeWs();
  const payload = Buffer.from(JSON.stringify({ room: roomName, user: "maya", name: "Maya", tab: "t", jti: "j1" }), "utf8").toString("base64url");
  await room.webSocket(browser, new Request(`https://relay.test/v1/browser/${roomName}`, {
    headers: { "x-cc-role": "browser", "x-cc-payload": payload },
  }));
  const telnyx = new FakeWs();
  await room.webSocket(telnyx, new Request(`https://relay.test/v1/telnyx/${roomName}`, {
    headers: { "x-cc-role": "telnyx" },
  }));
  telnyx.recvJson({ event: "start", start: { media_format: { encoding: "PCMU", sample_rate: 8000 } } });
  const out = await room.applyControl({ v: 1, talk: ["maya"], consult: [], listen: [], hold: false, end: false });
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);
  // Telnyx -> browser sound.
  const inPayload = payloadFor(1);
  telnyx.recvJson({ event: "media", media: { payload: inPayload.toString("base64") } });
  const bins = browser.binarySent();
  assert.equal(bins.length, 1, "browser received the Telnyx frame");
  assert.ok(bins[0].subarray(8).equals(inPayload));
  // Browser -> Telnyx sound. Clear the one initial hold frame sent before
  // control arrived so the count is only the browser frame just sent.
  const outPayload = payloadFor(2);
  telnyx.sent.length = 0;
  browser.recv(makeBrowserFrame({ seq: 3, clockMs: 10, payload: outPayload }), true);
  const media = telnyx.textSent().filter((m) => m && m.event === "media");
  assert.equal(media.length, 1, "Telnyx received the browser frame");
  // This relay boosts staff voice frames before sending them to the caller.
  assert.equal(media[0].media.payload, boostStaffFrame(outPayload).toString("base64"));
  const stats = await room.stats();
  assert.equal(stats.stats.rxMediaFrames, 1);
  assert.equal(stats.stats.txMediaFrames, 1);
  assert.ok(Date.now() - started < 500, "room answered without waiting on env secrets");
  return { room, browser, telnyx };
}

test("a room with no config getter still handles control, browser and Telnyx sound", async () => {
  await runRoomFlow({}, "call-no-config");
});

test("a room whose getConfig never resolves still handles control, browser and Telnyx sound", async () => {
  await runRoomFlow({
    getConfig: () => new Promise(() => {}),
    eventConfig: { maxTries: 1, attemptTimeoutMs: 5, totalMs: 20 },
    fetchImpl: async () => ({ ok: true, status: 200 }),
  }, "call-hanging-config");
});

test("RelayCore starts without a secret and refuses all auth checks closed", () => {
  const core = new RelayCore({ log: () => {} });
  const signed = signControlHeaders("", "{}");
  assert.equal(core.checkControl({ rawBody: "{}", headers: signed }).ok, false);
  assert.equal(core.checkBrowser({ roomId: "r", token: makeBrowserToken("", { room: "r", user: "u", exp: Math.floor(Date.now() / 1000) + 60, jti: "j" }) }).ok, false);
  const addr = makeTelnyxAddress("", "wss://relay.test", "r");
  assert.equal(core.checkTelnyx({ roomId: "r", url: addr, headers: { "telnyx-timestamp": String(Math.floor(Date.now() / 1000)), "telnyx-signature-ed25519": Buffer.alloc(64).toString("base64") } }).ok, false);
  assert.equal(verifyControlHeaders("", "1", "x", "{}").ok, false);
});

const SECRET = "relay-secret-test-1";
const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
const PUB_RAW = publicKey.export({ format: "der", type: "spki" }).subarray(-32).toString("base64");
const FULL = { secret: SECRET, pub: PUB_RAW, appUrl: "https://app.test" };

function fakeEnv() {
  const calls = [];
  const env = {
    SECRETS: {
      get(name) {
        if (name === "SOFTPHONE_RELAY_SECRET") return Promise.resolve(FULL.secret);
        if (name === "TELNYX_PUBLIC_KEY") return Promise.resolve(FULL.pub);
        if (name === "SOFTPHONE_APP_URL") return Promise.resolve(FULL.appUrl);
        return Promise.resolve("");
      },
    },
    ROOMS: {
      idFromName(name) {
        return {
          async reserveJti(jti) { calls.push({ room: name, method: "reserveJti", jti }); return { ok: true }; },
          async applyControl(body) { calls.push({ room: name, method: "applyControl", body }); return { status: 200, body: { ok: true, v: body.v } }; },
          async stats() { calls.push({ room: name, method: "stats" }); return { ok: true, room: name }; },
          async fetch(req) { calls.push({ room: name, method: "fetch", url: req.url }); return new Response("room", { status: 200 }); },
        };
      },
    },
    calls,
  };
  return env;
}

function makeHandler() {
  const cache = createConfigCache({ read: (env) => readRelayConfig(env) });
  return createEdgeHandler({ getConfig: (env) => cache.get(env), log: () => {} });
}

test("fetch refuses unsigned control, bad browser token and bad Telnyx signature", async () => {
  const handler = makeHandler();
  const env = fakeEnv();

  // Unsigned control.
  let res = await handler(new Request("https://relay.test/v1/rooms/room-a/control", {
    method: "POST", body: JSON.stringify({ v: 1 }),
  }), env);
  assert.equal(res.status, 401);
  assert.equal(env.calls.length, 0, "unsigned control never reaches the room");

  // Validly signed with the wrong secret.
  const wrong = signControlHeaders("wrong-secret", "{}");
  res = await handler(new Request("https://relay.test/v1/rooms/room-a/control", {
    method: "POST", body: "{}", headers: wrong,
  }), env);
  assert.equal(res.status, 401);
  assert.equal(env.calls.length, 0, "bad control signature never reaches the room");

  // Bad browser token.
  res = await handler(new Request("https://relay.test/v1/browser/room-a", {
    headers: { Upgrade: "websocket", "sec-websocket-protocol": "ccv1, bad.token" },
  }), env);
  assert.equal(res.status, 401);
  assert.equal(env.calls.length, 0, "bad browser token never reaches the room");

  // Bad Telnyx signature (valid address, fresh timestamp, wrong signature).
  const now = Math.floor(Date.now() / 1000);
  const addr = makeTelnyxAddress(SECRET, "wss://relay.test", "room-a", now + 300);
  const sigBad = crypto.sign(null, Buffer.from("wrong-message"), privateKey).toString("base64");
  res = await handler(new Request(addr.replace(/^wss:/, "https:"), {
    headers: {
      Upgrade: "websocket",
      "telnyx-timestamp": String(now),
      "telnyx-signature-ed25519": sigBad,
    },
  }), env);
  assert.equal(res.status, 401);
  assert.equal(await res.json().then((b) => b.error), "bad_sig");
  assert.equal(env.calls.length, 0, "bad Telnyx signature never reaches the room");

  // A properly signed control still reaches the room.
  const body = JSON.stringify({ v: 2 });
  res = await handler(new Request("https://relay.test/v1/rooms/room-a/control", {
    method: "POST", body, headers: signControlHeaders(SECRET, body),
  }), env);
  assert.equal(res.status, 200);
  assert.equal(env.calls.length, 1);
  assert.equal(env.calls[0].method, "applyControl");
});
