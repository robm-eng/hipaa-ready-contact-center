// Small measurement script for MIX.md v4:
// 1. Time per 20 ms mixed tick for 1 room and 30 rooms x 3 people.
// 2. Added delay for a 3-person (mixed) call and a 2-person (straight) call.
// Fake sockets and an injected clock only; no network, no timers left behind.
import { RelayCore } from "../src/core.mjs";
import { makeBrowserFrame } from "../src/contract.mjs";
import {
  createMixState, reconcile, pushFrame, tick, FRAME_MS, MAX_FRAME_AGE_MS,
} from "../src/mix.mjs";

class SinkWs {
  constructor() { this.readyState = 1; this.bufferedAmount = 0; this.handlers = {}; this.sent = 0; }
  on(event, fn) { (this.handlers[event] ||= []).push(fn); return this; }
  emit(event, ...args) { for (const fn of this.handlers[event] || []) fn(...args); }
  send() { this.sent += 1; }
  close() { this.readyState = 3; }
}

function payloadFor(n) {
  const b = Buffer.alloc(160);
  for (let i = 0; i < 160; i++) b[i] = (n * 31 + i * 7) & 0xff;
  return b;
}

function pct(sorted, p) {
  const i = Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1));
  return sorted[i];
}

function summarize(samplesMs) {
  const s = samplesMs.slice().sort((a, b) => a - b);
  const round = (x) => Number(x.toFixed(5));
  return {
    samples: s.length,
    minMs: round(s[0]),
    medianMs: round(s[Math.floor(s.length / 2)]),
    p95Ms: round(pct(s, 0.95)),
    maxMs: round(s[s.length - 1]),
  };
}

function makeRoom(core, id, clock) {
  const tel = new SinkWs();
  core.attachTelnyx(id, tel, { streamUrl: `wss://relay.test/v1/telnyx/${id}` });
  tel.emit("message", JSON.stringify({ event: "start", start: { media_format: { encoding: "PCMU", sample_rate: 8000 } } }), false);
  const a = new SinkWs();
  const b = new SinkWs();
  core.attachBrowser(id, a, { user: "a", name: "a", tab: "t", jti: `jti-a-${id}` });
  core.attachBrowser(id, b, { user: "b", name: "b", tab: "t", jti: `jti-b-${id}` });
  const res = core.applyControl(id, {
    v: 1, hold: false, end: false, talk: ["a", "b"], consult: [], listen: [], coach: [], say: [], rec: null,
  });
  if (!res.body.ok || core.getRoom(id).gate.size) throw new Error("room setup failed: " + JSON.stringify(res.body));
  const room = core.getRoom(id);
  if (room.mixTimer) { clearTimeout(room.mixTimer); room.mixTimer = null; }
  return { id, room, tel, a, b, clock };
}

function feedSlot(r, seq, now) {
  const payload = payloadFor(seq % 4000);
  r.tel.emit("message", JSON.stringify({
    event: "media", media: { payload: payload.toString("base64") },
  }), false);
  const frameA = makeBrowserFrame({ seq: seq & 0xffff, clockMs: now >>> 0, payload });
  const frameB = makeBrowserFrame({ seq: seq & 0xffff, clockMs: now >>> 0, payload });
  r.a.emit("message", frameA, true);
  r.b.emit("message", frameB, true);
}

function benchTicks(roomCount, slots) {
  const clock = { now: 1_000_000 };
  const core = new RelayCore({
    secret: "measure-secret", publicKeyB64: "", appUrl: "", log: () => {}, fetchImpl: null,
    now: () => clock.now,
  });
  const rooms = [];
  for (let i = 0; i < roomCount; i++) rooms.push(makeRoom(core, `bench-${roomCount}-${i}`, clock));
  const sweepTimes = [];
  const perRoomTimes = [];
  const feedWarm = 20;
  for (let s = 0; s < feedWarm; s++) {
    clock.now += FRAME_MS;
    for (const r of rooms) {
      feedSlot(r, s, clock.now);
      if (r.room.mixTimer) { clearTimeout(r.room.mixTimer); r.room.mixTimer = null; }
      r.room.mixNextAt = clock.now;
      core.runMixTimer(r.room);
    }
  }
  for (let s = 0; s < slots; s++) {
    const seq = feedWarm + s;
    clock.now += FRAME_MS;
    for (const r of rooms) feedSlot(r, seq, clock.now);
    for (const r of rooms) { if (r.room.mixTimer) { clearTimeout(r.room.mixTimer); r.room.mixTimer = null; } r.room.mixNextAt = clock.now; }
    const t0 = process.hrtime.bigint();
    for (const r of rooms) core.runMixTimer(r.room);
    const sweepMs = Number(process.hrtime.bigint() - t0) / 1e6;
    sweepTimes.push(sweepMs);
    perRoomTimes.push(sweepMs / rooms.length);
  }
  for (const r of rooms) {
    if (r.room.mixTimer) { clearTimeout(r.room.mixTimer); r.room.mixTimer = null; }
    core.applyControl(r.id, {
      v: 2, hold: false, end: true, talk: [], consult: [], listen: [], coach: [], say: [], rec: null,
    });
    if (r.room.mixTimer) { clearTimeout(r.room.mixTimer); r.room.mixTimer = null; }
  }
  return { rooms: roomCount, peoplePerRoom: 3, slots, sweepAllRooms: summarize(sweepTimes), perRoomTick: summarize(perRoomTimes) };
}

function straightRoom() {
  const room = {
    talk: new Set(["a"]), consult: new Set(), listen: new Set(), coach: new Map(),
    hold: false, gate: new Map(), browsers: new Map(),
    telnyx: { ws: { readyState: 1 } }, telnyxReady: true, outside: null,
  };
  room.browsers.set("a", { user: "a", ws: { readyState: 1 }, connected: true });
  return room;
}

function delayProbe() {
  // 3-person mixed call: listener s hears caller + a + b (mixed); only caller
  // sends so the delivered frame identifies its arrival time.
  const offsets = Array.from({ length: 20 }, (_, i) => i);
  const delays = [];
  for (const offset of offsets) {
    const room = straightRoom();
    room.talk = new Set(["a", "b"]);
    room.listen = new Set(["s"]);
    room.browsers.set("b", { user: "b", ws: { readyState: 1 }, connected: true });
    room.browsers.set("s", { user: "s", ws: { readyState: 1 }, connected: true });
    room.mix = createMixState();
    reconcile(room, 0);
    const frames = 50;
    const arrival = new Map();
    for (let k = 0; k < frames; k++) {
      const p = payloadFor(1000 + 20 * offset + k);
      arrival.set(p.toString("hex"), offset + k * FRAME_MS);
    }
    let next = 0;
    for (let t = FRAME_MS; t <= offset + frames * FRAME_MS + 80; t += FRAME_MS) {
      while (next < frames && offset + next * FRAME_MS <= t) {
        pushFrame(room, "@caller", payloadFor(1000 + 20 * offset + next), offset + next * FRAME_MS);
        next += 1;
      }
      const deliveries = tick(room, t);
      const d = deliveries.find((x) => x.listener === "s");
      if (!d) continue;
      const key = d.frame.toString("hex");
      if (arrival.has(key)) {
        delays.push(t - arrival.get(key));
        arrival.delete(key);
      }
    }
    if (arrival.size) throw new Error("mixed delay probe lost frames: " + arrival.size);
  }
  const ds = delays.slice().sort((a, b) => a - b);
  const mean = delays.reduce((a, b) => a + b, 0) / delays.length;
  const straight = straightRoom();
  straight.mix = createMixState();
  reconcile(straight, 0);
  const p = payloadFor(7);
  const out = pushFrame(straight, "@caller", p, 12345);
  const straightDelayMs = out.length === 1 && out[0].frame === p && out[0].listener === "a" ? 0 : null;
  return {
    threePerson: {
      samples: delays.length,
      minAddedMs: ds[0],
      meanAddedMs: Number(mean.toFixed(2)),
      medianAddedMs: ds[Math.floor(ds.length / 2)],
      maxAddedMs: ds[ds.length - 1],
      within_20_to_40: delays.every((d) => d >= 20 && d <= MAX_FRAME_AGE_MS),
    },
    twoPerson: { addedMs: straightDelayMs, sameFrameBuffer: out.length === 1 && out[0].frame === p },
  };
}

const out = {
  tickTime: [benchTicks(1, 1500), benchTicks(30, 250)],
  addedDelay: delayProbe(),
};
console.log(JSON.stringify(out, null, 2));
