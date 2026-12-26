// Round 3: one long in-process relay + browser-client journey.
// Fake phone legs and fake browser audio engines run on mock timers so every
// 20 ms frame can be matched exactly: who hears whom, clips, DTMF, gates,
// renew, handover, three-way, outside guard, and a listener.
import test, { mock } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { SoftphoneClient } from "../lib/softphone-client/v4.mjs";
import { encodeRenewed } from "../lib/softphone-client/protocol.mjs";
import { RelayCore } from "../relay/src/core.mjs";
import {
  BridgeClientSocket,
  FakeWs,
  RelaySideWs,
  makeEngine,
  memoryStorage,
  jsonRes,
} from "./helpers/full-world.mjs";
import {
  makeBrowserToken,
  verifyControlHeaders,
  encodeUlawInt16,
  mixUlawFrames,
} from "../relay/src/contract.mjs";
import { makeHoldFrame } from "../relay/src/hold-sound.mjs";
import { guardToneFrame } from "../relay/src/mix.mjs";
import { boostStaffFrame } from "../relay/src/staff-gain.mjs";
import {
  LIVE_MESSAGE,
  LISTENING_MESSAGE,
} from "../lib/softphone-client/v4.mjs";

const EPOCH = 1_800_000_000_000;
const FRAME_BYTES = 160;
const SILENCE = Buffer.alloc(FRAME_BYTES, 0xff);

async function flush() {
  for (let i = 0; i < 80; i++) await Promise.resolve();
}

async function advance(ms = 20) {
  await flush();
  mock.timers.tick(ms);
  await flush();
}

function relayMix(frames) {
  return mixUlawFrames(frames) || Buffer.alloc(FRAME_BYTES, 0xff);
}

function assertFrames(actual, expected, label) {
  assert.equal(
    actual.length,
    expected.length,
    `${label}: frame count ${actual.length} !== ${expected.length}`,
  );
  for (let i = 0; i < expected.length; i++) {
    assert.ok(
      actual[i].equals(expected[i]),
      `${label}: frame ${i} mismatch\n got ${actual[i].toString("hex")}\nwant ${expected[i].toString("hex")}`,
    );
  }
}

function assertSeqContinuous(incoming, label) {
  const seqs = incoming.map((f) => f.seq);
  for (let i = 0; i < seqs.length; i++) {
    assert.equal(seqs[i], i, `${label}: seq ${i} was ${seqs[i]}`);
  }
}

const TONE_FREQ = { caller: 311, maya: 523, luis: 719, outside: 907 };
const toneIndex = { caller: 0, maya: 0, luis: 0, outside: 0 };

function nextTone(who) {
  const index = toneIndex[who]++;
  const freq = TONE_FREQ[who];
  const out = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES; i++) {
    const t = (index * FRAME_BYTES + i) / 8000;
    const v = 0.2 * Math.sin(2 * Math.PI * freq * t + index * 0.37);
    out[i] = encodeUlawInt16(Math.round(v * 32767));
  }
  return out;
}

function clipFrames(fill, count) {
  return Buffer.concat(
    Array.from({ length: count }, (_, i) =>
      Buffer.alloc(FRAME_BYTES, (fill + i * 7) & 0xff),
    ),
  );
}

function framesOf(buffer) {
  const out = [];
  for (let offset = 0; offset < buffer.length; offset += FRAME_BYTES) {
    out.push(Buffer.from(buffer.subarray(offset, offset + FRAME_BYTES)));
  }
  return out;
}

const CLIPS = {
  number_2: clipFrames(0x11, 3),
  offer: clipFrames(0x33, 4),
  callback_confirm: clipFrames(0x55, 2),
};

function payloadFor(n) {
  const b = Buffer.alloc(FRAME_BYTES);
  for (let i = 0; i < FRAME_BYTES; i++) b[i] = (n * 31 + i * 7) & 0xff;
  return b;
}

function makeWorld(options = {}) {
  const secret = crypto.randomBytes(32).toString("hex");
  const roomId = options.roomId || "room-long";
  const appEvents = [];
  const appFetch = async (url, opts) => {
    const check = verifyControlHeaders(
      secret,
      opts.headers["x-cc-ts"],
      opts.headers["x-cc-sig"],
      opts.body,
    );
    appEvents.push({ url, body: JSON.parse(opts.body), validSig: check.ok });
    return { ok: true };
  };
  const loadClip = options.loadClip || ((id) => CLIPS[id] ?? null);
  const core = new RelayCore({
    secret,
    appUrl: "https://app.test",
    log: () => {},
    fetchImpl: appFetch,
    gateRetryMs: options.gateRetryMs ?? 50,
    renewWindowMs: options.renewWindowMs ?? 2000,
    loadClip,
  });
  const world = {
    secret,
    roomId,
    core,
    appEvents,
    tokenBodies: [],
    presenceBodies: [],
    sockets: [],
    relaySockets: [],
    clients: {},
    jti: 0,
    v: 0,
  };

  world.fetchImpl = async (url, init) => {
    const body = init?.body ? JSON.parse(init.body) : null;
    if (url === "/api/softphone/presence") {
      world.presenceBodies.push(body);
      return jsonRes(200, { active: true });
    }
    if (url === "/api/softphone/token") {
      world.tokenBodies.push(body);
      if (!body || typeof body.callId !== "string") {
        return jsonRes(400, { error: "bad_token_request" });
      }
      world.jti += 1;
      const payload = {
        room: body.callId,
        user: body.agentId || "unknown",
        name: body.agentId || "unknown",
        tab: body.tab || "",
        exp: Math.floor(Date.now() / 1000) + 60,
        jti: "jti-" + world.jti,
      };
      if (body.renew === true) payload.renew = true;
      const token = makeBrowserToken(world.secret, payload);
      return jsonRes(200, {
        url: "wss://relay.example/v1/browser/" + encodeURIComponent(body.callId),
        token,
        room: body.callId,
        ...(body.listenOnly === true ? { listenOnly: true } : {}),
      });
    }
    throw new Error("Unexpected request " + url);
  };

  world.control = (body) => {
    if (body.v == null) world.v += 1;
    const v = body.v != null ? body.v : world.v;
    if (body.v != null) world.v = Math.max(world.v, body.v);
    return core.applyControl(roomId, {
      hold: false,
      end: false,
      talk: [],
      consult: [],
      listen: [],
      coach: [],
      gate: [],
      say: [],
      rec: null,
      ...body,
      v,
    });
  };

  world.connectClient = (userId, opts = {}) => {
    const engine = opts.engine || makeEngine();
    const client = new SoftphoneClient({
      agentId: userId,
      fetchImpl: world.fetchImpl,
      engine,
      sessionStorage: memoryStorage({ "cc-softphone-tab": "tab-" + userId }),
      localStorage: memoryStorage(),
      createSocket: (url, protocols) =>
        new BridgeClientSocket(world, url, protocols[1]),
      ...(opts.connectionOptions ? { connectionOptions: opts.connectionOptions } : {}),
      onCallEnded: opts.onCallEnded || (() => {}),
    });
    const entry = { client, engine, userId, txSeq: 0 };
    world.clients[userId] = entry;
    return entry;
  };

  world.socketsFor = (userId) =>
    world.sockets.filter((socket) => socket.user === userId);
  world.socketFor = (userId) => world.socketsFor(userId)[0];

  world.attachTelnyx = () => {
    const ws = new FakeWs();
    core.attachTelnyx(roomId, ws, {
      streamUrl: "wss://relay.test/v1/telnyx/" + roomId,
    });
    ws.recvJson({
      event: "start",
      start: { media_format: { encoding: "PCMU", sample_rate: 8000 } },
    });
    world.telnyx = ws;
    return ws;
  };

  world.attachOutside = () => {
    const ws = new FakeWs();
    core.attachTelnyx(roomId, ws, {
      streamUrl:
        "wss://relay.test/v1/telnyx/" + roomId + "?stream=@outside",
    });
    ws.recvJson({
      event: "start",
      start: { media_format: { encoding: "PCMU", sample_rate: 8000 } },
    });
    world.outside = ws;
    return ws;
  };

  world.sendMedia = (ws, payload) => {
    ws.recvJson({
      event: "media",
      media: { payload: Buffer.from(payload).toString("base64") },
    });
  };
  world.telnyxMedia = (payload) => world.sendMedia(world.telnyx, payload);

  world.cleanup = () => {
    for (const entry of Object.values(world.clients)) {
      try {
        entry.client.destroy();
      } catch {}
    }
    try {
      world.control({ end: true });
    } catch {}
  };

  return world;
}

function mediaOf(ws) {
  return ws.mediaSent();
}

function incomingPayloads(entry) {
  return entry.engine.incoming.map((f) => Buffer.from(f.payload));
}

function speak(entry, frame) {
  entry.engine.onMedia(frame, entry.txSeq++, Date.now() >>> 0);
}

function speakWho(entry, who) {
  const frame = nextTone(who);
  speak(entry, frame);
  return frame;
}

function feedCaller(world, frame) {
  world.telnyxMedia(frame);
}

function feedOutside(world, frame) {
  world.sendMedia(world.outside, frame);
}

function eventsOf(world, name, userId) {
  return world.appEvents.filter(
    (e) =>
      e.body.room === world.roomId &&
      e.body.event === name &&
      (userId === undefined || e.body.user === userId),
  );
}

function assertEventKeys(ev, keys, label) {
  assert.equal(ev.validSig, true, `${label}: signature`);
  assert.deepEqual(Object.keys(ev.body).sort(), keys.slice().sort(), label);
}

test("relay + browser client long journey: clips, DTMF, consult, gate, renew, outside guard, listener", async () => {
  mock.timers.enable({
    apis: ["setTimeout", "setInterval", "Date"],
    now: EPOCH,
  });
  const w = makeWorld({ gateRetryMs: 50 });
  try {
    const stats = () => w.core.roomStats(w.core.getRoom(w.roomId)).stats;
    const maya = w.connectClient("maya", {
      connectionOptions: { renewAfterMs: 1600, renewRetryMs: 250 },
    });
    const luis = w.connectClient("luis", {
      connectionOptions: { renewAfterMs: 1_000_000_000 },
    });
    const sup = w.connectClient("sup", {
      connectionOptions: { renewAfterMs: 1_000_000_000 },
    });
    const mayaStatuses = [];
    maya.client.subscribe((s) => mayaStatuses.push(s.status));

    await maya.client.activate();
    await luis.client.activate();
    await maya.client.connect(w.roomId);
    await luis.client.connect(w.roomId);
    await flush();
    w.socketFor("maya").accept();
    w.socketFor("luis").accept();
    await flush();
    assert.equal(maya.client.getState().status, "connected");
    assert.equal(luis.client.getState().status, "connected");

    await sup.client.connect(w.roomId, { listenOnly: true });
    await flush();
    w.socketFor("sup").accept();
    await flush();
    assert.equal(sup.client.getState().status, "listening");
    assert.equal(sup.client.getState().listenOnly, true);
    assert.equal(sup.client.getState().screenMessage, LISTENING_MESSAGE);
    assert.equal(sup.engine.activateCalls.length, 0, "listener never opens a mic");

    // Caller leg opens; waiting caller starts hearing hold sound.
    const t = w.attachTelnyx();
    await flush();
    assert.equal(stats().holdFramesSent, 1);
    assertFrames(mediaOf(t), [makeHoldFrame(0)], "caller waiting hold first frame");

    // ---- Phase 1: caller waits with hold sound, clips, DTMF, answer cuts ----
    t.clearSent();
    for (let i = 0; i < 3; i++) await advance(20);
    assertFrames(
      mediaOf(t),
      [makeHoldFrame(1), makeHoldFrame(2), makeHoldFrame(3)],
      "waiting caller hears only hold",
    );
    assert.equal(stats().holdFramesSent, 4);
    assert.equal(maya.engine.incoming.length, 0);
    assert.equal(luis.engine.incoming.length, 0);
    assert.equal(sup.engine.incoming.length, 0);

    // "number 2" + offer clip list with say_id.
    t.clearSent();
    let res = w.control({
      hold: true,
      talk: [],
      say: ["number_2", "offer"],
      say_id: "offer-1",
    });
    assert.equal(res.status, 200);
    assert.equal(w.core.getRoom(w.roomId).clipPlayer.active, true);
    assertFrames(mediaOf(t), [framesOf(CLIPS.number_2)[0]], "clip starts at once");
    t.clearSent();
    for (let i = 0; i < 7; i++) await advance(20); // 6 more frame ticks + end tick
    const clipPlayback = [
      ...framesOf(CLIPS.number_2).slice(1),
      ...framesOf(CLIPS.offer),
      makeHoldFrame(0),
    ];
    assertFrames(mediaOf(t), clipPlayback, "caller hears number 2, offer, then hold resumes");
    assert.equal(w.core.getRoom(w.roomId).clipPlayer.active, false);
    assert.equal(stats().holdFramesSent, 5);
    const sayDone1 = eventsOf(w, "say_done");
    assert.equal(sayDone1.length, 1);
    assertEventKeys(
      sayDone1[0],
      ["id", "room", "event", "user", "at", "say_id", "reason", "clips"],
      "say_done ended",
    );
    assert.equal(sayDone1[0].body.user, null);
    assert.equal(sayDone1[0].body.say_id, "offer-1");
    assert.equal(sayDone1[0].body.reason, "ended");
    assert.deepEqual(sayDone1[0].body.clips, ["number_2", "offer"]);
    assert.equal(maya.engine.incoming.length, 0, "clips never reach staff");
    assert.equal(luis.engine.incoming.length, 0);
    assert.equal(sup.engine.incoming.length, 0);

    // Caller presses 1; each key is its own app event with the digit.
    t.recvJson({ event: "dtmf", dtmf: { digit: "1" } });
    await flush();
    assert.equal(stats().telnyxEvents.dtmf, 1);
    const dtmfEvents = eventsOf(w, "dtmf");
    assert.equal(dtmfEvents.length, 1);
    assertEventKeys(
      dtmfEvents[0],
      ["id", "room", "event", "user", "at", "digit"],
      "dtmf event",
    );
    assert.equal(dtmfEvents[0].body.digit, "1");
    assert.equal(dtmfEvents[0].body.user, null);

    // Center answers the key with the confirm clip.
    t.clearSent();
    res = w.control({
      hold: true,
      talk: [],
      say: ["callback_confirm"],
      say_id: "confirm-1",
    });
    assert.equal(res.status, 200);
    assertFrames(
      mediaOf(t),
      [framesOf(CLIPS.callback_confirm)[0]],
      "confirm clip first frame",
    );
    t.clearSent();
    for (let i = 0; i < 2; i++) await advance(20);
    assertFrames(
      mediaOf(t),
      [framesOf(CLIPS.callback_confirm)[1], makeHoldFrame(0)],
      "confirm clip ends, hold resumes",
    );
    assert.equal(stats().holdFramesSent, 6);
    const sayDone2 = eventsOf(w, "say_done");
    assert.equal(sayDone2.length, 2);
    assert.equal(sayDone2[1].body.say_id, "confirm-1");
    assert.equal(sayDone2[1].body.reason, "ended");
    assert.deepEqual(sayDone2[1].body.clips, ["callback_confirm"]);

    // Same list + same say_id repeated must not restart.
    t.clearSent();
    const txBeforeRepeat = stats().txMediaFrames;
    res = w.control({
      hold: true,
      talk: [],
      say: ["callback_confirm"],
      say_id: "confirm-1",
    });
    assert.equal(res.status, 200);
    await flush();
    assert.equal(w.core.getRoom(w.roomId).clipPlayer.active, false);
    assert.equal(stats().txMediaFrames, txBeforeRepeat);
    assert.equal(mediaOf(t).length, 0);
    assert.equal(eventsOf(w, "say_done").length, 2);

    // Start another offer, then staff answers: real voice cuts the clip ("answer").
    t.clearSent();
    res = w.control({ hold: true, talk: [], say: ["offer"], say_id: "offer-2" });
    assert.equal(res.status, 200);
    assertFrames(mediaOf(t), [framesOf(CLIPS.offer)[0]], "offer-2 begins");
    t.clearSent();
    await advance(20);
    assertFrames(mediaOf(t), [framesOf(CLIPS.offer)[1]], "hold paused under clip");
    t.clearSent();
    res = w.control({
      hold: false,
      talk: ["maya"],
      say: ["offer"],
      say_id: "offer-2",
    });
    assert.equal(res.status, 200);
    assert.equal(w.core.getRoom(w.roomId).clipPlayer.active, false);
    const sayDone3 = eventsOf(w, "say_done");
    assert.equal(sayDone3.length, 3);
    assert.equal(sayDone3[2].body.reason, "answer");
    assert.equal(sayDone3[2].body.say_id, "offer-2");
    assert.deepEqual(sayDone3[2].body.clips, ["offer"]);
    assert.equal(mediaOf(t).length, 0, "answered caller hears no hold frames");

    // ---- Phase 2: caller answered by Maya, straight two-way sound ----
    const userLiveMaya = eventsOf(w, "user_live", "maya");
    assert.equal(userLiveMaya.length, 1);
    assertEventKeys(
      userLiveMaya[0],
      ["id", "room", "event", "user", "at", "v"],
      "user_live event",
    );
    assert.equal(userLiveMaya[0].body.v, 5);

    t.clearSent();
    const mayaIncomingBeforeTalk = maya.engine.incoming.length;
    const talkCallerTones = [];
    const talkMayaTones = [];
    for (let i = 0; i < 10; i++) {
      const cf = nextTone("caller");
      talkCallerTones.push(cf);
      feedCaller(w, cf);
      talkMayaTones.push(speakWho(maya, "maya"));
      await advance(20);
    }
    assertFrames(
      mediaOf(t),
      talkMayaTones.map(boostStaffFrame),
      "talk: caller hears Maya straight with no added frames",
    );
    assertFrames(
      incomingPayloads(maya).slice(mayaIncomingBeforeTalk),
      talkCallerTones,
      "talk: Maya hears caller straight with no added frames",
    );
    assert.equal(stats().mixCount, 0, "two-person talk uses no mixer");

    // ---- Phase 3: caller put on hold ----
    const droppedHeldBeforeC = stats().droppedHeld;
    const mayaIncomingBeforeHold = maya.engine.incoming.length;
    assert.equal(stats().holdFramesSent, 6);
    t.clearSent();
    res = w.control({
      hold: true,
      talk: [],
      say: ["offer"],
      say_id: "offer-2",
    });
    assert.equal(res.status, 200);
    assert.equal(eventsOf(w, "say_done").length, 3, "repeat after answer cut does not restart");
    assert.equal(w.core.getRoom(w.roomId).clipPlayer.active, false);
    assertFrames(mediaOf(t), [makeHoldFrame(0)], "hold starts with a frame at once");
    t.clearSent();
    for (let i = 0; i < 4; i++) {
      feedCaller(w, nextTone("caller")); // dropped while room.hold
      await advance(20);
    }
    assertFrames(
      mediaOf(t),
      [makeHoldFrame(1), makeHoldFrame(2), makeHoldFrame(3), makeHoldFrame(4)],
      "held caller hears only hold, no clip repeat",
    );
    assert.equal(stats().droppedHeld, droppedHeldBeforeC + 4, "held caller audio dropped");
    assert.equal(maya.engine.incoming.length, mayaIncomingBeforeHold, "held call has no staff audio");

    // ---- Phase 4: colleague joins privately (consult) while caller waits ----
    const mixBeforeConsult = stats().mixCount;
    const droppedHeldBeforeD = stats().droppedHeld;
    t.clearSent();
    res = w.control({
      hold: true,
      talk: [],
      consult: ["maya", "luis"],
      say: ["offer"],
      say_id: "offer-2",
    });
    assert.equal(res.status, 200);
    const mayaIncomingBeforeConsult = maya.engine.incoming.length;
    const luisIncomingBeforeConsult = luis.engine.incoming.length;
    const consultMayaTones = [];
    const consultLuisTones = [];
    for (let i = 0; i < 6; i++) {
      feedCaller(w, nextTone("caller")); // still dropped by hold
      consultMayaTones.push(speakWho(maya, "maya"));
      consultLuisTones.push(speakWho(luis, "luis"));
      await advance(20);
    }
    assertFrames(
      mediaOf(t),
      [
        makeHoldFrame(5),
        makeHoldFrame(6),
        makeHoldFrame(7),
        makeHoldFrame(8),
        makeHoldFrame(9),
        makeHoldFrame(10),
      ],
      "consult: caller still hears only hold",
    );
    assertFrames(
      incomingPayloads(maya).slice(mayaIncomingBeforeConsult),
      consultLuisTones.map(boostStaffFrame),
      "consult: Maya hears Luis only",
    );
    assertFrames(
      incomingPayloads(luis).slice(luisIncomingBeforeConsult),
      consultMayaTones.map(boostStaffFrame),
      "consult: Luis hears Maya only",
    );
    assert.equal(stats().droppedHeld, droppedHeldBeforeD + 6);
    assert.equal(stats().mixCount, mixBeforeConsult, "consult straight path uses no mixer");
    assert.equal(sup.engine.incoming.length, 0, "listener not in listen list hears nothing");

    // ---- Phase 5: handover to Luis with live-confirm gate ----
    const gateDropBefore = luis.engine.dropUnsentCalls;
    const gateToneBefore = luis.engine.playToneCalls;
    const luisSnapshots = [];
    const unsubLuis = luis.client.subscribe((s) => luisSnapshots.push(s));
    t.clearSent();
    res = w.control({
      hold: false,
      talk: ["luis"],
      gate: ["luis"],
      consult: [],
      say: ["offer"],
      say_id: "offer-2",
    });
    assert.equal(res.status, 200);
    const gateV = res.body.v;
    assert.equal(gateV, 8);
    assert.equal(w.core.getRoom(w.roomId).gate.get("luis"), gateV);
    let luisState = luis.client.getState();
    assert.equal(luisState.status, "live");
    assert.equal(luisState.screenState, "live");
    assert.equal(luisState.screenMessage, LIVE_MESSAGE);
    assert.equal(luisState.gateActive, true);
    assert.equal(luisState.gateV, gateV);
    assert.equal(luisState.gateMessage, LIVE_MESSAGE);
    assert.equal(luisState.relayState.gate, true);
    assert.equal(luis.engine.dropUnsentCalls, gateDropBefore + 1);
    assert.equal(luis.engine.playToneCalls, gateToneBefore + 1);
    assert.equal(mediaOf(t).length, 0, "gated staff is not heard by caller yet");

    // Before the live confirmation reaches the relay, caller still hears hold.
    mock.timers.tick(20);
    assert.equal(w.core.getRoom(w.roomId).gate.get("luis"), gateV);
    assertFrames(mediaOf(t), [makeHoldFrame(11)], "caller held while gate pending");

    await flush();
    assert.equal(w.core.getRoom(w.roomId).gate.has("luis"), false);
    luisState = luis.client.getState();
    assert.equal(luisState.status, "connected", "screen returns to connected after gate opens");
    assert.equal(luisState.gateActive, false);
    assert.equal(luisState.gateMessage, "");
    assert.equal(luisState.relayState.gate, false);
    assert.equal(luis.engine.dropUnsentCalls, gateDropBefore + 1, "no duplicate drop");
    assert.equal(luis.engine.playToneCalls, gateToneBefore + 1, "no duplicate tone");
    const luisLiveEvents = eventsOf(w, "user_live", "luis");
    assert.equal(luisLiveEvents.length, 1);
    assertEventKeys(
      luisLiveEvents[0],
      ["id", "room", "event", "user", "at", "v"],
      "user_live after gate",
    );
    assert.equal(luisLiveEvents[0].body.v, gateV);
    assert.ok(
      luisSnapshots.some(
        (s) => s.status === "live" && s.gateActive === true && s.gateV === gateV,
      ),
      "Luis saw the live gate state",
    );
    unsubLuis();

    t.clearSent();
    const luisIncomingBeforeTalk = luis.engine.incoming.length;
    const mayaIncomingBeforeHandover = maya.engine.incoming.length;
    const handoverCallerTones = [];
    const handoverLuisTones = [];
    for (let i = 0; i < 4; i++) {
      const cf = nextTone("caller");
      handoverCallerTones.push(cf);
      feedCaller(w, cf);
      handoverLuisTones.push(speakWho(luis, "luis"));
      await advance(20);
    }
    assertFrames(
      mediaOf(t),
      handoverLuisTones.map(boostStaffFrame),
      "handover: caller hears Luis straight after gate",
    );
    assertFrames(
      incomingPayloads(luis).slice(luisIncomingBeforeTalk),
      handoverCallerTones,
      "handover: Luis hears caller straight after gate",
    );
    assert.equal(maya.engine.incoming.length, mayaIncomingBeforeHandover);
    assert.equal(stats().mixCount, mixBeforeConsult, "handover straight path uses no mixer");

    // ---- Phase 6: three-way talk; Maya renews mid-stream ----
    t.clearSent();
    res = w.control({
      hold: false,
      talk: ["maya", "luis"],
      consult: [],
      say: ["offer"],
      say_id: "offer-2",
    });
    assert.equal(res.status, 200);
    assert.equal(maya.client.getState().renew.state, "idle", "renewal not due before three-way");
    const threeMayaBase = maya.engine.incoming.length;
    const threeLuisBase = luis.engine.incoming.length;
    const threeSupBase = sup.engine.incoming.length;
    const droppedStaleBeforeThree = stats().droppedStale;
    const C = [];
    const M = [];
    const L = [];
    let renewStarted = false;
    let accepted = false;
    let pendingTicks = 0;
    let postAcceptTicks = 0;
    let totalThreeSteps = 0;
    let renewSeenAtStep = null;
    let oldSocket = null;
    let pendingSocket = null;
    let oldSocketSentBeforeSwap = 0;
    while (totalThreeSteps < 120) {
      const cf = nextTone("caller");
      C.push(cf);
      feedCaller(w, cf);
      M.push(speakWho(maya, "maya"));
      L.push(speakWho(luis, "luis"));
      await advance(20);
      totalThreeSteps += 1;
      if (!renewStarted && maya.client.getState().renew.state === "renewing") {
        renewStarted = true;
        renewSeenAtStep = totalThreeSteps;
        oldSocket = w.socketFor("maya");
        pendingSocket = w.socketsFor("maya").at(-1);
        assert.notEqual(pendingSocket, oldSocket, "renew opens a second socket");
        assert.equal(pendingSocket.readyState, 0, "renew socket waits for open");
        assert.equal(maya.client.getState().renew.state, "renewing");
        const renewBody = w.tokenBodies.at(-1);
        assert.deepEqual(Object.keys(renewBody).sort(), ["agentId", "callId", "renew", "tab"]);
        assert.deepEqual(renewBody, {
          callId: w.roomId,
          tab: "tab-maya",
          agentId: "maya",
          renew: true,
        });
        oldSocketSentBeforeSwap = oldSocket.sentToRelay.filter((s) => s.binary).length;
        assert.ok(oldSocketSentBeforeSwap > 0, "old socket carried speech before renew");
      } else if (renewStarted && !accepted) {
        pendingTicks += 1;
        if (pendingTicks === 2) {
          // Old socket keeps carrying speech while the new one is pending.
          const midOldBinary = oldSocket.sentToRelay.filter((s) => s.binary).length;
          assert.ok(midOldBinary > oldSocketSentBeforeSwap, "speech continued on old socket");
          pendingSocket.accept();
          await flush();
          accepted = true;
          assert.equal(pendingSocket.sentToRelay[0].text, encodeRenewed());
          assert.equal(oldSocket.closeInfo.code, 4001);
          assert.equal(oldSocket.closeInfo.reason, "replaced");
          assert.equal(
            eventsOf(w, "staff_connected", "maya").length,
            2,
            "renew posts staff_connected again",
          );
          assert.equal(
            eventsOf(w, "staff_lost", "maya").length,
            0,
            "renew does not post staff_lost",
          );
          const renewedState = maya.client.getState();
          assert.equal(renewedState.renew.state, "renewed");
          assert.equal(renewedState.status, "connected");
          assert.equal(renewedState.lastClose, null);
          assert.equal(renewedState.relayState.renewing, false);
        }
      } else if (accepted) {
        postAcceptTicks += 1;
        if (postAcceptTicks >= 24) break;
      }
    }
    assert.ok(renewStarted, "Maya renewed during three-way streaming");
    assert.ok(accepted, "pending renew socket was accepted mid-stream");
    assert.ok(renewSeenAtStep > 0 && renewSeenAtStep < totalThreeSteps, "renew happened mid-stream");
    assert.ok(postAcceptTicks >= 24, "stream continued after renewal");
    // One drain tick delivers the final queued frame from each source.
    await advance(20);
    const N = totalThreeSteps;
    const expectedCaller3 = [SILENCE];
    for (let j = 0; j < N; j++) {
      expectedCaller3.push(relayMix([boostStaffFrame(M[j]), boostStaffFrame(L[j])]));
    }
    const expectedMaya3 = [SILENCE];
    const expectedLuis3 = [SILENCE];
    for (let j = 0; j < N; j++) {
      expectedMaya3.push(relayMix([C[j], boostStaffFrame(L[j])]));
      expectedLuis3.push(relayMix([C[j], boostStaffFrame(M[j])]));
    }
    assertFrames(mediaOf(t), expectedCaller3, "three-way: caller hears Maya+Luis mix");
    assertFrames(
      incomingPayloads(maya).slice(threeMayaBase),
      expectedMaya3,
      "three-way: Maya hears caller+Luis mix across renewal",
    );
    assertFrames(
      incomingPayloads(luis).slice(threeLuisBase),
      expectedLuis3,
      "three-way: Luis hears caller+Maya mix",
    );
    assert.equal(sup.engine.incoming.length, threeSupBase);
    assert.equal(stats().droppedStale, droppedStaleBeforeThree, "no stale frame drops in lockstep feed");
    assert.equal(maya.engine.startSendingCalls, 1, "capture not restarted on renew");
    assert.equal(maya.engine.startPlaybackCalls, 1, "playback not restarted on renew");
    assert.equal(mayaStatuses.includes("reconnecting"), false, "renew never reconnects");
    assertSeqContinuous(maya.engine.incoming, "Maya all incoming");
    assertSeqContinuous(luis.engine.incoming, "Luis all incoming");
    // New socket carried speech after the swap.
    const newSocket = w.socketsFor("maya").at(-1);
    assert.ok(newSocket.sentToRelay.some((s) => s.binary), "new socket carried speech after swap");

    // ---- Phase 7: three-way ends on hold; the same say list never restarts ----
    t.clearSent();
    const mayaBefore7 = maya.engine.incoming.length;
    const luisBefore7 = luis.engine.incoming.length;
    const supBefore7 = sup.engine.incoming.length;
    const droppedHeldBefore7 = stats().droppedHeld;
    res = w.control({
      hold: true,
      talk: [],
      consult: [],
      listen: [],
      say: ["offer"],
      say_id: "offer-2",
    });
    assert.equal(res.status, 200);
    assert.equal(w.core.getRoom(w.roomId).clipPlayer.active, false);
    assert.equal(eventsOf(w, "say_done").length, 3, "repeat say list/id after talk never restarts");
    assertFrames(mediaOf(t), [makeHoldFrame(0)], "hold after three-way starts at once");
    t.clearSent();
    for (let i = 0; i < 3; i++) {
      feedCaller(w, nextTone("caller"));
      await advance(20);
    }
    assertFrames(
      mediaOf(t),
      [makeHoldFrame(1), makeHoldFrame(2), makeHoldFrame(3)],
      "held after three-way: caller hears only hold",
    );
    assert.equal(stats().droppedHeld, droppedHeldBefore7 + 3, "held caller audio dropped");
    assert.equal(maya.engine.incoming.length, mayaBefore7);
    assert.equal(luis.engine.incoming.length, luisBefore7);
    assert.equal(sup.engine.incoming.length, supBefore7);

    // ---- Phase 8: outside phone joins a private consult while caller waits ----
    const holdBeforeOutside = stats().holdFramesSent;
    const o = w.attachOutside();
    await flush();
    const room8 = w.core.getRoom(w.roomId);
    assert.equal(room8.outside.ready, true, "outside leg ready");
    assert.equal(room8.outside.hasMedia, false, "outside has not spoken yet");
    assert.equal(mediaOf(o).length, 0, "outside attach sends no media");
    assert.equal(eventsOf(w, "outside_sound").length, 0, "no outside_sound before media");
    t.clearSent();
    await advance(20);
    assertFrames(mediaOf(t), [makeHoldFrame(4)], "outside attached: caller hold continues");
    assertFrames(mediaOf(o), [makeHoldFrame(4)], "outside attached: outside hears hold");
    assert.equal(stats().holdFramesSent, holdBeforeOutside + 2, "one hold frame sent to both legs");
    o.clearSent();

    feedOutside(w, nextTone("outside"));
    await flush();
    assert.equal(room8.outside.hasMedia, true);
    const outsideSound = eventsOf(w, "outside_sound");
    assert.equal(outsideSound.length, 1);
    assertEventKeys(
      outsideSound[0],
      ["id", "room", "event", "user", "at"],
      "outside_sound event",
    );
    assert.equal(outsideSound[0].body.user, "@outside");
    assert.equal(stats().droppedStale, droppedStaleBeforeThree, "outside first media no stale drop");

    t.clearSent();
    o.clearSent();
    const mayaBeforeConsultO = maya.engine.incoming.length;
    const luisBeforeConsultO = luis.engine.incoming.length;
    const supBeforeConsultO = sup.engine.incoming.length;
    const droppedHeldBeforeConsultO = stats().droppedHeld;
    const mixBeforeConsultO = stats().mixCount;
    res = w.control({
      hold: true,
      talk: [],
      consult: ["maya", "@outside"],
      say: ["offer"],
      say_id: "offer-2",
    });
    assert.equal(res.status, 200);
    const consultOutTones = [];
    const consultOutsideToMaya = [];
    for (let i = 0; i < 4; i++) {
      feedCaller(w, nextTone("caller"));
      consultOutTones.push(speakWho(maya, "maya"));
      const of = nextTone("outside");
      consultOutsideToMaya.push(of);
      feedOutside(w, of);
      await advance(20);
    }
    assertFrames(
      mediaOf(t),
      [makeHoldFrame(5), makeHoldFrame(6), makeHoldFrame(7), makeHoldFrame(8)],
      "consult outside: caller still hears only hold",
    );
    assertFrames(
      mediaOf(o),
      consultOutTones.map(boostStaffFrame),
      "consult outside: outside hears Maya straight",
    );
    assertFrames(
      incomingPayloads(maya).slice(mayaBeforeConsultO),
      consultOutsideToMaya,
      "consult outside: Maya hears outside straight",
    );
    assert.equal(stats().droppedHeld, droppedHeldBeforeConsultO + 4);
    assert.equal(stats().mixCount, mixBeforeConsultO, "consult outside straight path uses no mixer");
    assert.equal(luis.engine.incoming.length, luisBeforeConsultO);
    assert.equal(sup.engine.incoming.length, supBeforeConsultO);
    assert.equal(eventsOf(w, "say_done").length, 3);
    assert.equal(eventsOf(w, "outside_sound").length, 1);

    // ---- Phase 9: moving outside from consult to talk gives the outside leg a
    // 250 ms guard tone and hides it from the caller until the guard expires ----
    t.clearSent();
    o.clearSent();
    const droppedStaleBeforeGuard = stats().droppedStale;
    const mayaBeforeGuard = maya.engine.incoming.length;
    const luisBeforeGuard = luis.engine.incoming.length;
    const supBeforeGuard = sup.engine.incoming.length;
    const guardStart = Date.now();
    res = w.control({
      hold: false,
      talk: ["maya", "@outside"],
      consult: [],
      say: ["offer"],
      say_id: "offer-2",
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.v, 12);
    assert.equal(room8.outside.guardUntil, guardStart + 250);
    assertFrames(
      mediaOf(o),
      [guardToneFrame(0)],
      "outside guard: guard tone is the first media after the move",
    );
    const mayaGuardLive = eventsOf(w, "user_live", "maya");
    assert.equal(mayaGuardLive.length, 3);
    assert.deepEqual(
      mayaGuardLive.map((e) => e.body.v),
      [5, 9, 12],
    );
    assertEventKeys(
      mayaGuardLive[2],
      ["id", "room", "event", "user", "at", "v"],
      "user_live on guard move",
    );

    const Cg = [];
    const Mg = [];
    const Og = [];
    for (let i = 0; i < 12; i++) {
      const cf = nextTone("caller");
      Cg.push(cf);
      feedCaller(w, cf);
      Mg.push(speakWho(maya, "maya"));
      const of = nextTone("outside");
      Og.push(of);
      feedOutside(w, of);
      await advance(20);
    }
    assertFrames(
      mediaOf(t),
      Mg.map(boostStaffFrame),
      "guard: caller hears Maya straight, never outside",
    );
    assert.equal(Date.now(), guardStart + 240);

    // Frame 12 arrives before guard expiry; guard expires at +250 while the
    // hold/mix clocks stay on the 20 ms grid.
    const c12 = nextTone("caller");
    const o12 = nextTone("outside");
    feedCaller(w, c12);
    const m12 = speakWho(maya, "maya");
    feedOutside(w, o12);
    Cg.push(c12);
    Mg.push(m12);
    Og.push(o12);
    await advance(10); // to +250: caller hears Maya straight; guard timer expires
    assert.equal(room8.outside.guardUntil, 0, "guard cleared at +250");
    assert.equal(room8.outside.guardTimer, null);
    assertFrames(
      mediaOf(t),
      Mg.map(boostStaffFrame),
      "guard expiry boundary: caller still hears Maya straight through +250",
    );

    await advance(10); // to +260: first mix tick after expiry (caller prefill silence)
    const c13 = nextTone("caller");
    const o13 = nextTone("outside");
    feedCaller(w, c13);
    const m13 = speakWho(maya, "maya");
    feedOutside(w, o13);
    Cg.push(c13);
    Mg.push(m13);
    Og.push(o13);
    await advance(20); // to +280

    const c14 = nextTone("caller");
    const o14 = nextTone("outside");
    feedCaller(w, c14);
    const m14 = speakWho(maya, "maya");
    feedOutside(w, o14);
    Cg.push(c14);
    Mg.push(m14);
    Og.push(o14);
    await advance(20); // to +300
    await advance(20); // to +320: last queued frames consumed

    const outsideMixes = [];
    const mayaMixes = [];
    for (let i = 0; i < 15; i++) {
      outsideMixes.push(relayMix([Cg[i], boostStaffFrame(Mg[i])]));
      mayaMixes.push(relayMix([Cg[i], Og[i]]));
    }
    assertFrames(
      mediaOf(t),
      [
        ...Mg.slice(0, 13).map(boostStaffFrame),
        SILENCE,
        SILENCE,
        relayMix([boostStaffFrame(Mg[13]), Og[13]]),
        relayMix([boostStaffFrame(Mg[14]), Og[14]]),
      ],
      "guard ends: caller hears Maya straight then Maya+outside mixes",
    );
    assertFrames(
      mediaOf(o),
      [guardToneFrame(0), SILENCE, ...outsideMixes],
      "guard: outside hears guard tone then caller+Maya mixes",
    );
    assertFrames(
      incomingPayloads(maya).slice(mayaBeforeGuard),
      [SILENCE, ...mayaMixes],
      "guard: Maya hears caller+outside mixes",
    );
    assert.equal(stats().droppedStale, droppedStaleBeforeGuard, "no stale frame drops in guard window");
    assert.equal(luis.engine.incoming.length, luisBeforeGuard);
    assert.equal(sup.engine.incoming.length, supBeforeGuard);
    const outsideLive = eventsOf(w, "user_live", "@outside");
    assert.equal(outsideLive.length, 1);
    assert.equal(outsideLive[0].body.v, 12);
    assertEventKeys(
      outsideLive[0],
      ["id", "room", "event", "user", "at", "v"],
      "user_live outside after guard",
    );
    assert.equal(eventsOf(w, "say_done").length, 3);

    // ---- Phase 10: hold reset (every leg silent), then final four-source mix
    // with the supervisor listening and never sending ----
    t.clearSent();
    o.clearSent();
    const holdResetBefore = stats().holdFramesSent;
    const mayaBeforeTen = maya.engine.incoming.length;
    const luisBeforeTen = luis.engine.incoming.length;
    const supBeforeTen = sup.engine.incoming.length;
    const liveBeforeTen = eventsOf(w, "user_live").length;
    res = w.control({
      hold: true,
      talk: [],
      consult: [],
      listen: [],
      say: ["offer"],
      say_id: "offer-2",
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.v, 13);
    assertFrames(mediaOf(t), [makeHoldFrame(0)], "final reset: caller hold at once");
    assertFrames(mediaOf(o), [makeHoldFrame(0)], "final reset: outside hold at once");
    assert.equal(stats().holdFramesSent, holdResetBefore + 2);
    assert.equal(eventsOf(w, "user_live").length, liveBeforeTen);
    await advance(20);
    assertFrames(
      mediaOf(t),
      [makeHoldFrame(0), makeHoldFrame(1)],
      "final reset: caller hold tick",
    );
    assertFrames(
      mediaOf(o),
      [makeHoldFrame(0), makeHoldFrame(1)],
      "final reset: outside hold tick",
    );
    assert.equal(stats().holdFramesSent, holdResetBefore + 4);
    assert.equal(maya.engine.incoming.length, mayaBeforeTen);
    assert.equal(luis.engine.incoming.length, luisBeforeTen);
    assert.equal(sup.engine.incoming.length, supBeforeTen);
    assert.equal(eventsOf(w, "say_done").length, 3);

    t.clearSent();
    o.clearSent();
    res = w.control({
      hold: false,
      talk: ["maya", "luis", "@outside"],
      consult: [],
      listen: ["sup"],
      say: ["offer"],
      say_id: "offer-2",
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.v, 14);
    assert.equal(w.core.getRoom(w.roomId).gate.size, 0);

    const mayaFinalBase = maya.engine.incoming.length;
    const luisFinalBase = luis.engine.incoming.length;
    const supFinalBase = sup.engine.incoming.length;
    const C10 = [];
    const M10 = [];
    const L10 = [];
    const O10 = [];
    for (let i = 0; i < 8; i++) {
      const cf = nextTone("caller");
      C10.push(cf);
      feedCaller(w, cf);
      M10.push(speakWho(maya, "maya"));
      L10.push(speakWho(luis, "luis"));
      const of = nextTone("outside");
      O10.push(of);
      feedOutside(w, of);
      await advance(20);
    }
    await advance(20); // drain the last queued frame from each of the four voices

    const expectedCaller10 = [SILENCE];
    const expectedMaya10 = [SILENCE];
    const expectedLuis10 = [SILENCE];
    const expectedOutside10 = [SILENCE];
    const expectedSup10 = [SILENCE];
    const M10b = M10.map(boostStaffFrame);
    const L10b = L10.map(boostStaffFrame);
    for (let i = 0; i < 8; i++) {
      expectedCaller10.push(relayMix([M10b[i], L10b[i], O10[i]]));
      expectedMaya10.push(relayMix([C10[i], L10b[i], O10[i]]));
      expectedLuis10.push(relayMix([C10[i], M10b[i], O10[i]]));
      expectedOutside10.push(relayMix([C10[i], M10b[i], L10b[i]]));
      expectedSup10.push(relayMix([C10[i], M10b[i], L10b[i], O10[i]]));
    }
    assertFrames(
      mediaOf(t),
      expectedCaller10,
      "final mix: caller hears Maya+Luis+outside",
    );
    assertFrames(
      incomingPayloads(maya).slice(mayaFinalBase),
      expectedMaya10,
      "final mix: Maya hears caller+Luis+outside",
    );
    assertFrames(
      incomingPayloads(luis).slice(luisFinalBase),
      expectedLuis10,
      "final mix: Luis hears caller+Maya+outside",
    );
    assertFrames(
      mediaOf(o),
      expectedOutside10,
      "final mix: outside hears caller+Maya+Luis",
    );
    assertFrames(
      incomingPayloads(sup).slice(supFinalBase),
      expectedSup10,
      "final mix: supervisor hears all four voices",
    );
    assert.equal(stats().droppedStale, droppedStaleBeforeGuard, "no stale frame drops in final mix");
    assert.equal(sup.engine.incoming.length, 9, "supervisor got exactly nine mixed frames");
    assertSeqContinuous(sup.engine.incoming, "supervisor incoming");
    assertSeqContinuous(maya.engine.incoming, "Maya incoming through final mix");
    assertSeqContinuous(luis.engine.incoming, "Luis incoming through final mix");
    assert.equal(sup.engine.sending, false, "listener never sends");
    assert.equal(sup.engine.startSendingCalls, 0, "listener never starts capture");
    assert.equal(sup.engine.activateCalls.length, 0, "listener never opens a mic");
    assert.equal(sup.engine.activatePlaybackCalls, 1, "listener plays mixed frames");
    assert.equal(
      w.socketFor("sup").sentToRelay.filter((s) => s.binary).length,
      0,
      "listener sends no audio frames",
    );
    assert.equal(
      w.socketFor("sup").sentToRelay.filter((s) => !s.binary && /"(t)":"(mute|live)"/.test(s.text)).length,
      0,
      "listener sends no mute or live messages",
    );
    assert.equal(eventsOf(w, "say_done").length, 3);
    assert.equal(eventsOf(w, "outside_sound").length, 1);

    // End the call; every timer, leg, and browser is cleaned up.
    res = w.control({
      hold: false,
      talk: [],
      consult: [],
      listen: [],
      say: [],
      say_id: null,
      end: true,
    });
    assert.equal(res.status, 200);
    const endedRoom = w.core.getRoom(w.roomId);
    assert.equal(endedRoom.ended, true);
    assert.equal(endedRoom.clipPlayer, null);
    assert.equal(endedRoom.holdTimer, null);
    assert.equal(endedRoom.mixTimer, null);
    assert.equal(endedRoom.outside, null);
    assert.equal(endedRoom.telnyx, null);
    assert.equal(endedRoom.sayPending, false);
    assert.equal(endedRoom.browsers.size, 0);

    // Every app event has the exact envelope and fields, signed correctly.
    const ALLOWED = new Set([
      "telnyx_connected",
      "telnyx_lost",
      "staff_connected",
      "staff_lost",
      "user_live",
      "outside_sound",
      "say_done",
      "dtmf",
      "confirm_timeout",
      "first_staff_frame",
    ]);
    for (const ev of w.appEvents) {
      assert.equal(ev.validSig, true, "app event signature");
      assert.equal(ev.body.room, w.roomId);
      assert.ok(ALLOWED.has(ev.body.event), "known app event " + ev.body.event);
    }
    const byEvent = (name) => w.appEvents.filter((e) => e.body.event === name);
    assert.equal(byEvent("telnyx_connected").length, 1);
    const firstStaffFrame = byEvent("first_staff_frame");
    assert.equal(firstStaffFrame.length, 1, "first staff frame event once");
    assertEventKeys(
      firstStaffFrame[0],
      ["id", "room", "event", "user", "at"],
      "first_staff_frame keys",
    );
    assert.equal(typeof firstStaffFrame[0].body.at, "number");
    assertEventKeys(
      byEvent("telnyx_connected")[0],
      ["id", "room", "event", "user", "at"],
      "telnyx_connected keys",
    );
    assert.equal(byEvent("telnyx_connected")[0].body.user, null);
    assert.equal(byEvent("telnyx_lost").length, 0);
    assert.equal(byEvent("staff_lost").length, 0);
    assert.equal(byEvent("confirm_timeout").length, 0);
    const staffConnected = byEvent("staff_connected");
    assert.equal(staffConnected.length, 4);
    assert.deepEqual(
      staffConnected.map((e) => e.body.user),
      ["maya", "luis", "sup", "maya"],
    );
    for (const ev of staffConnected) {
      assertEventKeys(
        ev,
        ["id", "room", "event", "user", "at", "socket"],
        "staff_connected keys",
      );
    }
    const sayDoneEvents = byEvent("say_done");
    assert.equal(sayDoneEvents.length, 3);
    for (const ev of sayDoneEvents) {
      assertEventKeys(
        ev,
        ["id", "room", "event", "user", "at", "say_id", "reason", "clips"],
        "say_done keys",
      );
      assert.equal(ev.body.user, null);
    }
    assert.deepEqual(
      sayDoneEvents.map((e) => [e.body.say_id, e.body.reason]),
      [
        ["offer-1", "ended"],
        ["confirm-1", "ended"],
        ["offer-2", "answer"],
      ],
    );
    const allDtmfEvents = byEvent("dtmf");
    assert.equal(allDtmfEvents.length, 1);
    assertEventKeys(
      allDtmfEvents[0],
      ["id", "room", "event", "user", "at", "digit"],
      "dtmf keys",
    );
    assert.equal(allDtmfEvents[0].body.digit, "1");
    assert.equal(byEvent("outside_sound").length, 1);
    assertEventKeys(
      byEvent("outside_sound")[0],
      ["id", "room", "event", "user", "at"],
      "outside_sound keys",
    );
    assert.equal(byEvent("outside_sound")[0].body.user, "@outside");
    const userLive = byEvent("user_live");
    assert.equal(userLive.length, 8);
    for (const ev of userLive) {
      assertEventKeys(
        ev,
        ["id", "room", "event", "user", "at", "v"],
        "user_live keys",
      );
    }
    assert.deepEqual(
      userLive.map((e) => [e.body.user, e.body.v]),
      [
        ["maya", 5],
        ["luis", 8],
        ["maya", 9],
        ["maya", 12],
        ["@outside", 12],
        ["maya", 14],
        ["luis", 14],
        ["@outside", 14],
      ],
    );
  } finally {
    try {
      w.cleanup();
    } finally {
      mock.timers.reset();
    }
  }
});
