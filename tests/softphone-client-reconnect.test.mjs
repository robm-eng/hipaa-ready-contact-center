import test from "node:test";
import assert from "node:assert/strict";
import { SoftphoneConnection } from "../lib/softphone-client/connection.mjs";
import {
  PING_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  MAX_BUFFERED_BYTES,
  encodeMediaFrame,
  decodeMediaFrame,
} from "../lib/softphone-client/protocol.mjs";

const flush = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

function fakeClock(start = 1000) {
  let now = start;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => now,
    setTimer(fn, ms) {
      const id = nextId++;
      timers.set(id, { id, at: now + Math.max(0, ms), fn });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    pending() {
      return [...timers.values()].map((t) => t.at - now).sort((a, b) => a - b);
    },
    async advance(ms) {
      const end = now + ms;
      for (let guard = 0; guard < 1000; guard++) {
        let next = null;
        for (const timer of timers.values()) {
          if (timer.at <= end && (!next || timer.at < next.at)) next = timer;
        }
        if (!next) break;
        timers.delete(next.id);
        now = next.at;
        next.fn();
        await flush();
      }
      now = end;
      await flush();
    },
  };
}

class FakeSocket {
  constructor(url, protocols) {
    this.url = url;
    this.protocols = protocols;
    this.readyState = 0;
    this.protocol = "ccv1";
    this.binaryType = "blob";
    this.bufferedAmount = 0;
    this.sent = [];
    this.closed = null;
    this.onopen = null;
    this.onmessage = null;
    this.onclose = null;
    this.onerror = null;
  }
  send(data) {
    this.sent.push(data);
  }
  close(code, reason) {
    this.closed = { code, reason };
    if (this.readyState === 3) return;
    this.readyState = 3;
  }
  accept() {
    this.readyState = 1;
    this.onopen?.();
  }
  deliverText(object) {
    this.onmessage?.({ data: JSON.stringify(object) });
  }
  deliverBinary(bytes) {
    const copy = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
    this.onmessage?.({ data: copy });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code, reason: "" });
  }
}

function harness(options = {}) {
  const clock = fakeClock();
  const sockets = [];
  const tokens = [];
  const events = [];
  const state = {
    tokenCalls: 0,
    tokenFail: null,
    tokenDelay: null,
  };
  const fetchToken = async () => {
    state.tokenCalls += 1;
    tokens.push(state.tokenCalls);
    if (state.tokenFail) {
      const failure = state.tokenFail;
      state.tokenFail = null;
      throw failure;
    }
    return { url: "wss://relay.test/v1/browser/room-1", token: "tok-" + state.tokenCalls };
  };
  const conn = new SoftphoneConnection({
    fetchToken,
    createSocket: (url, protocols) => {
      const socket = new FakeSocket(url, protocols);
      sockets.push(socket);
      return socket;
    },
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
    onEvent: (event) => events.push(event),
    ...options,
  });
  return { conn, clock, sockets, events, state, tokens };
}

test("ping goes out every 5 s with the send time and a pong measures round trip", async () => {
  assert.equal(PING_INTERVAL_MS, 5000);
  assert.equal(PONG_TIMEOUT_MS, 12000);
  const h = harness();
  h.conn.open();
  await flush();
  assert.equal(h.tokens.length, 1);
  assert.deepEqual(h.sockets[0].protocols, ["ccv1", "tok-1"]);
  h.sockets[0].accept();

  await h.clock.advance(4999);
  assert.equal(h.sockets[0].sent.length, 0);
  await h.clock.advance(1);
  assert.equal(h.sockets[0].sent.length, 1);
  const ping = JSON.parse(h.sockets[0].sent[0]);
  assert.equal(ping.t, "ping");
  assert.equal(ping.at, h.clock.now());
  assert.equal(h.tokens.length, 1, "no reconnect while pong is in time");

  // Pong back 42 ms later.
  h.clock.advance(0);
  const at = ping.at;
  await h.clock.advance(42);
  h.sockets[0].deliverText({ t: "pong", at });
  assert.equal(h.conn.rttMs, 42);
  await h.clock.advance(4958);
  assert.equal(h.sockets[0].sent.length, 2, "next ping at the 5 s beat");

  // Answer every pong for a minute: the connection stays up.
  for (let i = 0; i < 10; i++) {
    const last = JSON.parse(h.sockets[0].sent[h.sockets[0].sent.length - 1]);
    await h.clock.advance(10);
    h.sockets[0].deliverText({ t: "pong", at: last.at });
    await h.clock.advance(4900);
  }
  assert.equal(h.tokens.length, 1);
  assert.equal(h.sockets[0].readyState, 1);
});

test("no pong for 12 s reconnects with a fresh token after a short wait", async () => {
  const h = harness();
  h.conn.open();
  await flush();
  h.sockets[0].accept();
  await h.clock.advance(11999);
  assert.equal(h.conn.state, "connected", "still inside the 12 s window just before 12 000 ms");
  await h.clock.advance(1);
  assert.equal(h.conn.state, "reconnecting", "no pong for 12 s starts a reconnect");
  assert.equal(h.tokens.length, 1, "the new token is fetched after the short wait");
  await h.clock.advance(250);
  await flush();
  assert.equal(h.tokens.length, 2, "a new token is fetched after the short wait");
  assert.equal(h.sockets.length, 2, "reconnects after 250 ms");
  assert.deepEqual(h.sockets[1].protocols, ["ccv1", "tok-2"]);
  h.sockets[1].accept();
  assert.equal(h.conn.state, "connected");
  assert.equal(h.conn.reconnectCount, 1);
  // A pong on the new socket keeps it alive.
  await h.clock.advance(5000);
  const ping = JSON.parse(h.sockets[1].sent[h.sockets[1].sent.length - 1]);
  h.sockets[1].deliverText({ t: "pong", at: ping.at });
  await h.clock.advance(11000);
  assert.equal(h.sockets.length, 2);
});

test("close codes 4xxx end for good; other closes retry with 250 ms to 4 s waits", async () => {
  for (const code of [4000, 4001, 4003, 4567]) {
    const h = harness();
    h.conn.open();
    await flush();
    h.sockets[0].accept();
    h.sockets[0].drop(code);
    await h.clock.advance(10000);
    assert.equal(h.tokens.length, 1, `close ${code} must not fetch another token`);
    assert.equal(h.sockets.length, 1, `close ${code} must not reconnect`);
    assert.equal(h.conn.state, "closed");
    assert.ok(h.events.some((e) => e.type === "closed" && e.code === code));
    assert.ok(h.events.some((e) => e.type === "terminal" && e.code === code));
  }

  const h = harness();
  h.conn.open();
  await flush();
  const delays = [];
  for (let i = 0; i < 6; i++) {
    h.sockets[i].accept();
    h.sockets[i].drop(1006);
    const retry = h.events.filter((e) => e.type === "retry").pop();
    delays.push(retry.delay);
    const before = h.tokens.length;
    await h.clock.advance(retry.delay - 1);
    assert.equal(h.tokens.length, before, `wait ${retry.delay} ms before reconnecting`);
    await h.clock.advance(1);
    assert.equal(h.tokens.length, before + 1, "fresh token on every attempt");
    assert.equal(h.sockets[i + 1].protocols[1], "tok-" + (i + 2));
    if (i < 5) {
      // stays unaccepted? accept at loop start
    }
  }
  assert.deepEqual(delays, [250, 500, 1000, 2000, 4000, 4000]);
  // A socket that opens and closes at once keeps the growing wait: only a
  // link that stays up (5 s) resets it back to 250 ms.
  h.sockets[6].accept();
  h.sockets[6].drop(1006);
  assert.equal(h.events.filter((e) => e.type === "retry").pop().delay, 4000);
  await h.clock.advance(4000);
  await flush();
  h.sockets[7].accept();
  await h.clock.advance(5000);
  h.sockets[7].drop(1006);
  assert.equal(h.events.filter((e) => e.type === "retry").pop().delay, 250);
});

test("temporary token failures retry; 4xx token refusals stop and report", async () => {
  const h = harness();
  h.state.tokenFail = Object.assign(new Error("busy"), { status: 503 });
  h.conn.open();
  await flush();
  assert.equal(h.conn.state, "reconnecting");
  await h.clock.advance(250);
  await flush();
  assert.equal(h.sockets.length, 1);
  assert.equal(h.sockets[0].protocols[1], "tok-2");

  const refused = harness();
  refused.state.tokenFail = Object.assign(new Error("expired"), { status: 403 });
  refused.conn.open();
  await flush();
  assert.equal(refused.conn.state, "closed");
  assert.equal(refused.conn.active, false);
  const error = refused.events.find((e) => e.type === "error");
  assert.equal(error.terminal, true);
  assert.equal(error.error.status, 403);
  await refused.clock.advance(10000);
  assert.equal(refused.sockets.length, 0);
});

test("backpressure drops capture frames instead of building delay", async () => {
  assert.equal(MAX_BUFFERED_BYTES, 2000);
  const h = harness();
  h.conn.open();
  await flush();
  h.sockets[0].accept();
  const payload = new Uint8Array(160).fill(0xff);
  assert.equal(h.conn.sendMedia(1, 100, payload), true);
  assert.equal(h.conn.sent, 1);
  assert.equal(h.sockets[0].sent.length, 1);
  assert.equal(h.sockets[0].sent[0].length, 168);
  const frame = decodeMediaFrame(h.sockets[0].sent[0]);
  assert.equal(frame.seq, 1);
  assert.equal(frame.clockMs, 100);

  h.sockets[0].bufferedAmount = MAX_BUFFERED_BYTES + 1;
  assert.equal(h.conn.sendMedia(2, 120, payload), false);
  assert.equal(h.conn.sent, 1, "nothing new goes into the full send buffer");
  assert.equal(h.conn.dropped, 1);
  assert.ok(h.events.some((e) => e.type === "drop" && e.reason === "backpressure"));
  // Once the buffer drains, sound flows again.
  h.sockets[0].bufferedAmount = 500;
  assert.equal(h.conn.sendMedia(3, 140, payload), true);
  assert.equal(h.conn.sent, 2);
  // At exactly the limit it still sends; over the limit is dropped.
  h.sockets[0].bufferedAmount = MAX_BUFFERED_BYTES;
  assert.equal(h.conn.sendMedia(4, 160, payload), true);
});

test("mute is sent at once, replayed first after a reconnect, and media is ignored while closed", async () => {
  const h = harness();
  h.conn.open();
  await flush();
  h.sockets[0].accept();
  assert.equal(h.conn.sendMute(true), true);
  assert.equal(h.sockets[0].sent[0], JSON.stringify({ t: "mute", on: true }));

  h.sockets[0].drop(1006);
  await h.clock.advance(250);
  assert.equal(h.sockets.length, 2);
  h.sockets[1].accept();
  assert.equal(h.sockets[1].sent[0], JSON.stringify({ t: "mute", on: true }));
  assert.equal(h.conn.snapshot().muted, true);

  h.sockets[1].deliverText({ t: "state", caller: "connected", mode: "talk", peers: [{ user: "u1", name: "Maya" }] });
  h.sockets[1].deliverText({ t: "bye", reason: "ended" });
  const messages = h.events.filter((e) => e.type === "message").map((e) => e.message);
  assert.deepEqual(messages.map((m) => m.t), ["state", "bye"]);
  assert.equal(messages[0].caller, "connected");
  assert.equal(messages[1].reason, "ended");

  const inbound = encodeMediaFrame(7, 5555, new Uint8Array(160).fill(0x11));
  h.sockets[1].deliverBinary(inbound);
  const media = h.events.find((e) => e.type === "media");
  assert.equal(media.seq, 7);
  assert.equal(media.clockMs, 5555);
  assert.equal(media.payload[0], 0x11);

  h.conn.close();
  assert.equal(h.conn.sendMedia(9, 9, new Uint8Array(160)), false);
  assert.equal(h.conn.state, "idle");
});
