import test from "node:test";
import assert from "node:assert/strict";
import { createCallEngine } from "../lib/call-engine.mjs";
import { offerWaiting } from "./helpers/offer.mjs";

function makeEngine() {
  return createCallEngine({ settings: { softphone: true, mode: "demo" } });
}

function ready(engine, agentId) {
  engine.setBrowserPresence(agentId, {
    tab: `tab-${agentId}`,
    ready: true,
    mic: "granted",
    lastSeenMs: Date.now(),
  });
}

function inboundIvr(engine, callControlId = "cust-cc-1") {
  return engine.startInboundIvr({
    caller_label: "Fictional caller",
    caller_number: "+14155550181",
    destination_number: "+12025550111",
    call_control_id: callControlId,
  });
}

function routeToQueue(engine) {
  ready(engine, "agt_maya");
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Fictional caller",
    caller_number: "+14155550181",
    call_control_id: "cust-cc-1",
  });
  const callId = queued.call.id;
  const speechId = engine.noteCallerSpeechStarted(callId, "speak");
  assert.ok(speechId, "the caller speak state carries a speech id");
  return { callId, routed: queued, speak: { speechId } };
}

function clearOfferRingStream(engine, callId) {
  // Simulate the offer-time ring stream being unavailable (failed or reloaded)
  // so Answer takes the fallback stream path these skip-stop tests cover.
  const call = engine.callById(callId);
  call.stream_state = null;
  call.stream_ring = false;
  call.stream_command_id = null;
  call.stream_started_at = null;
  call.stream_expires_at = null;
}

test("fallback: speak ended before Answer skips playback_stop; stream_start is the first caller command", () => {
  const engine = makeEngine();
  const { callId, speak } = routeToQueue(engine);
  assert.equal(engine.callById(callId).caller_speech.state, "active");

  const ended = engine.noteCallerSpeechEnded(callId, speak.speechId);
  assert.equal(ended.changed, true);
  assert.equal(engine.callById(callId).caller_speech.state, "none");

  clearOfferRingStream(engine, callId);
  const answered = engine.answerQueued("agt_maya", callId);
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control", "stream_start"],
  );
  assert.equal(answered.call.stream_stop_skipped, true);
  assert.equal(answered.commands[1].stopSkipped, true);
});

test("fallback: still speaking sends playback_stop before stream_start", () => {
  const engine = makeEngine();
  const { callId } = routeToQueue(engine);
  clearOfferRingStream(engine, callId);
  const answered = engine.answerQueued("agt_maya", callId);
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control", "playback_stop", "stream_start"],
  );
  assert.equal(answered.call.stream_stop_skipped, false);
  assert.equal(answered.commands[2].stopSkipped, false);
});

test("two speaks with one ended stay active until the last one ends", () => {
  const engine = makeEngine();
  const { callId, speak: first } = routeToQueue(engine);
  const secondId = engine.noteCallerSpeechStarted(callId, "speak");
  assert.notEqual(secondId, first.speechId);
  assert.equal(engine.callById(callId).caller_speech.id, secondId);

  // The older announcement ending late must not clear the newer one.
  const oldEnd = engine.noteCallerSpeechEnded(callId, first.speechId);
  assert.equal(oldEnd.changed, false);
  assert.equal(engine.callById(callId).caller_speech.state, "active");
  clearOfferRingStream(engine, callId);
  const answeredWhileActive = engine.answerQueued("agt_maya", callId);
  assert.deepEqual(
    answeredWhileActive.commands.map((command) => command.type),
    ["relay_control", "playback_stop", "stream_start"],
  );
});

test("late and duplicate ended events cannot clear a newer speak", () => {
  const engine = makeEngine();
  const { callId, speak: first } = routeToQueue(engine);
  const firstEnd = engine.noteCallerSpeechEnded(callId, first.speechId);
  assert.equal(firstEnd.changed, true);
  assert.equal(engine.callById(callId).caller_speech.state, "none");

  const thirdId = engine.noteCallerSpeechStarted(callId, "speak");
  assert.equal(engine.callById(callId).caller_speech.state, "active");
  // Late duplicate of the older event must do nothing.
  const late = engine.noteCallerSpeechEnded(callId, first.speechId);
  assert.equal(late.changed, false);
  assert.equal(engine.callById(callId).caller_speech.id, thirdId);
  assert.equal(engine.callById(callId).caller_speech.state, "active");

  // Missing id or a non-matching id also leaves the state alone.
  assert.equal(engine.noteCallerSpeechEnded(callId, null).changed, false);
  assert.equal(engine.noteCallerSpeechEnded(callId, "someone-else").changed, false);
  assert.equal(engine.callById(callId).caller_speech.state, "active");

  const thirdEnd = engine.noteCallerSpeechEnded(callId, thirdId);
  assert.equal(thirdEnd.changed, true);
  assert.equal(engine.callById(callId).caller_speech.state, "none");
  const repeated = engine.noteCallerSpeechEnded(callId, thirdId);
  assert.equal(repeated.changed, false);
  assert.equal(engine.callById(callId).caller_speech.state, "none");
});

test("restart in between resets saved speaking state to unknown and sends the stop", () => {
  const first = makeEngine();
  const { callId } = routeToQueue(first);
  // Saved while speech was active: the restart cannot trust it, so the state
  // becomes unknown and Answer sends the stop before opening a stream.
  assert.equal(first.callById(callId).caller_speech.state, "active");
  clearOfferRingStream(first, callId);
  const saved = first.snapshot();

  const restarted = makeEngine();
  restarted.hydrate(saved);
  assert.equal(restarted.callById(callId).caller_speech.state, "unknown");
  ready(restarted, "agt_maya");
  const answered = restarted.answerQueued("agt_maya", callId);
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control", "playback_stop", "stream_start"],
  );
  assert.equal(answered.commands[2].stopSkipped, false);
});

test("old saved call without caller_speech loads as unknown and sends the stop", () => {
  const first = makeEngine();
  const { callId, speak } = routeToQueue(first);
  first.noteCallerSpeechEnded(callId, speak.speechId);
  clearOfferRingStream(first, callId);
  const saved = first.snapshot();
  for (const call of saved.calls) delete call.caller_speech;

  const loaded = makeEngine();
  loaded.hydrate(saved);
  assert.equal(loaded.callById(callId).caller_speech.state, "unknown");
  ready(loaded, "agt_maya");
  const answered = loaded.answerQueued("agt_maya", callId);
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control", "playback_stop", "stream_start"],
  );
});

test("gather ended clears only its own attempt; a re-offer stays active until its gather ends", () => {
  const engine = makeEngine();
  const started = inboundIvr(engine);
  const callId = started.call.id;
  engine.noteCallerSpeechStarted(callId, "gather", { attempt: 0 });
  assert.equal(engine.callById(callId).caller_speech.id, `${callId}:gather:0`);
  assert.equal(engine.noteCallerSpeechEnded(callId, `${callId}:gather:0`).changed, true);
  assert.equal(engine.callById(callId).caller_speech.state, "none");

  engine.noteCallerSpeechStarted(callId, "gather", { attempt: 1 });
  assert.equal(engine.callById(callId).caller_speech.id, `${callId}:gather:1`);
  // Late event from attempt 0 cannot clear attempt 1.
  assert.equal(engine.noteCallerSpeechEnded(callId, `${callId}:gather:0`).changed, false);
  assert.equal(engine.callById(callId).caller_speech.state, "active");
  assert.equal(engine.noteCallerSpeechEnded(callId, `${callId}:gather:1`).changed, true);
  assert.equal(engine.callById(callId).caller_speech.state, "none");
});

test("decline and re-offer keeps the speaking state and skips the stop once silent", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  ready(engine, "agt_luis");
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Fictional caller",
    caller_number: "+14155550181",
    call_control_id: "cust-cc-1",
  });
  const callId = queued.call.id;
  const speechId = engine.noteCallerSpeechStarted(callId, "speak");
  offerWaiting(engine, Date.now());
  assert.equal(engine.callById(callId).offered_agent_id, "agt_maya");

  const declined = engine.rejectQueued("agt_maya", callId);
  assert.equal(declined.call.state, "queued");
  offerWaiting(engine, Date.now());
  assert.equal(engine.callById(callId).offered_agent_id, "agt_luis");
  // Still speaking after decline/re-offer: the next person's Answer sends stop
  // when the offer-time ring stream is no longer live.
  clearOfferRingStream(engine, callId);
  const answeredWhileActive = engine.answerQueued("agt_luis", callId);
  assert.deepEqual(
    answeredWhileActive.commands.map((command) => command.type),
    ["relay_control", "playback_stop", "stream_start"],
  );
  assert.equal(answeredWhileActive.call.state, "agent_answered");
  // Ended after the re-offer: a second re-offer path clears and skips.
  engine.noteCallerSpeechEnded(callId, speechId);
  assert.equal(engine.callById(callId).caller_speech.state, "none");

  const engine2 = makeEngine();
  ready(engine2, "agt_maya");
  ready(engine2, "agt_luis");
  const queued2 = engine2.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Fictional caller",
    caller_number: "+14155550181",
    call_control_id: "cust-cc-2",
  });
  const callId2 = queued2.call.id;
  const speechId2 = engine2.noteCallerSpeechStarted(callId2, "speak");
  offerWaiting(engine2, Date.now());
  engine2.rejectQueued("agt_maya", callId2);
  offerWaiting(engine2, Date.now());
  assert.equal(engine2.callById(callId2).caller_speech.state, "active");
  engine2.noteCallerSpeechEnded(callId2, speechId2);
  clearOfferRingStream(engine2, callId2);
  const answeredSilent = engine2.answerQueued("agt_luis", callId2);
  assert.deepEqual(
    answeredSilent.commands.map((command) => command.type),
    ["relay_control", "stream_start"],
  );
});

test("outbound pickup skips playback_stop when known silent; unknown or active sends it", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const started = engine.startOutbound({ agentId: "agt_maya", destination: "+14155550123" });
  assert.equal(started.call.caller_speech.state, "none");
  const answered = engine.onCustomerAnswered(started.call.id, "cust-cc-out");
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control"],
  );
  assert.equal(answered.call.stream_stop_skipped, true);

  // An older saved outbound call without speech state is unknown: stop is sent.
  const fresh = makeEngine();
  ready(fresh, "agt_maya");
  const old = fresh.startOutbound({ agentId: "agt_maya", destination: "+14155550123" });
  const saved = fresh.snapshot();
  for (const call of saved.calls) delete call.caller_speech;
  const loaded = makeEngine();
  loaded.hydrate(saved);
  const hydratedAnswered = loaded.onCustomerAnswered(old.call.id, "cust-cc-old");
  assert.deepEqual(
    hydratedAnswered.commands.map((command) => command.type),
    ["relay_control", "playback_stop"],
  );
  assert.equal(hydratedAnswered.call.stream_stop_skipped, false);

  // Active speech on the outbound leg still gets a stop.
  const speaking = makeEngine();
  ready(speaking, "agt_maya");
  const live = speaking.startOutbound({ agentId: "agt_maya", destination: "+14155550123" });
  speaking.noteCallerSpeechStarted(live.call.id, "speak");
  const speakingAnswered = speaking.onCustomerAnswered(live.call.id, "cust-cc-speak");
  assert.deepEqual(
    speakingAnswered.commands.map((command) => command.type),
    ["relay_control", "playback_stop"],
  );
  assert.equal(speakingAnswered.call.stream_stop_skipped, false);
});
