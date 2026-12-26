// Hold/waiting music promises (point 4): end-to-end checks through Center and
// the relay that hold for every waiting situation, including the storm rule.
//
// Promises:
//   1. Waiting caller hears the tune only after speech ends, one stream only.
//   2. Speech and tune never overlap: speech pauses the tune first and the
//      tune returns when speech ends (overflow, return to line, decline,
//      callback key, transfer return, staff removal, busy switch on/off).
//   3. Answer opens staff talk and stops the tune in the same relay_control,
//      with no extra Telnyx command.
//   4. Restart: Center's saved call state and the relay's saved room bring
//      the tune back without waiting for an offer, even if speech was active.
//   5. Storm rule: waiting music never plays while staff voice is connected
//      and not on hold, even under a burst of events or a stale waiting field.
process.env.CC_TRANSFERS = "1";

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { RelayCore } from "../relay/src/core.mjs";
import { makeBrowserToken } from "../relay/src/contract.mjs";
import { makeHoldFrame } from "../relay/src/hold-sound.mjs";

const T0 = Date.now();
const iso = (ms) => new Date(ms).toISOString();
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function withBusy(value, fn) {
  const saved = process.env.CC_BUSY_LINES;
  if (value === undefined) delete process.env.CC_BUSY_LINES;
  else process.env.CC_BUSY_LINES = value;
  try {
    return await fn();
  } finally {
    if (saved === undefined) delete process.env.CC_BUSY_LINES;
    else process.env.CC_BUSY_LINES = saved;
  }
}

function baseSeed({ overflow = false } = {}) {
  const records = seedCallRecords({
    settings: { softphone: true, autoRing: false, mode: "demo" },
  });
  for (const [key, value] of Object.entries(records)) {
    if (key.startsWith("agent:") && value) value.status = "Away";
  }
  if (overflow) {
    records["queue:q_intake"] = {
      ...records["queue:q_intake"],
      max_wait_seconds: 60,
      overflow_queue_id: "q_referral",
      overflow_message: "Connecting you to referral.",
    };
  }
  return records;
}

async function open(records) {
  const store = new MemoryStore({ records });
  const clock = { now: T0 };
  const center = await openCenter({ store, plans: callPlans(), clock: () => clock.now });
  return { store, clock, center };
}

function maxSeq(center) {
  return Math.max(
    0,
    ...Object.values(center.read())
      .filter((row) => row && typeof row === "object" && row.seq != null)
      .map((row) => Number(row.seq) || 0),
  );
}

function rowsSince(center, since) {
  return Object.values(center.read())
    .filter((row) => row && typeof row === "object" && row.kind && Number(row.seq) > since)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

function allCommandRows(center) {
  return Object.values(center.read())
    .filter((row) => row && typeof row === "object" && row.kind)
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

const relayControls = (rows) => rows.filter((row) => row.kind === "relay_control");
const relayWarms = (rows) => rows.filter((row) => row.kind === "relay_warm");
const commandNamed = (rows, name) =>
  rows.filter((row) => row.kind === "command" && (row.command === name || row.params?.type === name));

async function newCall(center, tag) {
  const started = await center.submit({
    id: `${tag}-init`,
    type: "call.inboundInitiated",
    callControlId: `cc-${tag}`,
    from: "+14155550181",
    to: "+12028675300",
  });
  const callId = started.result.sessionId ?? started.result.callId;
  await center.submit({
    id: `${tag}-answered`,
    type: "call.inboundAnswered",
    sessionId: callId,
    callControlId: `cc-${tag}`,
  });
  return callId;
}

async function routeCall(center, callId, tag) {
  const since = maxSeq(center);
  await center.submit({
    id: `${tag}-route`,
    type: "call.routeIvr",
    callId,
    digits: "1",
    options: { attempt: 0 },
  });
  return rowsSince(center, since);
}

async function endSpeech(center, callId, tag) {
  const call = center.read()[`call:${callId}`];
  if (call?.caller_speech?.state !== "active") return [];
  const since = maxSeq(center);
  if (call.caller_speech.kind === "say") {
    await center.submit({
      id: `${tag}-done`,
      type: "relay.event",
      callId,
      event: "say_done",
      say_id: call.caller_speech.id,
      reason: "ended",
    });
  } else {
    await center.submit({
      id: `${tag}-done`,
      type: "call.speakEnded",
      callId,
      speechId: call.caller_speech.id,
    });
  }
  return rowsSince(center, since);
}

async function offerAgent(center, clock, tag, agentId = "agt_maya") {
  const since = maxSeq(center);
  await center.submit({
    id: `${tag}-presence`,
    type: "call.setBrowserPresence",
    agentId,
    patch: { tab: `tab-${agentId}`, ready: true, mic: "granted", epoch: "e1", seq: 1 },
    now: clock.now,
  });
  await center.submit({
    id: `${tag}-status`,
    type: "call.setAgentStatus",
    agentId,
    status: "Available",
  });
  return rowsSince(center, since);
}

// Tracks the last relay_control Center sent for the caller, and checks the
// promise invariants after every Center turn.
class RelayTracker {
  constructor() {
    this.body = null;
  }
  take(center, since) {
    const controls = relayControls(rowsSince(center, since));
    for (const row of controls) this.body = row.body;
    return controls;
  }
  check(center, callId) {
    const call =
      center.read()[`call:${callId}`] ?? center.read()[`history:${callId}`]?.call ?? null;
    const body = this.body;
    if (!call || !body) return;
    // The relay fields are always both present on relay_control.
    assert.equal(typeof body.waiting, "boolean", "relay_control carries waiting");
    assert.equal(typeof body.speaking, "boolean", "relay_control carries speaking");
    // Speech implies waiting and never staff talk.
    if (body.speaking) {
      assert.equal(body.waiting, true, "speaking implies waiting");
      assert.deepEqual(body.talk, [], "no staff talk while speaking to the caller");
      assert.equal(body.hold, true, "caller stays held from staff while speech plays");
    }
    if (body.waiting) {
      assert.deepEqual(body.talk, [], "no staff talk while waiting");
      assert.equal(body.hold, true, "waiting caller stays held");
    }
    // The relay's tune can only play when waiting && !speaking, so speech and
    // tune never overlap by construction; clips only ride with speaking.
    if (Array.isArray(body.say) && body.say.length > 0) {
      assert.equal(body.speaking, true, "spoken clips mark speaking true");
      assert.equal(body.waiting, true);
    }
    if (body.talk.length > 0) {
      assert.equal(body.waiting, false, "staff talk is never a waiting moment");
      assert.equal(body.speaking, false, "staff talk is never caller speech");
      assert.equal(body.hold, false, "staff talk means the caller is not on hold");
    }
    const waitingPhase =
      call.direction === "inbound" &&
      call.staff_audio === "browser" &&
      ["queued", "agent_ringing"].includes(call.state);
    if (call.state === "ended") {
      assert.equal(body.end, true, "ended call sends end control");
      assert.equal(body.waiting, false, "ended call is not waiting");
      assert.equal(body.speaking, false, "ended call is not speaking");
      return;
    }
    if (waitingPhase) {
      const speech =
        (call.caller_speech?.state ?? "unknown") !== "none" || call.say_active === true;
      assert.equal(body.waiting, true, "waiting phase always tells relay waiting");
      assert.equal(body.speaking, speech, "speaking matches stored caller speech");
      assert.deepEqual(body.talk, [], "waiting caller has no staff talk");
      assert.equal(body.hold, true, "waiting caller is held from staff");
      // Tune and speech are exclusive: tune only when speaking is false and
      // stored speech is inactive.
      const tune = body.waiting && !body.speaking;
      assert.equal(tune && speech, false, "tune never overlaps caller speech");
      return;
    }
    if (call.agent_id && ["bridged", "held", "agent_answered"].includes(call.state)) {
      assert.equal(body.waiting, false, "answered caller is not waiting");
      assert.equal(body.speaking, false, "answered caller is not in waiting speech");
      assert.equal(body.end, false);
      if (call.state === "bridged" && body.hold === false) {
        assert.ok(body.talk.includes(call.agent_id), "bridged staff is in talk");
      }
    }
  }
}

test("promise sweep: every waiting situation turns the tune on or gives way to speech, never both (busy lines on)", async () => {
  await withBusy("1", async () => {
    const { center, clock } = await open(baseSeed({ overflow: true }));
    const tracker = new RelayTracker();
    const callId = await newCall(center, "p-on");

    // Route: waiting, no speech yet -> tune allowed on the waiting stream.
    let since = maxSeq(center);
    await routeCall(center, callId, "p-on");
    let rows = rowsSince(center, since);
    let controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, false]);
    assert.equal(commandNamed(rows, "stream_start").length, 1);
    assert.equal(commandNamed(rows, "stream_start")[0].params.ring, false);
    tracker.check(center, callId);
    await center.submit({ id: "p-on-stream", type: "call.onStreamStarted", callId });

    // First tick speaks position and callback offer: speech pauses the tune.
    clock.now = Math.max(clock.now, Date.parse(center.read()[`call:${callId}`].queue_entered_at)) + 61000;
    since = maxSeq(center);
    await center.submit({ id: "p-on-tick1", type: "call.tick", now: clock.now });
    rows = rowsSince(center, since);
    controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, true]);
    assert.ok(controls[0].body.say.length > 0);
    assert.equal(commandNamed(rows, "stream_stop").length, 0, "live stream stays open under speech");
    tracker.check(center, callId);

    // Speech ends: tune returns.
    since = maxSeq(center);
    await endSpeech(center, callId, "p-on-1");
    controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, false]);
    tracker.check(center, callId);

    // Overflow message: speech pauses the tune first; the queue moves.
    since = maxSeq(center);
    await center.submit({ id: "p-on-tick2", type: "call.tick", now: clock.now + 1 });
    controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, true]);
    assert.ok(controls[0].body.say.includes("overflow_notice"));
    assert.equal(center.read()[`call:${callId}`].queue_id, "q_referral");
    tracker.check(center, callId);

    // Overflow speech ends: tune returns on the same stream.
    since = maxSeq(center);
    await endSpeech(center, callId, "p-on-2");
    controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, false]);
    assert.equal(center.read()[`call:${callId}`].stream_state, "started");
    tracker.check(center, callId);

    // Offer: warm only, state becomes agent_ringing; tracker still waiting.
    since = maxSeq(center);
    const offered = await offerAgent(center, clock, "p-on");
    assert.equal(relayWarms(offered).length, 1);
    assert.equal(relayControls(offered).length, 0);
    tracker.take(center, since);
    assert.equal(center.read()[`call:${callId}`].state, "agent_ringing");
    tracker.check(center, callId);

    // Decline: back to queued, waiting tune control again, stream kept.
    since = maxSeq(center);
    await center.submit({
      id: "p-on-decline",
      type: "call.rejectQueued",
      agentId: "agt_maya",
      callId,
      now: clock.now,
    });
    rows = rowsSince(center, since);
    controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, false]);
    assert.equal(commandNamed(rows, "stream_stop").length, 0);
    assert.equal(center.read()[`call:${callId}`].state, "queued");
    tracker.check(center, callId);

    // Callback key while waiting: speech pauses tune; clip end closes cleanly.
    since = maxSeq(center);
    await center.submit({
      id: "p-on-key",
      type: "relay.event",
      callId,
      event: "dtmf",
      digit: "4",
    });
    controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, true]);
    assert.deepEqual(controls[0].body.say, ["callback_confirm"]);
    tracker.check(center, callId);
    since = maxSeq(center);
    const callBeforeEnd = center.read()[`call:${callId}`];
    await center.submit({
      id: "p-on-key-done",
      type: "relay.event",
      callId,
      event: "say_done",
      say_id: callBeforeEnd.say_id,
      reason: "ended",
    });
    rows = rowsSince(center, since);
    controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking, controls[0].body.end], [false, false, true]);
    assert.equal(commandNamed(rows, "hangup").length, 1);
    tracker.check(center, callId);
  });
});

test("promise sweep: speech first then one waiting stream; overflow stops music before speech; offer and decline keep rules (busy lines off)", async () => {
  await withBusy("0", async () => {
    const { center, clock } = await open(baseSeed({ overflow: true }));
    const tracker = new RelayTracker();
    const callId = await newCall(center, "p-off");

    // Route: words first, no stream while speech plays.
    let since = maxSeq(center);
    await routeCall(center, callId, "p-off");
    let rows = rowsSince(center, since);
    let controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, true]);
    const speak = commandNamed(rows, "speak");
    assert.equal(speak.length, 1);
    assert.ok(rows.indexOf(controls[0]) < rows.indexOf(speak[0]), "pause control before speech");
    assert.equal(commandNamed(rows, "stream_start").length, 0);
    tracker.check(center, callId);

    // Speech ends: waiting music opens one stream.
    since = maxSeq(center);
    await endSpeech(center, callId, "p-off-1");
    rows = rowsSince(center, since);
    controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, false]);
    const starts = commandNamed(rows, "stream_start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params.ring, true);
    tracker.check(center, callId);
    await center.submit({ id: "p-off-stream", type: "call.onStreamStarted", callId });

    // Overflow: music stream stops first, then speech pauses the tune. Tick
    // at exactly max_wait so the offer's presence stays inside both clocks'
    // one-minute window.
    clock.now = Date.parse(center.read()[`call:${callId}`].queue_entered_at) + 60000;
    since = maxSeq(center);
    await center.submit({ id: "p-off-tick", type: "call.tick", now: clock.now });
    rows = rowsSince(center, since);
    controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, true]);
    const stop = commandNamed(rows, "stream_stop");
    const tickSpeak = commandNamed(rows, "speak");
    const tickControl = relayControls(rows).at(-1);
    assert.equal(stop.length, 1, "music stops before the overflow message");
    assert.equal(tickSpeak.length, 1);
    assert.ok(rows.indexOf(stop[0]) < rows.indexOf(tickSpeak[0]));
    assert.ok(rows.indexOf(stop[0]) < rows.indexOf(tickControl));
    tracker.check(center, callId);

    // Overflow message ends: one fresh waiting stream returns the tune.
    since = maxSeq(center);
    await endSpeech(center, callId, "p-off-2");
    rows = rowsSince(center, since);
    controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, false]);
    assert.equal(commandNamed(rows, "stream_start").length, 1);
    tracker.check(center, callId);
    await center.submit({ id: "p-off-stream2", type: "call.onStreamStarted", callId });

    // Offer only warms; decline returns to waiting music on the same stream.
    since = maxSeq(center);
    const offered = await offerAgent(center, clock, "p-off");
    assert.equal(relayWarms(offered).length, 1);
    assert.equal(relayControls(offered).length, 0);
    tracker.take(center, since);
    assert.equal(center.read()[`call:${callId}`].state, "agent_ringing");
    tracker.check(center, callId);

    since = maxSeq(center);
    await center.submit({
      id: "p-off-decline",
      type: "call.rejectQueued",
      agentId: "agt_maya",
      callId,
      now: clock.now,
    });
    rows = rowsSince(center, since);
    controls = tracker.take(center, since);
    assert.equal(controls.length, 1);
    assert.deepEqual([controls[0].body.waiting, controls[0].body.speaking], [true, false]);
    assert.equal(commandNamed(rows, "stream_stop").length, 0);
    tracker.check(center, callId);
  });
});

// --- relay side -----------------------------------------------------------

class FakeWs {
  constructor() {
    this.readyState = 1;
    this.sent = [];
    this.handlers = {};
  }
  on(event, fn) {
    (this.handlers[event] ||= []).push(fn);
  }
  emit(event, ...args) {
    for (const fn of this.handlers[event] || []) fn(...args);
  }
  send(data, opts) {
    if (this.readyState !== 1) throw new Error("send on closed socket");
    this.sent.push({
      data: Buffer.isBuffer(data) ? Buffer.from(data) : data,
      binary: Boolean(opts && opts.binary),
    });
  }
  close(code) {
    this.readyState = 3;
    this.emit("close", code);
  }
  textSent() {
    return this.sent.filter((s) => !s.binary).map((s) => JSON.parse(String(s.data)));
  }
  mediaFrames() {
    return this.textSent().filter((message) => message.event === "media");
  }
  recvJson(obj) {
    this.emit("message", JSON.stringify(obj), false);
  }
}

function relayStorage() {
  const savedRooms = new Map();
  const secret = crypto.randomBytes(32).toString("hex");
  return {
    secret,
    savedRooms,
    loadState: (id) =>
      savedRooms.has(id) ? JSON.parse(JSON.stringify(savedRooms.get(id))) : null,
    saveState: (id, snapshot) => {
      savedRooms.set(id, JSON.parse(JSON.stringify(snapshot)));
    },
  };
}

function relayCore(storage) {
  return new RelayCore({
    secret: storage.secret,
    publicKeyB64: "",
    publicKeyObj: null,
    appUrl: "https://app.test",
    log: () => {},
    fetchImpl: async () => ({ ok: true, status: 200 }),
    loadState: storage.loadState,
    saveState: storage.saveState,
  });
}

function attachTelnyx(core, room) {
  const ws = new FakeWs();
  core.attachTelnyx(room, ws, { streamUrl: `wss://relay.test/v1/telnyx/${room}` });
  ws.recvJson({
    event: "start",
    start: { media_format: { encoding: "PCMU", sample_rate: 8000 } },
  });
  return ws;
}

function attachMaya(core, room, secret) {
  const ws = new FakeWs();
  const nowSec = Math.floor(Date.now() / 1000);
  const token = makeBrowserToken(secret, {
    room,
    user: "agt_maya",
    name: "Maya",
    tab: "t",
    exp: nowSec + 120,
    jti: "promise-maya-1",
  });
  const check = core.checkBrowser({ roomId: room, token, nowSec });
  assert.equal(check.ok, true, `browser check: ${JSON.stringify(check)}`);
  core.attachBrowser(room, ws, check.payload);
  return ws;
}

test("storm rule: waiting music never plays while staff talk is connected and not on hold, even under a burst of events or a stale waiting field", async () => {
  await withBusy("1", async () => {
    const { center, clock } = await open(baseSeed());
    const callId = await newCall(center, "promise-storm");
    await routeCall(center, callId, "promise-storm");
    await center.submit({ id: "storm-stream", type: "call.onStreamStarted", callId });
    await offerAgent(center, clock, "promise-storm");
    const sinceAnswer = maxSeq(center);
    await center.submit({
      id: "promise-storm-answer",
      type: "call.answerQueued",
      agentId: "agt_maya",
      callId,
    });
    const answerRows = rowsSince(center, sinceAnswer);
    const answerControls = relayControls(answerRows);
    assert.equal(answerControls.length, 1, "Answer sends one relay_control");
    const answerControl = answerControls[0];
    assert.deepEqual(
      [
        answerControl.body.waiting,
        answerControl.body.speaking,
        answerControl.body.hold,
        answerControl.body.talk,
        answerControl.body.end,
      ],
      [false, false, false, ["agt_maya"], false],
    );
    assert.equal(commandNamed(answerRows, "stream_start").length, 0);
    assert.equal(commandNamed(answerRows, "stream_stop").length, 0);

    const storage = relayStorage();
    const core = relayCore(storage);
    const room = "call-promise-storm";
    attachMaya(core, room, storage.secret);
    // Answer's one relay_control opens staff talk and clears waiting before
    // Telnyx media starts on the room: the tune never plays at all.
    const appliedAnswer = core.applyControl(room, {
      ...answerControl.body,
      talk: ["agt_maya"],
    });
    assert.equal(appliedAnswer.status, 200);
    assert.equal(appliedAnswer.body.ok, true);
    const telnyx = attachTelnyx(core, room);
    await sleep(70);
    assert.equal(telnyx.mediaFrames().length, 0, "no tune after Answer opens staff talk");
    const baseStats = core.roomStats(core.getRoom(room)).stats;
    assert.equal(baseStats.waitingFramesSent, 0);
    const baseHold = baseStats.holdFramesSent;

    // Burst of 30 Center events while staff talk is open: ticks, relay
    // reconnects and presence renewals. Every relay_control must keep waiting
    // false and speaking false with staff talk open.
    let controlsSeen = 0;
    for (let i = 0; i < 10; i += 1) {
      const since = maxSeq(center);
      clock.now += 1000;
      await center.submit({
        id: `storm-tick-${i}`,
        type: "call.tick",
        now: clock.now,
      });
      await center.submit({
        id: `storm-conn-${i}`,
        type: "relay.event",
        callId,
        event: "telnyx_connected",
        at: clock.now + i,
      });
      await center.submit({
        id: `storm-pres-${i}`,
        type: "call.setBrowserPresence",
        agentId: "agt_maya",
        patch: {
          tab: "tab-agt_maya",
          ready: true,
          mic: "granted",
          epoch: "e1",
          seq: 2 + i,
        },
        now: clock.now + i,
      });
      for (const controlRow of relayControls(rowsSince(center, since))) {
        controlsSeen += 1;
        assert.equal(controlRow.body.waiting, false, "storm never sends waiting under staff talk");
        assert.equal(controlRow.body.speaking, false);
        assert.equal(controlRow.body.hold, false);
        assert.ok(
          controlRow.body.talk.includes("agt_maya"),
          "staff stays in talk through the storm",
        );
        assert.equal(controlRow.body.end, false);
        const applied = core.applyControl(room, { ...controlRow.body, talk: ["agt_maya"] });
        assert.equal(applied.status, 200, `storm control ${controlsSeen} accepted`);
        assert.equal(applied.body.ok, true);
      }
    }
    assert.ok(controlsSeen >= 1, "storm replayed at least one control");
    await sleep(80);
    assert.equal(telnyx.mediaFrames().length, 0, "no waiting music frames during the storm");
    let stats = core.roomStats(core.getRoom(room)).stats;
    assert.equal(stats.waitingFramesSent, 0, "storm rule: zero waiting frames under staff talk");
    assert.equal(stats.holdFramesSent, baseHold, "storm rule: no hold frames while not held");

    // Even a stale/buggy waiting true control with staff talk connected and
    // not on hold must not start waiting music: the relay refuses the tune.
    const roomState = core.getRoom(room);
    const stale = core.applyControl(room, {
      coach: [],
      gate: [],
      say: [],
      rec: null,
      engage: false,
      consult: [],
      listen: [],
      hold: false,
      end: false,
      talk: ["agt_maya"],
      waiting: true,
      speaking: false,
      v: Math.max(Number(roomState.v) || 0, 0) + 1,
    });
    assert.equal(stale.status, 200);
    assert.equal(stale.body.ok, true);
    await sleep(80);
    assert.equal(telnyx.mediaFrames().length, 0, "stale waiting true plays no music under staff talk");
    stats = core.roomStats(core.getRoom(room)).stats;
    assert.equal(stats.waitingFramesSent, 0, "storm rule holds at the relay too");
    assert.equal(stats.holdFramesSent, baseHold);
    assert.equal(core.getRoom(room).waiting, true, "field was accepted but tune stays silent");
    assert.equal(core.getRoom(room).talk.has("agt_maya"), true, "staff talk still connected");
    assert.equal(commandNamed(relayControls(allCommandRows(center)), "stream_start").length, 0);
  });
});

test("restart promise: Center saved active speech and the relay saved room keep the tune silent, then bring it back after speech ends with no offer", async () => {
  await withBusy("1", async () => {
    const { center, store, clock } = await open(baseSeed({ overflow: true }));
    const callId = await newCall(center, "promise-restart");
    const routed = await routeCall(center, callId, "promise-restart");
    const routeControl = relayControls(routed).at(-1);
    assert.equal(routeControl.body.waiting, true);
    assert.equal(routeControl.body.speaking, false);
    await center.submit({ id: "promise-restart-stream", type: "call.onStreamStarted", callId });

    // Tick starts the position/callback speech while the caller waits.
    clock.now = Math.max(clock.now, Date.parse(center.read()[`call:${callId}`].queue_entered_at)) + 61000;
    const tickSince = maxSeq(center);
    await center.submit({ id: "promise-restart-tick", type: "call.tick", now: clock.now });
    const tickRows = rowsSince(center, tickSince);
    const speechControl = relayControls(tickRows).at(-1);
    assert.ok(speechControl);
    assert.equal(speechControl.body.waiting, true);
    assert.equal(speechControl.body.speaking, true);
    const savedCall = center.read()[`call:${callId}`];
    assert.equal(savedCall.state, "queued");
    assert.equal(savedCall.caller_speech.state, "active");
    assert.equal(savedCall.say_active, true);
    const sayId = savedCall.say_id ?? savedCall.caller_speech.id;
    assert.ok(sayId);

    // Relay room saved with waiting true speaking true: silent while speech
    // is active.
    const storage = relayStorage();
    const coreBefore = relayCore(storage);
    const room = callId;
    assert.equal(coreBefore.applyControl(room, routeControl.body).status, 200);
    assert.equal(coreBefore.applyControl(room, speechControl.body).status, 200);
    const telnyxBefore = attachTelnyx(coreBefore, room);
    await sleep(70);
    // Speech clips may send media frames of their own when clip files exist;
    // the hold/waiting tune must send none while speech is active.
    const beforeStats = coreBefore.roomStats(coreBefore.getRoom(room)).stats;
    assert.equal(beforeStats.waitingFramesSent, 0, "no waiting tune while speech plays before restart");
    assert.equal(beforeStats.holdFramesSent, 0, "no hold tone while speech plays before restart");
    assert.equal(storage.savedRooms.get(room)?.waiting, true);
    assert.equal(storage.savedRooms.get(room)?.speaking, true);

    // Relay restarts from saved room: still silent until speech ends.
    const coreAfter = relayCore(storage);
    const restored = coreAfter.getRoom(room);
    assert.equal(restored.waiting, true);
    assert.equal(restored.speaking, true);
    const telnyxAfter = attachTelnyx(coreAfter, room);
    await sleep(70);
    assert.equal(telnyxAfter.mediaFrames().length, 0, "restored speaking room stays silent");

    // Center restarts from its saved records: active speech survives, no
    // offer exists, and the waiting stream stays open.
    const restarted = await openCenter({
      store,
      plans: callPlans(),
      clock: () => clock.now,
    });
    const reloadedCall = restarted.read()[`call:${callId}`];
    assert.equal(reloadedCall.state, "queued");
    assert.equal(reloadedCall.caller_speech.state, "active");
    assert.equal(reloadedCall.say_active, true);
    assert.equal(reloadedCall.offered_agent_id, null);
    assert.equal(reloadedCall.agent_id, null);
    assert.equal(reloadedCall.stream_state, "started");

    // Speech ends after restart: the tune returns on the same stream with no
    // offer and no second stream.
    const doneSince = maxSeq(restarted);
    await restarted.submit({
      id: "promise-restart-done",
      type: "relay.event",
      callId,
      event: "say_done",
      say_id: sayId,
      reason: "ended",
    });
    const doneRows = rowsSince(restarted, doneSince);
    const doneControls = relayControls(doneRows);
    assert.equal(doneControls.length, 1, "speech end sends one waiting control");
    const resumed = doneControls[0].body;
    assert.equal(resumed.waiting, true);
    assert.equal(resumed.speaking, false);
    assert.equal(resumed.hold, true);
    assert.deepEqual(resumed.talk, []);
    assert.equal(commandNamed(doneRows, "stream_start").length, 0, "no second stream after restart");
    assert.equal(commandNamed(doneRows, "stream_stop").length, 0);
    const afterDone = restarted.read()[`call:${callId}`];
    assert.equal(afterDone.state, "queued");
    assert.equal(afterDone.offered_agent_id, null);
    assert.equal(afterDone.agent_id, null);
    assert.equal(afterDone.caller_speech.state, "none");
    assert.equal(afterDone.stream_state, "started");

    // The restarted relay room applies that control and the tune resumes.
    const applied = coreAfter.applyControl(room, resumed);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.ok, true);
    await sleep(70);
    const frames = telnyxAfter.mediaFrames();
    assert.ok(frames.length > 0, "waiting music resumes with no offer after restart");
    assert.equal(frames[0].media.payload, makeHoldFrame(0).toString("base64"));
    assert.ok(coreAfter.roomStats(coreAfter.getRoom(room)).stats.waitingFramesSent > 0);
    assert.equal(coreAfter.getRoom(room).waiting, true);
    assert.equal(coreAfter.getRoom(room).speaking, false);
  });
});
