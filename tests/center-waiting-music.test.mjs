// Hold/waiting music through Center (point 2): every situation where a caller
// waits in line tells the relay waiting/speaking so the tune plays only while
// the caller is waiting and nobody is speaking, never under staff voice, and
// resumes on its own after a relay or Center restart.
process.env.CC_TRANSFERS = "1";

import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { guardedPlans, peoplePlans } from "../lib/center/people.mjs";
import { RelayCore } from "../relay/src/core.mjs";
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

function baseSeed() {
  const records = seedCallRecords({
    settings: { softphone: true, autoRing: false, mode: "demo" },
  });
  for (const [key, value] of Object.entries(records)) {
    if (key.startsWith("agent:") && value) value.status = "Away";
  }
  return records;
}

async function open(records, { now = T0, plans = callPlans() } = {}) {
  const store = new MemoryStore({ records });
  const clock = { now };
  const center = await openCenter({ store, plans, clock: () => clock.now });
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
  rows.filter(
    (row) =>
      row.kind === "command" &&
      (row.command === name || row.params?.type === name),
  );

// The relay only plays the tune while waiting && !speaking and never while a
// staff voice is connected; every relay_control must carry both fields.
function assertRelayInvariant(center) {
  for (const row of relayControls(allCommandRows(center))) {
    const body = row.body;
    assert.equal(typeof body.waiting, "boolean", "relay_control carries waiting");
    assert.equal(typeof body.speaking, "boolean", "relay_control carries speaking");
    assert.equal(body.speaking && !body.waiting, false, "speaking only while waiting");
    if (body.waiting) {
      assert.deepEqual(body.talk, [], "no staff talk while the caller waits");
      assert.equal(body.hold, true, "waiting caller stays held from staff");
    }
  }
}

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

async function routeCall(center, callId, tag, digits = "1") {
  const since = maxSeq(center);
  await center.submit({
    id: `${tag}-route`,
    type: "call.routeIvr",
    callId,
    digits,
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
      id: `${tag}-say-done`,
      type: "relay.event",
      callId,
      event: "say_done",
      say_id: call.caller_speech.id,
      reason: "ended",
    });
  } else {
    await center.submit({
      id: `${tag}-speak-ended`,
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

function bridgedBrowserCall(records, callId, overrides = {}) {
  records[`call:${callId}`] = {
    id: callId,
    state: "bridged",
    direction: "inbound",
    agent_id: "agt_maya",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    priority: 5,
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: iso(T0 - 5000),
    created_at: iso(T0 - 5000),
    queue_entered_at: iso(T0 - 5000),
    waiting_since: iso(T0 - 5000),
    updated_at: iso(T0 - 5000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [],
    staff_audio: "browser",
    stream_state: "started",
    stream_line: true,
    stream_ring: false,
    stream_seq: 1,
    caller_speech: { state: "none", id: null, kind: null, seq: 0 },
    ...overrides,
  };
  return records[`call:${callId}`];
}

test("busy lines on: queue route tells relay waiting without speech, opens one waiting stream, offer warms only, Answer stops music in one control", async () => {
  await withBusy("1", async () => {
    const { center, clock } = await open(baseSeed());
    const callId = await newCall(center, "on-route");
    const routed = await routeCall(center, callId, "on-route");

    const controls = relayControls(routed);
    assert.equal(controls.length, 1);
    assert.equal(controls[0].body.waiting, true);
    assert.equal(controls[0].body.speaking, false);
    assert.equal(controls[0].body.hold, true);
    assert.deepEqual(controls[0].body.talk, []);
    assert.equal(commandNamed(routed, "playback_stop").length, 1);
    assert.equal(commandNamed(routed, "speak").length, 0);
    const starts = commandNamed(routed, "stream_start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params.ring, false);
    assert.equal(starts[0].params.stopSkipped, false);
    let call = center.read()[`call:${callId}`];
    assert.equal(call.state, "queued");
    assert.equal(call.stream_state, "starting");
    assert.equal(call.stream_line, true);
    assert.equal(call.caller_speech.state, "none");

    await center.submit({ id: "on-route-started", type: "call.onStreamStarted", callId });
    assert.equal(center.read()[`call:${callId}`].stream_state, "started");

    const offered = await offerAgent(center, clock, "on-route");
    assert.equal(relayWarms(offered).length, 1, "offer only warms the relay");
    assert.equal(relayControls(offered).length, 0, "offer does not change waiting/speaking");
    assert.equal(commandNamed(offered, "stream_start").length, 0, "offer reuses the waiting stream");
    call = center.read()[`call:${callId}`];
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.offered_agent_id, "agt_maya");
    assert.equal(call.stream_state, "started");

    const since = maxSeq(center);
    await center.submit({
      id: "on-route-answer",
      type: "call.answerQueued",
      agentId: "agt_maya",
      callId,
    });
    const answered = rowsSince(center, since);
    const answerControls = relayControls(answered);
    assert.equal(answerControls.length, 1);
    assert.equal(answerControls[0].body.waiting, false);
    assert.equal(answerControls[0].body.speaking, false);
    assert.equal(answerControls[0].body.hold, false);
    assert.deepEqual(answerControls[0].body.talk, ["agt_maya"]);
    assert.equal(commandNamed(answered, "stream_start").length, 0, "Answer adds no stream");
    assert.equal(commandNamed(answered, "stream_stop").length, 0, "Answer stops music through the control");
    call = center.read()[`call:${callId}`];
    assert.equal(call.state, "bridged");
    assert.equal(call.stream_state, "started");
    assertRelayInvariant(center);
  });
});

test("busy lines on: overflow speech pauses music and the tune returns after the message", async () => {
  await withBusy("1", async () => {
    const records = baseSeed();
    records["queue:q_intake"] = {
      ...records["queue:q_intake"],
      max_wait_seconds: 60,
      overflow_queue_id: "q_referral",
      overflow_message: "Connecting you to referral.",
    };
    const { center, clock } = await open(records);
    const callId = await newCall(center, "on-overflow");
    await routeCall(center, callId, "on-overflow");
    await center.submit({ id: "on-overflow-started", type: "call.onStreamStarted", callId });
    assert.equal(center.read()[`call:${callId}`].stream_state, "started");

    const entered = Date.parse(
      center.read()[`call:${callId}`].queue_entered_at ?? center.read()[`call:${callId}`].created_at,
    );
    clock.now = Math.max(clock.now, entered) + 61000;

    // First tick plays the position and callback offer; speech suppresses the tune.
    let since = maxSeq(center);
    await center.submit({ id: "ov-tick-1", type: "call.tick", now: clock.now });
    let rows = rowsSince(center, since);
    let control = relayControls(rows).at(-1);
    assert.ok(control, "position speech sends a relay control");
    assert.equal(control.body.waiting, true);
    assert.equal(control.body.speaking, true);
    assert.ok(Array.isArray(control.body.say) && control.body.say.length > 0);
    assert.equal(commandNamed(rows, "stream_stop").length, 0, "live stream stays open while the relay pauses");
    let call = center.read()[`call:${callId}`];
    assert.equal(call.state, "queued");
    assert.equal(call.caller_speech.state, "active");

    let doneRows = await endSpeech(center, callId, "ov-1");
    control = relayControls(doneRows).at(-1);
    assert.equal(control.body.waiting, true);
    assert.equal(control.body.speaking, false, "tune returns after the position message");
    assert.equal(center.read()[`call:${callId}`].caller_speech.state, "none");
    assert.equal(center.read()[`call:${callId}`].stream_state, "started");

    // The overflow message moves the queue and speaks again; music pauses first.
    since = maxSeq(center);
    await center.submit({ id: "ov-tick-2", type: "call.tick", now: clock.now + 1 });
    rows = rowsSince(center, since);
    control = relayControls(rows).at(-1);
    assert.ok(control, "overflow speech sends a relay control");
    assert.equal(control.body.waiting, true);
    assert.equal(control.body.speaking, true);
    assert.ok(
      Array.isArray(control.body.say) && control.body.say.includes("overflow_notice"),
      "overflow notice is spoken after music pauses",
    );
    assert.ok(
      rows.indexOf(control) < rows.length,
      "control is saved before anything else in the turn",
    );
    call = center.read()[`call:${callId}`];
    assert.equal(call.queue_id, "q_referral");
    assert.equal(call.caller_speech.state, "active");

    doneRows = await endSpeech(center, callId, "ov-2");
    control = relayControls(doneRows).at(-1);
    assert.equal(control.body.waiting, true);
    assert.equal(control.body.speaking, false, "tune resumes after the overflow message");
    assert.equal(center.read()[`call:${callId}`].caller_speech.state, "none");
    assert.equal(center.read()[`call:${callId}`].stream_state, "started");
    assertRelayInvariant(center);
  });
});

test("busy lines on: decline keeps the live stream and waiting control; callback key pauses music and ends cleanly", async () => {
  await withBusy("1", async () => {
    {
      const { center, clock } = await open(baseSeed());
      const callId = await newCall(center, "on-decline");
      await routeCall(center, callId, "on-decline");
      await center.submit({ id: "on-decline-started", type: "call.onStreamStarted", callId });
      const offered = await offerAgent(center, clock, "on-decline");
      assert.equal(center.read()[`call:${callId}`].state, "agent_ringing");
      assert.equal(relayWarms(offered).length, 1);

      const since = maxSeq(center);
      await center.submit({
        id: "on-decline-reject",
        type: "call.rejectQueued",
        agentId: "agt_maya",
        callId,
        now: clock.now,
      });
      const rows = rowsSince(center, since);
      const control = relayControls(rows).at(-1);
      assert.ok(control, "decline tells the relay the caller is waiting again");
      assert.equal(control.body.waiting, true);
      assert.equal(control.body.speaking, false);
      assert.equal(control.body.hold, true);
      assert.deepEqual(control.body.talk, []);
      assert.equal(commandNamed(rows, "stream_stop").length, 0, "live waiting stream is kept");
      const call = center.read()[`call:${callId}`];
      assert.equal(call.state, "queued");
      assert.equal(call.offered_agent_id, null);
      assert.equal(call.stream_state, "started");
      assertRelayInvariant(center);
    }
    {
      const { center, clock } = await open(baseSeed());
      const callId = await newCall(center, "on-key");
      await routeCall(center, callId, "on-key");
      await center.submit({ id: "on-key-started", type: "call.onStreamStarted", callId });

      // Key 4 while waiting asks for a callback: speech active, tune paused.
      let since = maxSeq(center);
      await center.submit({
        id: "on-key-dtmf",
        type: "relay.event",
        callId,
        event: "dtmf",
        digit: "4",
      });
      let rows = rowsSince(center, since);
      let control = relayControls(rows).at(-1);
      assert.ok(control);
      assert.equal(control.body.waiting, true);
      assert.equal(control.body.speaking, true);
      assert.equal(control.body.hold, true);
      assert.deepEqual(control.body.say, ["callback_confirm"]);
      let call = center.read()[`call:${callId}`];
      assert.equal(call.state, "queued");
      assert.equal(call.queue_id, null);
      assert.equal(call.say_active, true);
      assert.equal(call.caller_speech.state, "active");
      assert.equal(commandNamed(rows, "stream_stop").length, 0);
      assert.ok(
        Object.values(center.read()).some((row) => row?.kind === "callback" || row?.id?.startsWith?.("cb_")),
        "callback was created",
      );

      // Clip ends: the call closes, music never comes back during the speech.
      since = maxSeq(center);
      await center.submit({
        id: "on-key-done",
        type: "relay.event",
        callId,
        event: "say_done",
        say_id: call.say_id,
        reason: "ended",
      });
      rows = rowsSince(center, since);
      control = relayControls(rows).at(-1);
      assert.equal(control.body.waiting, false);
      assert.equal(control.body.speaking, false);
      assert.equal(control.body.hold, false);
      assert.equal(control.body.end, true);
      assert.equal(commandNamed(rows, "hangup").length, 1);
      call = center.read()[`call:${callId}`] ?? center.read()[`history:${callId}`]?.call;
      assert.equal(call.state, "ended");
      assertRelayInvariant(center);
    }
  });
});

test("busy lines off: route speaks first then opens the waiting stream; overflow stops the stream before speech and reopens it after", async () => {
  await withBusy("0", async () => {
    const records = baseSeed();
    records["queue:q_intake"] = {
      ...records["queue:q_intake"],
      max_wait_seconds: 60,
      overflow_queue_id: "q_referral",
      overflow_message: "Connecting you to referral.",
    };
    const { center, clock } = await open(records);
    const callId = await newCall(center, "off-ov");

    let routed = await routeCall(center, callId, "off-ov");
    let control = relayControls(routed).at(-1);
    assert.ok(control);
    assert.equal(control.body.waiting, true);
    assert.equal(control.body.speaking, true, "speech first, music paused");
    assert.equal(control.body.hold, true);
    let speak = commandNamed(routed, "speak");
    assert.equal(speak.length, 1);
    assert.ok(routed.indexOf(control) < routed.indexOf(speak[0]), "pause control precedes speech");
    assert.equal(commandNamed(routed, "stream_start").length, 0, "no stream under speech");
    let call = center.read()[`call:${callId}`];
    assert.equal(call.state, "queued");
    assert.equal(call.stream_state, null);
    assert.equal(call.caller_speech.state, "active");

    // Speech ended: tune allowed and exactly one waiting stream opens.
    let rows = await endSpeech(center, callId, "off-ov-1");
    control = relayControls(rows).at(-1);
    assert.equal(control.body.waiting, true);
    assert.equal(control.body.speaking, false);
    let starts = commandNamed(rows, "stream_start");
    assert.equal(starts.length, 1);
    assert.equal(starts[0].params.ring, true);
    assert.equal(starts[0].params.stopSkipped, true);
    call = center.read()[`call:${callId}`];
    assert.equal(call.stream_state, "starting");
    assert.equal(call.stream_ring, true);
    assert.equal(call.caller_speech.state, "none");
    await center.submit({ id: "off-ov-started", type: "call.onStreamStarted", callId });
    assert.equal(center.read()[`call:${callId}`].stream_state, "started");

    const entered = Date.parse(
      center.read()[`call:${callId}`].queue_entered_at ?? center.read()[`call:${callId}`].created_at,
    );
    clock.now = Math.max(clock.now, entered) + 61000;
    const since = maxSeq(center);
    await center.submit({ id: "off-ov-tick", type: "call.tick", now: clock.now });
    rows = rowsSince(center, since);
    const stop = commandNamed(rows, "stream_stop");
    const tickControl = relayControls(rows).at(-1);
    const tickSpeak = commandNamed(rows, "speak");
    assert.equal(stop.length, 1, "music stream stops before the overflow speech");
    assert.equal(tickSpeak.length, 1);
    assert.ok(tickControl);
    assert.equal(tickControl.body.waiting, true);
    assert.equal(tickControl.body.speaking, true);
    assert.ok(rows.indexOf(stop[0]) < rows.indexOf(tickSpeak[0]), "stream stops before speech");
    assert.ok(rows.indexOf(stop[0]) < rows.indexOf(tickControl), "stream stops before the pause control");
    call = center.read()[`call:${callId}`];
    assert.equal(call.queue_id, "q_referral");
    assert.equal(call.stream_state, null);
    assert.equal(call.stream_ring, false);
    assert.equal(call.caller_speech.state, "active");

    rows = await endSpeech(center, callId, "off-ov-2");
    control = relayControls(rows).at(-1);
    assert.equal(control.body.waiting, true);
    assert.equal(control.body.speaking, false);
    starts = commandNamed(rows, "stream_start");
    assert.equal(starts.length, 1, "music reopens one fresh stream after the overflow message");
    assert.equal(starts[0].params.ring, true);
    assert.equal(starts[0].params.stopSkipped, true);
    call = center.read()[`call:${callId}`];
    assert.equal(call.stream_state, "starting");
    assert.equal(call.stream_ring, true);
    assertRelayInvariant(center);
  });
});

test("busy lines off: offer warms only and decline keeps waiting music; no waiting callback key", async () => {
  await withBusy("0", async () => {
    const { center, clock } = await open(baseSeed());
    const callId = await newCall(center, "off-dec");
    await routeCall(center, callId, "off-dec");
    await endSpeech(center, callId, "off-dec");
    await center.submit({ id: "off-dec-started", type: "call.onStreamStarted", callId });
    assert.equal(center.read()[`call:${callId}`].stream_state, "started");

    // Key 4 while waiting is ignored with busy lines off (live rule).
    let since = maxSeq(center);
    await center.submit({
      id: "off-dec-key",
      type: "relay.event",
      callId,
      event: "dtmf",
      digit: "4",
    });
    assert.equal(rowsSince(center, since).length, 0, "off keeps live rules: no waiting callback key");
    assert.equal(center.read()[`call:${callId}`].state, "queued");

    const offered = await offerAgent(center, clock, "off-dec");
    assert.equal(relayWarms(offered).length, 1, "offer only warms the relay");
    assert.equal(relayControls(offered).length, 0);
    assert.equal(commandNamed(offered, "stream_start").length, 0);
    assert.equal(center.read()[`call:${callId}`].state, "agent_ringing");

    since = maxSeq(center);
    await center.submit({
      id: "off-dec-reject",
      type: "call.rejectQueued",
      agentId: "agt_maya",
      callId,
      now: clock.now,
    });
    const rows = rowsSince(center, since);
    const control = relayControls(rows).at(-1);
    assert.ok(control, "decline returns the caller to the queue with waiting control");
    assert.equal(control.body.waiting, true);
    assert.equal(control.body.speaking, false);
    assert.equal(control.body.hold, true);
    assert.deepEqual(control.body.talk, []);
    assert.equal(commandNamed(rows, "stream_stop").length, 0, "stream stays live across decline");
    const call = center.read()[`call:${callId}`];
    assert.equal(call.state, "queued");
    assert.equal(call.stream_state, "started");
    assertRelayInvariant(center);
  });
});

test("busy lines switch: toggling during a waiting call keeps speech and tune exclusive", async () => {
  const { center, clock } = await open(baseSeed());
  const callId = await newCall(center, "sw");
  // Start with busy lines on: the route tells the relay waiting (tune on) and
  // opens the live waiting stream.
  await withBusy("1", async () => {
    await routeCall(center, callId, "sw");
    await center.submit({ id: "sw-started", type: "call.onStreamStarted", callId });
  });
  assert.equal(center.read()[`call:${callId}`].stream_state, "started");

  // Switch off mid-waiting: the waiting callback key is off, the tune keeps
  // playing on the same live stream.
  await withBusy("0", async () => {
    const since = maxSeq(center);
    await center.submit({
      id: "sw-key-off",
      type: "relay.event",
      callId,
      event: "dtmf",
      digit: "4",
    });
    assert.equal(rowsSince(center, since).length, 0, "off keeps live rules: key 4 ignored");
    assert.equal(center.read()[`call:${callId}`].state, "queued");
    assert.equal(center.read()[`call:${callId}`].stream_state, "started");
  });

  // Switch back on mid-waiting: key 4 now takes a callback; speech pauses the
  // tune without a second stream, and the call closes cleanly after the clip.
  await withBusy("1", async () => {
    const since = maxSeq(center);
    await center.submit({
      id: "sw-key",
      type: "relay.event",
      callId,
      event: "dtmf",
      digit: "4",
    });
    const rows = rowsSince(center, since);
    const control = relayControls(rows).at(-1);
    assert.ok(control, "key 4 while waiting sends a speaking control");
    assert.equal(control.body.waiting, true);
    assert.equal(control.body.speaking, true);
    assert.equal(control.body.hold, true);
    assert.deepEqual(control.body.say, ["callback_confirm"]);
    assert.equal(commandNamed(rows, "stream_stop").length, 0, "same live stream is kept");
    const call = center.read()[`call:${callId}`];
    assert.equal(call.say_active, true);
    assert.equal(call.caller_speech.state, "active");

    const done = await endSpeech(center, callId, "sw");
    const last = relayControls(done).at(-1);
    assert.equal(last.body.waiting, false);
    assert.equal(last.body.speaking, false);
    assert.equal(last.body.end, true);
    assert.equal(commandNamed(done, "hangup").length, 1);
  });

  // Second call switched off before the offer: the offer only warms the relay
  // and a decline returns to waiting music on the same stream.
  const call2 = await newCall(center, "sw2");
  await withBusy("1", async () => {
    await routeCall(center, call2, "sw2");
    await withBusy("0", async () => {
      await center.submit({ id: "sw2-started", type: "call.onStreamStarted", callId: call2 });
    });
  });
  await withBusy("0", async () => {
    const offered = await offerAgent(center, clock, "sw2");
    assert.equal(relayWarms(offered).length, 1);
    assert.equal(center.read()[`call:${call2}`].state, "agent_ringing");
    const since = maxSeq(center);
    await center.submit({
      id: "sw2-reject",
      type: "call.rejectQueued",
      agentId: "agt_maya",
      callId: call2,
      now: clock.now,
    });
    const control = relayControls(rowsSince(center, since)).at(-1);
    assert.equal(control.body.waiting, true);
    assert.equal(control.body.speaking, false);
    assert.equal(center.read()[`call:${call2}`].state, "queued");
    assert.equal(center.read()[`call:${call2}`].stream_state, "started");
    assertRelayInvariant(center);
  });
});

test("staff voice is never treated as waiting: Answer, hold and reconnect replay keep waiting false", async () => {
  await withBusy("1", async () => {
    const { center, clock } = await open(baseSeed());
    const callId = await newCall(center, "storm");
    await routeCall(center, callId, "storm");
    await center.submit({ id: "storm-started", type: "call.onStreamStarted", callId });
    await offerAgent(center, clock, "storm");
    await center.submit({
      id: "storm-answer",
      type: "call.answerQueued",
      agentId: "agt_maya",
      callId,
    });
    assert.equal(center.read()[`call:${callId}`].state, "bridged");

    // Repeated ticks, a relay reconnect and hold/unhold never ask for music
    // while staff talk is open.
    clock.now += 1000;
    await center.submit({ id: "storm-tick", type: "call.tick", now: clock.now });
    for (let i = 0; i < 3; i += 1) {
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
    }
    let since = maxSeq(center);
    await center.submit({ id: "storm-hold", type: "call.hold", callId, agentId: "agt_maya" });
    let controls = relayControls(rowsSince(center, since));
    assert.ok(controls.length >= 1);
    for (const row of controls) {
      assert.equal(row.body.waiting, false, "no waiting music with staff connected");
      assert.equal(row.body.speaking, false);
    }
    await center.submit({ id: "storm-hold-ok", type: "call.confirmControl", callId, control: "hold", ok: true });
    assert.equal(center.read()[`call:${callId}`].state, "held");
    since = maxSeq(center);
    await center.submit({ id: "storm-unhold", type: "call.unhold", callId, agentId: "agt_maya" });
    await center.submit({ id: "storm-unhold-ok", type: "call.confirmControl", callId, control: "unhold", ok: true });
    controls = relayControls(rowsSince(center, since));
    assert.ok(controls.length >= 1);
    for (const row of controls) {
      assert.equal(row.body.waiting, false);
      assert.equal(row.body.speaking, false);
      assert.deepEqual(row.body.talk, ["agt_maya"]);
    }
    assertRelayInvariant(center);
  });
});

test("transfer to a line, line refusal, transfer return to line and staff removal keep waiting music rules", async () => {
  await withBusy("1", async () => {
    {
      // Accepted line transfer: caller queues to the new line on the live stream.
      const records = baseSeed();
      bridgedBrowserCall(records, "call_lt");
      records["agent:agt_maya"].status = "Busy";
      records["agent:agt_luis"].status = "Available";
      records["presence:agt_luis"] = {
        tab: "t2",
        ready: true,
        mic: "granted",
        last_seen_ms: T0,
        updated_at: iso(T0),
      };
      const { center } = await open(records);
      const since = maxSeq(center);
      const started = await center.submit({
        id: "tc-line-start",
        type: "transfer.start",
        callId: "call_lt",
        agentId: "agt_maya",
        kind: "send_straight",
        target: { kind: "line", id: "q_referral", label: "Billing" },
      });
      assert.equal(started.result.ok, true);
      const rows = rowsSince(center, since);
      const control = relayControls(rows).at(-1);
      assert.ok(control);
      assert.equal(control.body.waiting, true);
      assert.equal(control.body.speaking, false);
      assert.equal(control.body.hold, true);
      assert.deepEqual(control.body.talk, []);
      assert.equal(commandNamed(rows, "stream_stop").length, 0, "waiting music stays on the live stream");
      const call = center.read()["call:call_lt"];
      assert.equal(call.state, "agent_ringing");
      assert.equal(call.offered_agent_id, "agt_luis");
      assert.equal(call.queue_id, "q_referral");
      assert.equal(call.stream_state, "started");
      assert.equal(relayWarms(rows).length, 0, "relay_control already owns room state; no clobbering warm");
      assertRelayInvariant(center);
    }
    {
      // Accepted line transfer to a busy queue: stays queued on the live stream with waiting music.
      const records = baseSeed();
      bridgedBrowserCall(records, "call_lt_busy");
      records["agent:agt_maya"].status = "Busy";
      records["agent:agt_luis"].status = "Busy";
      const { center } = await open(records);
      const since = maxSeq(center);
      const started = await center.submit({
        id: "tc-line-start-busy",
        type: "transfer.start",
        callId: "call_lt_busy",
        agentId: "agt_maya",
        kind: "send_straight",
        target: { kind: "line", id: "q_referral", label: "Billing" },
      });
      assert.equal(started.result.ok, true);
      const rows = rowsSince(center, since);
      const control = relayControls(rows).at(-1);
      assert.ok(control);
      assert.equal(control.body.waiting, true);
      assert.equal(control.body.speaking, false);
      assert.equal(control.body.hold, true);
      assert.deepEqual(control.body.talk, []);
      assert.equal(commandNamed(rows, "stream_stop").length, 0, "waiting music stays on the live stream");
      const call = center.read()["call:call_lt_busy"];
      assert.equal(call.state, "queued");
      assert.equal(call.agent_id, null);
      assert.equal(call.offered_agent_id, null);
      assert.equal(call.queue_id, "q_referral");
      assert.equal(call.stream_state, "started");
      assertRelayInvariant(center);
    }
    {
      // Line refusal returns the caller to the owner: staff talk, never music.
      const records = baseSeed();
      bridgedBrowserCall(records, "call_lf");
      records["agent:agt_maya"].status = "Busy";
      records["queue:q_triage"] = { ...records["queue:q_triage"], max_waiting: 0 };
      const { center } = await open(records);
      const since = maxSeq(center);
      const started = await center.submit({
        id: "tc-refuse",
        type: "transfer.start",
        callId: "call_lf",
        agentId: "agt_maya",
        kind: "send_straight",
        target: { kind: "line", id: "q_triage", label: "Tier 2 Triage" },
      });
      assert.equal(started.result.ok, true);
      const control = relayControls(rowsSince(center, since)).at(-1);
      assert.equal(control.body.waiting, false);
      assert.equal(control.body.speaking, false);
      assert.equal(control.body.hold, false);
      assert.deepEqual(control.body.talk, ["agt_maya"]);
      assert.equal(center.read()["call:call_lf"].state, "bridged");
      assertRelayInvariant(center);
    }
    {
      // Transfer return: owner lost and nobody takes the caller; the call
      // returns to its line with waiting music on the live stream.
      const records = baseSeed();
      bridgedBrowserCall(records, "call_tr");
      records["agent:agt_maya"].status = "Busy";
      records["agent:agt_luis"].status = "Available";
      records["presence:agt_luis"] = {
        tab: "t2",
        ready: true,
        mic: "granted",
        last_seen_ms: T0,
        updated_at: iso(T0),
      };
      const { center, clock } = await open(records);
      const started = await center.submit({
        id: "tc-ret-start",
        type: "transfer.start",
        callId: "call_tr",
        agentId: "agt_maya",
        kind: "talk_first",
        target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
      });
      assert.equal(started.result.ok, true);
      assert.equal(relayControls(allCommandRows(center)).at(-1).body.waiting, false);
      await center.submit({
        id: "tc-ret-lost",
        type: "transfer.participantLost",
        callId: "call_tr",
        agentId: "agt_maya",
      });
      assert.equal(center.read()["call:call_tr"].state, "transferring");
      clock.now = T0 + 60000;
      const since = maxSeq(center);
      const ticked = await center.submit({
        id: "tc-ret-tick",
        type: "transfer.tick",
        callId: "call_tr",
        now: clock.now,
      });
      assert.equal(ticked.result.ok, true);
      assert.ok(ticked.result.events.some((event) => event.type === "returned_to_line"));
      const control = relayControls(rowsSince(center, since)).at(-1);
      assert.ok(control);
      assert.equal(control.body.waiting, true);
      assert.equal(control.body.speaking, false);
      assert.equal(control.body.hold, true);
      assert.deepEqual(control.body.talk, []);
      assert.equal(commandNamed(rowsSince(center, since), "stream_stop").length, 0);
      const call = center.read()["call:call_tr"];
      assert.equal(call.state, "queued");
      assert.equal(call.queue_id, "q_intake");
      assert.equal(call.stream_state, "started");
      assertRelayInvariant(center);
    }
    {
      // Staff removal returns an inbound browser call to its line with music.
      const records = baseSeed();
      const callId = "call_rm";
      bridgedBrowserCall(records, callId, {
        parts: [
          {
            id: "part_call_rm_1",
            seq: 1,
            agent_id: "agt_maya",
            name: "Maya Chen",
            role: "owner",
            started_at: iso(T0 - 5000),
            ended_at: null,
            end_reason: null,
            preset: null,
            outcome: null,
            recorded_at: null,
            became_owner_at: iso(T0 - 5000),
          },
        ],
      });
      records["agent:agt_maya"].status = "Busy";
      records["leg:leg_agent"] = {
        id: "leg_agent",
        work_item_id: callId,
        leg_role: "agent",
        endpoint_type: "browser",
        endpoint_value: null,
        call_control_id: "agent-cc-1",
        state: "answered",
      };
      const plans = guardedPlans({ ...peoplePlans(), ...callPlans() });
      const store = new MemoryStore({ records });
      const clock = { now: T0 };
      const center = await openCenter({ store, plans, clock: () => clock.now });
      await center.submit({
        type: "access.firstAdmin",
        username: "avery.admin",
        display_name: "Avery Admin",
        password_hash: "hash-a",
        password_salt: "salt-a",
      });
      const adminSession = Object.keys(center.read())
        .find((key) => key.startsWith("session:"))
        .slice("session:".length);
      const added = await center.submit({
        type: "access.addPerson",
        session_id: adminSession,
        username: "maya.chen",
        display_name: "Maya Chen",
        role: "agent",
        staff_id: "agt_maya",
        password_hash: "hash-m",
        password_salt: "salt-m",
      });
      const mayaId = added.result.people.find((person) => person.username === "maya.chen").id;
      const since = maxSeq(center);
      const removed = await center.submit({
        type: "access.removePerson",
        session_id: adminSession,
        person_id: mayaId,
      });
      assert.equal(removed.result.ok, true);
      const rows = rowsSince(center, since);
      const control = relayControls(rows).at(-1);
      assert.ok(control);
      assert.equal(control.body.waiting, true);
      assert.equal(control.body.speaking, false);
      assert.equal(control.body.hold, true);
      assert.deepEqual(control.body.talk, []);
      assert.equal(commandNamed(rows, "stream_stop").length, 0, "waiting stream is kept");
      assert.equal(commandNamed(rows, "hangup").length, 1);
      const call = center.read()[`call:${callId}`];
      assert.equal(call.state, "queued");
      assert.equal(call.stream_state, "started");
      assertRelayInvariant(center);
    }
  });
});

// --- restart end-to-end: Center saved records + relay saved room ------------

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
  clearSent() {
    this.sent.length = 0;
  }
  recvJson(obj) {
    this.emit("message", JSON.stringify(obj), false);
  }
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

function applyCenterControl(core, room, body) {
  return core.applyControl(room, {
    coach: [],
    gate: [],
    say: [],
    rec: null,
    engage: false,
    consult: [],
    listen: [],
    hold: false,
    end: false,
    talk: [],
    ...body,
  });
}

test("restart keeps waiting music without waiting for an offer: Center saved state and the relay room bring it back", async () => {
  await withBusy("1", async () => {
    const { center, store, clock } = await open(baseSeed());
    const callId = await newCall(center, "restart");
    const routed = await routeCall(center, callId, "restart");
    const routeControl = relayControls(routed).at(-1);
    assert.equal(routeControl.body.waiting, true);
    assert.equal(routeControl.body.speaking, false);
    await center.submit({ id: "restart-started", type: "call.onStreamStarted", callId });
    assert.equal(center.read()[`call:${callId}`].stream_state, "started");

    // Relay room saved with Center's waiting control plays the tune.
    const savedRooms = new Map();
    const storage = {
      secret: crypto.randomBytes(32).toString("hex"),
      loadState: (id) =>
        savedRooms.has(id) ? JSON.parse(JSON.stringify(savedRooms.get(id))) : null,
      saveState: (id, snapshot) => {
        savedRooms.set(id, JSON.parse(JSON.stringify(snapshot)));
      },
    };
    const before = relayCore(storage);
    const applied = applyCenterControl(before, callId, routeControl.body);
    assert.equal(applied.status, 200);
    assert.equal(applied.body.ok, true);
    const telnyxBefore = attachTelnyx(before, callId);
    await sleep(70);
    assert.ok(
      telnyxBefore.textSent().some((message) => message.event === "media"),
      "relay plays waiting music for Center's waiting control",
    );
    assert.equal(savedRooms.get(callId)?.waiting, true);
    assert.equal(savedRooms.get(callId)?.speaking, false);

    // Relay restarts: the saved room resumes the tune with no new control.
    const afterRelay = relayCore(storage);
    assert.equal(afterRelay.getRoom(callId).waiting, true);
    assert.equal(afterRelay.getRoom(callId).speaking, false);
    const telnyxAfter = attachTelnyx(afterRelay, callId);
    const resumed = telnyxAfter.textSent().find((message) => message.event === "media");
    assert.ok(resumed, "relay restart resumes waiting music on its own");
    assert.equal(resumed.media.payload, makeHoldFrame(0).toString("base64"));

    // Center restarts from its saved records: speech already finished survives
    // and the live stream stays open; no offer is needed.
    const restarted = await openCenter({
      store,
      plans: callPlans(),
      clock: () => clock.now,
    });
    const savedCall = restarted.read()[`call:${callId}`];
    assert.equal(savedCall.state, "queued");
    assert.equal(savedCall.caller_speech.state, "none");
    assert.equal(savedCall.stream_state, "started");

    // Relay reports Telnyx connected: Center replays a waiting control that
    // keeps the room in waiting (not speaking) without a new stream or offer.
    const since = maxSeq(restarted);
    await restarted.submit({
      id: "restart-telnyx-connected",
      type: "relay.event",
      callId,
      event: "telnyx_connected",
      at: clock.now,
    });
    const replayRows = rowsSince(restarted, since);
    const replay = relayControls(replayRows).at(-1);
    assert.ok(replay, "relay reconnect replays the waiting control");
    assert.equal(replay.body.waiting, true);
    assert.equal(replay.body.speaking, false);
    assert.equal(replay.body.hold, true);
    assert.deepEqual(replay.body.talk, []);
    assert.equal(commandNamed(replayRows, "stream_start").length, 0, "no second stream");
    assert.equal(restarted.read()[`call:${callId}`].state, "queued");
    assert.equal(restarted.read()[`call:${callId}`].offered_agent_id, null);
    assert.equal(restarted.read()[`call:${callId}`].agent_id, null);
    assertRelayInvariant(restarted);

    // Applying Center's replay to the restarted relay room keeps the tune on.
    telnyxAfter.clearSent();
    const replayed = applyCenterControl(afterRelay, callId, replay.body);
    assert.equal(replayed.status, 200);
    assert.equal(replayed.body.ok, true);
    await sleep(70);
    assert.ok(
      telnyxAfter.textSent().some((message) => message.event === "media"),
      "waiting music continues after Center and relay restarts",
    );
    assert.equal(afterRelay.getRoom(callId).waiting, true);
    assert.equal(afterRelay.getRoom(callId).speaking, false);
    const stats = afterRelay.roomStats(afterRelay.getRoom(callId)).stats;
    assert.ok(stats.waitingFramesSent > 0);
  });
});
