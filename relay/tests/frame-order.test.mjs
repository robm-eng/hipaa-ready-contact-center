// Frame order tests: duplicates, late frames, jumps, per-track state, new
// start reset, 16-bit wrap, and reconnect counters continuing or restarting.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { RelayCore } from "../src/core.mjs";
import { createFrameOrder } from "../src/frame-order.mjs";
import {
  makeBrowserToken, makeBrowserFrame,
} from "../src/contract.mjs";

class FakeWs {
  constructor() { this.readyState = 1; this.bufferedAmount = 0; this.sent = []; this.handlers = {}; }
  on(e, fn) { (this.handlers[e] ||= []).push(fn); return this; }
  emit(e, ...a) { for (const fn of this.handlers[e] || []) fn(...a); }
  send(d, o) { if (this.readyState !== 1) throw new Error("send on closed"); this.sent.push({ data: Buffer.isBuffer(d) ? Buffer.from(d) : d, binary: Boolean(o && o.binary) }); }
  close(code, reason) { if (this.readyState !== 1) return; this.readyState = 3; this.emit("close", code, reason); }
  recv(d, bin = false) { this.emit("message", d, bin); }
  recvJson(o) { this.recv(JSON.stringify(o), false); }
  binarySent() { return this.sent.filter((s) => s.binary).map((s) => s.data); }
  clearSent() { this.sent.length = 0; }
}

function payloadFor(n) {
  const b = Buffer.alloc(160);
  for (let i = 0; i < 160; i += 1) b[i] = (n * 31 + i * 7) & 0xff;
  return b;
}

test("frame-order: duplicate and late frames drop, jumps pass at once, per track", () => {
  const order = createFrameOrder();
  assert.equal(order.accept("inbound", 10), true);
  assert.equal(order.accept("inbound", 10), false, "a number already played is dropped");
  assert.equal(order.accept("inbound", 9), false, "an older frame is late and dropped");
  assert.equal(order.accept("inbound", 15), true, "a jump is accepted at once");
  assert.equal(order.accept("inbound", 12), false, "late after a jump is dropped");
  assert.equal(order.accept("outbound", 1), true, "outbound has its own numbers");
  assert.equal(order.accept("outbound", 1), false, "outbound duplicate is dropped");
  assert.equal(order.accept("outbound", 2), true);
  assert.equal(order.accept("inbound", 16), true);
  // Frames without a number pass through unchanged.
  assert.equal(order.accept("inbound", null), true);
  assert.equal(order.accept("inbound", undefined), true);
  // A new start resets every track.
  order.reset();
  assert.equal(order.accept("inbound", 1), true);
  assert.equal(order.accept("outbound", 1), true);
});

test("frame-order: 16-bit sequence numbers may wrap and still order", () => {
  const order = createFrameOrder();
  assert.equal(order.accept("inbound", 65534), true);
  assert.equal(order.accept("inbound", 65535), true);
  assert.equal(order.accept("inbound", 0), true);
  assert.equal(order.accept("inbound", 1), true);
  assert.equal(order.accept("inbound", 0), false);
  assert.equal(order.accept("inbound", 65535), false, "before the wrap is late");
});

test("relay core: ordered media frames reach the listener without waiting; new start resets", () => {
  const secret = crypto.randomBytes(32).toString("hex");
  const appEvents = [];
  const core = new RelayCore({
    secret,
    appUrl: "https://app.test",
    log: () => {},
    fetchImpl: async (url, opts) => {
      appEvents.push({ url, body: JSON.parse(opts.body) });
      return { ok: true };
    },
  });
  const room = "frame-order-1";
  const browser = new FakeWs();
  const token = makeBrowserToken(secret, {
    room,
    user: "maya",
    name: "maya",
    tab: "tab-1",
    exp: Math.floor(Date.now() / 1000) + 60,
    jti: "jti-1",
  });
  const check = core.checkBrowser({ roomId: room, token });
  assert.equal(check.ok, true);
  core.attachBrowser(room, browser, check.payload);
  assert.equal(
    core.applyControl(room, {
      v: 1, hold: false, end: false, talk: ["maya"], consult: [], listen: [], coach: [], gate: [], say: [], rec: null,
    }).status,
    200,
  );
  const telnyx = new FakeWs();
  core.attachTelnyx(room, telnyx, { streamUrl: `wss://relay.test/v1/telnyx/${room}` });
  const start = (streamId = "stream-1") =>
    telnyx.recvJson({
      event: "start",
      stream_id: streamId,
      start: { media_format: { encoding: "PCMU", sample_rate: 8000 } },
    });
  const media = (track, chunk, n, seq) =>
    telnyx.recvJson({
      event: "media",
      ...(seq === undefined ? {} : { sequence_number: String(seq) }),
      media: {
        track,
        chunk: String(chunk),
        timestamp: String(chunk),
        payload: payloadFor(n).toString("base64"),
      },
    });
  const heard = () => browser.binarySent().map((frame) => frame.subarray(8));
  start();
  browser.clearSent();
  media("inbound", 1, 1, 1);
  media("inbound", 1, 2, 2);
  media("inbound", 3, 3, 3);
  media("inbound", 2, 4, 4);
  media("outbound", 1, 5, 5);
  assert.deepEqual(
    heard().map((payload) => payload[0]),
    [payloadFor(1)[0], payloadFor(3)[0], payloadFor(5)[0]],
    "duplicate and late frames drop, jump and other track pass at once",
  );

  // A reconnect whose counters go on: new start, next chunk 4 is accepted.
  start("stream-1");
  browser.clearSent();
  media("inbound", 4, 6, 6);
  media("inbound", 4, 7, 7);
  assert.equal(heard().length, 1);
  assert.ok(heard()[0].equals(payloadFor(6)));

  // A reconnect whose counters begin again: new start, chunk 1 is accepted.
  start("stream-2");
  browser.clearSent();
  media("inbound", 1, 8, 1);
  assert.equal(heard().length, 1);
  assert.ok(heard()[0].equals(payloadFor(8)));
});
