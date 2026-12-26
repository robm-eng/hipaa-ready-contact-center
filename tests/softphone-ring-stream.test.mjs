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
  const result = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Fictional caller",
    caller_number: "+14155550181",
    call_control_id: "cust-cc-ring",
    ...overrides,
  });
  const commands = offerWaiting(engine, Date.now());
  return {
    ...result,
    call: snapshotCall(engine, result.call.id) ?? result.call,
    commands: [...(result.commands ?? []), ...commands],
  };
}

function snapshotCall(engine, callId) {
  return engine.snapshot().calls.find((call) => call.id === callId);
}

function snapshotAgent(engine, agentId) {
  return engine.snapshot().agents.find((agent) => agent.id === agentId);
}

function relayControl(result) {
  return (result.commands ?? []).find((command) => command.type === "relay_control");
}

function streamStarts(commands = []) {
  return commands.filter((command) => command.type === "stream_start");
}

const offeredRingResults = new Map();

function ringCallWithSpeechEnded(engine, agentId = "agt_maya") {
  ready(engine, agentId);
  const queued = inbound(engine);
  const callId = queued.call.id;
  const starts = streamStarts(queued.commands);
  assert.equal(starts.length, 1, "the offer starts the ring stream");
  offeredRingResults.set(callId, { changed: true, commands: starts });
  // Speech events while ringing do not gate or duplicate the offer's stream.
  const speechId = engine.noteCallerSpeechStarted(callId, "speak");
  const ended = engine.noteCallerSpeechEnded(callId, speechId);
  assert.equal(ended.changed, true);
  assert.equal(engine.callById(callId).caller_speech.state, "none");
  return callId;
}

function startRing(engine, callId, agentId = "agt_maya") {
  const offered = offeredRingResults.get(callId);
  if (offered) {
    offeredRingResults.delete(callId);
    assert.equal(streamStarts(offered.commands).length, 1);
    return offered;
  }
  const result = engine.startRingStream(callId, agentId);
  assert.equal(result.changed, true);
  assert.equal(streamStarts(result.commands).length, 1);
  return result;
}

test("ring stream starts at offer, only once, and grants no relay talk before Answer", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const queued = inbound(engine);
  const callId = queued.call.id;
  assert.equal(queued.call.state, "agent_ringing");
  assert.deepEqual(
    queued.commands.map((command) => command.type),
    ["relay_warm", "stream_start"],
  );
  assert.equal(engine.callById(callId).ring_stream_attempted, true);

  // Caller speech events while ringing change neither the attempt nor the
  // single stream; the stream starts at offer even while the hold message plays.
  const speechId = engine.noteCallerSpeechStarted(callId, "speak");
  const active = engine.startRingStream(callId, "agt_maya");
  assert.equal(active.changed, false);
  assert.equal(active.commands.length, 0);
  engine.noteCallerSpeechEnded(callId, speechId);
  const otherAgent = engine.startRingStream(callId, "agt_luis");
  assert.equal(otherAgent.changed, false);
  assert.equal(otherAgent.commands.length, 0);

  const started = { commands: streamStarts(queued.commands) };
  assert.deepEqual(started.commands.map((command) => command.type), ["stream_start"]);
  const command = started.commands[0];
  const call = engine.callById(callId);
  assert.equal(command.sessionId, callId);
  assert.equal(command.callControlId, "cust-cc-ring");
  assert.equal(command.room, callId);
  assert.equal(command.commandId, call.stream_command_id);
  assert.equal(command.streamSeq, 1);
  // Caller speech already ended, so playback_stop is skipped; the B2 refusal
  // retry (one stop, one more try) still applies to the ring-time start.
  assert.equal(command.stopSkipped, true);
  assert.equal(call.stream_stop_skipped, true);
  assert.equal(call.ring_stream_attempted, true);
  assert.equal(call.stream_ring, true);
  assert.equal(call.stream_state, "starting");
  assert.equal(call.stream_started_at, null);
  assert.ok(Date.parse(call.stream_expires_at) >= Date.now() + 44000);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.offered_agent_id, "agt_maya");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Busy");

  // Never start a second stream for the same call.
  const second = engine.startRingStream(callId, "agt_maya");
  assert.equal(second.changed, false);
  assert.equal(second.commands.length, 0);
  assert.equal(engine.callById(callId).stream_seq, 1);

  // Before Answer the shared relay control never grants talk.
  const relay = engine.relayControlForCall(callId);
  assert.deepEqual(relay.body.talk, []);
  assert.equal(relay.body.hold, true);

  // Telnyx accepted and the relay reported the media connected: still ringing,
  // still silent until the person presses Answer.
  const accepted = engine.onStreamStartAccepted(callId, command.commandId, Date.now(), "sid-ring-1");
  assert.equal(accepted.changed, true);
  assert.equal(engine.callById(callId).stream_id, "sid-ring-1");
  assert.ok(Date.parse(engine.callById(callId).stream_expires_at) <= Date.now() + 21000);
  const media = engine.onStreamStarted(callId);
  assert.equal(media.changed, true);
  assert.deepEqual(media.commands, []);
  const connected = engine.callById(callId);
  assert.equal(connected.state, "agent_ringing");
  assert.equal(connected.stream_state, "started");
  assert.equal(connected.stream_ring, true);
  assert.equal(connected.connected_at, null);
  assert.deepEqual(engine.relayControlForCall(callId).body.talk, []);
});

test("offer when caller speech already ended starts the ring stream alongside relay warm", () => {
  const engine = makeEngine();
  const queued = inbound(engine);
  const callId = queued.call.id;
  assert.equal(queued.call.state, "queued");
  assert.equal(queued.call.offered_agent_id, null);
  const speechId = engine.noteCallerSpeechStarted(callId, "speak");
  engine.noteCallerSpeechEnded(callId, speechId);
  assert.equal(engine.callById(callId).caller_speech.state, "none");

  ready(engine, "agt_maya");
  const offers = offerWaiting(engine, Date.now());
  assert.deepEqual(
    offers.map((command) => command.type),
    ["relay_warm", "stream_start"],
  );
  const call = engine.callById(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.stream_ring, true);
  assert.equal(call.stream_state, "starting");
  assert.equal(call.ring_stream_attempted, true);
  assert.deepEqual(offers[0].body.talk, []);
  assert.equal(offers[1].commandId, call.stream_command_id);
  assert.equal(offers[1].callControlId, "cust-cc-ring");
});

test("Answer with a started ring stream only opens the sound; a second staff Answer is refused", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = ringCallWithSpeechEnded(engine);
  startRing(engine, callId, "agt_maya");
  engine.onStreamStarted(callId);
  assert.equal(engine.callById(callId).stream_state, "started");

  assert.throws(
    () => engine.answerQueued("agt_luis", callId),
    (error) => error.status === 409 && error.code === "CALL_TAKEN",
  );
  assert.equal(engine.callById(callId).agent_id, "agt_maya");
  assert.equal(engine.callById(callId).state, "agent_ringing");
  assert.equal(engine.callById(callId).stream_seq, 1);

  const answered = engine.answerQueued("agt_maya", callId);
  assert.equal(answered.call.state, "bridged");
  assert.ok(answered.call.connected_at);
  assert.equal(answered.call.held, false);
  assert.equal(answered.call.stream_state, "started");
  assert.equal(answered.call.stream_seq, 1);
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control"],
  );
  const control = relayControl(answered);
  assert.deepEqual(control.body.talk, ["agt_maya"]);
  assert.equal(control.body.hold, false);
  const legs = engine.snapshot().legs.filter((leg) => leg.work_item_id === callId);
  assert.ok(legs.filter((leg) => leg.leg_role !== "consult").every((leg) => leg.state === "bridged"));
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Busy");

  // A second press from the same person does nothing and starts nothing.
  const again = engine.answerQueued("agt_maya", callId);
  assert.equal(again.commands.length, 0);
  assert.equal(engine.callById(callId).stream_seq, 1);
});

test("slow ring stream: Answer only grants talk and bridging waits for the stream to report started", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = ringCallWithSpeechEnded(engine);
  startRing(engine, callId, "agt_maya");
  assert.equal(engine.callById(callId).stream_state, "starting");

  const answered = engine.answerQueued("agt_maya", callId);
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control"],
  );
  const control = relayControl(answered);
  assert.deepEqual(control.body.talk, ["agt_maya"]);
  assert.equal(control.body.hold, false);
  assert.equal(answered.call.state, "agent_answered");
  assert.equal(answered.call.connected_at, null);
  assert.equal(answered.call.stream_state, "starting");
  assert.equal(answered.call.stream_seq, 1);

  // Pressing Answer twice before the stream is up does not send a second control.
  const again = engine.answerQueued("agt_maya", callId);
  assert.equal(again.commands.length, 0);
  assert.equal(again.call.state, "agent_answered");
  assert.equal(again.call.stream_seq, 1);

  const started = engine.onStreamStarted(callId);
  assert.equal(started.changed, true);
  assert.equal(engine.callById(callId).state, "bridged");
  assert.ok(engine.callById(callId).connected_at);
  const legs = engine.snapshot().legs.filter((leg) => leg.work_item_id === callId);
  assert.ok(legs.filter((leg) => leg.leg_role !== "consult").every((leg) => leg.state === "bridged"));
  assert.deepEqual(engine.relayControlForCall(callId).body.talk, ["agt_maya"]);
});

test("ring stream failure keeps the call ringing, stops any stream, and Answer falls back to today's path", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = ringCallWithSpeechEnded(engine);
  startRing(engine, callId, "agt_maya");

  const failed = engine.browserStreamFailed(callId, "stream_start_failed");
  assert.equal(failed.changed, true);
  const call = engine.callById(callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.offered_agent_id, "agt_maya");
  assert.equal(call.connected_at, null);
  assert.equal(call.stream_state, null);
  assert.equal(call.stream_ring, false);
  assert.equal(call.ring_stream_attempted, true);
  assert.equal(call.stream_command_id, null);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Busy");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice, null);
  assert.deepEqual(call.avoid_agent_ids, []);
  assert.equal(call.caller_speech.state, "none");
  assert.ok(
    failed.commands.some(
      (command) =>
        command.type === "stream_stop" &&
        command.sessionId === callId &&
        command.callControlId === "cust-cc-ring",
    ),
    "an in-flight or accepted stream is stopped",
  );
  assert.equal(failed.commands.filter((command) => command.type === "stream_stop").length, 1);
  assert.equal(failed.commands.some((command) => command.type === "relay_control"), false);
  assert.equal(failed.commands.some((command) => command.type === "hangup"), false);
  assert.deepEqual(engine.relayControlForCall(callId).body.talk, []);

  // Never a second ring-time attempt.
  const retry = engine.startRingStream(callId, "agt_maya");
  assert.equal(retry.changed, false);
  assert.equal(retry.commands.length, 0);

  // Answer uses today's path: skip playback_stop because speech is silent,
  // then a fresh stream_start (seq 2).
  const answered = engine.answerQueued("agt_maya", callId);
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control", "stream_start"],
  );
  assert.equal(answered.call.stream_stop_skipped, true);
  assert.equal(answered.commands[1].stopSkipped, true);
  assert.equal(answered.call.stream_seq, 2);
  assert.equal(answered.call.stream_ring, false);
  assert.deepEqual(relayControl(answered).body.talk, ["agt_maya"]);
  assert.equal(answered.commands[1].commandId, answered.call.stream_command_id);
});

test("ring stream timeout keeps ringing; pending stats can rescue it before expiry", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = ringCallWithSpeechEnded(engine);
  startRing(engine, callId, "agt_maya");

  assert.equal(engine.pendingSoftphoneStreamTimeouts(Date.now()).length, 0);
  const pending = engine.pendingSoftphoneStreamTimeouts(Date.now() + 46000);
  assert.equal(pending.length, 1);
  assert.equal(pending[0].call_id, callId);
  assert.equal(pending[0].room, callId);

  const early = engine.expireSoftphone(Date.now() + 1000);
  assert.equal(early.expired.length, 0);
  assert.equal(early.commands.length, 0);
  assert.equal(engine.callById(callId).state, "agent_ringing");

  // Relay says the media connected: rescue marks the stream started and keeps
  // the call ringing, and the expiry check skips that connected room.
  const rescued = engine.onStreamStarted(callId);
  assert.equal(rescued.changed, true);
  assert.equal(engine.callById(callId).stream_state, "started");
  assert.equal(engine.callById(callId).state, "agent_ringing");
  const skip = engine.expireSoftphone(Date.now() + 60000, {
    connectedRoomIds: new Set([callId]),
    skipOffers: true,
  });
  assert.equal(skip.expired.length, 0);
  assert.equal(engine.callById(callId).state, "agent_ringing");

  // A connected relay room also protects a ring stream that never reported
  // started over HTTP.
  const rescueEngine = makeEngine();
  ready(rescueEngine, "agt_maya");
  const rescueId = ringCallWithSpeechEnded(rescueEngine);
  startRing(rescueEngine, rescueId, "agt_maya");
  const rescuedSkip = rescueEngine.expireSoftphone(Date.now() + 60000, {
    connectedRoomIds: new Set([rescueId]),
    skipOffers: true,
  });
  assert.equal(rescuedSkip.expired.length, 0);
  assert.equal(rescueEngine.callById(rescueId).state, "agent_ringing");

  const secondEngine = makeEngine();
  ready(secondEngine, "agt_maya");
  const secondId = ringCallWithSpeechEnded(secondEngine);
  const secondRing = startRing(secondEngine, secondId, "agt_maya");
  secondEngine.onStreamStartAccepted(secondId, secondRing.commands[0].commandId, Date.now(), "sid-timeout");
  const timedOut = secondEngine.expireSoftphone(Date.now() + 21000);
  assert.equal(timedOut.expired.length, 1);
  assert.equal(timedOut.expired[0].call_id, secondId);
  assert.equal(timedOut.expired[0].reason, "ring_stream_timeout");
  assert.equal(timedOut.expired[0].next_agent_id, null);
  assert.ok(timedOut.commands.some((command) => command.type === "stream_stop"));
  const after = secondEngine.callById(secondId);
  assert.equal(after.state, "agent_ringing");
  assert.equal(after.offered_agent_id, "agt_maya");
  assert.equal(after.agent_id, "agt_maya");
  assert.equal(after.stream_state, null);
  assert.equal(after.stream_ring, false);
  assert.equal(after.ring_stream_attempted, true);
  assert.equal(snapshotAgent(secondEngine, "agt_maya").status, "Busy");
  assert.equal(snapshotAgent(secondEngine, "agt_maya").softphone_notice, null);
  assert.deepEqual(secondEngine.relayControlForCall(secondId).body.talk, []);
  const answered = secondEngine.answerQueued("agt_maya", secondId);
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control", "stream_start"],
  );
});

test("decline or no answer moves the same live ring stream to the next staff member without stopping it", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  ready(engine, "agt_luis");
  const callId = ringCallWithSpeechEnded(engine, "agt_maya");
  const started = startRing(engine, callId, "agt_maya");
  const commandId = started.commands[0].commandId;
  engine.onStreamStarted(callId);

  const declined = engine.rejectQueued("agt_maya", callId);
  assert.equal(declined.nextAgentId, null);
  const offerMsgs = offerWaiting(engine, Date.now());
  const declineCommands = [...(declined.commands ?? []), ...offerMsgs];
  const afterDecline = engine.callById(callId);
  assert.equal(afterDecline.state, "agent_ringing");
  assert.equal(afterDecline.offered_agent_id, "agt_luis");
  assert.equal(afterDecline.agent_id, "agt_luis");
  assert.equal(afterDecline.stream_state, "started");
  assert.equal(afterDecline.stream_ring, true);
  assert.equal(afterDecline.stream_command_id, commandId);
  assert.equal(afterDecline.stream_seq, 1);
  assert.equal(afterDecline.ring_stream_attempted, true);
  assert.equal(streamStarts(declineCommands).length, 0);
  assert.equal(declineCommands.some((command) => command.type === "stream_stop"), false);
  const declineControl = relayControl(declined);
  assert.deepEqual(declineControl.body.talk, []);
  assert.equal(declineControl.body.hold, true);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_luis").status, "Busy");

  // The next person's Answer reuses the stream that is already open.
  const answerNext = engine.answerQueued("agt_luis", callId);
  assert.equal(answerNext.call.state, "bridged");
  assert.equal(answerNext.call.stream_seq, 1);
  assert.deepEqual(
    answerNext.commands.map((command) => command.type),
    ["relay_control"],
  );
  assert.deepEqual(relayControl(answerNext).body.talk, ["agt_luis"]);

  // Offer timeout with a next person keeps the stream too.
  const timeoutEngine = makeEngine();
  ready(timeoutEngine, "agt_maya");
  ready(timeoutEngine, "agt_luis");
  const timeoutId = ringCallWithSpeechEnded(timeoutEngine, "agt_maya");
  startRing(timeoutEngine, timeoutId, "agt_maya");
  timeoutEngine.onStreamStarted(timeoutId);
  const timedOut = timeoutEngine.expireSoftphone(Date.now() + 26000);
  assert.equal(timedOut.expired[0].reason, "offer_timeout");
  assert.equal(timedOut.expired[0].next_agent_id, null);
  offerWaiting(timeoutEngine, Date.now());
  assert.equal(timeoutEngine.callById(timeoutId).offered_agent_id, "agt_luis");
  assert.equal(timeoutEngine.callById(timeoutId).stream_state, "started");
  assert.equal(timeoutEngine.callById(timeoutId).stream_ring, true);
  assert.equal(timedOut.commands.some((command) => command.type === "stream_stop"), false);
  assert.equal(streamStarts(timedOut.commands).length, 0);
  const nextAnswered = timeoutEngine.answerQueued("agt_luis", timeoutId);
  assert.equal(nextAnswered.call.state, "bridged");
  assert.equal(nextAnswered.call.stream_seq, 1);
  assert.deepEqual(
    nextAnswered.commands.map((command) => command.type),
    ["relay_control"],
  );
});

test("no next staff member keeps the live stream playing waiting music; later offers reuse it and never a second ring stream", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = ringCallWithSpeechEnded(engine, "agt_maya");
  const started = startRing(engine, callId, "agt_maya");
  const commandId = started.commands[0].commandId;
  engine.onStreamStarted(callId);

  const declined = engine.rejectQueued("agt_maya", callId);
  assert.equal(declined.nextAgentId, null);
  const settled = offerWaiting(engine, Date.now());
  const declineCommands = [...(declined.commands ?? []), ...settled];
  const call = engine.callById(callId);
  assert.equal(call.state, "queued");
  assert.equal(call.offered_agent_id, null);
  assert.equal(call.agent_id, null);
  // The caller is back in line: the same live stream now plays the waiting
  // tune (relay waiting true, speaking false), so it is not stopped.
  assert.equal(call.stream_state, "started");
  assert.equal(call.stream_ring, true);
  assert.equal(call.ring_stream_attempted, true);
  assert.equal(call.stream_command_id, commandId);
  assert.equal(call.connected_at, null);
  assert.equal(declineCommands.filter((command) => command.type === "stream_stop").length, 0);
  assert.equal(declineCommands.some((command) => command.type === "stream_start"), false);
  const control = relayControl(declined);
  assert.deepEqual(control.body.talk, []);
  assert.equal(control.body.hold, true);
  assert.equal(control.body.waiting, true);
  assert.equal(control.body.speaking, false);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  const replay = engine.relayControlForCall(callId).body;
  assert.deepEqual(replay.talk, []);
  assert.equal(replay.hold, true);
  assert.equal(replay.waiting, true);
  assert.equal(replay.speaking, false);

  // A different person becomes ready later: the offer keeps the live waiting
  // stream and starts no second stream; Answer only opens talk.
  ready(engine, "agt_priya");
  // Priya has intake skill (proficiency 4) and is now the only Available one
  // aside from Maya, who declined this call.
  const offers = offerWaiting(engine, Date.now());
  assert.equal(streamStarts(offers).length, 0);
  assert.deepEqual(offers.map((command) => command.type), ["relay_warm"]);
  const offered = engine.callById(callId);
  assert.equal(offered.state, "agent_ringing");
  assert.equal(offered.offered_agent_id, "agt_priya");
  assert.equal(offered.stream_state, "started");
  assert.equal(offered.stream_ring, true);
  assert.equal(offered.ring_stream_attempted, true);
  assert.deepEqual(engine.relayControlForCall(callId).body.talk, []);

  const answered = engine.answerQueued("agt_priya", callId);
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control"],
  );
  assert.equal(answered.call.stream_seq, 1);
  assert.equal(answered.call.stream_ring, true);
  assert.equal(answered.call.stream_command_id, commandId);
  assert.equal(answered.commands[0].body.waiting, false);
  assert.equal(answered.commands[0].body.speaking, false);
});

test("a late streaming.started for a call back in line marks the kept waiting stream started", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = ringCallWithSpeechEnded(engine, "agt_maya");
  startRing(engine, callId, "agt_maya");
  const declined = engine.rejectQueued("agt_maya", callId);
  assert.equal(declined.nextAgentId, null);
  offerWaiting(engine, Date.now());
  assert.equal(engine.callById(callId).state, "queued");

  const late = engine.onStreamStarted(callId);
  assert.equal(late.changed, true);
  assert.deepEqual(late.commands, []);
  const call = engine.callById(callId);
  assert.equal(call.state, "queued");
  assert.equal(call.stream_state, "started");
  assert.ok(call.stream_started_at);
  assert.equal(call.stream_expires_at, null);
  assert.equal(call.stream_ring, true);
});

test("no answer with no next person keeps the ring stream waiting for the caller", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = ringCallWithSpeechEnded(engine, "agt_maya");
  startRing(engine, callId, "agt_maya");

  const timedOut = engine.expireSoftphone(Date.now() + 26000);
  assert.equal(timedOut.expired[0].reason, "offer_timeout");
  assert.equal(timedOut.expired[0].next_agent_id, null);
  const settled = offerWaiting(engine, Date.now());
  const timeoutCommands = [...timedOut.commands, ...settled];
  assert.equal(timeoutCommands.filter((command) => command.type === "stream_stop").length, 0);
  assert.equal(timeoutCommands.some((command) => command.type === "relay_control" && command.body.end === true), false);
  const call = engine.callById(callId);
  assert.equal(call.state, "queued");
  assert.equal(call.stream_state, "starting");
  assert.equal(call.stream_ring, true);
  assert.equal(call.ring_stream_attempted, true);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "missed_call");
});

test("caller hangup while ringing stops the stream before ending the call and releases the person", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = ringCallWithSpeechEnded(engine, "agt_maya");
  startRing(engine, callId, "agt_maya");
  engine.onStreamStarted(callId);

  const hung = engine.hangup(callId, { actor: "caller" });
  const types = hung.commands.map((command) => command.type);
  const stopIndex = types.indexOf("stream_stop");
  const relayIndex = types.indexOf("relay_control");
  assert.ok(stopIndex >= 0, "stream is stopped");
  assert.ok(relayIndex > stopIndex, "stream_stop runs before relay end");
  assert.equal(hung.commands[stopIndex].callControlId, "cust-cc-ring");
  assert.equal(hung.commands[relayIndex].body.end, true);
  assert.ok(
    types.slice(stopIndex + 1).includes("hangup"),
    "customer leg hangup follows the stream stop",
  );
  const call = engine.callById(callId);
  assert.equal(call.state, "ended");
  assert.equal(call.stream_state, null);
  assert.equal(call.stream_ring, false);
  assert.equal(call.stream_command_id, null);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "caller_hangup");
});

test("staff hangup while ringing with no next person keeps the live stream playing waiting music", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = ringCallWithSpeechEnded(engine, "agt_maya");
  startRing(engine, callId, "agt_maya");
  engine.onStreamStarted(callId);

  const hung = engine.hangup(callId);
  assert.equal(hung.call.state, "queued");
  assert.equal(hung.commands.filter((command) => command.type === "stream_stop").length, 0);
  const call = engine.callById(callId);
  assert.equal(call.stream_state, "started");
  assert.equal(call.stream_ring, true);
  assert.equal(call.ring_stream_attempted, true);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
});

test("old saved data and page reload while ringing keep the ring flags safe and the single stream", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = ringCallWithSpeechEnded(engine, "agt_maya");
  const started = startRing(engine, callId, "agt_maya");
  const commandId = started.commands[0].commandId;
  const saved = engine.snapshot();

  // Old saved call without ring fields loads with safe defaults.
  const legacy = makeEngine();
  const legacySaved = structuredClone(saved);
  for (const call of legacySaved.calls) {
    delete call.ring_stream_attempted;
    delete call.stream_ring;
  }
  legacy.hydrate(legacySaved);
  const legacyCall = legacy.callById(callId);
  assert.equal(legacyCall.ring_stream_attempted, false);
  assert.equal(legacyCall.stream_ring, false);
  // Waiting-in-line speech that already finished (none) survives a reload so
  // the waiting tune resumes; Answer skips the stop and opens one stream.
  assert.equal(legacyCall.caller_speech.state, "none");
  ready(legacy, "agt_maya");
  const legacyAnswer = legacy.answerQueued("agt_maya", callId);
  assert.deepEqual(
    legacyAnswer.commands.map((command) => command.type),
    ["relay_control", "stream_start"],
  );

  // Reload while the ring stream is live: the waiting speech state survives,
  // the same stream id/command is kept and Answer opens talk without a stop
  // or a second stream_start.
  const reloaded = makeEngine();
  reloaded.hydrate(saved);
  const reloadedCall = reloaded.callById(callId);
  assert.equal(reloadedCall.state, "agent_ringing");
  assert.equal(reloadedCall.offered_agent_id, "agt_maya");
  assert.equal(reloadedCall.caller_speech.state, "none");
  assert.equal(reloadedCall.stream_state, "starting");
  assert.equal(reloadedCall.stream_ring, true);
  assert.equal(reloadedCall.ring_stream_attempted, true);
  assert.equal(reloadedCall.stream_command_id, commandId);
  assert.equal(reloadedCall.stream_seq, 1);
  ready(reloaded, "agt_maya");
  const answered = reloaded.answerQueued("agt_maya", callId);
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control"],
  );
  assert.equal(answered.commands[0].body.waiting, false);
  assert.equal(answered.commands[0].body.speaking, false);
  assert.equal(answered.call.state, "agent_answered");
  assert.equal(answered.call.stream_seq, 1);
  const bridged = reloaded.onStreamStarted(callId);
  assert.equal(bridged.changed, true);
  assert.equal(reloaded.callById(callId).state, "bridged");

  // Reload while the stream already reported started: Answer bridges at once.
  engine.onStreamStarted(callId);
  const reloadedStarted = makeEngine();
  reloadedStarted.hydrate(engine.snapshot());
  ready(reloadedStarted, "agt_maya");
  const fast = reloadedStarted.answerQueued("agt_maya", callId);
  assert.equal(fast.call.state, "bridged");
  assert.ok(fast.call.connected_at);
  assert.deepEqual(
    fast.commands.map((command) => command.type),
    ["relay_control"],
  );
  assert.equal(fast.commands[0].body.waiting, false);
  assert.equal(fast.commands[0].body.speaking, false);
  assert.equal(fast.call.stream_seq, 1);
});

test("reconnect during ringing stays silent and cannot leak audio; after Answer talk permission returns", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = ringCallWithSpeechEnded(engine, "agt_maya");
  startRing(engine, callId, "agt_maya");

  // Staff tab reconnect while ringing: replay keeps talk empty.
  const staff = engine.onStaffConnected(callId, "agt_maya", Date.now());
  assert.equal(staff.commands.length, 1);
  assert.equal(staff.commands[0].type, "relay_control");
  assert.deepEqual(staff.commands[0].body.talk, []);
  assert.equal(staff.commands[0].body.hold, true);
  assert.equal(engine.callById(callId).state, "agent_ringing");

  // Relay/Telnyx reconnect while ringing marks the stream started if needed
  // but never bridges or grants talk.
  const telnyx = engine.onRelayTelnyxConnected(callId);
  assert.equal(engine.callById(callId).stream_state, "started");
  assert.equal(engine.callById(callId).state, "agent_ringing");
  assert.equal(engine.callById(callId).connected_at, null);
  const ringReplay = telnyx.commands.find((command) => command.type === "relay_control");
  assert.ok(ringReplay);
  assert.deepEqual(ringReplay.body.talk, []);
  assert.equal(ringReplay.body.hold, true);

  // Answer on a started ring stream, then a relay reconnect restores talk.
  const answered = engine.answerQueued("agt_maya", callId);
  assert.equal(answered.call.state, "bridged");
  const lost = engine.onRelayTelnyxLost(callId);
  assert.equal(lost.changed, true);
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "sound_dropped");
  const reconnected = engine.onRelayTelnyxConnected(callId);
  const replay = reconnected.commands.find((command) => command.type === "relay_control");
  assert.ok(replay);
  assert.deepEqual(replay.body.talk, ["agt_maya"]);
  assert.equal(replay.body.hold, false);
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice, null);
  const staffAgain = engine.onStaffConnected(callId, "agt_maya", Date.now() + 1000);
  const staffReplay = staffAgain.commands.find((command) => command.type === "relay_control");
  assert.deepEqual(staffReplay.body.talk, ["agt_maya"]);

  // Slow start: Answer before the stream, then relay reconnect bridges and
  // replays talk once.
  const slowEngine = makeEngine();
  ready(slowEngine, "agt_maya");
  const slowId = ringCallWithSpeechEnded(slowEngine, "agt_maya");
  startRing(slowEngine, slowId, "agt_maya");
  slowEngine.answerQueued("agt_maya", slowId);
  assert.equal(slowEngine.callById(slowId).state, "agent_answered");
  const slowReconnect = slowEngine.onRelayTelnyxConnected(slowId);
  assert.equal(slowEngine.callById(slowId).state, "bridged");
  const slowReplay = slowReconnect.commands.find((command) => command.type === "relay_control");
  assert.deepEqual(slowReplay.body.talk, ["agt_maya"]);
  assert.equal(slowReplay.body.hold, false);
});

test("relay reconnect while the hold announcement plays stays silent and starts no second stream", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const queued = inbound(engine);
  const callId = queued.call.id;
  // The hold announcement is still playing at the offer; the ring stream
  // is already the one attempt for this call.
  const speechId = engine.noteCallerSpeechStarted(callId, "speak");
  assert.equal(streamStarts(queued.commands).length, 1);
  const early = engine.onRelayTelnyxConnected(callId);
  const earlyCall = engine.callById(callId);
  assert.equal(earlyCall.stream_state, "started");
  assert.equal(earlyCall.stream_ring, true);
  assert.equal(earlyCall.ring_stream_attempted, true);
  assert.equal(earlyCall.state, "agent_ringing");
  const earlyControl = early.commands.find((command) => command.type === "relay_control");
  assert.ok(earlyControl);
  assert.deepEqual(earlyControl.body.talk, []);
  assert.equal(earlyControl.body.hold, true);
  // Staff reconnect while ringing is silent too.
  const staff = engine.onStaffConnected(callId, "agt_maya", Date.now());
  assert.deepEqual(staff.commands[0].body.talk, []);

  // The hold announcement ending later changes nothing and starts nothing.
  engine.noteCallerSpeechEnded(callId, speechId);
  const ring = engine.startRingStream(callId, "agt_maya");
  assert.equal(ring.changed, false);
  assert.equal(ring.commands.length, 0);
  assert.equal(engine.callById(callId).stream_seq, 1);
});

test("outgoing calls do not use the ring-time stream path", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const started = engine.startOutbound({
    agentId: "agt_maya",
    destination: "+14155550123",
  });
  assert.equal(started.call.direction, "outbound");
  assert.equal(started.call.stream_ring, false);
  assert.equal(started.call.ring_stream_attempted, false);
  assert.equal(streamStarts(started.commands).length, 0);
  assert.deepEqual(
    started.commands.map((command) => command.type),
    ["relay_warm", "dial"],
  );
  const answered = engine.onCustomerAnswered(started.call.id, "cust-cc-out");
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control"],
  );
  assert.equal(answered.call.stream_ring, false);
  assert.equal(engine.startRingStream(started.call.id, "agt_maya").changed, false);
});
