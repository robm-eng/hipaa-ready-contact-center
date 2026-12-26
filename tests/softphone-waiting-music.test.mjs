import test from "node:test";
import assert from "node:assert/strict";
import { createCallEngine } from "../lib/call-engine.mjs";
import { offerWaiting } from "./helpers/offer.mjs";

function makeEngine(extra = {}) {
  return createCallEngine({ settings: { softphone: true, mode: "demo", ...extra } });
}

function ready(engine, agentId, patch = {}) {
  engine.setBrowserPresence(agentId, {
    tab: `tab-${agentId}`,
    ready: true,
    mic: "granted",
    lastSeenMs: Date.now(),
    ...patch,
  });
}

function inbound(engine, overrides = {}) {
  return engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Fictional caller",
    caller_number: "+14155550181",
    call_control_id: "cust-cc-wait",
    ...overrides,
  });
}

function relayControl(result) {
  return (result.commands ?? []).find((command) => command.type === "relay_control");
}

test("waiting music: queued caller with no staff ends hold message, opens one stream and tells relay waiting true speaking false", () => {
  const engine = makeEngine();
  const queued = inbound(engine);
  const callId = queued.call.id;
  assert.equal(queued.call.state, "queued");
  // Unknown speech before any speak: no music yet.
  assert.equal(engine.waitingMusicForCall(engine.callById(callId)), false);
  assert.equal(engine.relayControlForCall(callId).body.waiting, true);
  assert.equal(engine.relayControlForCall(callId).body.speaking, true);

  // Hold message starts and ends.
  const speechId = engine.noteCallerSpeechStarted(callId, "speak");
  assert.equal(engine.relayControlForCall(callId).body.speaking, true);
  const ended = engine.noteCallerSpeechEnded(callId, speechId);
  assert.equal(ended.changed, true);
  const after = engine.waitingMusicAfterSpeech(callId);
  assert.equal(after.changed, true);
  const types = after.commands.map((command) => command.type);
  assert.deepEqual(types, ["relay_control", "stream_start"]);
  const control = after.commands[0];
  assert.deepEqual(control.body.talk, []);
  // Pre-answer browser calls stay on hold (no staff talk) while waiting.
  assert.equal(control.body.hold, true);
  assert.equal(control.body.waiting, true);
  assert.equal(control.body.speaking, false);
  const stream = after.commands[1];
  assert.equal(stream.ring, true);
  assert.equal(stream.stopSkipped, true);
  assert.equal(stream.callControlId, "cust-cc-wait");
  const call = engine.callById(callId);
  assert.equal(call.state, "queued");
  assert.equal(call.stream_state, "starting");
  assert.equal(call.stream_ring, true);
  assert.equal(engine.relayControlForCall(callId).body.speaking, false);

  // Queued stream timeouts are tracked and late streaming.started counts.
  assert.equal(engine.pendingSoftphoneStreamTimeouts(Date.now() + 60000).length, 1);
  const started = engine.onStreamStarted(callId);
  assert.equal(started.changed, true);
  assert.equal(engine.callById(callId).stream_state, "started");
  assert.equal(engine.callById(callId).state, "queued");

  // No speech ended again means no duplicate stream attempt from a second call.
  const again = engine.waitingMusicAfterSpeech(callId);
  assert.deepEqual(again.commands.map((command) => command.type), ["relay_control"]);
  assert.equal(engine.callById(callId).stream_seq, 1);
});

test("waiting music stops under a later spoken message and resumes after it ends", () => {
  const engine = makeEngine();
  engine.upsertQueue({
    id: "q_intake",
    max_wait_seconds: 1,
    overflow_queue_id: "q_triage",
    hold_message: "Thanks for holding.",
    overflow_message: "Connecting you to nurse triage.",
  });
  const first = inbound(engine);
  const callId = first.call.id;
  const speechId = engine.noteCallerSpeechStarted(callId, "speak");
  engine.noteCallerSpeechEnded(callId, speechId);
  const afterSpeech = engine.waitingMusicAfterSpeech(callId);
  engine.onStreamStarted(callId);
  assert.equal(engine.callById(callId).stream_state, "started");

  // Overflow speaks again: music stops before the speech, stream is stopped
  // and the relay control says waiting true, speaking true.
  const moved = engine.tickQueues(Date.now() + 5000);
  assert.ok(moved.moved.some((item) => item.call_id === callId));
  const types = moved.commands.map((command) => command.type);
  const speakIndex = types.indexOf("speak");
  const stopIndex = types.indexOf("stream_stop");
  const controlIndex = types.indexOf("relay_control");
  assert.ok(speakIndex > stopIndex && stopIndex >= 0, "stream stops before the speech");
  assert.ok(controlIndex >= 0 && controlIndex < speakIndex, "relay pause control before the speech");
  const pause = moved.commands[controlIndex];
  assert.equal(pause.body.waiting, true);
  assert.equal(pause.body.speaking, true);
  const call = engine.callById(callId);
  assert.equal(call.stream_state, null);
  assert.equal(call.stream_ring, false);
  assert.equal(engine.waitingMusicForCall(call), false);

  // Overflow speech ends: waiting music reopens one fresh stream from frame 0.
  const overflowSpeech = moved.commands[speakIndex];
  const ended = engine.noteCallerSpeechEnded(callId, overflowSpeech.speechId);
  assert.equal(ended.changed, true);
  const resumed = engine.waitingMusicAfterSpeech(callId);
  assert.deepEqual(resumed.commands.map((command) => command.type), ["relay_control", "stream_start"]);
  assert.equal(resumed.commands[0].body.waiting, true);
  assert.equal(resumed.commands[0].body.speaking, false);
  assert.equal(engine.callById(callId).stream_ring, true);
  assert.equal(engine.callById(callId).stream_state, "starting");
  // Original reference retained for clarity.
  assert.equal(first.call.state, "queued");
  void afterSpeech;
});

test("answer keeps one relay control, stops waiting music, and outbound/menu never ask for it", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const queued = inbound(engine);
  const callId = queued.call.id;
  offerWaiting(engine, Date.now());
  assert.equal(engine.callById(callId).state, "agent_ringing");
  const speechId = engine.noteCallerSpeechStarted(callId, "speak");
  engine.noteCallerSpeechEnded(callId, speechId);
  engine.waitingMusicAfterSpeech(callId);
  const streamBefore = engine.callById(callId).stream_seq;
  assert.equal(engine.callById(callId).stream_ring, true);
  assert.equal(engine.callById(callId).stream_state, "starting");

  const answered = engine.answerQueued("agt_maya", callId);
  assert.deepEqual(answered.commands.map((command) => command.type), ["relay_control"]);
  const body = answered.commands[0].body;
  assert.deepEqual(body.talk, ["agt_maya"]);
  assert.equal(body.waiting, false);
  assert.equal(body.speaking, false);
  assert.equal(engine.waitingPhaseForCall(engine.callById(callId)), false);
  assert.equal(answered.call.stream_seq, streamBefore, "answer starts no new stream");

  // Menu (ivr) and outbound never claim waiting music.
  const ivr = engine.startInboundIvr({
    caller_number: "+14155550184",
    destination_number: "+12028675300",
    call_control_id: "cc-ivr-wait",
  });
  const ivrCall = engine.callById(ivr.call.id);
  assert.equal(engine.waitingPhaseForCall(ivrCall), false);
  assert.equal(engine.waitingMusicAfterSpeech(ivr.call.id).changed, false);

  ready(engine, "agt_luis");
  const outbound = engine.startOutbound({ agentId: "agt_luis", destination: "+14155550123" });
  const warm = outbound.commands.find((command) => command.type === "relay_warm");
  assert.equal("waiting" in warm.body, false, "warm body keeps preserving relay state");
  assert.equal("speaking" in warm.body, false);
  assert.equal(engine.waitingMusicForCall(engine.callById(outbound.call.id)), false);
  assert.equal(engine.waitingMusicAfterSpeech(outbound.call.id).changed, false);
});

test("returning to the queue keeps a live stream and announces waiting; failed waiting stream stops quietly", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const queued = inbound(engine);
  const callId = queued.call.id;
  offerWaiting(engine, Date.now());
  assert.equal(engine.callById(callId).state, "agent_ringing");
  const speechId = engine.noteCallerSpeechStarted(callId, "speak");
  engine.noteCallerSpeechEnded(callId, speechId);
  engine.waitingMusicAfterSpeech(callId);
  engine.onStreamStarted(callId);
  assert.equal(engine.callById(callId).stream_state, "started");

  const declined = engine.rejectQueued("agt_maya", callId);
  assert.equal(declined.call.state, "queued");
  assert.equal(declined.commands.some((command) => command.type === "stream_stop"), false);
  assert.equal(engine.callById(callId).stream_state, "started");
  const control = relayControl(declined);
  assert.equal(control.body.waiting, true);
  assert.equal(control.body.speaking, false);
  assert.equal(control.body.talk.length, 0);

  // A failure on the waiting stream only stops it; caller stays queued.
  const failed = engine.browserStreamFailed(callId, "stream_failed");
  assert.equal(failed.changed, true);
  assert.equal(failed.call.state, "queued");
  assert.equal(failed.call.stream_state, null);
  assert.ok(failed.commands.some((command) => command.type === "stream_stop"));
  assert.equal(failed.commands.some((command) => command.type === "relay_control"), false);
});

test("restart while queued keeps waiting music state and relay control without waiting for an offer", () => {
  const engine = makeEngine();
  const queued = inbound(engine);
  const callId = queued.call.id;
  const speechId = engine.noteCallerSpeechStarted(callId, "speak");
  engine.noteCallerSpeechEnded(callId, speechId);
  engine.waitingMusicAfterSpeech(callId);
  engine.onStreamStarted(callId);
  assert.equal(engine.callById(callId).stream_state, "started");
  assert.equal(engine.callById(callId).caller_speech.state, "none");
  const saved = engine.snapshot();

  const restarted = makeEngine();
  restarted.hydrate(saved);
  const call = restarted.callById(callId);
  assert.equal(call.state, "queued");
  // Saved finished speech (none) survives the reload for a caller in line, so
  // the tune is allowed again before any offer.
  assert.equal(call.caller_speech.state, "none");
  assert.equal(restarted.waitingMusicForCall(call), true);
  const body = restarted.relayControlForCall(callId).body;
  assert.equal(body.waiting, true);
  assert.equal(body.speaking, false);
  assert.deepEqual(body.talk, []);
  const replay = restarted.onRelayTelnyxConnected(callId);
  const control = trialRelayControl(replay);
  assert.ok(control, "relay reconnect replays the waiting control");
  assert.equal(control.body.waiting, true);
  assert.equal(control.body.speaking, false);
  assert.equal(replay.changed, false, "the live queued stream is already marked started");
});

function trialRelayControl(result) {
  return (result.commands ?? []).find((command) => command.type === "relay_control");
}
