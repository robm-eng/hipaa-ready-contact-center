// Relay core version 1 tests (contract ccv1, softphone/SPEC.md version 1).
// Fake WebSockets + fake app endpoint, no browser, no network, no calls.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { RelayCore } from "../src/core.mjs";
import {
  PROTOCOL_VERSION, makeBrowserToken, makeBrowserFrame, signControlHeaders, verifyControlHeaders,
} from "../src/contract.mjs";
import { boostStaffFrame } from "../src/staff-gain.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeWs {
  constructor({ bufferedAmount = 0 } = {}) {
    this.readyState = 1;
    this.bufferedAmount = bufferedAmount;
    this.sent = [];
    this.closed = null;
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
    if (this.readyState !== 1) throw new Error("send on closed socket");
    this.sent.push({ data: Buffer.isBuffer(data) ? Buffer.from(data) : data, binary: Boolean(opts && opts.binary) });
  }
  close(code, reason) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.closed = { code, reason };
    this.emit("close", code, reason);
  }
  // Peer closes the connection without us calling close().
  remoteClose(code = 1006) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    this.emit("close", code);
  }
  // Incoming frame from the peer.
  recv(data, isBinary = false) {
    this.emit("message", data, isBinary);
  }
  // Incoming JSON frame.
  recvJson(obj) {
    this.recv(typeof obj === "string" ? obj : JSON.stringify(obj), false);
  }
  textSent() {
    return this.sent.filter((s) => !s.binary).map((s) => {
      try { return JSON.parse(String(s.data)); } catch { return String(s.data); }
    });
  }
  binarySent() {
    return this.sent.filter((s) => s.binary).map((s) => s.data);
  }
  // Telnyx text media events (may include relay hold frames) as raw payloads.
  mediaPayloads() {
    return this.textSent()
      .filter((m) => m && m.event === "media" && m.media && m.media.payload)
      .map((m) => Buffer.from(m.media.payload, "base64"));
  }
  clearSent() {
    this.sent.length = 0;
  }
  lastState() {
    const states = this.textSent().filter((m) => m && m.t === "state");
    return states.length ? states[states.length - 1] : null;
  }
}

function payloadFor(n) {
  const b = Buffer.alloc(160);
  for (let i = 0; i < 160; i++) b[i] = (n * 31 + i * 7) & 0xff;
  return b;
}

function makeHarness(harnessOpts = {}) {
  const secret = harnessOpts.secret || crypto.randomBytes(32).toString("hex");
  const appEvents = harnessOpts.appEvents || [];
  const fetchImpl = async (url, opts) => {
    const bodyText = opts.body;
    const check = verifyControlHeaders(secret, opts.headers["x-cc-ts"], opts.headers["x-cc-sig"], bodyText);
    appEvents.push({ url, body: JSON.parse(bodyText), validSig: check.ok });
    return { ok: true };
  };
  const now = harnessOpts.now || Date.now;
  const storage = harnessOpts.storage || null;
  // Sync loadState/saveState mimic the actor's storage: values are JSON cloned.
  const coreOpts = {
    secret, publicKeyB64: "", publicKeyObj: null, appUrl: "https://app.test",
    log: () => {}, fetchImpl, now,
  };
  if (storage) {
    coreOpts.loadState = (roomId) => {
      const raw = storage.get(roomId);
      return raw ? JSON.parse(JSON.stringify(raw)) : null;
    };
    coreOpts.saveState = (roomId, snapshot) => {
      storage.set(roomId, JSON.parse(JSON.stringify(snapshot)));
    };
  }
  const core = new RelayCore(coreOpts);
  const nowSec = () => Math.floor(now() / 1000);
  let jti = 0;
  function browserToken(room, user, overrides = {}) {
    jti += 1;
    return makeBrowserToken(secret, {
      room, user, name: overrides.name || user, tab: overrides.tab || "tab-1",
      exp: overrides.exp ?? nowSec() + 60, jti: overrides.jti || `jti-${jti}`,
    });
  }
  function openBrowser(room, user, overrides = {}) {
    const ws = new FakeWs();
    const token = overrides.token || browserToken(room, user, overrides);
    const check = core.checkBrowser({ roomId: room, token, nowSec: nowSec() });
    assert.equal(check.ok, true, "browser token accepted: " + JSON.stringify(check));
    core.attachBrowser(room, ws, check.payload);
    return { ws, token, payload: check.payload };
  }
  function openTelnyx(room) {
    const ws = new FakeWs();
    core.attachTelnyx(room, ws, { streamUrl: `wss://relay.test/v1/telnyx/${room}` });
    return ws;
  }
  function control(room, body) {
    return core.applyControl(room, { consult: [], listen: [], hold: false, end: false, ...body });
  }
  function telnyxStart(ws) {
    ws.recvJson({ event: "start", start: { media_format: { encoding: "PCMU", sample_rate: 8000 } } });
  }
  function telnyxMedia(ws, payload) {
    ws.recvJson({ event: "media", media: { payload: payload.toString("base64") } });
  }
  return { core, secret, appEvents, browserToken, openBrowser, openTelnyx, control, telnyxStart, telnyxMedia, nowSec };
}

test("talk: sound both ways once Telnyx has started, state messages reach the browser", async () => {
  const h = makeHarness();
  const room = "call-talk-1";
  const { ws: maya } = h.openBrowser(room, "maya");
  assert.deepEqual(maya.lastState(), { t: "state", caller: "waiting", mode: "none", peers: [], v: 0, gate: false });
  assert.equal(h.appEvents.filter((e) => e.body.event === "staff_connected").length, 1);
  assert.equal(h.appEvents[0].validSig, true);

  const r1 = h.control(room, { v: 1, talk: ["maya"] });
  assert.equal(r1.status, 200);
  assert.equal(r1.body.ok, true);
  assert.deepEqual(maya.lastState(), { t: "state", caller: "waiting", mode: "talk", peers: [], v: 1, gate: false });

  const t = h.openTelnyx(room);
  h.telnyxStart(t);
  assert.deepEqual(maya.lastState(), { t: "state", caller: "connected", mode: "talk", peers: [], v: 1, gate: false });
  assert.equal(h.appEvents.filter((e) => e.body.event === "telnyx_connected").length, 1);
  assert.ok(h.appEvents.every((e) => e.validSig));

  // Telnyx -> browser: 160 bytes PCMU wrapped in the 168-byte browser frame.
  const inPayload = payloadFor(1);
  h.telnyxMedia(t, inPayload);
  const bins = maya.binarySent();
  assert.equal(bins.length, 1);
  assert.equal(bins[0].length, 168);
  assert.equal(bins[0][0], 1);
  assert.equal(bins[0][1], 0);
  assert.ok(bins[0].subarray(8).equals(inPayload));

  // Browser -> Telnyx: frame payload becomes a media event.
  const outPayload = payloadFor(2);
  maya.recv(makeBrowserFrame({ seq: 7, clockMs: 1234, payload: outPayload }), true);
  const mediaMsgs = t.textSent().filter((m) => m && m.event === "media");
  assert.equal(mediaMsgs.length, 1);
  assert.equal(mediaMsgs[0].media.payload, boostStaffFrame(outPayload).toString("base64"));
  const stats = h.core.roomStats(h.core.getRoom(room));
  assert.equal(stats.stats.rxMediaFrames, 1);
  assert.equal(stats.stats.txMediaFrames, 1);
  assert.equal(stats.stats.invalidBrowserFrames, 0);
  assert.equal(typeof stats.now, "number");
  assert.equal(typeof stats.stats.firstStaffFrameToCallerAt, "number");
  const firstAt = stats.stats.firstStaffFrameToCallerAt;
  const firstStaffEvents = () => h.appEvents.filter((e) => e.body.event === "first_staff_frame");
  assert.equal(firstStaffEvents().length, 1, "first staff frame posts one app event");
  assert.equal(firstStaffEvents()[0].body.at, firstAt, "event carries the relay first-frame time");
  assert.equal(firstStaffEvents()[0].validSig, true);
  maya.recv(makeBrowserFrame({ seq: 8, clockMs: 1235, payload: payloadFor(5) }), true);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).stats.firstStaffFrameToCallerAt, firstAt);
  assert.equal(firstStaffEvents().length, 1, "later staff frames do not post another first-frame event");

  // A second browser not in talk hears nothing and is not heard.
  const { ws: priya } = h.openBrowser(room, "priya");
  priya.clearSent();
  h.telnyxMedia(t, payloadFor(3));
  assert.equal(priya.binarySent().length, 0);
  assert.equal(maya.binarySent().length, 2);
  const before = t.textSent().filter((m) => m && m.event === "media").length;
  priya.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: payloadFor(4) }), true);
  assert.equal(t.textSent().filter((m) => m && m.event === "media").length, before);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).stats.droppedNotTalk, 1);

  // Mute stops browser audio at once, sends clear, unmute resumes.
  const clearBefore = t.textSent().filter((m) => m && m.event === "clear").length;
  maya.recvJson({ t: "mute", on: true });
  assert.equal(t.textSent().filter((m) => m && m.event === "clear").length, clearBefore + 1);
  const mediaBefore = t.textSent().filter((m) => m && m.event === "media").length;
  maya.recv(makeBrowserFrame({ seq: 8, clockMs: 1300, payload: payloadFor(5) }), true);
  assert.equal(t.textSent().filter((m) => m && m.event === "media").length, mediaBefore);
  maya.recvJson({ t: "mute", on: false });
  maya.recv(makeBrowserFrame({ seq: 9, clockMs: 1400, payload: payloadFor(6) }), true);
  assert.equal(t.textSent().filter((m) => m && m.event === "media").length, mediaBefore + 1);

  // ping -> pong carries the same at value.
  maya.recvJson({ t: "ping", at: 4242 });
  assert.deepEqual(maya.textSent().find((m) => m && m.t === "pong"), { t: "pong", at: 4242 });
});

test("control versions: only a higher v applies; older or equal v is ignored; bad bodies are 400", async () => {
  const h = makeHarness();
  const room = "call-versions-1";
  const { ws: maya } = h.openBrowser(room, "maya");
  h.openTelnyx(room);

  assert.equal(h.core.applyControl(room, { v: "1", talk: ["maya"] }).status, 400);
  assert.equal(h.core.applyControl(room, { v: 1, talk: "maya" }).body.error, "bad_talk");
  assert.equal(h.core.applyControl(room, { v: 1, talk: [], hold: "yes" }).body.error, "bad_hold");
  assert.equal(h.core.applyControl(room, { v: 1, talk: [], end: 1 }).body.error, "bad_end");
  assert.equal(h.core.applyControl(room, null).status, 400);

  // v4 strict rule: hold with non-empty talk is a 400.
  const badHoldTalk = h.control(room, { v: 1, talk: ["maya"], hold: true });
  assert.equal(badHoldTalk.status, 400);
  assert.equal(badHoldTalk.body.error, "hold_with_talk");
  assert.equal(h.control(room, { v: 1, talk: [], hold: true }).body.ok, true);
  maya.clearSent();
  // Same version, different body: ignored, state unchanged.
  const same = h.control(room, { v: 1, talk: ["maya"], hold: false });
  assert.equal(same.body.ignored, true);
  assert.deepEqual(h.core.roomStats(h.core.getRoom(room)).talk, []);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).hold, true);
  assert.equal(maya.sent.length, 0);
  // Older version ignored too.
  const older = h.control(room, { v: 0, talk: [], hold: false });
  assert.equal(older.body.ignored, true);
  assert.deepEqual(h.core.roomStats(h.core.getRoom(room)).talk, []);
  // Stale end:true does nothing.
  assert.equal(h.control(room, { v: 1, talk: [], end: true }).body.ignored, true);
  assert.equal(h.core.getRoom(room).ended, false);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).stats.controlIgnored, 3);

  // A higher v replaces the whole wanted state.
  const next = h.control(room, { v: 2, talk: [], hold: false });
  assert.equal(next.body.ok, true);
  assert.deepEqual(h.core.roomStats(h.core.getRoom(room)).talk, []);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).hold, false);
  assert.equal(maya.lastState().mode, "none");
  // The previous v is now stale.
  assert.equal(h.control(room, { v: 1, talk: ["maya"] }).body.ignored, true);
});

test("repeated v: applyControl answers ignored as success (status 200, ok true)", () => {
  const h = makeHarness();
  const room = "call-repeat-v";
  const body = { v: 10, talk: [], consult: [], listen: [], coach: [], hold: true, say: [], rec: null, end: false };
  const first = h.core.applyControl(room, body);
  assert.equal(first.status, 200);
  assert.equal(first.body.ok, true);
  const repeat = h.core.applyControl(room, body);
  assert.equal(repeat.status, 200);
  assert.equal(repeat.body.ok, true);
  assert.equal(repeat.body.ignored, true);
  assert.equal(repeat.body.v, 10);
  const older = h.core.applyControl(room, { ...body, v: 9 });
  assert.equal(older.status, 200);
  assert.equal(older.body.ok, true);
  assert.equal(older.body.ignored, true);
});

test("end: bye and 4000 to browsers, clear and 1000 to Telnyx, room stays ended", async () => {
  const h = makeHarness();
  const room = "call-end-1";
  const { ws: maya } = h.openBrowser(room, "maya");
  const t = h.openTelnyx(room);
  h.telnyxStart(t);
  h.control(room, { v: 1, talk: ["maya"] });
  maya.clearSent();
  t.clearSent();
  const eventsBefore = h.appEvents.length;

  const out = h.control(room, { v: 2, talk: ["maya"], end: true });
  assert.equal(out.status, 200);
  assert.equal(out.body.ok, true);

  // Browser saw bye ended then close 4000.
  const bye = maya.textSent().find((m) => m && m.t === "bye");
  assert.deepEqual(bye, { t: "bye", reason: "ended" });
  assert.equal(maya.closed.code, 4000);
  assert.equal(maya.closed.reason, "ended");
  // Telnyx got clear, then close 1000.
  assert.equal(t.textSent().filter((m) => m && m.event === "clear").length, 1);
  assert.equal(t.closed.code, 1000);
  // Ending is not reported as telnyx_lost or staff_lost.
  assert.equal(h.appEvents.length, eventsBefore);

  const roomNow = h.core.getRoom(room);
  assert.equal(roomNow.ended, true);
  const late = h.control(room, { v: 3, talk: [], end: false });
  assert.equal(late.body.ignored, true);
  assert.equal(late.body.reason, "ended");

  // Late joins are refused.
  const lateBrowser = new FakeWs();
  const token = h.browserToken(room, "luis");
  const check = h.core.checkBrowser({ roomId: room, token });
  assert.equal(check.ok, true);
  h.core.attachBrowser(room, lateBrowser, check.payload);
  assert.deepEqual(lateBrowser.textSent().find((m) => m && m.t === "bye"), { t: "bye", reason: "ended" });
  assert.equal(lateBrowser.closed.code, 4000);

  const lateTelnyx = new FakeWs();
  h.core.attachTelnyx(room, lateTelnyx, {});
  assert.equal(lateTelnyx.closed.code, 1000);
  // Stats still readable and no timers left.
  const stats = h.core.roomStats(h.core.getRoom(room));
  assert.equal(stats.ended, true);
  assert.equal(stats.telnyxConnected, false);
});

test("browser token and tab rules: single use, expiry, room binding, takeover 4001", async () => {
  const h = makeHarness();
  const room = "call-token-1";
  const other = "call-token-2";

  // Bad signature, expired, wrong room.
  const good = h.browserToken(room, "maya", { jti: "jti-good" });
  const badSig = good.slice(0, -2) + (good.endsWith("aa") ? "bb" : "aa");
  assert.equal(h.core.checkBrowser({ roomId: room, token: badSig }).reason, "bad_signature");
  const expired = h.browserToken(room, "maya", { exp: h.nowSec() - 1, jti: "jti-exp" });
  assert.equal(h.core.checkBrowser({ roomId: room, token: expired }).reason, "expired_token");
  const wrongRoom = h.browserToken(other, "maya", { jti: "jti-wrong" });
  assert.equal(h.core.checkBrowser({ roomId: room, token: wrongRoom }).reason, "room_mismatch");
  assert.equal(h.core.checkBrowser({ roomId: room, token: "" }).reason, "missing_token");

  // First use works; same token again is refused.
  const first = h.openBrowser(room, "maya", { token: good, jti: "jti-good" });
  assert.equal(h.core.checkBrowser({ roomId: room, token: good }).reason, "reused_token");

  // Second token for the same user takes over: first gets bye taken_over and close 4001.
  const second = h.openBrowser(room, "maya", { jti: "jti-second" });
  assert.deepEqual(first.ws.textSent().find((m) => m && m.t === "bye"), { t: "bye", reason: "taken_over" });
  assert.equal(first.ws.closed.code, 4001);
  assert.equal(second.ws.readyState, 1);
  // Takeover is not a staff_lost event.
  assert.equal(h.appEvents.filter((e) => e.body.event === "staff_lost").length, 0);
  // The replacement socket still receives state updates.
  h.control(room, { v: 1, talk: ["maya"] });
  assert.equal(second.ws.lastState().mode, "talk");
});

test("Telnyx reconnect: lost then back, drop before start, replacement close, audio resumes", async () => {
  const h = makeHarness();
  const room = "call-reconnect-1";
  const { ws: maya } = h.openBrowser(room, "maya");
  h.control(room, { v: 1, talk: ["maya"] });
  const t1 = h.openTelnyx(room);
  h.telnyxStart(t1);
  assert.equal(maya.lastState().caller, "connected");

  // Telnyx socket drops unexpectedly.
  t1.remoteClose(1006);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).telnyxConnected, false);
  assert.equal(h.appEvents.filter((e) => e.body.event === "telnyx_lost").length, 1);
  assert.equal(maya.lastState().caller, "gone");
  // Audio from the browser is dropped while Telnyx is gone, not queued.
  const lostBefore = h.core.roomStats(h.core.getRoom(room)).stats.droppedNoTelnyx;
  maya.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: payloadFor(10) }), true);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).stats.droppedNoTelnyx, lostBefore + 1);

  // Telnyx reconnects with the same address (same room); audio waits for start.
  const t2 = h.openTelnyx(room);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).telnyxConnected, true);
  maya.recv(makeBrowserFrame({ seq: 2, clockMs: 2, payload: payloadFor(11) }), true);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).stats.droppedNoTelnyx, lostBefore + 2);
  assert.equal(t2.textSent().filter((m) => m && m.event === "media").length, 0);
  h.telnyxStart(t2);
  assert.equal(h.appEvents.filter((e) => e.body.event === "telnyx_connected").length, 2);
  assert.equal(maya.lastState().caller, "connected");

  // Sound works both ways again after reconnect.
  maya.clearSent();
  h.telnyxMedia(t2, payloadFor(12));
  assert.equal(maya.binarySent().length, 1);
  assert.ok(maya.binarySent()[0].subarray(8).equals(payloadFor(12)));
  maya.recv(makeBrowserFrame({ seq: 3, clockMs: 3, payload: payloadFor(13) }), true);
  const media = t2.textSent().filter((m) => m && m.event === "media");
  assert.equal(media.length, 1);
  assert.equal(media[0].media.payload, boostStaffFrame(payloadFor(13)).toString("base64"));

  // Replacement while the old socket is still open: old closed 1000, no telnyx_lost.
  const lostCount = h.appEvents.filter((e) => e.body.event === "telnyx_lost").length;
  const t3 = h.openTelnyx(room);
  assert.equal(t2.closed.code, 1000);
  assert.equal(t2.closed.reason, "replaced");
  assert.equal(h.appEvents.filter((e) => e.body.event === "telnyx_lost").length, lostCount);
  // Not ready until the new start event.
  const readyBefore = h.core.getRoom(room).telnyxReady;
  assert.equal(readyBefore, false);
  h.telnyxStart(t3);
  assert.equal(h.core.getRoom(room).telnyxReady, true);
  assert.equal(h.appEvents.filter((e) => e.body.event === "telnyx_connected").length, 3);
  // Every app event id is unique and every signature valid.
  const ids = h.appEvents.map((e) => e.body.id);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(h.appEvents.every((e) => e.validSig));
});

test("stale-sound dropping: queues cap at 200 ms, drop oldest, clear and routing purge queued audio", async () => {
  const h = makeHarness();
  const room = "call-stale-1";
  const { ws: maya } = h.openBrowser(room, "maya");
  h.control(room, { v: 1, talk: ["maya"] });
  const t = h.openTelnyx(room);
  h.telnyxStart(t);
  const coreStats = () => h.core.roomStats(h.core.getRoom(room)).stats;

  // Browser -> Telnyx under a stalled Telnyx socket: 15 frames in, 10 queued (newest), 5 dropped oldest.
  t.bufferedAmount = 100000;
  for (let n = 1; n <= 15; n++) {
    maya.recv(makeBrowserFrame({ seq: n, clockMs: n, payload: payloadFor(100 + n) }), true);
  }
  assert.equal(coreStats().droppedOldest, 5);
  assert.equal(t.textSent().filter((m) => m && m.event === "media").length, 0);
  t.bufferedAmount = 0;
  await sleep(40);
  const sentPayloads = t.textSent().filter((m) => m && m.event === "media").map((m) => Buffer.from(m.media.payload, "base64"));
  assert.equal(sentPayloads.length, 10);
  for (let n = 0; n < 10; n++) assert.ok(sentPayloads[n].equals(boostStaffFrame(payloadFor(106 + n))), "oldest dropped, order kept at " + n);
  assert.equal(coreStats().txMediaFrames, 15);

  // Telnyx -> browser under a stalled browser socket: 25 frames in, newest 10 kept, 15 dropped oldest.
  const droppedBefore = coreStats().droppedOldest;
  maya.clearSent();
  maya.bufferedAmount = 100000;
  for (let n = 1; n <= 25; n++) h.telnyxMedia(t, payloadFor(200 + n));
  assert.equal(coreStats().droppedOldest, droppedBefore + 15);
  assert.equal(maya.binarySent().length, 0);
  maya.bufferedAmount = 0;
  await sleep(40);
  const bins = maya.binarySent();
  assert.equal(bins.length, 10);
  for (let n = 0; n < 10; n++) {
    assert.ok(bins[n].subarray(8).equals(payloadFor(216 + n)), "oldest dropped, order kept at " + n);
  }

  // Mute purges queued browser audio toward Telnyx before the clear; nothing leaks after.
  t.clearSent();
  t.bufferedAmount = 100000;
  for (let n = 1; n <= 3; n++) maya.recv(makeBrowserFrame({ seq: 50 + n, clockMs: n, payload: payloadFor(300 + n) }), true);
  maya.recvJson({ t: "mute", on: true });
  assert.equal(coreStats().purgedOnClear, 3);
  t.bufferedAmount = 0;
  await sleep(40);
  const afterMute = t.textSent();
  assert.equal(afterMute.filter((m) => m && m.event === "media").length, 0);
  assert.equal(afterMute.filter((m) => m && m.event === "clear").length, 1);
  maya.recvJson({ t: "mute", on: false });

  // Routing change purges queued audio toward the browser; the state message is still sent.
  maya.clearSent();
  maya.bufferedAmount = 100000;
  for (let n = 1; n <= 3; n++) h.telnyxMedia(t, payloadFor(400 + n));
  h.control(room, { v: 2, talk: [] });
  assert.equal(coreStats().purgedOnRoute, 3);
  maya.bufferedAmount = 0;
  await sleep(40);
  assert.equal(maya.binarySent().length, 0);
  assert.equal(maya.lastState().mode, "none");
});

// v4 (MIX.md): the old 2 s fallback timer is gone; the caller hears hold
// frames immediately whenever no voice in talk is open to them.
test("caller hold: immediate when sole talk browser drops, stops when staff is back", async () => {
  const h = makeHarness();
  const room = "call-hold-1";
  const { ws: maya } = h.openBrowser(room, "maya");
  h.control(room, { v: 1, talk: ["maya"] });
  const t = h.openTelnyx(room);
  h.telnyxStart(t);
  t.clearSent();

  maya.remoteClose(1006);
  const heldNow = h.core.roomStats(h.core.getRoom(room)).stats.holdFramesSent;
  assert.ok(heldNow > 0, "hold frames sent immediately when talk browser drops");
  await sleep(45);
  assert.ok(t.mediaPayloads().length >= 2, "hold frames at 20 ms cadence");
  const heldAfter = h.core.roomStats(h.core.getRoom(room)).stats.holdFramesSent;

  // Staff comes back in talk: hold stops, audio passes again.
  const { ws: maya2 } = h.openBrowser(room, "maya");
  t.clearSent();
  h.telnyxMedia(t, payloadFor(500));
  assert.equal(maya2.binarySent().length, 1);
  assert.ok(maya2.binarySent()[0].subarray(8).equals(payloadFor(500)));
  await sleep(45);
  assert.equal(
    h.core.roomStats(h.core.getRoom(room)).stats.holdFramesSent,
    heldAfter,
    "hold stopped once staff is back",
  );
});

test("app events are signed, retried, and failed deliveries are counted", async () => {
  const secret = crypto.randomBytes(32).toString("hex");
  const seen = [];
  let calls = 0;
  const core = new RelayCore({
    secret, publicKeyB64: "", publicKeyObj: null, appUrl: "https://app.test", log: () => {},
    fetchImpl: async (url, opts) => {
      calls += 1;
      const check = verifyControlHeaders(secret, opts.headers["x-cc-ts"], opts.headers["x-cc-sig"], opts.body);
      seen.push({ check: check.ok, body: JSON.parse(opts.body) });
      return { ok: calls === 3, status: calls === 3 ? 200 : 503 };
    },
  });
  core.getRoom("call-events-1");
  core.postAppEvent(core.getRoom("call-events-1"), "staff_connected", "maya");
  await sleep(600);
  assert.equal(calls, 3);
  assert.ok(seen.every((s) => s.check));
  assert.equal(new Set(seen.map((s) => s.body.id)).size, 1);
  assert.equal(seen[0].body.event, "staff_connected");
  assert.equal(seen[0].body.user, "maya");
  const stats = core.roomStats(core.getRoom("call-events-1")).stats;
  assert.equal(stats.appEventsFailed, 0);
  assert.equal(stats.appEvents[0].delivered, true);

  const core2 = new RelayCore({
    secret, publicKeyB64: "", publicKeyObj: null, appUrl: "https://app.test", log: () => {},
    fetchImpl: async () => ({ ok: false, status: 500 }),
  });
  core2.getRoom("call-events-2");
  core2.postAppEvent(core2.getRoom("call-events-2"), "telnyx_lost", null);
  await sleep(1100);
  assert.equal(core2.roomStats(core2.getRoom("call-events-2")).stats.appEventsFailed, 1);
});

test("warm control: stale warm after talk is ignored; late warm after end does not reopen", async () => {
  const h = makeHarness();
  const room = "call-warm-1";
  const { ws: maya } = h.openBrowser(room, "maya");
  const t = h.openTelnyx(room);
  h.telnyxStart(t);

  // Warm room while ringing: v is high (Date.now()), talk stays empty.
  const warmV = 1_700_000_000_000;
  const warm = h.control(room, { v: warmV, talk: [] });
  assert.equal(warm.body.ok, true);
  assert.equal(h.core.getRoom(room).v, warmV);

  // Answer control with a higher version sets talk.
  const answerV = warmV + 1;
  assert.equal(h.control(room, { v: answerV, talk: ["maya"] }).body.ok, true);
  assert.deepEqual(h.core.roomStats(h.core.getRoom(room)).talk, ["maya"]);
  maya.clearSent();

  // A slow warm arriving late with a lower version changes nothing.
  const lateWarm = h.control(room, { v: warmV, talk: [] });
  assert.equal(lateWarm.body.ignored, true);
  assert.equal(h.core.getRoom(room).v, answerV);
  assert.deepEqual(h.core.roomStats(h.core.getRoom(room)).talk, ["maya"]);
  assert.equal(maya.sent.length, 0);

  // End the room, then a late warm with an even higher version does not reopen it.
  assert.equal(h.control(room, { v: answerV + 1, talk: ["maya"], end: true }).body.ok, true);
  const afterEnd = h.core.getRoom(room);
  assert.equal(afterEnd.ended, true);
  const reopened = h.control(room, { v: warmV + 100, talk: [] });
  assert.equal(reopened.status, 200);
  assert.equal(reopened.body.ignored, true);
  assert.equal(reopened.body.reason, "ended");
  assert.equal(h.core.getRoom(room).ended, true);
  assert.equal(h.core.getRoom(room).v, answerV + 1);
  assert.deepEqual(h.core.roomStats(h.core.getRoom(room)).talk, ["maya"]);
});

test("no media passes before control talk staff, even when Telnyx is connected first", async () => {
  const h = makeHarness();
  const room = "call-premedia-1";
  const { ws: maya } = h.openBrowser(room, "maya");
  const t = h.openTelnyx(room);
  h.telnyxStart(t);
  assert.equal(h.core.getRoom(room).telnyxReady, true);
  assert.deepEqual(maya.lastState(), { t: "state", caller: "connected", mode: "none", peers: [], v: 0, gate: false });

  // No staff in talk yet: incoming audio reaches nobody, browser audio is dropped.
  h.telnyxMedia(t, payloadFor(11));
  assert.equal(maya.binarySent().length, 0);
  maya.clearSent();
  maya.recv(makeBrowserFrame({ seq: 1, clockMs: 20, payload: payloadFor(12) }), true);
  assert.ok(
    t.mediaPayloads().every((b) => !b.equals(payloadFor(12))),
    "no staff browser audio reaches the caller before talk",
  );
  assert.equal(h.core.roomStats(h.core.getRoom(room)).stats.droppedNotTalk, 1);

  // Control talk includes staff: media starts flowing both ways.
  h.control(room, { v: 1, talk: ["maya"] });
  t.clearSent();
  h.telnyxMedia(t, payloadFor(13));
  assert.equal(maya.binarySent().length, 1);
  maya.recv(makeBrowserFrame({ seq: 2, clockMs: 40, payload: payloadFor(14) }), true);
  const callerPayloads = t.mediaPayloads();
  assert.equal(callerPayloads.length, 1);
  assert.ok(callerPayloads[0].equals(boostStaffFrame(payloadFor(14))));
});

test("Telnyx socket accepted before first control/start", async () => {
  const h = makeHarness();
  const room = "call-early-telnyx-1";
  const t = h.openTelnyx(room);
  assert.equal(t.closed, null);
  assert.equal(h.core.getRoom(room).telnyxReady, false);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).telnyxConnected, true);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).telnyxReady, false);
  h.telnyxStart(t);
  assert.equal(h.core.getRoom(room).telnyxReady, true);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).telnyxConnected, true);
  assert.ok(h.appEvents.some((e) => e.body.event === "telnyx_connected" && e.validSig));
});

test("ring-time stream privacy: before Answer no caller frames reach staff and no staff frames reach the caller", async () => {
  const h = makeHarness();
  const room = "call-ring-privacy-1";
  const { ws: maya } = h.openBrowser(room, "maya");
  const t = h.openTelnyx(room);
  h.telnyxStart(t);

  // Ring-time warm control: stream is up, staff is not in talk yet.
  assert.equal(h.control(room, { v: 1000, talk: [], hold: false }).body.ok, true);
  maya.clearSent();
  for (let i = 0; i < 5; i += 1) h.telnyxMedia(t, payloadFor(20 + i));
  assert.equal(maya.binarySent().length, 0, "no caller frames reach the ringing staff browser");
  const roomStats = h.core.roomStats(h.core.getRoom(room)).stats;
  assert.equal(roomStats.rxMediaFrames, 5);
  assert.equal(roomStats.txFramesToBrowsers, 0);

  for (let i = 0; i < 7; i += 1) {
    maya.recv(makeBrowserFrame({ seq: i + 1, clockMs: 40 + i, payload: payloadFor(30 + i) }), true);
  }
  const staffPayloads = new Set(Array.from({ length: 7 }, (_, i) => payloadFor(30 + i).toString("hex")));
  const callerMedia = t.mediaPayloads();
  assert.ok(callerMedia.length > 0, "caller hears relay hold frames while ringing");
  assert.ok(
    callerMedia.every((b) => !staffPayloads.has(b.toString("hex"))),
    "no staff microphone frames reach the caller before Answer",
  );
  assert.equal(h.core.roomStats(h.core.getRoom(room)).stats.droppedNotTalk, 7);
  assert.equal(h.core.roomStats(h.core.getRoom(room)).stats.txMediaFrames, 0);
  assert.deepEqual(h.core.roomStats(h.core.getRoom(room)).talk, []);

  // Answer grants talk: frames count in both directions now.
  assert.equal(h.control(room, { v: 1001, talk: ["maya"], hold: false }).body.ok, true);
  t.clearSent();
  maya.clearSent();
  for (let i = 0; i < 2; i += 1) h.telnyxMedia(t, payloadFor(40 + i));
  assert.equal(maya.binarySent().length, 2);
  for (let i = 0; i < 3; i += 1) {
    maya.recv(makeBrowserFrame({ seq: 20 + i, clockMs: 100 + i, payload: payloadFor(50 + i) }), true);
  }
  const callerMediaAfter = t.mediaPayloads();
  assert.equal(
    callerMediaAfter.length,
    3,
    "staff audio reaches the caller after Answer",
  );
  assert.ok(callerMediaAfter.every((b, i) => b.equals(boostStaffFrame(payloadFor(50 + i)))));
  assert.equal(h.core.roomStats(h.core.getRoom(room)).stats.txMediaFrames, 3);
});

test("relay restart while ringing and just after Answer: no pre-Answer leak, talk restored on replay", async () => {
  const room = "call-relay-restart-1";

  // Ringing before restart: silent room.
  const before = makeHarness();
  const { ws: mayaBefore } = before.openBrowser(room, "maya");
  const tBefore = before.openTelnyx(room);
  before.telnyxStart(tBefore);
  assert.equal(before.control(room, { v: 1000, talk: [] }).body.ok, true);
  before.telnyxMedia(tBefore, payloadFor(60));
  assert.equal(mayaBefore.binarySent().length, 0);

  // Relay process restarts while the caller is still ringing. A fresh room
  // has no talk permission until the site sends one.
  const during = makeHarness();
  const { ws: mayaDuring } = during.openBrowser(room, "maya");
  const tDuring = during.openTelnyx(room);
  during.telnyxStart(tDuring);
  assert.ok(during.appEvents.some((e) => e.body.event === "staff_connected"));
  assert.ok(during.appEvents.some((e) => e.body.event === "telnyx_connected"));
  mayaDuring.clearSent();

  // Even with the fresh stream connected, nobody is in talk yet: zero frames pass.
  for (let i = 0; i < 4; i += 1) during.telnyxMedia(tDuring, payloadFor(61 + i));
  assert.equal(mayaDuring.binarySent().length, 0);
  for (let i = 0; i < 3; i += 1) {
    mayaDuring.recv(makeBrowserFrame({ seq: i + 1, clockMs: 10 + i, payload: payloadFor(70 + i) }), true);
  }
  const preStaff = new Set([0, 1, 2].map((i) => payloadFor(70 + i).toString("hex")));
  assert.ok(
    tDuring.mediaPayloads().every((b) => !preStaff.has(b.toString("hex"))),
    "no pre-Answer staff frames reach the caller",
  );
  assert.equal(during.core.roomStats(during.core.getRoom(room)).stats.txMediaFrames, 0);
  assert.equal(during.core.roomStats(during.core.getRoom(room)).stats.droppedNotTalk, 3);

  // Site replays the silent control while still ringing: still zero staff frames.
  assert.equal(during.control(room, { v: 1001, talk: [] }).body.ok, true);
  during.telnyxMedia(tDuring, payloadFor(65));
  mayaDuring.recv(makeBrowserFrame({ seq: 9, clockMs: 90, payload: payloadFor(66) }), true);
  assert.equal(mayaDuring.binarySent().length, 0);
  assert.ok(tDuring.mediaPayloads().every((b) => !b.equals(payloadFor(66))));
  assert.equal(during.core.roomStats(during.core.getRoom(room)).stats.txMediaFrames, 0);

  // Answer control opens talk: frames flow both ways.
  assert.equal(during.control(room, { v: 1002, talk: ["maya"] }).body.ok, true);
  tDuring.clearSent();
  mayaDuring.clearSent();
  during.telnyxMedia(tDuring, payloadFor(67));
  mayaDuring.recv(makeBrowserFrame({ seq: 10, clockMs: 100, payload: payloadFor(68) }), true);
  assert.equal(mayaDuring.binarySent().length, 1);
  assert.equal(tDuring.mediaPayloads().length, 1);
  assert.ok(tDuring.mediaPayloads()[0].equals(boostStaffFrame(payloadFor(68))));

  // Telnyx socket reconnect just after Answer on the same relay room: the
  // media is reattached and frames still flow to staff.
  tDuring.remoteClose(1006);
  assert.ok(during.appEvents.some((e) => e.body.event === "telnyx_lost"));
  const tReconnected = during.openTelnyx(room);
  during.telnyxStart(tReconnected);
  mayaDuring.clearSent();
  during.telnyxMedia(tReconnected, payloadFor(69));
  assert.equal(mayaDuring.binarySent().length, 1);
  // The site replay after telnyx_connected is accepted and keeps talk.
  assert.equal(during.control(room, { v: 1003, talk: ["maya"], hold: false }).body.ok, true);
  assert.deepEqual(during.core.roomStats(during.core.getRoom(room)).talk, ["maya"]);

  // Relay restarts again just after Answer. A fresh room has no talk until the
  // site replay arrives, so no frame may leak in the gap.
  const after = makeHarness();
  const { ws: mayaAfter } = after.openBrowser(room, "maya");
  const tAfter = after.openTelnyx(room);
  after.telnyxStart(tAfter);
  mayaAfter.clearSent();
  after.telnyxMedia(tAfter, payloadFor(80));
  assert.equal(mayaAfter.binarySent().length, 0);
  mayaAfter.recv(makeBrowserFrame({ seq: 1, clockMs: 10, payload: payloadFor(81) }), true);
  assert.ok(tAfter.mediaPayloads().every((b) => !b.equals(payloadFor(81))), "no staff frame reaches caller before replay");
  assert.equal(after.core.roomStats(after.core.getRoom(room)).stats.txMediaFrames, 0);

  // Site replay restores talk after reconnect: frames flow both ways again.
  assert.equal(after.control(room, { v: 1004, talk: ["maya"], hold: false }).body.ok, true);
  tAfter.clearSent();
  mayaAfter.clearSent();
  after.telnyxMedia(tAfter, payloadFor(82));
  mayaAfter.recv(makeBrowserFrame({ seq: 2, clockMs: 20, payload: payloadFor(83) }), true);
  assert.equal(mayaAfter.binarySent().length, 1);
  assert.equal(tAfter.mediaPayloads().length, 1);
  assert.ok(tAfter.mediaPayloads()[0].equals(boostStaffFrame(payloadFor(83))));
});

test("relay restart restores persisted room state, rejects reused JTI, and posts one telnyx_lost", async () => {
  const room = "call-relay-persist-1";
  const storage = new Map();
  const appEvents = [];
  const secret = crypto.randomBytes(32).toString("hex");
  let nowMs = 1_800_000_000_000;
  const now = () => nowMs;
  const shared = { secret, storage, appEvents, now };

  const before = makeHarness(shared);
  const { ws: mayaBefore, token: mayaToken, payload: mayaPayload } = before.openBrowser(room, "maya", { jti: "jti-before-restart" });
  const tBefore = before.openTelnyx(room);
  before.telnyxStart(tBefore);
  assert.equal(before.control(room, { v: 5, talk: ["maya"], hold: false }).body.ok, true);
  mayaBefore.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: payloadFor(4) }), true);
  const firstAt = before.core.roomStats(before.core.getRoom(room)).stats.firstStaffFrameToCallerAt;
  assert.equal(typeof firstAt, "number");
  assert.equal(before.control(room, { v: 6, talk: ["maya"], hold: false }).body.ok, true);
  const saved = storage.get(room);
  assert.ok(saved, "room state persisted");
  assert.equal(saved.v, 6);
  assert.deepEqual(saved.talk, ["maya"]);
  assert.equal(saved.hold, false);
  assert.equal(saved.firstStaffFrameToCallerAt, firstAt);
  assert.ok(saved.usedJtis.some(([jti, exp]) => jti === mayaPayload.jti && exp === mayaPayload.exp));
  await sleep(5);
  assert.equal(appEvents.filter((e) => e.body.event === "telnyx_lost").length, 0, "no lost event before restart");

  // Actor restart: same storage, fresh core. The old sockets are gone.
  const after = makeHarness(shared);
  const restored = after.core.getRoom(room);
  const restoredStats = after.core.roomStats(restored);
  assert.equal(restoredStats.v, 6);
  assert.deepEqual(restoredStats.talk, ["maya"]);
  assert.equal(restoredStats.hold, false);
  assert.equal(restoredStats.stats.firstStaffFrameToCallerAt, firstAt, "first staff frame time restored");
  assert.equal(restoredStats.telnyxConnected, false, "restored room has no live sockets");
  assert.equal(restoredStats.browsers.length, 0);
  assert.equal(restored.ended, false);
  assert.ok(restored.knownStaff.has("maya"));
  assert.ok(restored.usedJtis.has(mayaPayload.jti), "used JTI restored");
  await sleep(5);
  assert.equal(appEvents.filter((e) => e.body.event === "telnyx_lost").length, 1, "restart posts one telnyx_lost");
  assert.equal(storage.get(room).liveTelnyx, false, "lost event persisted as handled");

  // A token used before the restart is rejected while unexpired.
  const reuse = after.core.checkBrowser({ roomId: room, token: mayaToken, nowSec: Math.floor(now() / 1000) });
  assert.equal(reuse.ok, false);
  assert.equal(reuse.reason, "reused_token");

  // A second restart does not post a duplicate telnyx_lost.
  const third = makeHarness(shared);
  third.core.getRoom(room);
  await sleep(5);
  assert.equal(appEvents.filter((e) => e.body.event === "telnyx_lost").length, 1);

  // Browser and Telnyx reconnect with a fresh token: restored talk works
  // without waiting for a control replay.
  const { ws: mayaAfter } = third.openBrowser(room, "maya", { jti: "jti-after-restart" });
  const tAfter = third.openTelnyx(room);
  third.telnyxStart(tAfter);
  mayaAfter.clearSent();
  tAfter.clearSent();
  third.telnyxMedia(tAfter, payloadFor(90));
  assert.equal(mayaAfter.binarySent().length, 1);
  mayaAfter.recv(makeBrowserFrame({ seq: 1, clockMs: 10, payload: payloadFor(91) }), true);
  assert.equal(tAfter.mediaPayloads().length, 1);
  // Staff gain (+3 dB limiter) applies to every staff voice frame, including
  // after a relay restart; the earlier restart test asserts the same rule.
  assert.ok(tAfter.mediaPayloads()[0].equals(boostStaffFrame(payloadFor(91))));
  assert.equal(third.control(room, { v: 7, talk: ["maya"], hold: false }).body.ok, true);
  assert.equal(third.control(room, { v: 8, talk: [], hold: true }).body.ok, true);

  // After the token expires, a later restart prunes its JTI; verification
  // rejects the token as expired rather than reused. Hold state is restored.
  nowMs += 120_000;
  const later = makeHarness(shared);
  const laterRoom = later.core.getRoom(room);
  assert.equal(laterRoom.usedJtis.size, 0, "expired JTI pruned on restore");
  const laterStats = later.core.roomStats(laterRoom);
  assert.equal(laterStats.v, 8);
  assert.equal(laterStats.hold, true);
  assert.deepEqual(laterStats.talk, []);
  assert.equal(laterStats.stats.firstStaffFrameToCallerAt, firstAt, "first staff frame time survives later restart");
  const expired = later.core.checkBrowser({ roomId: room, token: mayaToken, nowSec: Math.floor(now() / 1000) });
  assert.equal(expired.ok, false);
  assert.equal(expired.reason, "expired_token");
  assert.equal(later.control(room, { v: 9, talk: ["maya"], hold: false }).body.ok, true);
});

test("relay restart keeps an ended room ended and posts no telnyx_lost", async () => {
  const room = "call-relay-persist-ended-1";
  const storage = new Map();
  const appEvents = [];
  const secret = crypto.randomBytes(32).toString("hex");
  const shared = { secret, storage, appEvents };

  const before = makeHarness(shared);
  before.openBrowser(room, "maya", { jti: "jti-ended-before" });
  const tBefore = before.openTelnyx(room);
  before.telnyxStart(tBefore);
  assert.equal(before.control(room, { v: 1, talk: ["maya"] }).body.ok, true);
  assert.equal(before.control(room, { v: 2, end: true }).body.ok, true);
  assert.equal(storage.get(room).ended, true);

  const after = makeHarness(shared);
  const restored = after.core.getRoom(room);
  assert.equal(restored.ended, true);
  assert.equal(after.core.roomStats(restored).ended, true);
  await sleep(5);
  assert.equal(appEvents.filter((e) => e.body.event === "telnyx_lost").length, 0);

  const lateBrowser = new FakeWs();
  after.core.attachBrowser(room, lateBrowser, {
    user: "maya", name: "maya", tab: "tab-1", jti: "jti-ended-after", exp: Math.floor(Date.now() / 1000) + 60,
  });
  assert.equal(lateBrowser.closed.code, 4000);
  const ignored = after.core.applyControl(room, { v: 3, talk: ["maya"], consult: [], listen: [], hold: false, end: false });
  assert.equal(ignored.status, 200);
  assert.equal(ignored.body.ignored, true);
  assert.equal(ignored.body.reason, "ended");
});
