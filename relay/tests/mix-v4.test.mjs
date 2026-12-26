// MIX.md v4 relay tests: hearing table, straight path, mixed clock, gates,
// outside guard, validation, renew/takeover, hold/purge. Fake sockets only.
import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { RelayCore } from "../src/core.mjs";
import {
  makeBrowserToken, makeBrowserFrame, signControlHeaders, verifyControlHeaders,
  mixUlawFrames, encodeUlawInt16, ulawFrameToPcm, MAX_LISTENER_VOICES,
} from "../src/contract.mjs";
import {
  sourcesFor, isOutsideGuardMove, createMixState, tick, reconcile, pushFrame,
  guardToneFrame, isCallerHeld, outsideHoldActive, FRAME_MS, PREFILL_FRAMES,
  MAX_SOURCE_FRAMES, MAX_FRAME_AGE_MS, GATE_RETRY_MS, GATE_RETRIES,
  OUTSIDE_GUARD_MS,
} from "../src/mix.mjs";
import { boostStaffFrame } from "../src/staff-gain.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

class FakeWs {
  constructor() { this.readyState = 1; this.bufferedAmount = 0; this.sent = []; this.closed = null; this.handlers = {}; }
  on(e, fn) { (this.handlers[e] ||= []).push(fn); return this; }
  emit(e, ...a) { for (const fn of this.handlers[e] || []) fn(...a); }
  send(d, o) { if (this.readyState !== 1) throw new Error("send on closed"); this.sent.push({ data: Buffer.isBuffer(d) ? Buffer.from(d) : d, binary: Boolean(o && o.binary) }); }
  close(code, reason) { if (this.readyState !== 1) return; this.readyState = 3; this.closed = { code, reason }; this.emit("close", code, reason); }
  remoteClose(code = 1006) { if (this.readyState !== 1) return; this.readyState = 3; this.emit("close", code); }
  recv(d, bin = false) { this.emit("message", d, bin); }
  recvJson(o) { this.recv(typeof o === "string" ? o : JSON.stringify(o), false); }
  textSent() { return this.sent.filter((s) => !s.binary).map((s) => { try { return JSON.parse(String(s.data)); } catch { return String(s.data); } }); }
  binarySent() { return this.sent.filter((s) => s.binary).map((s) => s.data); }
  mediaSent() { return this.textSent().filter((m) => m && m.event === "media").map((m) => Buffer.from(m.media.payload, "base64")); }
  clearSent() { this.sent.length = 0; }
  lastState() { const s = this.textSent().filter((m) => m && m.t === "state"); return s.length ? s[s.length - 1] : null; }
}

function payloadFor(n) {
  const b = Buffer.alloc(160);
  for (let i = 0; i < 160; i++) b[i] = (n * 31 + i * 7) & 0xff;
  return b;
}

function clipFrames(fill, count) {
  return Buffer.concat(Array.from({ length: count }, (_, i) => Buffer.alloc(160, (fill + i * 7) & 0xff)));
}

function framesOf(buffer) {
  const out = [];
  for (let offset = 0; offset < buffer.length; offset += 160) out.push(buffer.subarray(offset, offset + 160));
  return out;
}

function makeClipClock() {
  const intervals = new Map();
  let seq = 0;
  return {
    intervals,
    setInterval(fn, ms) {
      const handle = { id: ++seq, fn, ms, cleared: false };
      intervals.set(handle.id, handle);
      return handle;
    },
    clearInterval(handle) {
      if (handle) handle.cleared = true;
      intervals.delete(handle?.id);
    },
    tick() {
      for (const [id, handle] of [...intervals]) if (intervals.has(id)) handle.fn();
    },
    get size() { return intervals.size; },
  };
}

function makeHarness(opts = {}) {
  const secret = crypto.randomBytes(32).toString("hex");
  const appEvents = [];
  const fetchImpl = async (url, opts) => {
    const check = verifyControlHeaders(secret, opts.headers["x-cc-ts"], opts.headers["x-cc-sig"], opts.body);
    appEvents.push({ url, body: JSON.parse(opts.body), validSig: check.ok });
    return { ok: true };
  };
  const core = new RelayCore({ secret, appUrl: "https://app.test", log: () => {}, fetchImpl, ...opts });
  let jti = 0;
  let v = 0;
  const nowSec = () => Math.floor(Date.now() / 1000);
  function browserToken(room, user, overrides = {}) {
    jti += 1;
    return makeBrowserToken(secret, {
      room, user, name: overrides.name || user, tab: overrides.tab || "tab-1",
      exp: overrides.exp ?? nowSec() + 60, jti: overrides.jti || `jti-${jti}`,
      ...(overrides.renew ? { renew: true } : {}),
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
  function openTelnyx(room, meta = {}) {
    const ws = new FakeWs();
    core.attachTelnyx(room, ws, { streamUrl: `wss://relay.test/v1/telnyx/${room}`, ...meta });
    return ws;
  }
  function openOutside(room) {
    const ws = openTelnyx(room, {
      streamUrl: `wss://relay.test/v1/telnyx/${room}?stream=@outside&exp=1&k=2`,
    });
    telnyxStart(ws);
    return ws;
  }
  function control(room, body = {}) {
    if (body.v == null) v += 1;
    if (body.v == null) body = { ...body, v };
    return core.applyControl(room, {
      hold: false, end: false, talk: [], consult: [], listen: [], coach: [], gate: [], say: [], rec: null, ...body,
    });
  }
  function telnyxStart(ws) { ws.recvJson({ event: "start", start: { media_format: { encoding: "PCMU", sample_rate: 8000 } } }); }
  function telnyxMedia(ws, payload) { ws.recvJson({ event: "media", media: { payload: payload.toString("base64") } }); }
  const roomOf = (id) => core.getRoom(id);
  const statsOf = (id) => core.roomStats(core.getRoom(id)).stats;
  const eventsOf = (id, name) => appEvents.filter((e) => e.body.room === id && (!name || e.body.event === name));
  return { core, secret, appEvents, browserToken, openBrowser, openTelnyx, openOutside, control, telnyxStart, telnyxMedia, roomOf, statsOf, eventsOf };
}

function browserRoom(users = ["maya"], extra = {}) {
  const ws = new Map();
  const browsers = new Map();
  for (const u of users) {
    const s = new FakeWs();
    ws.set(u, s);
    browsers.set(u, { user: u, ws: s, connected: true, muted: false });
  }
  return { talk: new Set(), consult: new Set(), listen: new Set(), coach: new Map(), hold: false, gate: new Map(), browsers, ...extra };
}

function fakeCaller(room, open = true) {
  room.telnyx = open ? { ws: { readyState: 1 } } : null;
  room.telnyxReady = open;
  return room;
}

test("MIX table: sourcesFor rows and caller hold rule", () => {
  const A = "agt_a", B = "agt_b", S = "agt_sup", K = "agt_sup2", O = "@outside";

  // Straight talk:[A]
  let r = fakeCaller(browserRoom([A]));
  r.talk = new Set([A]);
  assert.deepEqual(sourcesFor(r, "@caller"), [A]);
  assert.deepEqual(sourcesFor(r, A), ["@caller"]);
  r.listen = new Set([S]); r.browsers.set(S, { user: S, ws: { readyState: 1 }, connected: true });
  assert.deepEqual(sourcesFor(r, S), ["@caller", A]);
  r.coach = new Map([[K, new Set([A])]]);
  r.browsers.set(K, { user: K, ws: { readyState: 1 }, connected: true });
  assert.deepEqual(sourcesFor(r, A), ["@caller", K]);
  assert.deepEqual(sourcesFor(r, "@caller"), [A]);

  // Hold: nobody hears anything, caller sources empty.
  r = fakeCaller(browserRoom([A]));
  r.hold = true;
  r.listen = new Set([S]); r.browsers.set(S, { user: S, ws: { readyState: 1 }, connected: true });
  assert.deepEqual(sourcesFor(r, "@caller"), []);
  assert.deepEqual(sourcesFor(r, A), []);
  assert.deepEqual(sourcesFor(r, S), []);

  // Consult A+B with coach K to A: A hears B+K, B hears A, S hears A+B (no caller), K hears A+B.
  r = fakeCaller(browserRoom([A, B, S, K]));
  r.hold = true; r.consult = new Set([A, B]); r.listen = new Set([S]);
  r.coach = new Map([[K, new Set([A])]]);
  assert.deepEqual(sourcesFor(r, "@caller"), []);
  assert.deepEqual(new Set(sourcesFor(r, A)), new Set([B, K]));
  assert.deepEqual(sourcesFor(r, B), [A]);
  assert.deepEqual(new Set(sourcesFor(r, S)), new Set([A, B, K]));
  assert.deepEqual(sourcesFor(r, K), [A, B]);
  // K is heard by its to target A, and by listener S (all coach voices), never by B or caller.
  assert.ok(!sourcesFor(r, B).includes(K));
  assert.ok(!sourcesFor(r, "@caller").includes(K));
  assert.ok(sourcesFor(r, S).includes(K));

  // Consult outside [A,@outside] hold: A hears outside, outside hears A, S hears A+O.
  r = fakeCaller(browserRoom([A, S]));
  r.hold = true; r.consult = new Set([A, O]);
  r.outside = { ws: { readyState: 1 }, ready: true, hasMedia: true };
  r.listen = new Set([S]);
  assert.deepEqual(sourcesFor(r, A), [O]);
  assert.deepEqual(sourcesFor(r, O), [A]);
  assert.deepEqual(sourcesFor(r, S), [A, O]);
  assert.deepEqual(sourcesFor(r, "@caller"), []);

  // Three-way bring in talk:[A,B,@outside]: caller A+B+O, outside caller+A+B, A caller+B+O, S caller+A+B+O, K same.
  r = fakeCaller(browserRoom([A, B, S, K]));
  r.talk = new Set([A, B, O]);
  r.outside = { ws: { readyState: 1 }, ready: true, hasMedia: true };
  r.listen = new Set([S]); r.coach = new Map([[K, new Set([B])]]);
  assert.deepEqual(new Set(sourcesFor(r, "@caller")), new Set([A, B, O]));
  assert.deepEqual(new Set(sourcesFor(r, O)), new Set(["@caller", A, B]));
  assert.deepEqual(new Set(sourcesFor(r, A)), new Set(["@caller", B, O]));
  assert.deepEqual(new Set(sourcesFor(r, B)), new Set(["@caller", A, O, K]));
  assert.deepEqual(new Set(sourcesFor(r, S)), new Set(["@caller", A, B, O, K]));
  assert.deepEqual(new Set(sourcesFor(r, K)), new Set(["@caller", A, B, O]));
  assert.ok(!sourcesFor(r, "@caller").includes(S));
  assert.ok(!sourcesFor(r, O).includes(K));

  // Outside in no list while connected: sources empty (relay hold frames handled in core).
  r = fakeCaller(browserRoom([A]));
  r.talk = new Set([A]);
  r.outside = { ws: { readyState: 1 }, ready: true, hasMedia: true };
  assert.deepEqual(sourcesFor(r, O), []);

  // Outside guard: caller sources exclude outside -> hold; listener still hears caller+O.
  r = fakeCaller(browserRoom([S]));
  r.talk = new Set([O]);
  r.outside = { ws: { readyState: 1 }, ready: true, hasMedia: true, guardUntil: 1000 };
  r.listen = new Set([S]);
  assert.deepEqual(sourcesFor(r, "@caller", 500), []);
  assert.deepEqual(new Set(sourcesFor(r, S, 500)), new Set(["@caller", O]));

  // Coach only talk:[A], coach K to A: A hears caller+K; K hears caller+A; S hears caller+A+K.
  r = fakeCaller(browserRoom([A, S, K]));
  r.talk = new Set([A]); r.listen = new Set([S]);
  r.coach = new Map([[K, new Set([A])]]);
  assert.deepEqual(new Set(sourcesFor(r, A)), new Set(["@caller", K]));
  assert.deepEqual(new Set(sourcesFor(r, K)), new Set(["@caller", A]));
  assert.deepEqual(new Set(sourcesFor(r, S)), new Set(["@caller", A, K]));
  assert.deepEqual(sourcesFor(r, "@caller"), [A]);

  // Gated user B: MIX.md line 28 and table row 51. Until B confirms, B is not
  // forwarded to anyone (caller, outside, listener, coach) and B does not hear
  // the caller. After confirm the row 51/53 hearing applies.
  r = fakeCaller(browserRoom([B, S]));
  r.talk = new Set([B]); r.listen = new Set([S]); r.gate = new Map([[B, 5]]);
  r.outside = { ws: { readyState: 1 }, ready: true, hasMedia: true };
  assert.deepEqual(sourcesFor(r, "@caller"), []);
  assert.deepEqual(sourcesFor(r, B), []);
  assert.deepEqual(new Set(sourcesFor(r, S)), new Set(["@caller"]));
  r.talk = new Set([B, O]);
  assert.ok(!sourcesFor(r, O).includes(B));
  assert.ok(!sourcesFor(r, B).includes("@caller"));
  r.gate.delete(B);
  assert.deepEqual(new Set(sourcesFor(r, "@caller")), new Set([B, O]));
  assert.deepEqual(new Set(sourcesFor(r, B)), new Set(["@caller", O]));
  assert.deepEqual(new Set(sourcesFor(r, S)), new Set(["@caller", B, O]));

  // Muted still hears; muted only affects ingress in core.

  // Outside sent straight / guard state helper
  assert.equal(isOutsideGuardMove({ consult: new Set([O]), talk: new Set() }, { talk: new Set([O]), consult: new Set() }), true);
  assert.equal(isOutsideGuardMove({ consult: new Set(), talk: new Set() }, { talk: new Set([O]), consult: new Set() }), false);
});

test("validation: strict 400 leaves room unchanged; lenient warnings drop only bad entries", () => {
  const h = makeHarness();
  const room = "mix-validation";
  const { ws: maya } = h.openBrowser(room, "maya");
  const { ws: luis } = h.openBrowser(room, "luis");
  const { ws: priya } = h.openBrowser(room, "priya");
  const t = h.openTelnyx(room); h.telnyxStart(t);

  // Strict failures.
  const bad = [
    [{ hold: true, talk: ["maya"] }, "hold_with_talk"],
    [{ talk: ["maya"], consult: ["maya"] }, "id_in_talk_and_consult"],
    [{ talk: ["ghost"] }, "unknown_talk_id"],
    [{ consult: ["ghost"] }, "unknown_consult_id"],
    [{ talk: ["maya", "luis", "priya"] }, "too_many_talk"],
    [{ talk: ["@caller"] }, "unknown_talk_id"],
  ];
  for (const [body, error] of bad) {
    const res = h.core.applyControl(room, { v: 10, hold: false, end: false, talk: [], consult: [], listen: [], coach: [], say: [], rec: null, ...body });
    assert.equal(res.status, 400, error);
    assert.deepEqual(res.body, { ok: false, error });
  }
  assert.equal(h.roomOf(room).v, 0);
  assert.deepEqual([...h.roomOf(room).talk], []);
  assert.equal(maya.lastState().v, 0);

  // Two staff plus outside allowed.
  const ok3 = h.control(room, { v: 11, talk: ["maya", "luis", "@outside"] });
  assert.equal(ok3.status, 200);
  assert.equal(ok3.body.ok, true);
  assert.equal(ok3.body.v, 11);

  // Lenient: bad entries dropped with warnings, rest applied.
  const res = h.control(room, {
    v: 12, hold: true, talk: [], consult: ["maya", "luis"],
    listen: ["ghost", "maya", "priya"],
    coach: [
      { by: "ghost", to: ["maya"] },
      { by: "maya", to: ["luis"] },
      { by: "priya", to: ["ghost"] },
      { by: "priya", to: ["maya"] },
      { by: "priya", to: ["luis"] },
    ],
    say: ["recording_notice"], rec: "rec_1",
  });
  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.warnings.includes("say_unsupported"), false, "say clips are played now, not warnings");
  assert.ok(res.body.warnings.includes("rec_unsupported"));
  assert.ok(res.body.warnings.some((w) => w.startsWith("listen_unknown:ghost")));
  assert.ok(res.body.warnings.some((w) => w.startsWith("self_hear:maya")));
  assert.ok(res.body.warnings.some((w) => w.startsWith("coach_unknown:ghost")));
  assert.ok(res.body.warnings.some((w) => w.startsWith("coach_in_talk_or_consult:maya")));
  assert.ok(res.body.warnings.some((w) => w.startsWith("duplicate_coach:priya")));
  assert.ok(res.body.warnings.some((w) => w.startsWith("coach_to_not_staff:ghost")));
  const r = h.roomOf(room);
  assert.deepEqual([...r.consult].sort(), ["luis", "maya"]);
  assert.deepEqual([...r.listen], ["priya"]);
  assert.deepEqual([...r.coach.get("priya")].sort(), ["maya"]);
  assert.equal(r.rec, "rec_1");
  assert.deepEqual(r.say, ["recording_notice"]);
  assert.equal(res.body.rec, "rec_1");
  assert.ok(maya.lastState().mode === "consult");

  // Lower/equal v ignored; reply ok+ignored, state unchanged.
  const beforeV = r.v;
  const stale = h.control(room, { v: 12, talk: ["priya"] });
  assert.equal(stale.status, 200);
  assert.equal(stale.body.ok, true);
  assert.equal(stale.body.ignored, true);
  assert.equal(stale.body.v, beforeV);
  assert.deepEqual([...h.roomOf(room).talk], []);
  const lower = h.control(room, { v: 11, talk: ["priya"] });
  assert.equal(lower.body.ignored, true);

  // Bad body while room ahead still 400 and changes nothing.
  const badLate = h.core.applyControl(room, { v: 99, hold: true, talk: ["maya"] });
  assert.equal(badLate.status, 400);
  assert.equal(h.roomOf(room).v, beforeV);

  // Listener over 5 voices warning: caller + 2 talk staff + outside + 2 consult = 6.
  const sam = h.openBrowser(room, "sam").ws;
  sam.clearSent();
  const sup = h.openBrowser(room, "sup").ws;
  sup.clearSent();
  const over = h.control(room, { v: 13, talk: ["maya", "luis", "@outside"], consult: ["priya", "sam"], listen: ["sup"], coach: [] });
  assert.equal(over.status, 200);
  assert.ok(over.body.warnings.some((w) => w.startsWith("listener_over_limit:sup")), JSON.stringify(over.body.warnings));
  assert.deepEqual([...h.roomOf(room).listen], []);
});

test("control reply lists sockets (browsers and outside), rec echo, and state shape v/gate", () => {
  const h = makeHarness();
  const room = "mix-reply";
  const { ws: maya } = h.openBrowser(room, "maya");
  assert.deepEqual(maya.lastState(), { t: "state", caller: "waiting", mode: "none", peers: [], v: 0, gate: false });
  const t = h.openTelnyx(room); h.telnyxStart(t);
  const out = h.openOutside(room);
  const first = h.control(room, { v: 5, hold: true });
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.sockets.map((s) => s.user).sort(), ["@outside", "maya"].sort());
  assert.ok(first.body.sockets.every((s) => typeof s.socket === "number"));
  const mayaSocket = first.body.sockets.find((s) => s.user === "maya").socket;
  assert.equal(mayaSocket, 1);

  // New browser gets increasing socket number in the room.
  const { ws: luis } = h.openBrowser(room, "luis");
  assert.deepEqual(luis.lastState(), { t: "state", caller: "connected", mode: "hold", peers: [{ user: "maya", name: "maya" }], v: 5, gate: false });
  const second = h.control(room, { v: 6, hold: true });
  assert.equal(second.body.sockets.find((s) => s.user === "luis").socket, 1);
  assert.equal(second.body.rec, null);
  assert.equal(second.body.warnings, undefined);

  // app event user_live carries v; staff_connected carries socket.
  const conn = h.eventsOf(room, "staff_connected").find((e) => e.body.user === "luis");
  assert.equal(conn.body.socket, 1);
  const live0 = h.control(room, { v: 7, talk: ["maya"], hold: false });
  assert.equal(live0.status, 200);
  const live = h.eventsOf(room, "user_live");
  assert.equal(live.length, 1);
  assert.equal(live[0].body.user, "maya");
  assert.equal(live[0].body.v, 7);
  assert.equal(live[0].validSig, true);
  assert.ok(maya.lastState().gate === false && maya.lastState().v === 7);
});

test("straight path: 0 mixes, 0 added delay; browser<->caller pass immediately", async () => {
  const h = makeHarness();
  const room = "mix-straight";
  const { ws: maya } = h.openBrowser(room, "maya");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  h.control(room, { v: 1, talk: ["maya"] });
  await sleep(50);
  const s0 = h.statsOf(room);
  assert.equal(s0.mixCount, 0);
  assert.equal(s0.mixedListeners, 0);

  maya.clearSent(); t.clearSent();
  const p1 = payloadFor(1);
  h.telnyxMedia(t, p1);
  assert.equal(maya.binarySent().length, 1);
  assert.ok(maya.binarySent()[0].subarray(8).equals(p1));
  maya.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: payloadFor(2) }), true);
  const media = t.mediaSent();
  assert.equal(media.length, 1);
  assert.ok(media[0].equals(boostStaffFrame(payloadFor(2))));
  await sleep(60);
  const s1 = h.statsOf(room);
  assert.equal(s1.mixCount, 0);
  assert.equal(s1.mixedListeners, 0);
  assert.ok(h.roomOf(room).mixTimer == null, "no mix timer for straight call");
});

function payloadKey(buf) { return buf.toString("hex"); }

function mixedRoom(extra = {}) {
  const room = browserRoom(["a"], extra);
  room.browsers.set("s", { user: "s", ws: { readyState: 1 }, connected: true });
  room.browsers.set("b", { user: "b", ws: { readyState: 1 }, connected: true });
  fakeCaller(room);
  return room;
}

test("mixed queues: prefill 2, cap 3 drop oldest, stale >40ms dropped, missing source never blocks", () => {
  // Listener S hears caller + A (2 sources -> mixed).
  let room = mixedRoom();
  room.talk = new Set(["a"]);
  room.listen = new Set(["s"]);
  reconcile(room, 0);
  // One frame from each source: prefill is not met, tick sends silence.
  pushFrame(room, "@caller", payloadFor(1), 0);
  pushFrame(room, "a", payloadFor(2), 0);
  let out = tick(room, 0).find((d) => d.listener === "s").frame;
  assert.ok(out.every((b) => b === 0xff), "prefill held both sources -> silence");
  // Second frame each: playout starts and mixes oldest frames.
  pushFrame(room, "@caller", payloadFor(3), 0);
  pushFrame(room, "a", payloadFor(4), 0);
  out = tick(room, 0).find((d) => d.listener === "s").frame;
  assert.ok(out.equals(mixUlawFrames([payloadFor(1), boostStaffFrame(payloadFor(2))])));

  // Cap 3 drops oldest: 5 caller frames keep 3,4,5 (two dropped).
  room = mixedRoom();
  room.talk = new Set(["a"]);
  room.listen = new Set(["s"]);
  reconcile(room, 0);
  for (let n = 1; n <= 5; n++) pushFrame(room, "@caller", payloadFor(n), 0);
  assert.equal(room.mix.queues.get("s").get("@caller").frames.length, MAX_SOURCE_FRAMES);
  assert.equal(room.mix.droppedStale, 2);
  pushFrame(room, "a", payloadFor(10), 0);
  pushFrame(room, "a", payloadFor(11), 0);
  out = tick(room, 0).find((d) => d.listener === "s").frame;
  assert.ok(out.equals(mixUlawFrames([payloadFor(3), boostStaffFrame(payloadFor(10))])));
  // Source A's second frame mixes next; then A is empty and caller's remaining
  // frame still plays alone (missing source never blocks the other).
  out = tick(room, 0).find((d) => d.listener === "s").frame;
  assert.ok(out.equals(mixUlawFrames([payloadFor(4), boostStaffFrame(payloadFor(11))])));
  out = tick(room, 0).find((d) => d.listener === "s").frame;
  assert.ok(out.equals(payloadFor(5)));
  out = tick(room, 0).find((d) => d.listener === "s").frame;
  assert.ok(out.every((b) => b === 0xff), "empty source yields silence for that source");

  // Age >40 ms is dropped; age ==40 ms is still valid.
  room = mixedRoom();
  room.talk = new Set(["a"]);
  room.listen = new Set(["s"]);
  reconcile(room, 0);
  pushFrame(room, "@caller", payloadFor(20), 0);
  pushFrame(room, "@caller", payloadFor(21), 20);
  pushFrame(room, "a", payloadFor(22), 0);
  pushFrame(room, "a", payloadFor(23), 20);
  // At t=70 all four are older than 40 ms -> all stale, one empty tick.
  out = tick(room, 70).find((d) => d.listener === "s").frame;
  assert.ok(out.every((b) => b === 0xff));
  assert.equal(room.mix.droppedStale, 4);
  // Fresh queues, age exactly 40 accepted.
  room.mix.queues.clear();
  pushFrame(room, "@caller", payloadFor(24), 0);
  pushFrame(room, "@caller", payloadFor(25), 20);
  pushFrame(room, "a", payloadFor(26), 0);
  pushFrame(room, "a", payloadFor(27), 20);
  out = tick(room, 40).find((d) => d.listener === "s").frame;
  assert.ok(out.equals(mixUlawFrames([payloadFor(24), boostStaffFrame(payloadFor(26))])));
});

test("probe: mixed listeners add 20-40 ms (about 30), straight path adds 0 ms", () => {
  // 3-person call: A hears caller + B (mixed). Only caller sends so output
  // payload identifies the caller frame's arrival time.
  for (const offset of [0, 10, 19]) {
    const room = mixedRoom();
    room.talk = new Set(["a", "b"]);
    reconcile(room, 0);
    const frames = 24;
    const arrival = new Map();
    for (let k = 0; k < frames; k++) {
      const p = payloadFor(100 + k);
      arrival.set(payloadKey(p), offset + 20 * k);
    }
    const delays = [];
    let next = 0;
    for (let t = 20; t <= offset + 20 * frames + 60; t += 20) {
      while (next < frames && offset + 20 * next <= t) {
        pushFrame(room, "@caller", payloadFor(100 + next), offset + 20 * next);
        next += 1;
      }
      const ds = tick(room, t);
      const d = ds.find((x) => x.listener === "a");
      const key = payloadKey(d.frame);
      if (arrival.has(key)) {
        const at = arrival.get(key);
        arrival.delete(key);
        delays.push(t - at);
        assert.ok(t - at <= MAX_FRAME_AGE_MS, "delivered frame was not stale");
      }
    }
    assert.equal(delays.length, frames, "all frames delivered");
    assert.ok(delays.every((d) => d >= 20 && d <= 40), "mixed delay 20-40 ms: " + delays.join(","));
  }

  // Straight two-person call: pushFrame returns the frame immediately.
  const straight = fakeCaller(browserRoom(["a"]));
  straight.talk = new Set(["a"]);
  reconcile(straight, 0);
  const p = payloadFor(7);
  const immediate = pushFrame(straight, "@caller", p, 12345);
  assert.deepEqual(immediate, [{ listener: "a", frame: p }]);
  assert.equal(straight.mix.queues.size, 0, "straight listeners never use mix queues");
  assert.equal(immediate[0].frame, p, "same buffer, 0 added delay/mixing");
});

test("loud voices together are peak-scaled, never clipped or wrapped", () => {
  const f1 = Buffer.alloc(160, encodeUlawInt16(30000));
  const f2 = Buffer.alloc(160, encodeUlawInt16(30000));
  const mixed = mixUlawFrames([f1, f2]);
  const pcm = ulawFrameToPcm(mixed);
  for (const s of pcm) {
    assert.ok(s > 0, "positive sum did not wrap negative: " + s);
    assert.ok(s <= 32767, "within int16 range");
  }
  assert.ok(Math.max(...pcm) < 32125, "ulaw peak");
  // Two opposites cancel to silence.
  const f3 = Buffer.alloc(160, encodeUlawInt16(-30000));
  const cancel = ulawFrameToPcm(mixUlawFrames([f1, f3]));
  assert.ok(cancel.every((s) => Math.abs(s) <= 8));
});

test("worst case mixes per 20 ms: three-way + listener + coach + outside = 6", () => {
  const h = makeHarness();
  const room = "mix-worst";
  for (const u of ["a", "b", "s", "k"]) h.openBrowser(room, u);
  const t = h.openTelnyx(room); h.telnyxStart(t);
  const o = h.openOutside(room);
  h.telnyxMedia(o, payloadFor(9)); // outside first media -> present as a source
  const res = h.control(room, {
    v: 1, talk: ["a", "b", "@outside"], listen: ["s"], coach: [{ by: "k", to: ["a"] }],
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.equal(h.roomOf(room).gate.size, 0);
  assert.equal(h.core.mixedCount(h.roomOf(room)), 6);
  assert.equal(h.statsOf(room).mixedListeners, 6);
  const before = h.statsOf(room).mixCount;
  h.core.getRoom(room);
  const r = h.roomOf(room);
  if (r.mixTimer) { clearTimeout(r.mixTimer); r.mixTimer = null; }
  r.mixNextAt = h.core.now();
  h.core.runMixTimer(r);
  assert.equal(h.statsOf(room).mixCount - before, 6);
  // Mix counters live only in room.mix; roomStats exposes them.
  assert.equal(h.statsOf(room).mixCount, r.mix.mixCount);
  assert.equal(h.statsOf(room).mixedListeners, r.mix.mixedListeners);
  assert.equal("mixCount" in r.stats, false);
  assert.equal("mixedListeners" in r.stats, false);
  assert.equal("droppedStale" in r.stats, false);
  h.control(room, { v: 2, end: true });
});

test("caller hold frames: immediate whenever no open voice (hold, empty, disconnected)", async () => {
  const h = makeHarness();
  const room = "hold-core";
  const { ws: maya } = h.openBrowser(room, "maya");
  const { ws: luis } = h.openBrowser(room, "luis");
  const t = h.openTelnyx(room);
  h.telnyxStart(t);
  // Empty talk: caller is held immediately.
  assert.ok(h.statsOf(room).holdFramesSent >= 1);
  assert.equal(h.statsOf(room).txMediaFrames, 0, "hold frames are not browser media");
  t.clearSent();
  await sleep(120);
  const frames = t.mediaSent();
  assert.ok(frames.length >= 2, "20 ms hold cadence: " + frames.length);
  assert.ok(frames.every((f) => f.length === 160));

  // Open voice -> hold stops.
  h.control(room, { v: 1, talk: ["maya"], hold: false });
  assert.equal(h.statsOf(room).mixCount, 0);
  t.clearSent();
  await sleep(120);
  assert.equal(t.mediaSent().length, 0, "hold stopped while maya is open");

  // hold:true with empty talk -> hold resumes.
  const before = h.statsOf(room).holdFramesSent;
  h.control(room, { v: 2, hold: true, talk: [] });
  t.clearSent();
  await sleep(120);
  assert.ok(h.statsOf(room).holdFramesSent > before);
  assert.ok(t.mediaSent().length >= 2);

  // First-time talk browser joins (Answer, no gate), then only talk browser
  // drops -> caller held immediately (no 2 s wait).
  h.control(room, { v: 3, hold: false, talk: ["luis"] });
  assert.equal(h.roomOf(room).gate.size, 0);
  t.clearSent();
  const beforeDrop = h.statsOf(room).holdFramesSent;
  luis.remoteClose(1006);
  assert.ok(h.statsOf(room).holdFramesSent > beforeDrop, "immediate hold when talk browser drops");
  assert.ok(t.mediaSent().length >= 1);
  h.control(room, { v: 4, end: true });
});

test("outside leg: connected in no list gets hold frames; outside_sound/user_live; close has no telnyx_lost", async () => {
  const h = makeHarness();
  const room = "outside-hold";
  h.openBrowser(room, "maya");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  const o = h.openOutside(room);
  assert.equal(h.roomOf(room).outside !== null, true);
  assert.equal(h.roomOf(room).telnyx.ws !== o, true);

  // Connected outside in no list: both caller and outside get hold frames.
  h.control(room, { v: 1, hold: true, talk: [] });
  o.clearSent(); t.clearSent();
  await sleep(120);
  assert.ok(o.mediaSent().length >= 2, "outside hold frames in no list");
  assert.ok(t.mediaSent().length >= 2, "caller hold frames");
  assert.equal(h.statsOf(room).txMediaFrames, 0);

  // Straight send talk:[@outside]: no guard/tone; caller held until first media.
  h.control(room, { v: 2, hold: false, talk: ["@outside"] });
  o.clearSent(); t.clearSent();
  await sleep(120);
  assert.equal(o.mediaSent().length, 0, "outside in talk gets no hold/tone for a straight send");
  assert.ok(t.mediaSent().length >= 2, "caller still held before first outside media");
  assert.equal(h.statsOf(room).txMediaFrames, 0);

  const first = payloadFor(55);
  h.telnyxMedia(o, first);
  assert.equal(h.statsOf(room).txMediaFrames, 1);
  assert.ok(t.mediaSent().some((b) => b.equals(first)), "started outside passes straight to caller");
  assert.equal(h.eventsOf(room, "outside_sound").length, 1);
  const live = h.eventsOf(room, "user_live").filter((e) => e.body.user === "@outside");
  assert.equal(live.length, 1);
  assert.equal(live[0].body.v, 2);

  // Outside close: no telnyx_lost; caller hold resumes.
  const lostBefore = h.eventsOf(room, "telnyx_lost").length;
  const holdBefore = h.statsOf(room).holdFramesSent;
  t.clearSent();
  o.remoteClose(1006);
  assert.equal(h.eventsOf(room, "telnyx_lost").length, lostBefore);
  assert.ok(h.statsOf(room).holdFramesSent > holdBefore);
  assert.ok(t.mediaSent().length >= 1);
  assert.equal(h.core.roomStats(h.roomOf(room)).outsideConnected, false);
  h.control(room, { v: 3, end: true });
});

test("outside guard: consult->talk plays soft tone and keeps outside from caller 250 ms, then opens", async () => {
  const h = makeHarness();
  const room = "outside-guard";
  h.openBrowser(room, "a");
  h.openBrowser(room, "s");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  const o = h.openOutside(room);
  // Outside present in private consult (first media marks it playing).
  h.telnyxMedia(o, payloadFor(1));
  assert.equal(h.control(room, { v: 1, hold: true, consult: ["a", "@outside"] }).status, 200);
  o.clearSent(); t.clearSent();
  // Move outside from private talk to caller -> guard.
  const res = h.control(room, { v: 2, hold: false, talk: ["@outside"], listen: ["s"] });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const tone = o.mediaSent().find((b) => b.equals(guardToneFrame(0)));
  assert.ok(tone, "outside hears one soft guard tone");
  await sleep(120);
  assert.ok(t.mediaSent().length >= 2, "caller hears hold frames during guard");
  assert.equal(h.statsOf(room).txMediaFrames, 0, "caller not open to outside during guard");
  // Outside media during guard must not reach caller, but listener still routes it.
  const during = payloadFor(9);
  t.clearSent();
  h.telnyxMedia(o, during);
  assert.equal(h.statsOf(room).txMediaFrames, 0);
  assert.ok(!t.mediaSent().some((b) => b.equals(during)), "outside sound not sent to caller during guard");
  assert.equal(h.eventsOf(room, "user_live").filter((e) => e.body.user === "@outside").length, 0);
  // After 250 ms guard, outside opens and user_live fires once with v2.
  await sleep(OUTSIDE_GUARD_MS + 45);
  const live = h.eventsOf(room, "user_live").filter((e) => e.body.user === "@outside");
  assert.equal(live.length, 1);
  assert.equal(live[0].body.v, 2);
  t.clearSent();
  const after = payloadFor(10);
  h.telnyxMedia(o, after);
  assert.equal(h.statsOf(room).txMediaFrames, 1);
  assert.ok(t.mediaSent().some((b) => b.equals(after)));
  h.control(room, { v: 3, end: true });
});

test("outside leg uses only the stream=@outside query marker", () => {
  const h = makeHarness();
  const room = "outside-marker";
  const ws = new FakeWs();
  h.core.attachTelnyx(room, ws, {
    streamUrl: "wss://relay.test/v1/telnyx/r?stream=@outside&exp=1&k=2",
  });
  const r = h.roomOf(room);
  assert.equal(r.outside && r.outside.ws === ws, true);
  assert.equal(r.telnyx, null);
});

test("outside leg ignores every other old marker spelling", () => {
  const variants = [
    { legRole: "outside" }, { leg_role: "@Outside" }, { role: "outside" },
    { leg: "OUTSIDE" }, { stream: "outside" }, { outside: true },
    { streamUrl: "wss://relay.test/v1/telnyx/r?legRole=outside&exp=1" },
    { streamUrl: "wss://relay.test/v1/telnyx/r?stream=outside" },
    { streamUrl: "wss://relay.test/v1/telnyx/r?stream=@Outside" },
    { streamUrl: "wss://relay.test/v1/telnyx/r?stream=outside&stream=@caller" },
    { streamUrl: "wss://relay.test/v1/telnyx/r?exp=1&k=2" },
  ];
  variants.forEach((meta, i) => {
    const h = makeHarness();
    const room = "outside-old-meta-" + i;
    const ws = new FakeWs();
    h.core.attachTelnyx(room, ws, meta);
    const r = h.roomOf(room);
    assert.equal(r.telnyx && r.telnyx.ws === ws, true, "caller leg for " + JSON.stringify(meta));
    assert.equal(r.outside, null);
  });
});

test("gate is explicit: relay only gates staff named by the body, exact live confirm, user_live once", () => {
  const h = makeHarness();
  const room = "gate-basic";
  const { ws: a } = h.openBrowser(room, "a");
  const { ws: b } = h.openBrowser(room, "b");
  const { ws: k } = h.openBrowser(room, "k");
  const t = h.openTelnyx(room); h.telnyxStart(t);

  // First-time talk (Answer) with no gate is not gated and fires user_live once.
  let res = h.control(room, { v: 1, talk: ["a"], hold: false });
  assert.equal(res.status, 200);
  assert.equal(h.roomOf(room).gate.size, 0);
  let live = h.eventsOf(room, "user_live");
  assert.equal(live.length, 1);
  assert.equal(live[0].body.user, "a");
  assert.equal(live[0].body.v, 1);

  // Plain consult->talk with no gate named is not gated. The app decides.
  res = h.control(room, { v: 2, talk: [], consult: ["a", "b"], hold: true });
  assert.equal(res.status, 200);
  res = h.control(room, { v: 3, talk: ["b"], consult: [], hold: false });
  assert.equal(res.status, 200);
  assert.equal(h.roomOf(room).gate.size, 0);
  assert.equal(h.eventsOf(room, "user_live").filter((e) => e.body.user === "b").length, 1);

  // Coach leaving coaching to join talk is gated only when the app names k.
  res = h.control(room, { v: 4, talk: ["a"], consult: [], coach: [{ by: "k", to: ["a"] }] });
  assert.equal(res.status, 200);
  res = h.control(room, { v: 5, talk: ["k"], consult: [], coach: [] });
  assert.equal(res.status, 200);
  assert.equal(h.roomOf(room).gate.size, 0);

  // The app names k: k is gated at v6, drops audio toward caller, and caller hears hold.
  res = h.control(room, { v: 6, talk: ["k"], consult: [], gate: ["k"], hold: false });
  assert.equal(res.status, 200);
  const r = h.roomOf(room);
  assert.equal(r.gate.get("k"), 6);
  const gated = k.lastState();
  assert.equal(gated.mode, "talk");
  assert.equal(gated.v, 6);
  assert.equal(gated.gate, true);
  assert.ok(h.statsOf(room).holdFramesSent > 0, "caller hears hold while k is gated");

  // k's audio is not forwarded while gated, even if k misses the state.
  const txBefore = h.statsOf(room).txMediaFrames;
  k.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: payloadFor(77) }), true);
  assert.equal(h.statsOf(room).txMediaFrames, txBefore);
  assert.ok(!t.mediaSent().some((p) => p.equals(payloadFor(77))));

  // A live with the wrong v is ignored; exact gate v confirms.
  k.recvJson({ t: "live", v: 5 });
  assert.equal(r.gate.has("k"), true);
  k.recvJson({ t: "live", v: 6 });
  assert.equal(r.gate.has("k"), false);
  assert.equal(k.lastState().gate, false);
  const liveK = h.eventsOf(room, "user_live").filter((e) => e.body.user === "k");
  assert.equal(liveK.length, 2, "v5 plain talk open, then v6 gate confirm");
  assert.equal(liveK[1].body.v, 6);

  // k is now open to the caller straight.
  const tx1 = h.statsOf(room).txMediaFrames;
  k.recv(makeBrowserFrame({ seq: 2, clockMs: 2, payload: payloadFor(78) }), true);
  assert.equal(h.statsOf(room).txMediaFrames, tx1 + 1);
  assert.ok(t.mediaSent().some((p) => p.equals(boostStaffFrame(payloadFor(78)))));
  k.recvJson({ t: "live", v: 6 });
  assert.equal(h.eventsOf(room, "user_live").filter((e) => e.body.user === "k").length, 2);

  // Confirmed gate stays open while later bodies keep k in talk, even if they repeat gate.
  res = h.control(room, { v: 7, talk: ["k"], gate: ["k"], hold: false });
  assert.equal(res.status, 200);
  assert.equal(h.roomOf(room).gate.size, 0, "confirmed gate does not re-gate while kept in talk");
  assert.equal(h.roomOf(room).gateConfirmed.has("k"), true);

  // Leaving talk forgets the confirmed gate; re-entry is gated only when named.
  res = h.control(room, { v: 8, talk: [], consult: ["k"], hold: true });
  assert.equal(h.roomOf(room).gateConfirmed.has("k"), false);
  res = h.control(room, { v: 9, talk: ["k"], consult: [], hold: false });
  assert.equal(h.roomOf(room).gate.size, 0, "re-entry without gate is open");
  res = h.control(room, { v: 10, talk: ["k"], gate: ["k"], hold: false });
  assert.equal(h.roomOf(room).gate.get("k"), 10, "re-entry named by app is gated again");
  k.recvJson({ t: "live", v: 10 });
  h.control(room, { v: 11, end: true });
});

test("gate hearing: gated talk staff is not open to caller/listeners and does not hear caller until live", () => {
  const h = makeHarness();
  const room = "gate-hearing";
  h.openBrowser(room, "a");
  const { ws: b } = h.openBrowser(room, "b");
  const { ws: s } = h.openBrowser(room, "s");
  const { ws: k } = h.openBrowser(room, "k");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  assert.equal(h.control(room, { v: 1, talk: ["a"], hold: false }).status, 200);
  assert.equal(h.control(room, { v: 2, talk: [], consult: ["a", "b"], hold: true }).status, 200);
  // B comes out of private talk into the caller, gated; S listens, K coaches B.
  const res = h.control(room, {
    v: 3, talk: ["b"], consult: [], listen: ["s"],
    coach: [{ by: "k", to: ["b"] }], gate: ["b"], hold: false,
  });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  const r = h.roomOf(room);
  assert.equal(r.gate.get("b"), 3);
  assert.deepEqual(sourcesFor(r, "@caller"), [], "caller on hold while B unconfirmed");
  assert.ok(!sourcesFor(r, "b").includes("@caller"), "gated B does not hear caller before confirm");
  assert.ok(sourcesFor(r, "s").includes("@caller") && !sourcesFor(r, "s").includes("b"), "listener does not hear gated B");
  assert.deepEqual(new Set(sourcesFor(r, "k")), new Set(["@caller"]), "coach does not hear gated B");
  assert.equal(isCallerHeld(r), true);

  // B's mic is dropped at ingress: no caller transmit, no listener/coach delivery.
  t.clearSent(); s.clearSent(); k.clearSent();
  const txBefore = h.statsOf(room).txMediaFrames;
  b.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: payloadFor(41) }), true);
  assert.equal(h.statsOf(room).txMediaFrames, txBefore);
  assert.ok(!t.mediaSent().some((p) => p.equals(payloadFor(41))));
  assert.ok(!s.binarySent().some((p) => p.equals(payloadFor(41))));
  assert.ok(!k.binarySent().some((p) => p.equals(payloadFor(41))));

  // Caller audio is not delivered to gated B before confirm.
  b.clearSent();
  h.telnyxMedia(t, payloadFor(42));
  assert.ok(!b.binarySent().some((p) => p.equals(payloadFor(42))));

  // Wrong v still ignored.
  b.recvJson({ t: "live", v: 2 });
  assert.equal(r.gate.has("b"), true);

  // Confirm at exact v: B opens straight to caller; B hears caller; S and K hear B.
  b.recvJson({ t: "live", v: 3 });
  assert.equal(r.gate.has("b"), false);
  assert.deepEqual(new Set(sourcesFor(r, "@caller")), new Set(["b"]));
  assert.deepEqual(new Set(sourcesFor(r, "b")), new Set(["@caller", "k"]));
  assert.deepEqual(new Set(sourcesFor(r, "s")), new Set(["@caller", "b", "k"]));
  assert.deepEqual(new Set(sourcesFor(r, "k")), new Set(["@caller", "b"]));
  const liveB = h.eventsOf(room, "user_live").filter((e) => e.body.user === "b");
  assert.equal(liveB.length, 1);
  assert.equal(liveB[0].body.v, 3);

  t.clearSent();
  const txOpen = h.statsOf(room).txMediaFrames;
  b.recv(makeBrowserFrame({ seq: 2, clockMs: 2, payload: payloadFor(43) }), true);
  assert.equal(h.statsOf(room).txMediaFrames, txOpen + 1);
  assert.ok(t.mediaSent().some((p) => p.equals(boostStaffFrame(payloadFor(43)))));
  h.control(room, { v: 4, end: true });
});

test("gate field validation: bad types and non-talk ids are 400 and change nothing", () => {
  const h = makeHarness();
  const room = "gate-validation";
  h.openBrowser(room, "maya");
  h.openBrowser(room, "luis");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  assert.equal(h.control(room, { v: 1, talk: ["maya"], hold: false }).status, 200);

  const bad = [
    [{ gate: "maya" }, "bad_gate"],
    [{ gate: [123] }, "bad_gate"],
    [{ gate: ["maya"], talk: ["luis"] }, "gate_not_in_talk"],
    [{ gate: ["ghost"], talk: ["maya"] }, "gate_not_in_talk"],
    [{ gate: ["@outside"], talk: ["maya", "@outside"] }, "gate_not_staff"],
    [{ gate: ["@caller"], talk: ["maya"] }, "gate_not_staff"],
  ];
  for (const [body, error] of bad) {
    const res = h.control(room, { v: 2, hold: false, ...body });
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.deepEqual(res.body, { ok: false, error });
  }
  assert.equal(h.roomOf(room).v, 1, "rejected body changed nothing");
  assert.equal(h.roomOf(room).gate.size, 0);
});

test("pending gate: omitted clears, repeated gets new v and re-arms timer, timeout still blocks", async () => {
  const h = makeHarness({ gateRetryMs: 25 });
  const room = "gate-pending";
  h.openBrowser(room, "a");
  const { ws: b } = h.openBrowser(room, "b");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  assert.equal(h.control(room, { v: 1, talk: ["a"], hold: false }).status, 200);
  // Name b in gate at v2, then omit b from gate at v3: pending gate clears.
  assert.equal(h.control(room, { v: 2, talk: ["a", "b"], gate: ["b"] }).status, 200);
  assert.equal(h.roomOf(room).gate.get("b"), 2);
  assert.equal(h.control(room, { v: 3, talk: ["a", "b"], gate: [] }).status, 200);
  assert.equal(h.roomOf(room).gate.has("b"), false, "omitted gate clears pending");
  assert.equal(h.roomOf(room).gateTimers.has("b"), false);

  // Pending repeated in a new body: new v, timer restarted, exact new v confirms.
  assert.equal(h.control(room, { v: 4, talk: ["a", "b"], gate: ["b"] }).status, 200);
  assert.equal(h.roomOf(room).gate.get("b"), 4);
  b.clearSent();
  assert.equal(h.control(room, { v: 5, talk: ["a", "b"], gate: ["b"] }).status, 200);
  assert.equal(h.roomOf(room).gate.get("b"), 5);
  b.recvJson({ t: "live", v: 4 });
  assert.equal(h.roomOf(room).gate.get("b"), 5, "old v still ignored");
  await sleep(140);
  assert.equal(h.eventsOf(room, "confirm_timeout").length, 1);
  assert.equal(h.eventsOf(room, "confirm_timeout")[0].body.v, 5);
  assert.equal(b.textSent().filter((m) => m.t === "state" && m.gate === true && m.v === 5).length, 4);
  b.recvJson({ t: "live", v: 5 });
  assert.equal(h.roomOf(room).gate.has("b"), false);
  // Confirmed b stays open through a later body; straight path delivers at once.
  assert.equal(h.control(room, { v: 6, talk: ["b"], gate: ["b"] }).status, 200);
  assert.equal(h.roomOf(room).gate.size, 0);
  const tx = h.statsOf(room).txMediaFrames;
  t.clearSent();
  b.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: payloadFor(5) }), true);
  assert.equal(h.statsOf(room).txMediaFrames, tx + 1);
  assert.ok(t.mediaSent().some((p) => p.equals(boostStaffFrame(payloadFor(5)))));
  h.control(room, { v: 7, end: true });
});

test("gate timeout: three state resends at gateRetryMs then confirm_timeout; gate stays blocking", async () => {
  const h = makeHarness({ gateRetryMs: 25 });
  const room = "gate-timeout";
  h.openBrowser(room, "a");
  const { ws: b } = h.openBrowser(room, "b");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  h.control(room, { v: 1, hold: true, consult: ["a", "b"] });
  b.clearSent();
  const res = h.control(room, { v: 2, talk: ["b"], gate: ["b"], hold: false });
  assert.equal(res.status, 200);
  assert.equal(b.textSent().filter((m) => m.t === "state" && m.gate === true).length, 1);

  await sleep(140);
  const states = b.textSent().filter((m) => m.t === "state" && m.gate === true && m.v === 2);
  assert.equal(states.length, 4, "initial gated state plus three resends");
  const timeouts = h.eventsOf(room, "confirm_timeout");
  assert.equal(timeouts.length, 1);
  assert.equal(timeouts[0].body.user, "b");
  assert.equal(timeouts[0].body.v, 2);
  assert.equal(timeouts[0].validSig, true);
  assert.equal(h.statsOf(room).confirmTimeouts, 1);
  assert.equal(h.roomOf(room).gate.has("b"), true, "gate stays blocking");
  assert.equal(h.statsOf(room).txMediaFrames, 0, "caller never opened to unconfirmed browser");
  b.recvJson({ t: "live", v: 2 });
  assert.equal(h.roomOf(room).gate.has("b"), false);
  h.control(room, { v: 3, end: true });
});



test("renew and takeover: overlap, renewed swap 4001, failed renew 4002, socket events", async () => {
  const h = makeHarness({ renewWindowMs: 40 });
  const room = "renew-core";
  const { ws: a } = h.openBrowser(room, "a");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  h.control(room, { v: 1, talk: ["a"] });
  assert.equal(h.eventsOf(room, "staff_connected").find((e) => e.body.user === "a").body.socket, 1);

  // Caller audio currently goes to the old socket.
  a.clearSent(); t.clearSent();
  h.telnyxMedia(t, payloadFor(1));
  assert.equal(a.binarySent().length, 1);

  // Renew overlap: state goes to new socket, old stays current until renewed.
  const { ws: a2 } = h.openBrowser(room, "a", { renew: true });
  assert.equal(a2.lastState().mode, "talk");
  assert.equal(a2.lastState().v, 1);
  assert.equal(h.eventsOf(room, "staff_connected").filter((e) => e.body.user === "a").length, 1);
  a.clearSent(); a2.clearSent(); t.clearSent();
  h.telnyxMedia(t, payloadFor(2));
  assert.equal(a.binarySent().length, 1);
  assert.equal(a2.binarySent().length, 0);

  // renewed swaps current socket, closes old 4001 replaced, emits staff_connected socket 2.
  a2.recvJson({ t: "renewed" });
  assert.equal(a.closed.code, 4001);
  assert.equal(a.closed.reason, "replaced");
  assert.ok(a.textSent().some((m) => m.t === "bye" && m.reason === "replaced"));
  const conns = h.eventsOf(room, "staff_connected").filter((e) => e.body.user === "a");
  assert.equal(conns.length, 2);
  assert.equal(conns[1].body.socket, 2);
  assert.equal(h.eventsOf(room, "staff_lost").length, 0);
  a.clearSent(); a2.clearSent(); t.clearSent();
  h.telnyxMedia(t, payloadFor(3));
  assert.equal(a2.binarySent().length, 1);
  assert.equal(a.binarySent().length, 0);
  const txBefore = h.statsOf(room).txMediaFrames;
  a.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: payloadFor(99) }), true);
  assert.equal(h.statsOf(room).txMediaFrames, txBefore, "old socket audio ignored after renew");

  // New renew socket that never says renewed closes 4002 after the window; old stays alive.
  const { ws: a3 } = h.openBrowser(room, "a", { renew: true });
  await sleep(95);
  assert.equal(a3.closed.code, 4002);
  assert.equal(a3.closed.reason, "renew_failed");
  assert.equal(h.roomOf(room).browsers.get("a").ws, a2);
  assert.equal(h.eventsOf(room, "staff_lost").length, 0);
  a2.clearSent(); t.clearSent();
  h.telnyxMedia(t, payloadFor(4));
  assert.equal(a2.binarySent().length, 1);

  // Current socket drop is the only one that emits staff_lost, with its socket number.
  a2.remoteClose(1006);
  const lost = h.eventsOf(room, "staff_lost").filter((e) => e.body.user === "a");
  assert.equal(lost.length, 1);
  assert.equal(lost[0].body.socket, 2);
  h.control(room, { v: 2, end: true });
});

test("takeover without renew: replacement is current, old gets 4001 taken_over, no staff_lost", () => {
  const h = makeHarness();
  const room = "takeover-core";
  const { ws: a } = h.openBrowser(room, "a");
  const { ws: a2 } = h.openBrowser(room, "a");
  assert.equal(a.closed.code, 4001);
  assert.equal(a.closed.reason, "taken_over");
  assert.ok(a.textSent().some((m) => m.t === "bye" && m.reason === "taken_over"));
  const conns = h.eventsOf(room, "staff_connected").filter((e) => e.body.user === "a");
  assert.equal(conns.length, 2);
  assert.equal(conns[0].body.socket, 1);
  assert.equal(conns[1].body.socket, 2);
  assert.equal(h.eventsOf(room, "staff_lost").length, 0);
  assert.equal(h.roomOf(room).browsers.get("a").ws, a2);
  a2.remoteClose(1006);
  const lost = h.eventsOf(room, "staff_lost").filter((e) => e.body.user === "a");
  assert.equal(lost.length, 1);
  assert.equal(lost[0].body.socket, 2);
});

test("selective purge: adding source purges nothing; losing source purges only that listener and clears leg; new listener starts empty", () => {
  const h = makeHarness();
  const room = "purge-selective";
  const { ws: a } = h.openBrowser(room, "a");
  h.openBrowser(room, "luis");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  h.control(room, { v: 1, talk: ["a"] });
  a.bufferedAmount = 100000;
  for (let i = 1; i <= 3; i++) h.telnyxMedia(t, payloadFor(i));
  assert.equal(h.statsOf(room).purgedOnRoute, 0);

  // Add luis to talk: a gains a source (caller already existed), no purge.
  const res = h.control(room, { v: 2, talk: ["a", "luis"] });
  assert.equal(res.status, 200);
  assert.equal(h.roomOf(room).gate.size, 0);
  assert.equal(h.statsOf(room).purgedOnRoute, 0);
  const lq = h.roomOf(room).mix.queues.get("luis");
  assert.ok(!lq || [...lq.values()].every((q) => q.frames.length === 0), "new listener queue starts empty");

  // Remove a from talk: only a loses a source; caller loses a source -> clear leg.
  const clearsBefore = h.statsOf(room).clearSent;
  const res2 = h.control(room, { v: 3, talk: ["luis"] });
  assert.equal(res2.status, 200);
  assert.equal(h.statsOf(room).purgedOnRoute, 3);
  assert.ok(h.statsOf(room).clearSent > clearsBefore);
  assert.ok(t.textSent().some((m) => m && m.event === "clear"));
  assert.ok(!h.roomOf(room).mix.queues.has("a"));
  h.control(room, { v: 4, end: true });
});

test("late mix timer: skips missed ticks, sends one tick only, next tick stays on 20 ms grid", () => {
  let clock = 100000;
  const h = makeHarness({ now: () => clock });
  const room = "late-tick";
  const { ws: a } = h.openBrowser(room, "a");
  const { ws: b } = h.openBrowser(room, "b");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  h.control(room, { v: 1, talk: ["a", "b"] });
  const r = h.roomOf(room);
  assert.equal(h.core.mixedCount(r), 3);
  a.clearSent(); b.clearSent(); t.clearSent();
  clock = 100040;
  h.telnyxMedia(t, payloadFor(1));
  clock = 100040;
  a.recv(makeBrowserFrame({ seq: 1, clockMs: 1, payload: payloadFor(2) }), true);
  b.recv(makeBrowserFrame({ seq: 1, clockMs: 2, payload: payloadFor(3) }), true);
  if (r.mixTimer) { clearTimeout(r.mixTimer); r.mixTimer = null; }
  r.mixNextAt = 100000;
  clock = 100100;
  const lateBefore = h.statsOf(room).lateTicks;
  const mixBefore = h.statsOf(room).mixCount;
  h.core.runMixTimer(r);
  assert.equal(h.statsOf(room).lateTicks - lateBefore, 5, "five missed 20 ms slots skipped");
  assert.equal(h.statsOf(room).mixCount - mixBefore, 3, "one tick for all three mixed listeners");
  assert.equal(a.binarySent().length, 1, "no catch-up burst");
  assert.equal(b.binarySent().length, 1, "no catch-up burst");
  assert.equal(t.mediaSent().length, 1, "caller gets one frame");
  assert.equal(r.mixNextAt, 100120);
  h.control(room, { v: 2, end: true });
});

test("browser media sequence: 70,000 frames across straight -> mix -> straight stay steady and wrap", () => {
  let clock = 1000000;
  const h = makeHarness({ now: () => clock });
  const room = "seq-70k";
  const { ws: a } = h.openBrowser(room, "a");
  const { ws: b } = h.openBrowser(room, "b");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  h.control(room, { v: 1, talk: ["a"] });
  const r = h.roomOf(room);
  let input = 0;
  // Straight phase.
  for (let i = 0; i < 1000; i++) {
    clock += FRAME_MS;
    h.telnyxMedia(t, payloadFor(input++));
  }
  assert.equal(a.binarySent().length, 1000, "straight deliveries one per incoming frame");

  // Mix phase: talk becomes A+B (A hears caller + B -> mixed).
  h.control(room, { v: 2, talk: ["a", "b"] });
  assert.ok(h.core.mixedCount(r) > 0);
  t.clearSent(); b.clearSent();
  for (let i = 0; i < 3000; i++) {
    clock += FRAME_MS;
    h.telnyxMedia(t, payloadFor(input++));
    if (r.mixTimer) { clearTimeout(r.mixTimer); r.mixTimer = null; }
    r.mixNextAt = clock;
    h.core.runMixTimer(r);
    t.clearSent(); b.clearSent();
  }
  assert.equal(a.binarySent().length, 4000, "mixed deliveries one per 20 ms tick");

  // Back to straight: remove b -> A again hears only caller.
  h.control(room, { v: 3, talk: ["a"] });
  assert.equal(h.core.mixedCount(r), 0);
  t.clearSent(); b.clearSent();
  for (let i = 0; i < 66000; i++) {
    clock += FRAME_MS;
    h.telnyxMedia(t, payloadFor(input++));
  }
  const frames = a.binarySent();
  assert.equal(frames.length, 70000);
  let prev = -1;
  let sawWrap = false;
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];
    assert.equal(f.length, 168);
    assert.equal(f[0], 1);
    const seq = f.readUInt16BE(2);
    if (i === 0) assert.equal(seq, 0, "sequence starts at 0 on this browser connection");
    else {
      const expected = (prev + 1) & 0xffff;
      assert.equal(seq, expected, `wrap-safe sequence step at frame ${i}: prev=${prev} got=${seq}`);
      if (prev === 0xffff && seq === 0) sawWrap = true;
    }
    prev = seq;
  }
  assert.equal(prev, (70000 - 1) & 0xffff);
  assert.equal(sawWrap, true, "16-bit sequence wrapped at 65,536 without restart");
  h.control(room, { v: 4, end: true });
});

test("say_id validation: string or null accepted, other types 400 bad_say_id, no say warning", () => {
  const h = makeHarness();
  const room = "say-id-validation";
  h.openBrowser(room, "maya");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  for (const [sayId, error] of [[5, "bad_say_id"], [true, "bad_say_id"], [{}, "bad_say_id"], [["s"], "bad_say_id"]]) {
    const res = h.control(room, { v: 10, hold: true, say: [], say_id: sayId });
    assert.equal(res.status, 400, JSON.stringify(sayId));
    assert.deepEqual(res.body, { ok: false, error });
  }
  assert.equal(h.roomOf(room).v, 0);
  const okString = h.control(room, { v: 1, hold: true, say: ["recording_notice"], say_id: "s-1" });
  assert.equal(okString.status, 200);
  assert.equal(okString.body.warnings, undefined, "no say_unsupported warning");
  const okNull = h.control(room, { v: 2, hold: true, say: [], say_id: null });
  assert.equal(okNull.status, 200);
  assert.equal(okNull.body.warnings, undefined);
  const badSay = h.control(room, { v: 3, hold: true, say: "recording_notice", say_id: "s-2" });
  assert.equal(badSay.status, 400);
  assert.deepEqual(badSay.body, { ok: false, error: "bad_say" });
  h.control(room, { v: 4, end: true });
});

test("clips: play to caller only, pause caller hold, report say_done, ignore repeat list+say_id", async () => {
  const clock = makeClipClock();
  const a = clipFrames(0x11, 2);
  const b = clipFrames(0x33, 1);
  const clipMap = { a, b };
  const allClipFrames = new Set([...framesOf(a), ...framesOf(b)].map((f) => f.toString("hex")));
  const h = makeHarness({
    loadClip: (id) => clipMap[id] ?? null,
    clipSetInterval: clock.setInterval,
    clipClearInterval: clock.clearInterval,
  });
  const room = "clips-basic";
  const { ws: maya } = h.openBrowser(room, "maya");
  const { ws: sup } = h.openBrowser(room, "sup");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  const o = h.openOutside(room);
  t.clearSent(); o.clearSent(); maya.clearSent(); sup.clearSent();

  const res = h.control(room, { v: 1, hold: true, talk: [], listen: ["sup"], say: ["a", "b"], say_id: "s1" });
  assert.equal(res.status, 200);
  assert.equal(h.roomOf(room).clipPlayer.active, true);
  assert.equal(clock.size, 1);
  assert.equal(clock.intervals.values().next().value.ms, 20);
  assert.deepEqual(t.mediaSent(), [framesOf(a)[0]], "first clip frame sent at once to caller leg");

  // During the clip caller hold is paused; outside hold continues; nobody else hears clip frames.
  const holdBefore = h.statsOf(room).holdFramesSent;
  t.clearSent(); o.clearSent();
  await sleep(120);
  assert.equal(t.mediaSent().length, 0, "no caller hold frames while clip active");
  assert.ok(h.statsOf(room).holdFramesSent > holdBefore, "outside hold still runs");
  assert.ok(o.mediaSent().length >= 2, "outside holds while caller hears clip");
  assert.ok(o.mediaSent().every((f) => !allClipFrames.has(f.toString("hex"))), "clips never go to outside leg");
  assert.equal(maya.binarySent().length, 0);
  assert.equal(sup.binarySent().length, 0, "listener never hears clips");
  assert.equal(sup.textSent().filter((m) => m && m.event === "media").length, 0);

  clock.tick();
  assert.deepEqual(t.mediaSent(), [framesOf(a)[1]], "second frame of clip a");
  clock.tick();
  assert.deepEqual(t.mediaSent(), [framesOf(a)[1], framesOf(b)[0]], "clip b follows with no gap");
  const holdBeforeEnd = h.statsOf(room).holdFramesSent;
  t.clearSent();
  clock.tick();
  assert.equal(h.roomOf(room).clipPlayer.active, false);
  assert.equal(clock.size, 0);
  assert.equal(h.eventsOf(room, "say_done").length, 1, "ended reported when the last slot closes");
  await sleep(120);
  assert.ok(h.statsOf(room).holdFramesSent > holdBeforeEnd, "caller hold resumes when clip ends");
  assert.ok(t.mediaSent().length >= 2, "caller hold frames resume at 20 ms");

  const done = h.eventsOf(room, "say_done");
  assert.equal(done.length, 1);
  assert.equal(done[0].validSig, true);
  assert.deepEqual(Object.keys(done[0].body).sort(), ["at", "clips", "event", "id", "reason", "room", "say_id", "user"]);
  assert.equal(done[0].body.event, "say_done");
  assert.equal(done[0].body.room, room);
  assert.equal(done[0].body.user, null);
  assert.equal(done[0].body.say_id, "s1");
  assert.equal(done[0].body.reason, "ended");
  assert.deepEqual(done[0].body.clips, ["a", "b"]);
  assert.equal(typeof done[0].body.id, "string");
  assert.ok(done[0].body.id.length > 0);

  // Repeat same list + say_id after the clip ended must not restart or report again.
  const txBefore = h.statsOf(room).txMediaFrames;
  t.clearSent();
  const repeat = h.control(room, { v: 2, hold: true, talk: [], listen: ["sup"], say: ["a", "b"], say_id: "s1" });
  assert.equal(repeat.status, 200);
  assert.equal(h.roomOf(room).clipPlayer.active, false);
  assert.equal(clock.size, 0);
  assert.equal(h.statsOf(room).txMediaFrames, txBefore);
  assert.equal(t.mediaSent().length, 0);
  assert.equal(h.eventsOf(room, "say_done").length, 1);
  h.control(room, { v: 3, end: true });
});

test("clips: new say_id and changed list cut old, empty cuts, answer cuts, leg close and pending", () => {
  const clock = makeClipClock();
  const a = clipFrames(0x11, 3);
  const b = clipFrames(0x33, 2);
  const c = clipFrames(0x55, 1);
  const clipMap = { a, b, c };
  const h = makeHarness({
    loadClip: (id) => clipMap[id] ?? null,
    clipSetInterval: clock.setInterval,
    clipClearInterval: clock.clearInterval,
  });
  const room = "clips-cut";
  const { ws: maya } = h.openBrowser(room, "maya");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  t.clearSent();

  // New say_id replaces and cuts.
  h.control(room, { v: 1, hold: true, talk: [], say: ["a"], say_id: "s1" });
  assert.deepEqual(t.mediaSent(), [framesOf(a)[0]]);
  t.clearSent();
  h.control(room, { v: 2, hold: true, talk: [], say: ["b"], say_id: "s2" });
  let done = h.eventsOf(room, "say_done");
  assert.equal(done.length, 1);
  assert.equal(done[0].body.say_id, "s1");
  assert.equal(done[0].body.reason, "cut");
  assert.deepEqual(done[0].body.clips, ["a"]);
  assert.deepEqual(t.mediaSent(), [framesOf(b)[0]], "new list starts from its first clip");

  // Changed list under the same say_id also replaces and cuts.
  t.clearSent();
  h.control(room, { v: 3, hold: true, talk: [], say: ["c"], say_id: "s2" });
  done = h.eventsOf(room, "say_done");
  assert.equal(done.length, 2);
  assert.equal(done[1].body.say_id, "s2");
  assert.equal(done[1].body.reason, "cut");
  assert.deepEqual(done[1].body.clips, ["b"]);
  assert.deepEqual(t.mediaSent(), [framesOf(c)[0]]);

  // Empty list cuts with no new frames; caller hold resumes at once.
  t.clearSent();
  const txBeforeEmpty = h.statsOf(room).txMediaFrames;
  const holdBeforeEmpty = h.statsOf(room).holdFramesSent;
  h.control(room, { v: 4, hold: true, talk: [], say: [], say_id: "s2" });
  done = h.eventsOf(room, "say_done");
  assert.equal(done.length, 3);
  assert.equal(done[2].body.say_id, "s2");
  assert.equal(done[2].body.reason, "cut");
  assert.deepEqual(done[2].body.clips, ["c"]);
  assert.equal(h.statsOf(room).txMediaFrames, txBeforeEmpty, "no clip frame after empty say");
  assert.ok(h.statsOf(room).holdFramesSent > holdBeforeEmpty, "hold resumes on empty cut");
  assert.equal(clock.size, 0);

  // Answer cuts an active clip with reason answer; repeat afterwards does not restart.
  t.clearSent();
  h.control(room, { v: 5, hold: true, talk: [], say: ["a"], say_id: "s9" });
  assert.equal(t.mediaSent().length, 1);
  t.clearSent();
  h.control(room, { v: 6, hold: false, talk: ["maya"], say: ["a"], say_id: "s9" });
  done = h.eventsOf(room, "say_done");
  assert.equal(done.length, 4);
  assert.equal(done[3].body.say_id, "s9");
  assert.equal(done[3].body.reason, "answer");
  assert.deepEqual(done[3].body.clips, ["a"]);
  assert.equal(clock.size, 0);
  const txAfterAnswer = h.statsOf(room).txMediaFrames;
  t.clearSent();
  h.control(room, { v: 7, hold: true, talk: [], say: ["a"], say_id: "s9" });
  assert.equal(h.roomOf(room).clipPlayer.active, false, "same list+say_id does not restart after answer cut");
  assert.equal(h.eventsOf(room, "say_done").length, 4);
  assert.equal(h.statsOf(room).txMediaFrames, txAfterAnswer);

  // A new list requested while the caller can hear staff is reported as answer and sends no frames.
  t.clearSent();
  const beforeEvents = h.eventsOf(room, "say_done").length;
  h.control(room, { v: 8, hold: false, talk: ["maya"], say: ["b"], say_id: "s10" });
  done = h.eventsOf(room, "say_done");
  assert.equal(done.length, beforeEvents + 1);
  assert.equal(done.at(-1).body.say_id, "s10");
  assert.equal(done.at(-1).body.reason, "answer");
  assert.deepEqual(done.at(-1).body.clips, ["b"]);
  assert.equal(clock.size, 0);
  assert.ok(t.mediaSent().every((f) => !framesOf(b).some((x) => x.equals(f))), "no clip frames while voice open");

  // Leg close cuts an active clip; a repeated same list+say_id on the new leg does not restart.
  h.control(room, { v: 9, hold: true, talk: [], say: ["a"], say_id: "s11" });
  assert.equal(h.roomOf(room).clipPlayer.active, true);
  const beforeClose = h.eventsOf(room, "say_done").length;
  t.remoteClose(1006);
  done = h.eventsOf(room, "say_done");
  assert.equal(done.length, beforeClose + 1);
  assert.equal(done.at(-1).body.say_id, "s11");
  assert.equal(done.at(-1).body.reason, "cut");
  assert.deepEqual(done.at(-1).body.clips, ["a"]);
  assert.equal(clock.size, 0);
  const t2 = h.openTelnyx(room); h.telnyxStart(t2);
  t2.clearSent();
  h.control(room, { v: 10, hold: true, talk: [], say: ["a"], say_id: "s11" });
  assert.equal(h.roomOf(room).clipPlayer.active, false);
  assert.equal(clock.size, 0);
  const beforeNew = h.eventsOf(room, "say_done").length;
  h.control(room, { v: 11, hold: true, talk: [], say: ["b"], say_id: "s12" });
  assert.equal(h.roomOf(room).clipPlayer.active, true);
  assert.deepEqual(t2.mediaSent(), [framesOf(b)[0]]);
  assert.equal(h.eventsOf(room, "say_done").length, beforeNew);
  h.control(room, { v: 12, end: true });
  assert.equal(h.eventsOf(room, "say_done").at(-1).body.reason, "cut", "hangup cuts the active clip");
});

test("clips: a pending say waits for the caller leg to open and missing clips finish at once", () => {
  const clock = makeClipClock();
  const a = clipFrames(0x77, 2);
  const h = makeHarness({
    loadClip: (id) => (id === "a" ? a : null),
    clipSetInterval: clock.setInterval,
    clipClearInterval: clock.clearInterval,
  });
  const room = "clips-pending";
  h.openBrowser(room, "maya");
  // No caller leg yet: control stores the request, nothing plays and no say_done yet.
  const res = h.control(room, { v: 1, hold: true, say: ["a"], say_id: "p1" });
  assert.equal(res.status, 200);
  assert.equal(h.roomOf(room).sayPending, true);
  assert.equal(h.eventsOf(room, "say_done").length, 0);
  assert.equal(clock.size, 0);
  // Leg attached but not started: still waiting.
  const t = h.openTelnyx(room);
  assert.equal(h.roomOf(room).sayPending, true);
  assert.equal(clock.size, 0);
  // Start opens the caller leg and the pending list plays from its first frame.
  h.telnyxStart(t);
  assert.equal(h.roomOf(room).sayPending, false);
  assert.equal(h.roomOf(room).clipPlayer.active, true);
  assert.deepEqual(t.mediaSent(), [framesOf(a)[0]]);
  clock.tick();
  assert.deepEqual(t.mediaSent(), [framesOf(a)[0], framesOf(a)[1]]);
  clock.tick();
  assert.equal(h.eventsOf(room, "say_done").length, 1);
  assert.equal(h.eventsOf(room, "say_done")[0].body.reason, "ended");

  // Missing-only list reports clip_missing in the log and say_done missing with ids, no frames or timer.
  const t2 = h.openTelnyx(room); // replaces caller leg, cuts? no active clip
  h.telnyxStart(t2);
  t2.clearSent();
  const before = h.eventsOf(room, "say_done").length;
  h.control(room, { v: 2, hold: true, say: ["missing"], say_id: "p2" });
  const done = h.eventsOf(room, "say_done");
  assert.equal(done.length, before + 1);
  assert.equal(done.at(-1).body.say_id, "p2");
  assert.equal(done.at(-1).body.reason, "missing");
  assert.deepEqual(done.at(-1).body.clips, ["missing"]);
  assert.deepEqual(done.at(-1).body.missing, ["missing"]);
  assert.equal(clock.size, 0);
  assert.equal(t2.mediaSent().length, 0);
  h.control(room, { v: 3, end: true });
});

test("dtmf: caller keys forward in every non-ended state with unique ids; named keys map; other legs ignored", () => {
  const h = makeHarness();
  const room = "dtmf-room";
  h.openBrowser(room, "maya");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  const o = h.openOutside(room);
  const send = (digit, shape = "dtmf") => {
    const msg = { event: "dtmf" };
    if (shape === "dtmf") msg.dtmf = { digit };
    else msg.digit = digit;
    t.recvJson(msg);
  };
  // Held, then during active clip (hold false not needed; room in hold state).
  h.control(room, { v: 1, hold: true, talk: [] });
  send("1");
  send("2", "flat");
  send("0");
  send("9");
  send("*");
  send("#");
  for (const [raw, want] of [["star", "*"], ["asterisk", "*"], ["pound", "#"], ["hash", "#"], ["number_sign", "#"], ["ZERO", "0"], ["five", "5"], ["Nine", "9"]]) {
    send(raw);
  }
  send("x");
  send("");
  t.recvJson({ event: "dtmf" });
  // Outside leg keys count but are never forwarded.
  o.recvJson({ event: "dtmf", dtmf: { digit: "3" } });
  const events = h.eventsOf(room, "dtmf");
  assert.deepEqual(events.map((e) => e.body.digit), ["1", "2", "0", "9", "*", "#", "*", "*", "#", "#", "#", "0", "5", "9"]);
  assert.equal(events.length, 14);
  for (const e of events) {
    assert.equal(e.validSig, true);
    assert.equal(e.body.event, "dtmf");
    assert.equal(e.body.room, room);
    assert.equal(e.body.user, null);
    assert.ok(e.body.id && typeof e.body.id === "string");
    assert.equal(typeof e.body.at, "number");
    assert.equal(e.body.room, room);
  }
  assert.equal(new Set(events.map((e) => e.body.id)).size, events.length, "every key event has its own id");
  // Counts caller valid, caller invalid, and outside dtmf.
  assert.equal(h.statsOf(room).telnyxEvents.dtmf, 18);

  // Forwarded while staff talk and while listen body changes; still caller leg only.
  h.control(room, { v: 2, talk: ["maya"], hold: false });
  t.recvJson({ event: "dtmf", dtmf: { digit: "4" } });
  assert.deepEqual(h.eventsOf(room, "dtmf").at(-1).body.digit, "4");
  // Ended room ignores dtmf.
  const before = h.eventsOf(room, "dtmf").length;
  const countBefore = h.statsOf(room).telnyxEvents.dtmf;
  h.control(room, { v: 3, end: true });
  t.recvJson({ event: "dtmf", dtmf: { digit: "5" } });
  assert.equal(h.eventsOf(room, "dtmf").length, before);
  assert.equal(h.statsOf(room).telnyxEvents.dtmf, countBefore);
});

test("staff volume is applied once per staff voice before mixing, even with two listeners", () => {
  const room = mixedRoom();
  room.talk = new Set(["a"]);
  room.listen = new Set(["s", "b"]);
  reconcile(room, 0);
  const boosted = boostStaffFrame(payloadFor(2));
  assert.ok(!boosted.equals(payloadFor(2)), "boost changes the staff frame");
  pushFrame(room, "@caller", payloadFor(1), 0);
  pushFrame(room, "a", payloadFor(2), 0);
  pushFrame(room, "@caller", payloadFor(3), 0);
  pushFrame(room, "a", payloadFor(4), 0);
  for (const listener of ["s", "b"]) {
    const frames = room.mix.queues.get(listener).get("a").frames.map((f) => f.payload);
    assert.ok(frames[0].equals(boosted), "queued once, not boosted per listener: " + listener);
  }
  const out = tick(room, 0).find((d) => d.listener === "s").frame;
  assert.ok(out.equals(mixUlawFrames([payloadFor(1), boosted])), "not boosted twice in the mix");
});

test("control bye: strict shape 400; unknown warnings; left/not_live/removed send bye + close 4000 after new lists apply", () => {
  const h = makeHarness();
  const room = "bye-basic";
  const { ws: a } = h.openBrowser(room, "a");
  const { ws: b } = h.openBrowser(room, "b");
  const t = h.openTelnyx(room); h.telnyxStart(t);
  h.control(room, { v: 1, talk: ["a", "b"], hold: false });

  const badByes = [
    "a",
    [null],
    [{}],
    [{ user: "a" }],
    [{ user: 5, reason: "left" }],
    [{ user: "a", reason: "ended" }],
    [{ user: "a", reason: "taken_over" }],
    [{ user: "a", reason: "not-live" }],
    [{ user: "a", reason: "left", extra: true }, { user: "b", reason: "bogus" }],
  ];
  for (const bye of badByes) {
    const res = h.control(room, { v: 50, bye });
    assert.equal(res.status, 400, JSON.stringify(bye));
    assert.deepEqual(res.body, { ok: false, error: "bad_bye" });
  }
  assert.equal(h.roomOf(room).v, 1);
  assert.deepEqual([...h.roomOf(room).talk], ["a", "b"]);

  let snapshotAtClose = null;
  const origClose = a.close.bind(a);
  a.close = (code, reason) => {
    snapshotAtClose = { v: h.roomOf(room).v, talk: [...h.roomOf(room).talk], hold: h.roomOf(room).hold };
    origClose(code, reason);
  };
  a.clearSent(); b.clearSent();
  const left = h.control(room, {
    v: 2, talk: ["b"], hold: false,
    bye: [
      { user: "ghost", reason: "left" },
      { user: "@outside", reason: "left" },
      { user: "a", reason: "left" },
    ],
  });
  assert.equal(left.status, 200);
  assert.ok(left.body.warnings.includes("bye_unknown:ghost"));
  assert.ok(left.body.warnings.includes("bye_unknown:@outside"));
  assert.ok(!left.body.sockets.some((s) => s.user === "a"));
  assert.deepEqual(snapshotAtClose, { v: 2, talk: ["b"], hold: false }, "lists applied before close");
  assert.deepEqual(a.closed, { code: 4000, reason: "left" });
  assert.ok(a.textSent().some((m) => m.t === "bye" && m.reason === "left"));
  assert.equal(h.roomOf(room).browsers.has("a"), false);
  assert.equal(b.lastState().v, 2);
  const lostA = h.eventsOf(room, "staff_lost").filter((e) => e.body.user === "a");
  assert.equal(lostA.length, 1);
  // Only listeners who lost a source were purged / state still has b live.
  assert.deepEqual([...h.roomOf(room).talk], ["b"]);

  b.clearSent();
  const notLive = h.control(room, { v: 3, talk: [], hold: true, bye: [{ user: "b", reason: "not_live" }] });
  assert.equal(notLive.status, 200);
  assert.ok(b.textSent().some((m) => m.t === "bye" && m.reason === "not_live"));
  assert.deepEqual(b.closed, { code: 4000, reason: "not_live" });
  assert.equal(h.roomOf(room).browsers.size, 0);

  // Access removal closes the removed person's socket with reason "removed".
  const { ws: c } = h.openBrowser(room, "c");
  c.clearSent();
  const removed = h.control(room, { v: 4, talk: [], hold: true, bye: [{ user: "c", reason: "removed" }] });
  assert.equal(removed.status, 200);
  assert.ok(c.textSent().some((m) => m.t === "bye" && m.reason === "removed"));
  assert.deepEqual(c.closed, { code: 4000, reason: "removed" });
  assert.equal(h.roomOf(room).browsers.size, 0);
  h.control(room, { v: 5, end: true });
});

test("bye body repeated, older, or sent before a socket connects never closes a newer socket", () => {
  const h = makeHarness();
  const room = "bye-ordering";
  const { ws: a1 } = h.openBrowser(room, "a");
  const first = h.control(room, { v: 5, bye: [{ user: "a", reason: "left" }] });
  assert.equal(first.status, 200);
  assert.deepEqual(a1.closed, { code: 4000, reason: "left" });

  const { ws: a2 } = h.openBrowser(room, "a");
  const repeated = h.control(room, { v: 5, bye: [{ user: "a", reason: "left" }] });
  assert.equal(repeated.status, 200);
  assert.equal(repeated.body.ignored, true);
  assert.equal(a2.closed, null);
  assert.equal(a2.readyState, 1);
  const older = h.control(room, { v: 4, bye: [{ user: "a", reason: "not_live" }] });
  assert.equal(older.status, 200);
  assert.equal(older.body.ignored, true);
  assert.equal(a2.closed, null);
  const newer = h.control(room, { v: 6, hold: true });
  assert.equal(newer.status, 200);
  assert.equal(a2.closed, null);
  assert.equal(h.roomOf(room).browsers.get("a").ws, a2);

  const { ws: b1 } = h.openBrowser(room, "b");
  b1.remoteClose(1006);
  const noTarget = h.control(room, { v: 7, bye: [{ user: "b", reason: "not_live" }] });
  assert.equal(noTarget.status, 200);
  assert.equal(noTarget.body.warnings, undefined);
  const { ws: b2 } = h.openBrowser(room, "b");
  const repeatB = h.control(room, { v: 7, bye: [{ user: "b", reason: "not_live" }] });
  assert.equal(repeatB.body.ignored, true);
  assert.equal(b2.closed, null);
  assert.equal(h.roomOf(room).browsers.get("b").ws, b2);
  h.control(room, { v: 8, end: true });
});

test("bye closes both the current browser socket and a pending renew socket for that person", () => {
  const h = makeHarness({ renewWindowMs: 1000 });
  const room = "bye-renew";
  const { ws: current } = h.openBrowser(room, "a");
  const { ws: renewing } = h.openBrowser(room, "a", { renew: true });
  current.clearSent(); renewing.clearSent();
  const res = h.control(room, { v: 1, bye: [{ user: "a", reason: "left" }] });
  assert.equal(res.status, 200);
  assert.deepEqual(renewing.closed, { code: 4000, reason: "left" });
  assert.ok(renewing.textSent().some((m) => m.t === "bye" && m.reason === "left"));
  assert.deepEqual(current.closed, { code: 4000, reason: "left" });
  assert.ok(current.textSent().some((m) => m.t === "bye" && m.reason === "left"));
  assert.equal(h.roomOf(room).browsers.has("a"), false);
  assert.equal(h.roomOf(room).pendingRenews.has("a"), false);
});
