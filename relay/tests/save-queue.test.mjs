// Room-state saves never block control presses, stats, attaches or sound
// frames. One normal call produces a small fixed number of saves.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { AudioRelay } from "../src/index.ts";
import { makeBrowserFrame } from "../src/contract.mjs";
import { boostStaffFrame } from "../src/staff-gain.mjs";

const elapsed = (start) => Number(process.hrtime.bigint() - start) / 1e6;
const startClock = () => process.hrtime.bigint();

// App events are fire-and-forget; keep them local so timing is only our code.
globalThis.fetch = async () => ({ ok: true, status: 200 });

class FakeWs {
  constructor() {
    this.readyState = 1;
    this.bufferedAmount = 0;
    this.sent = [];
    this.handlers = {};
  }
  on(event, fn) {
    (this.handlers[event] ||= []).push(fn);
    return this;
  }
  emit(event, ...args) {
    for (const fn of this.handlers[event] || []) fn(...args);
  }
  send(data, opts) {
    this.sent.push({ data: Buffer.isBuffer(data) ? Buffer.from(data) : data, binary: Boolean(opts && opts.binary) });
  }
  close(code, reason) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closed = { code, reason };
    this.emit("close", code, reason);
  }
  recv(data, isBinary = false) {
    this.emit("message", data, isBinary);
  }
  recvJson(obj) {
    this.recv(JSON.stringify(obj), false);
  }
  textSent() {
    return this.sent.filter((s) => !s.binary).map((s) => {
      try { return JSON.parse(String(s.data)); } catch { return String(s.data); }
    });
  }
  binarySent() {
    return this.sent.filter((s) => s.binary).map((s) => s.data);
  }
}

function payloadFor(n) {
  const b = Buffer.alloc(160);
  for (let i = 0; i < 160; i++) b[i] = (n * 31 + i * 7) & 0xff;
  return b;
}

function makeRelay(room, { put } = {}) {
  const secret = "test-relay-secret";
  const pub = crypto.randomBytes(32).toString("base64");
  const stored = new Map();
  const puts = [];
  const ctx = {
    id: room,
    storage: {
      async get(key) { return stored.get(key); },
      async put(key, value) {
        const entry = { key, value };
        puts.push(entry);
        if (put) return put(entry, stored);
        stored.set(key, value);
      },
    },
  };
  const env = {
    APP_PUBLIC_URL: "https://app.test",
    SECRETS: {
      async get(name) {
        if (name === "SOFTPHONE_RELAY_SECRET") return secret;
        if (name === "TELNYX_PUBLIC_KEY") return pub;
        return "";
      },
    },
  };
  const relay = new AudioRelay(ctx, env);
  return { relay, puts, stored };
}

async function attachBrowser(relay, room, user = "maya", jti = "jti-browser") {
  const ws = new FakeWs();
  const payload = { room, user, name: user, tab: "tab-1", exp: Math.floor(Date.now() / 1000) + 60, jti };
  const req = new Request(`https://relay.test/v1/browser/${room}`, {
    headers: {
      "x-cc-role": "browser",
      "x-cc-payload": Buffer.from(JSON.stringify(payload), "utf8").toString("base64url"),
    },
  });
  await relay.webSocket(ws, req);
  return ws;
}

async function attachTelnyx(relay, room) {
  const ws = new FakeWs();
  const req = new Request(`wss://relay.test/v1/telnyx/${room}`, { headers: { "x-cc-role": "telnyx" } });
  await relay.webSocket(ws, req);
  ws.recvJson({ event: "start", start: { media_format: { encoding: "PCMU", sample_rate: 8000 } } });
  return ws;
}

const control = (relay, _room, body) => relay.applyControl({
  consult: [], listen: [], hold: false, end: false, ...body,
});

async function drainSaves(relay) {
  for (let i = 0; i < 100; i++) {
    if (!relay.saveRunning && relay.pendingSave === null) return;
    await new Promise((r) => setTimeout(r, 1));
  }
  throw new Error("save queue did not drain");
}

test("a blocked save does not hold up presses, stats, attaches or sound frames", async () => {
  const room = "call-slow-save-1";
  let release;
  const blocked = new Promise((r) => { release = r; });
  const { relay, puts } = makeRelay(room, {
    put: async (entry, stored) => {
      if (puts.length === 1) await blocked;
      stored.set(entry.key, entry.value);
    },
  });

  // First save starts on the jti reservation and stays in flight.
  const t0 = startClock();
  const reserved = await relay.reserveJti("jti-1", Math.floor(Date.now() / 1000) + 60);
  assert.deepEqual(reserved, { ok: true });
  assert.equal(puts.length, 1);
  assert.ok(elapsed(t0) < 250, "reserveJti must not wait for storage");

  // While that write is stuck: browser attach, telnyx attach + start,
  // control press, stats, and sound both ways all finish right away.
  let t = startClock();
  const browser = await attachBrowser(relay, room);
  assert.ok(elapsed(t) < 250, "browser attach must not wait for storage");

  t = startClock();
  const telnyx = await attachTelnyx(relay, room);
  assert.ok(elapsed(t) < 250, "telnyx attach/start must not wait for storage");

  t = startClock();
  const press = await control(relay, room, { v: 1, talk: ["maya"] });
  assert.equal(press.status, 200);
  assert.equal(press.body.ok, true);
  assert.ok(elapsed(t) < 250, "control press must not wait for storage");

  // Sound both ways flows while the save is still blocked.
  t = startClock();
  telnyx.recvJson({ event: "media", media: { payload: payloadFor(1).toString("base64") } });
  browser.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: payloadFor(2) }), true);
  assert.equal(browser.binarySent().length, 1, "caller sound reaches staff");
  const telnyxMedia = telnyx.textSent().filter((m) => m && m.event === "media" && m.media);
  const expected = boostStaffFrame(payloadFor(2)).toString("base64");
  assert.ok(telnyxMedia.some((m) => m.media.payload === expected), "staff sound reaches caller");
  assert.ok(elapsed(t) < 250, "sound frames must not wait for storage");

  t = startClock();
  const stats = await relay.stats();
  assert.equal(stats.stats.rxMediaFrames, 1);
  assert.ok(elapsed(t) < 250, "stats must not wait for storage");

  // More state changes while the first write is still stuck coalesce into
  // one waiting snapshot; no additional storage write starts yet.
  await control(relay, room, { v: 2, talk: ["maya"], hold: true });
  await control(relay, room, { v: 3, talk: ["maya"], hold: false });
  assert.equal(puts.length, 1, "only one save is in flight");
  assert.ok(relay.pendingSave, "latest state waits for its turn");

  // Keep the fake write stuck past the 250 ms limits above so those limits
  // cannot be satisfied by waiting for storage.
  await new Promise((r) => setTimeout(r, 300));

  // Release the stuck write: the waiting snapshot saves the latest state.
  release();
  await drainSaves(relay);
  assert.equal(puts.length, 2, "all changes while blocked coalesce into one save");
  assert.equal(puts[1].value.v, 3);
  assert.equal(puts[1].value.hold, false);

  await control(relay, room, { v: 4, end: true });
  await drainSaves(relay);
});

test("one normal call makes 6 state saves; sound frames make none", async () => {
  const room = "call-normal-saves-1";
  const { relay, puts } = makeRelay(room);

  // 1. browser token reservation
  await relay.reserveJti("jti-1", Math.floor(Date.now() / 1000) + 60);
  await drainSaves(relay);

  // 2. browser socket attach
  const browser = await attachBrowser(relay, room);
  await drainSaves(relay);

  // 3. Telnyx caller leg attach
  const telnyx = new FakeWs();
  await relay.webSocket(telnyx, new Request(`wss://relay.test/v1/telnyx/${room}`, {
    headers: { "x-cc-role": "telnyx" },
  }));
  await drainSaves(relay);

  // 4. Telnyx stream start
  telnyx.recvJson({ event: "start", start: { media_format: { encoding: "PCMU", sample_rate: 8000 } } });
  await drainSaves(relay);

  // 5. talk control press
  const press = await control(relay, room, { v: 1, talk: ["maya"] });
  assert.equal(press.status, 200, JSON.stringify(press.body));
  await drainSaves(relay);

  // A long stretch of talk: many sound frames both ways, no state saves.
  const beforeTalk = puts.length;
  for (let i = 1; i <= 50; i++) {
    telnyx.recvJson({ event: "media", media: { payload: payloadFor(i).toString("base64") } });
    browser.recv(makeBrowserFrame({ seq: i, clockMs: i * 20, payload: payloadFor(100 + i) }), true);
  }
  const stats = await relay.stats();
  assert.ok(stats.stats.rxMediaFrames >= 50, "caller frames counted");
  assert.ok(stats.stats.txMediaFrames >= 50 || browser.binarySent().length >= 50, "caller sound forwarded");
  await drainSaves(relay);
  assert.equal(puts.length, beforeTalk, "sound frames never save room state");

  // 6. end press (closes the room)
  const end = await control(relay, room, { v: 2, end: true });
  assert.equal(end.status, 200);
  await drainSaves(relay);

  // One normal call: 6 saves total (reserve token, browser attach, Telnyx
  // attach, stream start, talk press, end press).
  assert.equal(puts.length, 6, "one normal call makes exactly 6 state saves");
});

test("a failed save warns once and later saves still run", async () => {
  const room = "call-save-fail-1";
  let failNext = true;
  const { relay, puts, stored } = makeRelay(room, {
    put: async (entry, map) => {
      if (failNext) {
        failNext = false;
        throw new Error("storage down");
      }
      map.set(entry.key, entry.value);
    },
  });
  const warnings = [];
  const origWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    await relay.reserveJti("jti-1", Math.floor(Date.now() / 1000) + 60);
    await drainSaves(relay);
    await relay.reserveJti("jti-2", Math.floor(Date.now() / 1000) + 60);
    await drainSaves(relay);
  } finally {
    console.warn = origWarn;
  }
  assert.equal(puts.length, 2);
  assert.equal(warnings.filter((w) => w.includes("state_save_failed")).length, 1);
  assert.ok(stored.get("room"), "later save is stored after a failure");
});
