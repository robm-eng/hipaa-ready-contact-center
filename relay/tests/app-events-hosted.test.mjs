// Hosted relay rooms resolve app-event credentials lazily through getConfig.
// Tests use a fake fetch and real site signature verification. No network/calls.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { RelayRoom } from "../src/relay.mjs";
import { verifyRelayRequestSignature } from "../../lib/softphone.mjs";
import { makeBrowserFrame } from "../src/contract.mjs";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
  remoteClose(code = 1006) { this.readyState = 3; this.emit("close", code); }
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

function browserPayload(room, user = "maya", jti = "j1") {
  return Buffer.from(JSON.stringify({ room, user, name: user, tab: "t", jti }), "utf8").toString("base64url");
}

async function attachBrowser(room, roomName, user = "maya", jti = "j1") {
  const ws = new FakeWs();
  await room.webSocket(ws, new Request(`https://relay.test/v1/browser/${roomName}`, {
    headers: { "x-cc-role": "browser", "x-cc-payload": browserPayload(roomName, user, jti) },
  }));
  return ws;
}

async function attachTelnyx(room, roomName, { start = false } = {}) {
  const ws = new FakeWs();
  await room.webSocket(ws, new Request(`https://relay.test/v1/telnyx/${roomName}`, {
    headers: { "x-cc-role": "telnyx" },
  }));
  if (start) ws.recvJson({ event: "start", start: { media_format: { encoding: "PCMU", sample_rate: 8000 } } });
  return ws;
}

async function waitFor(check, timeoutMs = 1500) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (check()) return true;
    await sleep(5);
  }
  return check();
}

const FAST_CONFIG = { attemptTimeoutMs: 40, retryDelayMs: 5, totalMs: 400 };
const SITE_BODY_FIELDS = ["id", "room", "event", "user", "at"];

test("hosted room with a good config delivers all four events signed for the site, in order", async () => {
  const secret = crypto.randomBytes(32).toString("hex");
  let reads = 0;
  const roomName = "call-hosted-events";
  const requests = [];
  const room = new RelayRoom({ id: roomName }, {
    log: () => {},
    eventConfig: FAST_CONFIG,
    getConfig: async () => {
      reads += 1;
      return { secret, pub: "pub", appUrl: "https://app.test" };
    },
    fetchImpl: async (url, opts) => {
      requests.push({ url, opts });
      return { ok: true, status: 200 };
    },
  });
  // Background read starts when the room is built, before any event.
  await sleep(0);
  assert.equal(reads, 1, "room started one background config read at build");

  const browser = await attachBrowser(room, roomName);
  const telnyx = await attachTelnyx(room, roomName, { start: true });
  browser.remoteClose(1006);
  telnyx.remoteClose(1006);

  assert.ok(await waitFor(() => requests.length === 4), "all four events delivered");
  const events = requests.map((r) => JSON.parse(r.opts.body));
  assert.deepEqual(events.map((e) => e.event), [
    "staff_connected", "telnyx_connected", "staff_lost", "telnyx_lost",
  ]);
  assert.equal(new Set(events.map((e) => e.id)).size, 4, "each event has its own id");
  for (let i = 0; i < requests.length; i++) {
    const { url, opts } = requests[i];
    assert.equal(url, "https://app.test/api/softphone/relay-events");
    assert.equal(opts.method, "POST");
    const check = verifyRelayRequestSignature({
      secret,
      timestamp: opts.headers["x-cc-ts"],
      signature: opts.headers["x-cc-sig"],
      rawBody: opts.body,
    });
    assert.equal(check.ok, true, `event ${events[i].event} passes the site's signature check`);
    for (const field of SITE_BODY_FIELDS) assert.ok(field in events[i]);
  }
  const stats = (await room.stats()).stats;
  assert.equal(stats.appEventsFailed, 0);
  assert.equal(stats.appEvents.filter((e) => e.delivered).length, 4);
});

test("send retries keep the event id and sign each attempt with a fresh timestamp", async () => {
  const secret = crypto.randomBytes(32).toString("hex");
  let clock = Math.floor(Date.now() / 1000);
  const roomName = "call-hosted-retry";
  const seen = [];
  const room = new RelayRoom({ id: roomName }, {
    log: () => {},
    now: () => clock * 1000,
    eventConfig: FAST_CONFIG,
    getConfig: () => Promise.resolve({ secret, pub: "pub", appUrl: "https://app.test" }),
    fetchImpl: async (url, opts) => {
      const body = JSON.parse(opts.body);
      const check = verifyRelayRequestSignature({
        secret,
        timestamp: opts.headers["x-cc-ts"],
        signature: opts.headers["x-cc-sig"],
        rawBody: opts.body,
        nowMs: clock * 1000,
      });
      seen.push({ ts: opts.headers["x-cc-ts"], id: body.id, check: check.ok });
      if (seen.length < 3) { clock += 10; return { ok: false, status: 503 }; }
      return { ok: true, status: 200 };
    },
  });
  await attachBrowser(room, roomName);
  assert.ok(await waitFor(() => seen.length === 3), "three send attempts");
  assert.ok(seen.every((s) => s.check), "each attempt signs its own timestamp");
  assert.equal(new Set(seen.map((s) => s.id)).size, 1, "same event id across retries");
  assert.equal(new Set(seen.map((s) => s.ts)).size, 3, "timestamp is fresh on each attempt");
});

test("permanent 4xx app event is rejected once, not retried or counted failed", async () => {
  const secret = crypto.randomBytes(32).toString("hex");
  const requests = [];
  const logs = [];
  const roomName = "call-hosted-rejected";
  const room = new RelayRoom({ id: roomName }, {
    log: (line) => logs.push(line),
    eventConfig: FAST_CONFIG,
    getConfig: () => Promise.resolve({ secret, pub: "pub", appUrl: "https://app.test" }),
    fetchImpl: async (url, opts) => {
      requests.push({ url, opts });
      return { ok: false, status: 400 };
    },
  });
  await attachBrowser(room, roomName);
  assert.ok(await waitFor(() => requests.length === 1), "event sent once");
  await sleep(550);
  assert.equal(requests.length, 1, "400 is permanent: no retry");
  const body = JSON.parse(requests[0].opts.body);
  assert.equal(body.event, "staff_connected");
  const stats = (await room.stats()).stats;
  assert.equal(stats.appEventsFailed, 0);
  assert.equal(stats.appEventsRejected, 1);
  assert.equal(stats.appEvents[0].rejected, true);
  assert.equal(stats.appEvents[0].delivered, false);
  assert.equal(logs.filter((l) => l.includes("app_event_rejected")).length, 1);
  assert.equal(logs.filter((l) => l.includes("app_event_failed")).length, 0);
});

for (const mode of ["hang", "empty"]) {
  test(`first config read ${mode}, second good: event delivered while control answers at once`, async () => {
    const secret = crypto.randomBytes(32).toString("hex");
    const roomName = `call-config-${mode}`;
    let reads = 0;
    const requests = [];
    let hungResolve;
    const room = new RelayRoom({ id: roomName }, {
      log: () => {},
      eventConfig: FAST_CONFIG,
      getConfig: () => {
        reads += 1;
        if (reads === 1) {
          if (mode === "hang") return new Promise((resolve) => { hungResolve = resolve; });
          return Promise.resolve({ secret: "", pub: "", appUrl: "" });
        }
        return Promise.resolve({ secret, pub: "pub", appUrl: "https://app.test" });
      },
      fetchImpl: async (url, opts) => {
        requests.push({ url, opts });
        return { ok: true, status: 200 };
      },
    });
    const browser = await attachBrowser(room, roomName);
    // Control must not wait for the pending/empty config read.
    const control = await Promise.race([
      room.applyControl({ v: 1, talk: ["maya"], consult: [], listen: [], hold: false, end: false }),
      sleep(30).then(() => "slow"),
    ]);
    assert.notEqual(control, "slow", "control answered without waiting for config");
    assert.equal(control.status, 200);
    assert.equal(control.body.ok, true);
    // Sound still works while config is unavailable.
    const telnyx = await attachTelnyx(room, roomName, { start: true });
    const payload = payloadFor(3);
    telnyx.recvJson({ event: "media", media: { payload: payload.toString("base64") } });
    assert.ok(browser.binarySent().length >= 1, "browser receives sound while config is unresolved");

    assert.ok(await waitFor(() => requests.length >= 1), "event delivered after config became good");
    const req = requests[0];
    const body = JSON.parse(req.opts.body);
    assert.equal(body.event, "staff_connected");
    assert.equal(verifyRelayRequestSignature({
      secret,
      timestamp: req.opts.headers["x-cc-ts"],
      signature: req.opts.headers["x-cc-sig"],
      rawBody: req.opts.body,
    }).ok, true);
    if (hungResolve) hungResolve({});
    await sleep(10);
  });
}

for (const failure of ["reject", "hang", "empty"]) {
  test(`config reads never work (${failure}): control and sound work, event counted failed, no unhandled rejection`, async () => {
    const roomName = `call-config-fail-${failure}`;
    const logs = [];
    const unhandled = [];
    const onUnhandled = (reason) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const room = new RelayRoom({ id: roomName }, {
        log: (line) => logs.push(line),
        eventConfig: { attemptTimeoutMs: 15, retryDelayMs: 5, totalMs: 250 },
        getConfig: () => {
          if (failure === "reject") return Promise.reject(new Error("secret store down"));
          if (failure === "hang") return new Promise(() => {});
          return Promise.resolve({ secret: "", pub: "", appUrl: "" });
        },
        fetchImpl: async () => { throw new Error("should not send without config"); },
      });
      const browser = await attachBrowser(room, roomName);
      const control = await Promise.race([
        room.applyControl({ v: 1, talk: ["maya"], consult: [], listen: [], hold: false, end: false }),
        sleep(30).then(() => "slow"),
      ]);
      assert.notEqual(control, "slow", "control never waits on config");
      assert.equal(control.status, 200);
      const telnyx = await attachTelnyx(room, roomName, { start: true });
      // Browser -> Telnyx sound.
      const outPayload = payloadFor(5);
      browser.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: outPayload }), true);
      const media = telnyx.textSent().filter((m) => m && m.event === "media");
      assert.equal(media.length, 1, "Telnyx sound works");
      // Telnyx -> Browser sound.
      const inPayload = payloadFor(6);
      telnyx.recvJson({ event: "media", media: { payload: inPayload.toString("base64") } });
      assert.ok(browser.binarySent().length >= 1, "browser sound works");

      const deadline = Date.now() + 1000;
      let stats = (await room.stats()).stats;
      while (Date.now() < deadline) {
        stats = (await room.stats()).stats;
        if (stats.appEventsFailed >= 2) break;
        await sleep(5);
      }
      assert.equal(stats.appEventsFailed, 2, "both queued events counted failed");
      assert.ok(stats.appEvents.every((e) => e.delivered === false));
      const failLines = logs.filter((l) => l.includes("app_event_failed"));
      assert.equal(failLines.length, 2, "one give-up log line per event");
      await sleep(20);
      assert.equal(unhandled.length, 0, "no unhandled rejection");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
}
