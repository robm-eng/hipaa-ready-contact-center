import test from "node:test";
import assert from "node:assert/strict";
import {
  encodeMediaFrame,
  decodeMediaFrame,
  encodeMute,
  encodePing,
  parseRelayMessage,
  shouldReconnect,
  backoffDelay,
  isTerminalClose,
  shouldDropForBackpressure,
  MEDIA_FRAME_BYTES,
  MAX_BUFFERED_BYTES,
  PING_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  BACKOFF_START_MS,
  BACKOFF_MAX_MS,
} from "../lib/softphone-client/protocol.mjs";

test("media frames match the contract byte layout", () => {
  const payload = new Uint8Array(160);
  for (let i = 0; i < 160; i++) payload[i] = (i * 7) & 0xff;
  const frame = encodeMediaFrame(0x1234, 0x89abcdef, payload);
  assert.equal(frame.length, MEDIA_FRAME_BYTES);
  assert.equal(frame.length, 168);
  assert.equal(frame[0], 1, "type byte");
  assert.equal(frame[1], 0, "flags");
  assert.equal(frame[2], 0x12);
  assert.equal(frame[3], 0x34);
  assert.equal(frame[4], 0x89);
  assert.equal(frame[5], 0xab);
  assert.equal(frame[6], 0xcd);
  assert.equal(frame[7], 0xef);
  assert.deepEqual(Array.from(frame.subarray(8)), Array.from(payload));

  const decoded = decodeMediaFrame(frame.buffer);
  assert.equal(decoded.seq, 0x1234);
  assert.equal(decoded.clockMs, 0x89abcdef);
  assert.deepEqual(Array.from(decoded.payload), Array.from(payload));
});

test("media framing wraps sequence and clock to their field widths", () => {
  const payload = new Uint8Array(160).fill(0xff);
  const frame = encodeMediaFrame(0x1ffff, -1, payload);
  assert.equal(frame[2], 0xff);
  assert.equal(frame[3], 0xff);
  assert.deepEqual(Array.from(frame.subarray(4, 8)), [0xff, 0xff, 0xff, 0xff]);
  const decoded = decodeMediaFrame(frame);
  assert.equal(decoded.seq, 0xffff);
  assert.equal(decoded.clockMs, 0xffffffff);
});

test("media decode rejects wrong sizes and types", () => {
  assert.equal(decodeMediaFrame(new Uint8Array(167)), null);
  assert.equal(decodeMediaFrame(new Uint8Array(169)), null);
  const wrongType = new Uint8Array(168);
  wrongType[0] = 2;
  assert.equal(decodeMediaFrame(wrongType), null);
  const json = new TextEncoder().encode(JSON.stringify({ t: "pong", at: 1 }));
  assert.equal(decodeMediaFrame(json), null);
  assert.throws(() => encodeMediaFrame(1, 1, new Uint8Array(159)));
});

test("control text messages and relay messages follow the contract", () => {
  assert.deepEqual(JSON.parse(encodeMute(true)), { t: "mute", on: true });
  assert.deepEqual(JSON.parse(encodeMute(false)), { t: "mute", on: false });
  assert.deepEqual(JSON.parse(encodePing(1234)), { t: "ping", at: 1234 });

  assert.deepEqual(
    parseRelayMessage(JSON.stringify({ t: "pong", at: 99 })),
    { t: "pong", at: 99 },
  );
  assert.deepEqual(
    parseRelayMessage(JSON.stringify({ t: "bye", reason: "taken_over" })),
    { t: "bye", reason: "taken_over" },
  );
  assert.deepEqual(
    parseRelayMessage(
      JSON.stringify({
        t: "state",
        caller: "connected",
        mode: "talk",
        peers: [{ user: "u2", name: "Sam" }],
      }),
    ),
    { t: "state", caller: "connected", mode: "talk", peers: [{ user: "u2", name: "Sam" }] },
  );
  // Unknown shapes and junk are ignored, not thrown.
  assert.equal(parseRelayMessage("not json"), null);
  assert.equal(parseRelayMessage(JSON.stringify({ t: "other" })), null);
  assert.equal(parseRelayMessage(null), null);
  assert.equal(parseRelayMessage(JSON.stringify({ t: "bye", reason: "weird" })).reason, "ended");
});

test("reconnect rules: never after 4xxx, always otherwise with short growing waits", () => {
  for (const code of [4000, 4001, 4002, 4003, 4099, 4999]) {
    assert.equal(isTerminalClose(code), true, String(code));
    assert.equal(shouldReconnect(code), false, String(code));
  }
  for (const code of [1000, 1001, 1006, 1011, 3000, 0]) {
    assert.equal(shouldReconnect(code), true, String(code));
  }
  assert.equal(backoffDelay(0), 250);
  assert.equal(backoffDelay(1), 500);
  assert.equal(backoffDelay(2), 1000);
  assert.equal(backoffDelay(3), 2000);
  assert.equal(backoffDelay(4), 4000);
  assert.equal(backoffDelay(5), 4000);
  assert.equal(backoffDelay(50), 4000);
  assert.equal(BACKOFF_START_MS, 250);
  assert.equal(BACKOFF_MAX_MS, 4000);
  assert.equal(PING_INTERVAL_MS, 5000);
  assert.equal(PONG_TIMEOUT_MS, 12000);
});

test("backpressure drops frames once the send buffer is full", () => {
  assert.equal(shouldDropForBackpressure(0), false);
  assert.equal(shouldDropForBackpressure(MAX_BUFFERED_BYTES), false);
  assert.equal(shouldDropForBackpressure(MAX_BUFFERED_BYTES + 1), true);
  assert.ok(MAX_BUFFERED_BYTES <= 2000, "cap is about 200 ms of sound");
});
