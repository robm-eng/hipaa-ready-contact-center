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
    call_control_id: "cust-cc-1",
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

function answerAndStart(engine, agentId, callId) {
  const answered = engine.answerQueued(agentId, callId);
  const started = engine.onStreamStarted(callId);
  return { answered, started };
}

test("presence gates browser offers and answer; not-ready staff get a plain 409", () => {
  const engine = makeEngine();
  const first = inbound(engine);
  assert.equal(first.call.state, "queued");
  assert.equal(first.call.offered_agent_id, null);
  assert.equal(first.call.staff_audio, "browser");
  assert.equal(first.call.relay_version, 0);
  assert.deepEqual(first.call.avoid_agent_ids, []);

  ready(engine, "agt_maya", { mic: "denied" });
  offerWaiting(engine, Date.now());
  assert.equal(snapshotCall(engine, first.call.id).state, "queued");

  ready(engine, "agt_maya", { ready: false, mic: "granted" });
  offerWaiting(engine, Date.now());
  assert.equal(snapshotCall(engine, first.call.id).state, "queued");

  ready(engine, "agt_maya", { lastSeenMs: Date.now() - 61000 });
  offerWaiting(engine, Date.now());
  assert.equal(snapshotCall(engine, first.call.id).state, "queued");

  ready(engine, "agt_maya");
  offerWaiting(engine, Date.now());
  const offered = snapshotCall(engine, first.call.id);
  assert.equal(offered.state, "agent_ringing");
  assert.equal(offered.agent_id, "agt_maya");
  assert.equal(offered.offered_agent_id, "agt_maya");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Busy");
  const agentLeg = engine.snapshot().legs.find(
    (leg) => leg.work_item_id === first.call.id && leg.leg_role === "agent",
  );
  assert.equal(agentLeg.endpoint_type, "browser");
  assert.equal(agentLeg.state, "ringing");

  // Presence goes stale between ring and Answer.
  ready(engine, "agt_maya", { lastSeenMs: Date.now() - 61000 });
  assert.throws(
    () => engine.answerQueued("agt_maya", first.call.id),
    (error) =>
      error.status === 409 &&
      error.code === "SOFTPHONE_NOT_READY" &&
      error.message === "Your phone is not ready. Allow the microphone and try again.",
  );
});

test("answer starts relay control and a unique stream command, stream start bridges", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const queued = inbound(engine);
  const callId = queued.call.id;
  // Ringing warms the relay room with an empty talk list and starts the one
  // caller stream; nobody hears anything before Answer.
  assert.deepEqual(
    queued.commands.map((command) => command.type),
    ["relay_warm", "stream_start"],
  );
  assert.equal(queued.commands[0].room, callId);
  assert.ok(Number.isInteger(queued.commands[0].body.v) && queued.commands[0].body.v >= 1e12);
  assert.deepEqual(queued.commands[0].body.talk, []);
  assert.equal(queued.call.relay_version, 0);
  assert.equal(queued.call.stream_ring, true);
  assert.equal(queued.call.stream_state, "starting");
  assert.equal(queued.call.ring_stream_attempted, true);
  const stream = queued.commands[1];
  assert.equal(stream.room, callId);
  assert.equal(stream.callControlId, "cust-cc-1");
  assert.equal(stream.streamSeq, 1);
  assert.match(stream.commandId, new RegExp(`^${callId}:stream:1:s_`));

  const answered = engine.answerQueued("agt_maya", callId);
  assert.equal(answered.call.state, "agent_answered");
  assert.equal(answered.call.relay_version, 1);
  assert.equal(answered.call.stream_state, "starting");
  assert.equal(answered.call.stream_seq, 1);
  // Answer only opens the sound: one relay control, never a second stream;
  // the hold announcement is still playing, so one stop goes to the caller leg.
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control", "playback_stop"],
  );
  assert.equal(answered.commands[1].sessionId, callId);
  assert.equal(answered.commands[1].callControlId, "cust-cc-1");
  const relay = answered.commands[0];
  assert.equal(relay.room, callId);
  assert.equal(relay.sessionId, callId);
  assert.deepEqual(relay.body, {
    v: 1,
    talk: ["agt_maya"],
    consult: [],
    listen: [],
    hold: false,
    waiting: false,
    speaking: false,
    end: false,
  });

  // Repeat answer and repeated stream-started are idempotent.
  const again = engine.answerQueued("agt_maya", callId);
  assert.equal(again.commands.length, 0);
  assert.equal(again.call.relay_version, 1);
  assert.equal(again.call.stream_seq, 1);

  const started = engine.onStreamStarted(callId);
  assert.equal(started.changed, true);
  assert.equal(started.call.state, "bridged");
  assert.ok(started.call.connected_at);
  assert.equal(started.call.stream_state, "started");
  assert.equal(started.call.stream_expires_at, null);
  const legs = engine.snapshot().legs.filter((leg) => leg.work_item_id === callId);
  assert.ok(legs.every((leg) => leg.state === "bridged"));

  // A repeated telnyx_connected changes no call state, but still replays the
  // current relay control because a restarted relay room has no talk yet.
  const duplicate = engine.onRelayTelnyxConnected(callId);
  assert.equal(duplicate.changed, false);
  assert.equal(duplicate.call.relay_version, 2);
  assert.deepEqual(duplicate.commands[0].body.talk, ["agt_maya"]);
  assert.equal(duplicate.commands[0].body.hold, false);
  assert.equal(duplicate.call.connected_at, started.call.connected_at);
});

test("two staff cannot answer the same call; the second gets a 409", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  ready(engine, "agt_luis");
  const queued = inbound(engine);
  const callId = queued.call.id;
  assert.equal(queued.call.offered_agent_id, "agt_maya");

  assert.throws(
    () => engine.answerQueued("agt_luis", callId),
    (error) => error.status === 409,
  );

  const answered = engine.answerQueued("agt_maya", callId);
  assert.equal(answered.call.agent_id, "agt_maya");
  assert.throws(
    () => engine.answerQueued("agt_luis", callId),
    (error) =>
      error.status === 409 && error.message === "This call was already answered by someone else.",
  );
  assert.equal(snapshotCall(engine, callId).agent_id, "agt_maya");
});

test("decline and 25s no answer offer the next ready person, not the same one", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  ready(engine, "agt_luis");
  ready(engine, "agt_priya");
  const queued = inbound(engine);
  const callId = queued.call.id;
  const enteredAt = queued.call.queue_entered_at;
  const position = queued.call.queue_position;

  const declined = engine.rejectQueued("agt_maya", callId);
  offerWaiting(engine, Date.now());
  const offeredNext = snapshotCall(engine, callId);
  assert.equal(offeredNext.state, "agent_ringing");
  assert.equal(offeredNext.offered_agent_id, "agt_luis");
  assert.equal(offeredNext.agent_id, "agt_luis");
  assert.equal(offeredNext.queue_entered_at, enteredAt);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.deepEqual(snapshotAgent(engine, "agt_maya").softphone_notice.code, "declined");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.message, "You declined the call.");
  const release = declined.commands.find((command) => command.type === "relay_control");
  assert.ok(release);
  assert.deepEqual(release.body, {
    v: release.body.v,
    talk: [],
    consult: [],
    listen: [],
    hold: true,
    waiting: true,
    speaking: true,
    end: false,
  });
  assert.ok(release.body.v > 0);

  // 25 second ring timeout returns the caller and offers the next ready person.
  const expired = engine.expireSoftphone(Date.now() + 25001);
  assert.equal(expired.expired.length, 1);
  assert.equal(expired.expired[0].reason, "offer_timeout");
  assert.equal(expired.expired[0].agent_id, "agt_luis");
  offerWaiting(engine, Date.now() + 25001);
  const afterTimeout = snapshotCall(engine, callId);
  assert.equal(afterTimeout.state, "agent_ringing");
  assert.equal(afterTimeout.agent_id, "agt_priya");
  assert.equal(afterTimeout.offered_agent_id, "agt_priya");
  assert.equal(afterTimeout.queue_entered_at, enteredAt);
  assert.equal(snapshotAgent(engine, "agt_luis").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_luis").softphone_notice.code, "missed_call");
  assert.equal(snapshotAgent(engine, "agt_luis").softphone_notice.message, "You missed a call.");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
});

test("decline with nobody else ready leaves the caller waiting in the same place", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const queued = inbound(engine);
  const callId = queued.call.id;
  const enteredAt = queued.call.queue_entered_at;
  const position = queued.call.queue_position;

  const declined = engine.rejectQueued("agt_maya", callId);
  assert.equal(declined.call.state, "queued");
  assert.equal(declined.call.offered_agent_id, null);
  assert.equal(declined.call.queue_entered_at, enteredAt);
  assert.equal(declined.call.queue_position, position);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "declined");
});

test("stream failure and 8s timeout return the caller in place and release the agent", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  ready(engine, "agt_luis");
  const queued = inbound(engine);
  const callId = queued.call.id;
  const enteredAt = queued.call.queue_entered_at;

  const firstAnswer = engine.answerQueued("agt_maya", callId);
  assert.equal(firstAnswer.call.state, "agent_answered");
  assert.equal(engine.expireSoftphone(Date.now() + 4000).expired.length, 0);
  assert.equal(snapshotCall(engine, callId).state, "agent_answered");

  const failed = engine.browserStreamFailed(callId, "stream_failed");
  assert.equal(failed.changed, true);
  // B3: a caller returned while a stream attempt may still be open stops it
  // first; an unanswered stream start is harmless to stop and streams cost
  // money if left open.
  const stop = failed.commands.find((command) => command.type === "stream_stop");
  assert.ok(stop, "returning the caller stops any active stream");
  const release = failed.commands.find((command) => command.type === "relay_control");
  assert.ok(release, "the relay gets the empty talk list");
  assert.equal(release.body.v, 2);
  assert.deepEqual(release.body.talk, []);
  assert.equal(release.body.hold, true);
  assert.equal(release.body.end, false);
  offerWaiting(engine, Date.now());
  const returned = snapshotCall(engine, callId);
  assert.equal(returned.state, "agent_ringing");
  assert.equal(returned.offered_agent_id, "agt_luis");
  assert.equal(returned.queue_entered_at, enteredAt);
  assert.equal(returned.stream_state, null);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "stream_failed");
  assert.equal(
    snapshotAgent(engine, "agt_maya").softphone_notice.message,
    "Could not connect the call. The caller is back in line.",
  );

  // Second person answers; stream command receives a fresh sequence and id.
  const secondAnswer = engine.answerQueued("agt_luis", callId);
  const secondStream = secondAnswer.commands.find((command) => command.type === "stream_start");
  assert.equal(secondStream.streamSeq, 2);
  assert.match(secondStream.commandId, new RegExp(`^${callId}:stream:2:s_`));
  assert.notEqual(secondStream.commandId, firstAnswer.call.stream_command_id);

  // The 20 s stream limit starts when Telnyx accepts streaming_start.
  const accepted = engine.onStreamStartAccepted(callId, secondStream.commandId);
  assert.equal(accepted.changed, true);
  assert.equal(snapshotCall(engine, callId).state, "agent_answered");
  const expired = engine.expireSoftphone(Date.now() + 21000);
  assert.equal(expired.expired.length, 1);
  assert.equal(expired.expired[0].reason, "stream_timeout");
  const finalCall = snapshotCall(engine, callId);
  assert.equal(finalCall.queue_entered_at, enteredAt);
  assert.equal(snapshotAgent(engine, "agt_luis").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_luis").softphone_notice.code, "stream_failed");
});

test("caller hangup while queued, ringing, answering, or connected ends cleanly", () => {
  // Queued with nobody ready.
  const idle = makeEngine();
  const waiting = inbound(idle);
  const queuedHangup = idle.hangup(waiting.call.id, { actor: "caller" });
  assert.equal(queuedHangup.call.state, "ended");
  assert.equal(queuedHangup.call.relay_end_sent, true);
  const queuedRelay = queuedHangup.commands.find((command) => command.type === "relay_control");
  assert.equal(queuedRelay.body.end, true);
  assert.equal(queuedRelay.body.v, 1);
  assert.ok(
    queuedHangup.commands.some(
      (command) =>
        command.type === "hangup" && command.callControlId === "cust-cc-1" && command.role === "customer",
    ),
  );
  const repeat = idle.hangup(waiting.call.id, { actor: "caller" });
  assert.equal(repeat.commands.length, 0);

  // Ringing.
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const ringing = inbound(engine);
  const ringingHangup = engine.hangup(ringing.call.id, { actor: "caller" });
  assert.equal(ringingHangup.call.state, "ended");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "caller_hangup");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.message, "The caller hung up.");

  // Answering, before the stream comes up.
  ready(engine, "agt_maya");
  const answering = inbound(engine);
  engine.answerQueued("agt_maya", answering.call.id);
  const answeringHangup = engine.hangup(answering.call.id, { actor: "caller" });
  assert.equal(answeringHangup.call.state, "ended");
  assert.equal(answeringHangup.call.relay_version, 2);
  const endRelay = answeringHangup.commands.find((command) => command.type === "relay_control");
  assert.equal(endRelay.body.end, true);
  assert.equal(endRelay.body.v, 2);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "caller_hangup");

  // Connected: caller hangs up, staff finishes wrap-up.
  ready(engine, "agt_maya");
  const connected = inbound(engine);
  answerAndStart(engine, "agt_maya", connected.call.id);
  const connectedHangup = engine.hangup(connected.call.id, { actor: "caller" });
  assert.equal(connectedHangup.call.state, "ended");
  assert.equal(connectedHangup.call.relay_end_sent, true);
  assert.ok(connectedHangup.commands.some((command) => command.type === "relay_control" && command.body.end === true));
  assert.ok(connectedHangup.commands.some((command) => command.type === "hangup" && command.role === "customer"));
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Busy");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "caller_hangup");
  const disposed = engine.dispose(connected.call.id, "Resolved", "Fictional wrap-up");
  assert.equal(disposed.call.disposition, "Resolved");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
});

test("staff hangup before answer returns the caller; connected hangup wraps up and offers the next call", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  ready(engine, "agt_luis");
  const ringing = inbound(engine);
  const enteredAt = ringing.call.queue_entered_at;
  const staffEarly = engine.hangup(ringing.call.id);
  offerWaiting(engine, Date.now());
  assert.equal(snapshotCall(engine, ringing.call.id).state, "agent_ringing");
  assert.equal(snapshotCall(engine, ringing.call.id).offered_agent_id, "agt_luis");
  assert.equal(snapshotCall(engine, ringing.call.id).queue_entered_at, enteredAt);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "hung_up_early");
  assert.equal(
    snapshotAgent(engine, "agt_maya").softphone_notice.message,
    "You hung up before the call connected.",
  );
  const release = staffEarly.commands.find((command) => command.type === "relay_control");
  assert.equal(release.body.end, false);
  assert.deepEqual(release.body.talk, []);

  // Luis answers and connects, then staff hangs up.
  answerAndStart(engine, "agt_luis", ringing.call.id);
  assert.equal(snapshotCall(engine, ringing.call.id).state, "bridged");
  const staffConnected = engine.hangup(ringing.call.id);
  assert.equal(staffConnected.call.state, "ended");
  const endRelay = staffConnected.commands.find((command) => command.type === "relay_control");
  assert.equal(endRelay.body.end, true);
  assert.ok(staffConnected.commands.some((command) => command.type === "hangup" && command.role === "customer"));
  assert.equal(snapshotAgent(engine, "agt_luis").status, "Busy");

  // Another caller waits while Luis wraps up; disposing offers it to Luis.
  ready(engine, "agt_maya", { lastSeenMs: Date.now() - 61000 });
  const next = inbound(engine, { call_control_id: "cust-cc-3" });
  assert.equal(next.call.state, "queued");
  const done = engine.dispose(ringing.call.id, "Resolved", "");
  assert.equal(done.call.disposition, "Resolved");
  offerWaiting(engine, Date.now());
  const nextCall = snapshotCall(engine, next.call.id);
  assert.equal(nextCall.state, "agent_ringing");
  assert.equal(nextCall.offered_agent_id, "agt_luis");
  assert.equal(snapshotAgent(engine, "agt_luis").status, "Busy");

  // Finishing the second wrap-up clears the agent to Available.
  answerAndStart(engine, "agt_luis", next.call.id);
  engine.hangup(next.call.id);
  engine.dispose(next.call.id, "Resolved", "");
  assert.equal(snapshotAgent(engine, "agt_luis").status, "Available");
});

test("outbound requires ready presence and dials only the customer", () => {
  const engine = makeEngine();
  assert.throws(
    () =>
      engine.startOutbound({
        agentId: "agt_maya",
        destination: "+14155550123",
      }),
    (error) =>
      error.status === 409 &&
      error.code === "SOFTPHONE_NOT_READY" &&
      error.message === "Your phone is not ready. Allow the microphone and try again.",
  );

  ready(engine, "agt_maya");
  const started = engine.startOutbound({
    agentId: "agt_maya",
    destination: "+14155550123",
    callerLabel: "Fictional outbound contact",
  });
  assert.equal(started.call.direction, "outbound");
  assert.equal(started.call.state, "customer_dialing");
  assert.equal(started.call.staff_audio, "browser");
  assert.equal(started.call.agent_id, "agt_maya");
  assert.equal(started.call.offered_agent_id, "agt_maya");
  assert.deepEqual(
    started.commands.map((command) => command.type),
    ["relay_warm", "dial"],
  );
  const warm = started.commands[0];
  assert.equal(warm.room, started.call.id);
  assert.deepEqual(warm.body.talk, []);
  const dial = started.commands[1];
  assert.equal(dial.type, "dial");
  assert.equal(dial.streamInDial, true);
  assert.equal(dial.room, started.call.id);
  assert.equal(dial.role, "customer");
  assert.equal(dial.to, "+14155550123");
  assert.equal(dial.sessionId, started.call.id);
  assert.deepEqual(dial.clientState, { role: "customer", sessionId: started.call.id });
  const legs = engine.snapshot().legs.filter((leg) => leg.work_item_id === started.call.id);
  const agentLeg = legs.find((leg) => leg.leg_role === "agent");
  const customerLeg = legs.find((leg) => leg.leg_role === "customer");
  assert.equal(agentLeg.endpoint_type, "browser");
  assert.equal(agentLeg.call_control_id, null);
  assert.equal(agentLeg.state, "answered");
  assert.equal(customerLeg.state, "dialing");
  assert.equal(dial.dialId, customerLeg.id);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Busy");
});

test("outbound customer answer starts streaming; early stream failure cleans up with a plain notice", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const started = engine.startOutbound({
    agentId: "agt_maya",
    destination: "+14155550123",
  });
  const callId = started.call.id;

  const answered = engine.onCustomerAnswered(callId, "cust-cc-out");
  assert.equal(answered.call.state, "agent_answered");
  assert.equal(answered.call.relay_version, 1);
  // The dial request already carried the stream settings, so answering
  // only unhides the staff member: no second stream. The fresh outbound leg
  // never had a speak queued on it, so playback_stop is skipped (B2).
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control"],
  );
  assert.equal(answered.call.stream_stop_skipped, true);
  assert.equal(answered.commands[0].body.talk[0], "agt_maya");
  assert.equal(answered.call.stream_state, "starting");
  assert.equal(answered.call.stream_via_dial, true);
  assert.equal(answered.call.stream_answer_sent, true);

  const repeated = engine.onCustomerAnswered(callId, "cust-cc-out");
  assert.equal(repeated.commands.length, 0);
  assert.equal(repeated.call.stream_seq, 1);

  const failed = engine.browserStreamFailed(callId, "stream_failed");
  assert.equal(failed.changed, true);
  assert.equal(failed.call.state, "ended");
  assert.equal(failed.call.failure_reason, "stream_failed");
  assert.equal(failed.call.agent_id, null);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "stream_failed");
  assert.equal(
    snapshotAgent(engine, "agt_maya").softphone_notice.message,
    "Could not connect the call. Check your connection and try again.",
  );
  const endRelay = failed.commands.find((command) => command.type === "relay_control");
  assert.equal(endRelay.body.end, true);
  assert.equal(endRelay.body.v, 2);
  assert.ok(
    failed.commands.some(
      (command) =>
        command.type === "hangup" && command.callControlId === "cust-cc-out" && command.role === "customer",
    ),
  );
});

test("outbound pre-connect decline and staff hangup release the agent and end the call", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const first = engine.startOutbound({ agentId: "agt_maya", destination: "+14155550123" });
  const declined = engine.rejectQueued("agt_maya", first.call.id);
  assert.equal(declined.call.state, "ended");
  assert.equal(declined.call.failure_reason, "agent_declined");
  assert.equal(declined.call.relay_end_sent, true);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "declined");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.message, "You declined the call.");
  assert.ok(declined.commands.some((command) => command.type === "relay_control" && command.body.end === true));

  ready(engine, "agt_maya");
  const second = engine.startOutbound({ agentId: "agt_maya", destination: "+14155550124" });
  const hung = engine.hangup(second.call.id);
  assert.equal(hung.call.state, "ended");
  assert.equal(hung.call.failure_reason, "agent_hung_up_before_answer");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "hung_up_early");
  assert.equal(
    snapshotAgent(engine, "agt_maya").softphone_notice.message,
    "You hung up before the call connected.",
  );
  assert.ok(hung.commands.some((command) => command.type === "relay_control" && command.body.end === true));
});

test("outbound connected call hangs up from either side, wraps up, and passes the 8s stream timeout", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const started = engine.startOutbound({ agentId: "agt_maya", destination: "+14155550125" });
  const callId = started.call.id;

  engine.expireSoftphone(Date.now() + 4000);
  assert.equal(snapshotCall(engine, callId).state, "customer_dialing");
  engine.onCustomerAnswered(callId, "cust-cc-timeout");
  engine.onStreamStartAccepted(callId, null);
  const timedOut = engine.expireSoftphone(Date.now() + 21000);
  assert.equal(timedOut.expired[0].reason, "stream_timeout");
  assert.equal(snapshotCall(engine, callId).state, "ended");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");

  ready(engine, "agt_maya");
  const second = engine.startOutbound({ agentId: "agt_maya", destination: "+14155550126" });
  engine.onCustomerAnswered(second.call.id, "cust-cc-2");
  engine.onStreamStarted(second.call.id);
  assert.equal(snapshotCall(engine, second.call.id).state, "bridged");
  const callerHangup = engine.hangup(second.call.id, { actor: "caller" });
  assert.equal(callerHangup.call.state, "ended");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Busy");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "caller_hangup");
  const disposed = engine.dispose(second.call.id, "Resolved", "");
  assert.equal(disposed.call.disposition, "Resolved");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");

  ready(engine, "agt_maya");
  const third = engine.startOutbound({ agentId: "agt_maya", destination: "+14155550127" });
  engine.onCustomerAnswered(third.call.id, "cust-cc-3");
  engine.onStreamStarted(third.call.id);
  const staffHangup = engine.hangup(third.call.id);
  assert.equal(staffHangup.call.state, "ended");
  assert.ok(staffHangup.commands.some((command) => command.type === "relay_control" && command.body.end === true));
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Busy");
  engine.dispose(third.call.id, "Resolved", "");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
});

test("relay lost before connect is harmless; connected reconnect keeps the call; streaming.failed gives up", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  ready(engine, "agt_luis");
  const queued = inbound(engine);
  const callId = queued.call.id;
  engine.answerQueued("agt_maya", callId);

  // One telnyx_lost before the stream starts changes nothing; the 8 second
  // limit and streaming.failed cover a stream that never comes up.
  const lostEarly = engine.onRelayTelnyxLost(callId);
  assert.equal(lostEarly.changed, false);
  assert.equal(lostEarly.commands.length, 0);
  assert.equal(snapshotCall(engine, callId).state, "agent_answered");
  assert.equal(snapshotCall(engine, callId).offered_agent_id, "agt_maya");

  engine.onRelayTelnyxConnected(callId);
  assert.equal(snapshotCall(engine, callId).state, "bridged");

  // A dropped relay socket while connected is a notice only; Telnyx reconnects.
  const lost = engine.onRelayTelnyxLost(callId);
  assert.equal(lost.changed, true);
  assert.equal(lost.commands.length, 0);
  assert.equal(snapshotCall(engine, callId).state, "bridged");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Busy");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "sound_dropped");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.message, "Sound dropped. Reconnecting.");

  // telnyx_connected clears the notice and changes nothing else.
  const reconnected = engine.onRelayTelnyxConnected(callId);
  assert.equal(reconnected.changed, true);
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice, null);
  assert.equal(snapshotCall(engine, callId).state, "bridged");

  // Only streaming.failed gives up on a connected call: the caller goes back
  // to the front of the line for the next ready person.
  const failed = engine.browserStreamFailed(callId, "stream_lost");
  assert.equal(failed.changed, true);
  offerWaiting(engine, Date.now());
  const failedCall = snapshotCall(engine, callId);
  assert.equal(failedCall.state, "agent_ringing");
  assert.equal(failedCall.offered_agent_id, "agt_luis");
  assert.equal(failedCall.queue_entered_at, queued.call.queue_entered_at);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "stream_failed");
  assert.equal(
    snapshotAgent(engine, "agt_maya").softphone_notice.message,
    "Sound dropped. The caller is back in line.",
  );
  assert.ok(failed.commands.some((command) => command.type === "relay_control" && command.body.talk.length === 0));

  // Late events on ended calls are no-ops.
  engine.answerQueued("agt_luis", callId);
  engine.onRelayTelnyxConnected(callId);
  assert.equal(snapshotCall(engine, callId).state, "bridged");
  const lateConnected = engine.onRelayTelnyxConnected(callId);
  assert.equal(lateConnected.changed, false);
  const lateLost = engine.onRelayTelnyxLost(callId);
  assert.equal(lateLost.changed, true);
  const lostNotice = engine.browserStreamFailed(callId, "stream_lost");
  assert.equal(lostNotice.changed, true);
  offerWaiting(engine, Date.now());
  assert.equal(snapshotCall(engine, callId).state, "queued");
  assert.equal(snapshotCall(engine, callId).offered_agent_id, null);
  assert.equal(snapshotCall(engine, callId).queue_entered_at, queued.call.queue_entered_at);
  assert.equal(snapshotAgent(engine, "agt_luis").softphone_notice.code, "stream_failed");
  assert.equal(
    snapshotAgent(engine, "agt_luis").softphone_notice.message,
    "Sound dropped. The caller is back in line.",
  );
  const afterEnd = engine.browserStreamFailed(callId, "stream_lost");
  assert.equal(afterEnd.changed, false);
  assert.equal(afterEnd.commands.length, 0);

  // Connected outbound stream failure ends the call with a plain notice.
  ready(engine, "agt_luis");
  const outbound = engine.startOutbound({ agentId: "agt_luis", destination: "+14155550127" });
  engine.onCustomerAnswered(outbound.call.id, "cust-cc-out-lost");
  engine.onStreamStarted(outbound.call.id);
  const outLost = engine.browserStreamFailed(outbound.call.id, "stream_lost");
  assert.equal(outLost.changed, true);
  assert.equal(snapshotCall(engine, outbound.call.id).state, "ended");
  assert.equal(snapshotAgent(engine, "agt_luis").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_luis").softphone_notice.code, "stream_failed");
  assert.equal(
    snapshotAgent(engine, "agt_luis").softphone_notice.message,
    "Sound dropped. The call ended. Check your connection and try again.",
  );
  assert.ok(outLost.commands.some((command) => command.type === "relay_control" && command.body.end === true));
  assert.ok(outLost.commands.some((command) => command.type === "hangup"));
});

test("notice clears on the next offer and answer", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const first = inbound(engine);
  engine.rejectQueued("agt_maya", first.call.id);
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "declined");

  ready(engine, "agt_maya");
  const second = inbound(engine);
  assert.equal(second.call.offered_agent_id, "agt_maya");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice, null);
});

test("outbound early stream signal waits for answer before bridging; no-answer ends cleanly", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const started = engine.startOutbound({ agentId: "agt_maya", destination: "+14155550131" });
  const callId = started.call.id;

  // Streaming can report started before the customer answers the dial.
  const early = engine.onStreamStarted(callId);
  assert.equal(early.changed, true);
  assert.equal(snapshotCall(engine, callId).state, "customer_dialing");
  assert.equal(snapshotCall(engine, callId).stream_state, "started");
  assert.equal(snapshotCall(engine, callId).connected_at, null);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Busy");

  const answered = engine.onCustomerAnswered(callId, "cust-cc-early");
  assert.equal(answered.call.state, "bridged");
  assert.ok(answered.call.connected_at);
  assert.equal(answered.call.held, false);
  assert.deepEqual(
    answered.commands.map((command) => command.type),
    ["relay_control"],
  );
  assert.equal(answered.call.stream_stop_skipped, true);
  assert.equal(answered.commands[0].body.talk[0], "agt_maya");
  const legs = engine.snapshot().legs.filter((leg) => leg.work_item_id === callId);
  assert.ok(legs.filter((leg) => leg.leg_role !== "consult").every((leg) => leg.state === "bridged"));

  // Same early signal, but nobody answers: caller hangup ends cleanly with no wrap-up.
  ready(engine, "agt_luis");
  const second = engine.startOutbound({ agentId: "agt_luis", destination: "+14155550132" });
  engine.onStreamStarted(second.call.id);
  assert.equal(snapshotCall(engine, second.call.id).state, "customer_dialing");
  assert.equal(snapshotCall(engine, second.call.id).connected_at, null);
  const hung = engine.hangup(second.call.id, { actor: "caller", reason: "no_answer" });
  assert.equal(hung.call.state, "ended");
  assert.equal(hung.call.connected_at, null);
  assert.equal(hung.call.disposition, null);
  assert.equal(snapshotAgent(engine, "agt_luis").status, "Available");
  const third = engine.startOutbound({ agentId: "agt_luis", destination: "+14155550133" });
  assert.equal(third.call.state, "customer_dialing");
});

test("decline after warm ring resets talk and warms the room for the next person", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  ready(engine, "agt_luis");
  const queued = inbound(engine);
  const callId = queued.call.id;
  assert.equal(snapshotCall(engine, callId).state, "agent_ringing");
  assert.equal(snapshotCall(engine, callId).offered_agent_id, "agt_maya");

  const declined = engine.rejectQueued("agt_maya", callId);
  const offerCommands = offerWaiting(engine, Date.now());
  const nextCall = snapshotCall(engine, callId);
  assert.equal(nextCall.state, "agent_ringing");
  assert.equal(nextCall.agent_id, "agt_luis");
  assert.equal(nextCall.offered_agent_id, "agt_luis");
  assert.deepEqual(
    [...declined.commands, ...offerCommands].map((command) => command.type),
    ["relay_control", "relay_warm"],
  );
  assert.deepEqual(declined.commands[0].body.talk, []);
  assert.equal(declined.commands[0].body.v, 1);
  assert.deepEqual(offerCommands[0].body.talk, []);
  assert.equal(offerCommands[0].room, callId);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "declined");
  assert.ok(nextCall.declined_agent_ids.includes("agt_maya"));

  const answered = engine.answerQueued("agt_luis", callId);
  assert.equal(answered.call.relay_version, 2);
  assert.equal(answered.commands[0].type, "relay_control");
  assert.deepEqual(answered.commands[0].body.talk, ["agt_luis"]);
  engine.onStreamStarted(callId);
  assert.equal(snapshotCall(engine, callId).state, "bridged");
});
