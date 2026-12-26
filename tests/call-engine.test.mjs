import test from "node:test";
import assert from "node:assert/strict";
import { createCallEngine } from "../lib/call-engine.mjs";
import { decodeClientState, encodeClientState } from "../lib/client-state.mjs";
import { offerWaiting, routeToLine } from "./helpers/offer.mjs";

function bridgeInbound(engine, callId, agentId = "agt_maya") {
  const answered = engine.answerQueued(agentId, callId);
  const agentControl = `agent-${callId}`;
  engine.attachControlId(callId, "agent", agentControl);
  const afterAgent = engine.onAgentAnswered(callId, agentControl);
  engine.onBridged(callId);
  return { answered, afterAgent, agentControl };
}

test("offers skip an agent who is supervising a call and return when the session ends", () => {
  const prior = process.env.CC_BUSY_LINES;
  const stamp = new Date().toISOString();
  const watch = {
    id: "call_watch",
    state: "bridged",
    agent_id: "agt_priya",
    supervision: [
      {
        id: "sv_agt_maya_1",
        supervisor_id: "agt_maya",
        name: "Maya Chen",
        mode: "listen",
        target_id: null,
        state: "active",
        started_at: stamp,
        socket: 7,
        joined_at: null,
        connected_at: stamp,
      },
    ],
  };
  try {
    // Busy lines off: the engine's own pickAgent offers on enqueue.
    process.env.CC_BUSY_LINES = "0";
    const engine = createCallEngine();
    engine.replaceRecords({ calls: [watch] });
    const first = engine.enqueueInbound({
      queue_id: "q_intake",
      caller_number: "+14155550181",
      caller_label: "Jordan Alvarez",
    });
    assert.equal(first.call.offered_agent_id, "agt_luis");
    engine.replaceRecords({ calls: [{ ...watch, supervision: [] }] });
    const second = engine.enqueueInbound({
      queue_id: "q_intake",
      caller_number: "+14155550182",
      caller_label: "Sam Rivera",
    });
    assert.equal(second.call.offered_agent_id, "agt_maya");
    assert.equal(engine.getAgent("agt_maya").status, "Available");

    // Busy lines on: lines.chooseOffers offers on tick.
    process.env.CC_BUSY_LINES = "1";
    const linesEngine = createCallEngine();
    linesEngine.replaceRecords({ calls: [watch] });
    const queued = linesEngine.enqueueInbound({
      queue_id: "q_intake",
      caller_number: "+14155550183",
      caller_label: "Taylor Kim",
    });
    offerWaiting(linesEngine, Date.now());
    assert.equal(linesEngine.callById(queued.call.id).offered_agent_id, "agt_luis");
    const queuedRecord = linesEngine.callById(queued.call.id);
    linesEngine.replaceRecords({
      calls: [
        { ...watch, supervision: [] },
        { ...queuedRecord, offered_agent_id: null },
      ],
    });
    offerWaiting(linesEngine, Date.now());
    assert.equal(linesEngine.callById(queued.call.id).offered_agent_id, "agt_maya");
    assert.equal(linesEngine.getAgent("agt_maya").status, "Available");
  } finally {
    if (prior === undefined) delete process.env.CC_BUSY_LINES;
    else process.env.CC_BUSY_LINES = prior;
  }
});

test("inbound queue offer can be answered and bridged", () => {
  const engine = createCallEngine();
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    call_control_id: "inbound-customer-1",
  });
  offerWaiting(engine, Date.now());
  assert.equal(engine.callById(queued.call.id).state, "queued");
  assert.equal(engine.callById(queued.call.id).offered_agent_id, "agt_maya");

  const { afterAgent } = bridgeInbound(engine, queued.call.id);
  assert.equal(afterAgent.commands[0].type, "bridge");
  assert.equal(afterAgent.commands[0].customerCallControlId, "inbound-customer-1");
  const call = engine.snapshot().calls.find((item) => item.id === queued.call.id);
  assert.equal(call.state, "bridged");
});

test("outbound click-to-call follows the two-leg bridge state machine", () => {
  const engine = createCallEngine();
  const started = engine.startOutbound({
    agentId: "agt_maya",
    destination: "+14155550181",
    callerLabel: "Jordan Alvarez",
  });
  assert.equal(started.call.state, "agent_ringing");
  assert.equal(started.commands[0].type, "dial");
  assert.equal(started.commands[0].role, "agent");
  assert.deepEqual(started.commands[0].clientState, {
    role: "agent",
    sessionId: started.call.id,
    customerNumber: "+14155550181",
    customerCallControlId: null,
  });

  const agentAnswered = engine.onAgentAnswered(started.call.id, "agent-leg-1");
  assert.equal(agentAnswered.call.state, "customer_dialing");
  assert.equal(agentAnswered.commands[0].role, "customer");
  assert.equal(agentAnswered.commands[0].clientState.agentCallControlId, "agent-leg-1");

  const customerAnswered = engine.onCustomerAnswered(started.call.id, "customer-leg-1", "agent-leg-1");
  assert.equal(customerAnswered.commands[0].type, "bridge");
  assert.equal(customerAnswered.commands[0].agentCallControlId, "agent-leg-1");
  assert.equal(customerAnswered.commands[0].customerCallControlId, "customer-leg-1");

  engine.onBridged(started.call.id);
  assert.equal(engine.snapshot().calls[0].state, "bridged");
});

test("client_state round-trips the live Call Control payload", () => {
  const encoded = encodeClientState({
    role: "agent",
    sessionId: "call_123",
    customerNumber: "+14155550181",
  });
  assert.deepEqual(decodeClientState(encoded), {
    role: "agent",
    sessionId: "call_123",
    customerNumber: "+14155550181",
  });
});

test("hold, mute, dispose, and hangup cleanup", () => {
  const engine = createCallEngine();
  const queued = engine.enqueueInbound({
    queue_id: "q_triage",
    caller_label: "Sam Brooks",
    caller_number: "+14155550183",
    call_control_id: "cust-triage",
  });
  bridgeInbound(engine, queued.call.id, "agt_priya");

  // Hold is pending until Telnyx confirms; the screen must not claim held early.
  const held = engine.hold(queued.call.id);
  assert.equal(held.call.state, "bridged");
  assert.equal(held.call.held, false);
  assert.equal(held.call.control_state.hold, "pending");
  assert.equal(held.commands[0].type, "hold");
  engine.confirmControl(queued.call.id, "hold", true);
  assert.equal(engine.callById(queued.call.id).state, "held");
  assert.equal(engine.callById(queued.call.id).held, true);
  assert.equal(engine.callById(queued.call.id).control_state.hold, "confirmed");

  // D17: mute is pending until the command result is confirmed.
  const mutedPath = engine.mute(queued.call.id, true);
  assert.equal(mutedPath.call.control_state.mute, "pending");
  assert.equal(mutedPath.call.muted, false);
  engine.confirmControl(queued.call.id, "mute", true);
  assert.equal(engine.callById(queued.call.id).muted, true);
  engine.mute(queued.call.id, false);
  engine.confirmControl(queued.call.id, "unmute", true);
  const resuming = engine.unhold(queued.call.id);
  assert.equal(resuming.call.state, "held");
  assert.equal(resuming.call.held, true);
  assert.equal(resuming.call.control_state.hold, "pending");
  engine.confirmControl(queued.call.id, "unhold", true);
  assert.equal(engine.snapshot().calls[0].state, "bridged");
  assert.equal(engine.snapshot().calls[0].held, false);

  const dtmf = engine.sendDtmf(queued.call.id, "1");
  assert.equal(dtmf.commands[0].digits, "1");
  engine.hangup(queued.call.id);
  engine.dispose(queued.call.id, "Resolved", "Handled");

  const second = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    call_control_id: "cust-2",
  });
  engine.setAgentStatus("agt_maya", "Available");
  bridgeInbound(engine, second.call.id, "agt_maya");
  engine.hangup(second.call.id);
  engine.dispose(second.call.id, "Resolved", "Handled");

  const third = engine.startOutbound({
    agentId: "agt_maya",
    destination: "+14155550182",
  });
  engine.onAgentAnswered(third.call.id, "a3");
  engine.onCustomerAnswered(third.call.id, "c3", "a3");
  engine.onBridged(third.call.id);
  const hung = engine.hangup(third.call.id);
  assert.equal(hung.call.state, "ended");
  assert.ok(hung.commands.every((command) => command.type === "hangup"));
  const legs = engine.snapshot().legs.filter((leg) => leg.work_item_id === third.call.id);
  assert.ok(legs.every((leg) => leg.state === "ended"));
  engine.dispose(third.call.id, "No answer", "Left voicemail");
  const maya = engine.snapshot().agents.find((agent) => agent.id === "agt_maya");
  assert.equal(maya.status, "Available");
});

test("hangup ends a waiting call that has not been answered", () => {
  const engine = createCallEngine();
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    call_control_id: "cust-waiting",
  });
  const hung = engine.hangup(queued.call.id);
  assert.equal(hung.call.state, "ended");
  assert.ok(hung.commands.some((command) => command.type === "hangup" && command.role === "customer"));
  const maya = engine.snapshot().agents.find((agent) => agent.id === "agt_maya");
  assert.equal(maya.status, "Available");
});

test("reject leaves the inbound call queued for another skilled agent", () => {
  const engine = createCallEngine();
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
  });
  const rejected = engine.rejectQueued("agt_maya", queued.call.id);
  assert.equal(rejected.call.state, "queued");
});

test("agent endpoint picker accepts PSTN and SIP and rejects WebRTC-style values", () => {
  const engine = createCallEngine();
  engine.setAgentEndpoint("agt_maya", "sip", "sip:maya@sip.example.invalid;secure=srtp");
  assert.equal(engine.snapshot().agents.find((agent) => agent.id === "agt_maya").endpoint_type, "sip");
  assert.throws(() => engine.setAgentEndpoint("agt_maya", "webrtc", "browser"));
});

test("IVR start, DTMF routing, default timeout, and callback menu choice", () => {
  const engine = createCallEngine();
  const started = engine.startInboundIvr({
    caller_number: "+14155550181",
    call_control_id: "cust-ivr-1",
  });
  assert.equal(started.call.state, "ivr");
  assert.equal(started.call.contact_id, "ctc_alvarez");
  const routed = engine.routeIvr(started.call.id, "1");
  assert.equal(routed.queue.id, "q_intake");
  assert.equal(routed.queueId, "q_intake");
  assert.equal(routed.routed_by, "1");
  routeToLine(engine, started.call.id, routed.queueId);
  assert.equal(engine.callById(started.call.id).state, "queued");
  assert.equal(engine.routeIvr(started.call.id, "2").ignored, true);

  const second = engine.startInboundIvr({ caller_number: "+14155550182", call_control_id: "cust-ivr-2" });
  assert.match(
    second.call.ivr_prompt,
    /^<speak>Thank you for calling Contact Center\. Press 1 to speak with someone\.<break time="4s"\/>Press 2 for billing/,
  );
  // A silent gather (timeout or empty-digits invalid) routes straight to default.
  const silent = engine.routeIvr(second.call.id, "", { reason: "invalid" });
  assert.equal(silent.retry, undefined);
  assert.equal(silent.routed_by, "timeout");
  assert.equal(silent.queue.id, "q_intake");
  assert.equal(silent.call.queue_id, "q_intake");
  assert.equal(silent.call.ivr_choice, "timeout");

  // A wrong key repeats the choices once without the greeting.
  const wrong = engine.startInboundIvr({ caller_number: "+14155550182", call_control_id: "cust-ivr-2b" });
  const retry = engine.routeIvr(wrong.call.id, "9");
  assert.equal(retry.retry, true);
  assert.equal(retry.routed_by, null);
  assert.equal(retry.call.state, "ivr");
  assert.equal(retry.commands[0].type, "gather");
  assert.equal(retry.commands[0].payload_type, "ssml");
  assert.equal(retry.commands[0].attempt, 1);
  assert.equal(retry.commands[0].maximum_tries, 1);
  assert.equal(
    retry.commands[0].payload,
    "<speak>That was not a valid choice. Press 2 for billing, 3 for tier 2 triage, or 4 to request a callback. Or stay on the line.</speak>",
  );
  const timeout = engine.routeIvr(wrong.call.id, "", { reason: "timeout", attempt: 1 });
  assert.equal(timeout.routed_by, "timeout");
  assert.equal(timeout.queue.id, "q_intake");
  assert.equal(timeout.call.queue_id, "q_intake");
  assert.equal(engine.callById(wrong.call.id).state, "ivr");

  const third = engine.startInboundIvr({ caller_number: "+14155550183", call_control_id: "cust-ivr-3" });
  const callback = engine.routeIvr(third.call.id, "4");
  assert.equal(callback.callbackMenu, true);
  assert.equal(callback.queue.id, "q_intake");
  assert.equal(callback.routed_by, "4");
  assert.equal(callback.commands.length, 0);
  assert.equal(engine.snapshot().callbacks.length, 0);
});

test("agent status changes during a call are pending until disposition", () => {
  const engine = createCallEngine();
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    call_control_id: "cust-pending",
  });
  bridgeInbound(engine, queued.call.id, "agt_maya");
  const pending = engine.setAgentStatus("agt_maya", "Away");
  assert.equal(pending.agent.status, "Busy");
  assert.equal(pending.agent.pending_status, "Away");
  const hung = engine.hangup(queued.call.id);
  assert.equal(hung.call.state, "ended");
  assert.equal(engine.snapshot().agents.find((agent) => agent.id === "agt_maya").status, "Busy");
  const disposed = engine.dispose(queued.call.id, "Completed", "");
  assert.equal(disposed.call.disposition, "Completed");
  const maya = engine.snapshot().agents.find((agent) => agent.id === "agt_maya");
  assert.equal(maya.status, "Away");
  assert.equal(maya.pending_status, null);
});

test("wrap-up holds the agent Busy and blocks new calls until disposition", () => {
  const engine = createCallEngine();
  const first = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    call_control_id: "cust-wrap-1",
  });
  bridgeInbound(engine, first.call.id);
  engine.hangup(first.call.id);
  assert.equal(engine.snapshot().agents.find((agent) => agent.id === "agt_maya").status, "Busy");

  const pending = engine.setAgentStatus("agt_maya", "Available");
  assert.equal(pending.agent.status, "Busy");
  assert.equal(pending.agent.pending_status, "Available");

  const second = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Riley Nguyen",
    caller_number: "+14155550182",
  });
  assert.throws(
    () => engine.answerQueued("agt_maya", second.call.id),
    /offered to another agent|not Available|wrap-up/,
  );
  assert.throws(
    () => engine.startOutbound({ agentId: "agt_maya", destination: "+14155550183" }),
    /Available|wrap-up/,
  );

  engine.dispose(first.call.id, "Resolved", "Done");
  const maya = engine.snapshot().agents.find((agent) => agent.id === "agt_maya");
  assert.equal(maya.status, "Available");
  assert.equal(maya.pending_status, null);
  engine.setAgentStatus("agt_maya", "Available");
  const picked = engine.answerQueued("agt_maya", second.call.id);
  assert.equal(picked.call.agent_id, "agt_maya");
});

test("an unanswered outbound failure does not hold the agent in wrap-up", () => {
  const engine = createCallEngine();
  const started = engine.startOutbound({
    agentId: "agt_maya",
    destination: "+14155550181",
  });
  engine.failCall(started.call.id, "call_rejected");
  const afterFailure = engine.snapshot().agents.find((agent) => agent.id === "agt_maya");
  assert.equal(afterFailure.status, "Available");
  const away = engine.setAgentStatus("agt_maya", "Away");
  assert.equal(away.agent.status, "Away");
  assert.equal(away.agent.pending_status, null);
});

test("declined offer re-offers a queued call to the next available skilled agent", () => {
  const engine = createCallEngine();
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
  });
  engine.setAgentStatus("agt_maya", "Available");
  const declined = engine.rejectQueued("agt_maya", queued.call.id);
  offerWaiting(engine, Date.now());
  assert.equal(declined.call.state, "queued");
  assert.notEqual(engine.callById(queued.call.id).offered_agent_id, "agt_maya");
  assert.equal(engine.snapshot().agents.find((agent) => agent.id === "agt_maya").status, "Available");
});

test("shared staff endpoints hold a second call queued until the first is disposed", () => {
  const engine = createCallEngine({ settings: { autoRing: true, connectionId: "c1", fromNumber: "" } });
  for (const id of ["agt_maya", "agt_luis", "agt_priya"]) {
    engine.setAgentEndpoint(id, "pstn", "+12028675302");
  }
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    call_control_id: "cust-shared-1",
  });
  offerWaiting(engine, Date.now());
  assert.equal(engine.callById(queued.call.id).state, "agent_ringing");
  assert.equal(engine.callById(queued.call.id).agent_id, "agt_maya");

  const second = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Riley Nguyen",
    caller_number: "+14155550182",
    call_control_id: "cust-shared-2",
  });
  assert.equal(second.call.state, "queued");
  assert.equal(second.call.agent_id, null);
  assert.equal(second.call.offered_agent_id, null);
  assert.equal(second.commands.length, 0);

  assert.throws(
    () =>
      engine.startOutbound({
        agentId: "agt_priya",
        destination: "+14155550183",
      }),
    /already on a call/,
  );

  engine.onAgentAnswered(queued.call.id, "agent-shared-1");
  engine.onBridged(queued.call.id);
  engine.hangup(queued.call.id);
  const disposed = engine.dispose(queued.call.id, "Completed", "");
  assert.ok(disposed.commands.some((command) => command.type === "dial") === false);
  const offerAfter = offerWaiting(engine, Date.now());
  assert.ok(offerAfter.some((command) => command.type === "dial" && command.sessionId === second.call.id));
  const reoffered = engine.snapshot().calls.find((call) => call.id === second.call.id);
  assert.equal(reoffered.state, "agent_ringing");
  assert.equal(reoffered.agent_id, "agt_maya");
});

test("declined offer excludes agents sharing the declining agent's endpoint", () => {
  const engine = createCallEngine({ settings: { autoRing: true, connectionId: "c1", fromNumber: "" } });
  engine.setAgentEndpoint("agt_priya", "pstn", "+14155550101");
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    call_control_id: "cust-decline-shared",
  });
  offerWaiting(engine, Date.now());
  assert.equal(engine.callById(queued.call.id).agent_id, "agt_maya");
  const declined = engine.rejectQueued("agt_maya", queued.call.id);
  const offerCommands = offerWaiting(engine, Date.now());
  assert.equal(engine.callById(queued.call.id).state, "agent_ringing");
  assert.equal(engine.callById(queued.call.id).agent_id, "agt_luis");
  assert.ok(
    [...declined.commands, ...offerCommands].some(
      (command) =>
        command.type === "dial" &&
        command.to === "sip:luis.ortega@sip.contact-center.invalid;secure=srtp",
    ),
  );
});

test("re-answering after a failed agent leg uses a fresh dial attempt id", () => {
  const engine = createCallEngine();
  for (const id of ["agt_luis", "agt_priya"]) engine.setAgentStatus(id, "Away");
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    call_control_id: "cust-retry-dial",
  });
  const first = engine.answerQueued("agt_maya", queued.call.id);
  const firstDial = first.commands.find((command) => command.type === "dial");
  assert.ok(firstDial?.dialId);

  engine.attachControlId(queued.call.id, "agent", "agent-fail-1");
  engine.markLegControl("agent-fail-1", { state: "ended" });
  const rejected = engine.rejectQueued("agt_maya", queued.call.id);
  assert.equal(rejected.call.state, "queued");
  assert.throws(
    () => engine.answerQueued("agt_maya", queued.call.id),
    /did not answer this call/,
  );

  engine.setAgentEndpoint("agt_maya", "pstn", "+14155550191");
  const retry = engine.answerQueued("agt_maya", queued.call.id);
  const retryDial = retry.commands.find((command) => command.type === "dial");
  assert.ok(retryDial?.dialId);
  assert.notEqual(retryDial.dialId, firstDial.dialId);
});

test("a failed staff endpoint is not re-offered or redialed for the same call", () => {
  const engine = createCallEngine({
    settings: { autoRing: true, connectionId: "c1", fromNumber: "" },
  });
  for (const id of ["agt_maya", "agt_luis", "agt_priya"]) {
    engine.setAgentEndpoint(id, "pstn", "+12028675303");
  }
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    call_control_id: "cust-dead-endpoint",
  });
  const offerCommands = offerWaiting(engine, Date.now());
  assert.equal(engine.callById(queued.call.id).state, "agent_ringing");
  assert.equal(offerCommands[0].to, "+12028675303");

  engine.attachControlId(queued.call.id, "agent", "dead-agent-leg");
  engine.markLegControl("dead-agent-leg", { state: "ended" });
  const requeued = engine.rejectQueued("agt_maya", queued.call.id);
  offerWaiting(engine, Date.now());
  assert.equal(requeued.call.state, "queued");
  assert.equal(requeued.commands.some((command) => command.type === "dial"), false);
  const snapshot = engine.snapshot();
  assert.equal(
    snapshot.calls.find((call) => call.id === queued.call.id).offered_agent_id,
    null,
  );
  assert.throws(
    () => engine.answerQueued("agt_priya", queued.call.id),
    /did not answer this call/,
  );
  engine.setAgentStatus("agt_priya", "Available");
  assert.equal(
    engine.snapshot().calls.find((call) => call.id === queued.call.id).offered_agent_id,
    null,
  );

  engine.setAgentEndpoint("agt_luis", "pstn", "+14155550191");
  const picked = engine.answerQueued("agt_luis", queued.call.id);
  assert.equal(picked.call.agent_id, "agt_luis");
  assert.equal(picked.commands[0].to, "+14155550191");
});

test("queue monitor reports waiting, active, longest wait, and agent coverage", () => {
  const engine = createCallEngine();
  const before = engine.snapshot().queuesView.find((queue) => queue.id === "q_intake");
  assert.equal(before.waiting, 0);
  assert.ok(before.available_agents >= 1);
  engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
  });
  const after = engine.snapshot().queuesView.find((queue) => queue.id === "q_intake");
  assert.equal(after.waiting, 1);
  assert.ok(after.longest_wait_seconds >= 0);
});

test("offers are owned by the offered agent until declined, reassigned, or released", () => {
  const engine = createCallEngine();
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
  });
  offerWaiting(engine, Date.now());
  assert.equal(engine.callById(queued.call.id).offered_agent_id, "agt_maya");
  assert.throws(
    () => engine.answerQueued("agt_luis", queued.call.id),
    /offered to another agent/,
  );
  assert.throws(
    () => engine.rejectQueued("agt_luis", queued.call.id),
    /offered to another agent/,
  );

  engine.setAgentStatus("agt_maya", "Away");
  offerWaiting(engine, Date.now());
  const reassigned = engine.snapshot().calls.find((call) => call.id === queued.call.id);
  assert.notEqual(reassigned.offered_agent_id, "agt_maya");
  assert.ok(reassigned.offered_agent_id);
  const picked = engine.answerQueued(reassigned.offered_agent_id, queued.call.id);
  assert.equal(picked.call.agent_id, reassigned.offered_agent_id);
});

test("disposition requires an explicit outcome and cannot overwrite a saved outcome", () => {
  const engine = createCallEngine();
  const queued = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
  });
  bridgeInbound(engine, queued.call.id, "agt_maya");
  engine.hangup(queued.call.id);

  assert.throws(() => engine.dispose(queued.call.id, "  ", "notes"), /outcome is required/);
  const saved = engine.dispose(queued.call.id, "Resolved", "First outcome");
  assert.equal(saved.call.disposition, "Resolved");
  assert.equal(saved.call.wrap_notes, "First outcome");

  assert.throws(
    () => engine.dispose(queued.call.id, "No answer", "Second outcome"),
    /already disposed/,
  );
  const after = engine.snapshot().calls.find((call) => call.id === queued.call.id);
  assert.equal(after.disposition, "Resolved");
  assert.equal(after.wrap_notes, "First outcome");
});

test("IVR routing queues the caller and staff pickup dials and bridges after acceptance", () => {
  const engine = createCallEngine();
  const started = engine.startInboundIvr({
    caller_number: "+14155550181",
    destination_number: "+12028675300",
    call_control_id: "cust-ivr-hold-1",
  });
  const routed = engine.routeIvr(started.call.id, "1");
  assert.equal(routed.queue.id, "q_intake");
  routeToLine(engine, started.call.id, routed.queueId);
  assert.equal(engine.callById(started.call.id).state, "queued");
  const picked = engine.answerQueued("agt_maya", started.call.id);
  assert.ok(picked.commands.some((command) => command.type === "dial"), "agent dial follows");
  const waiting = engine.onAgentAnswered(started.call.id, "agent-ivr-hold", {
    requireAcceptance: true,
  });
  assert.equal(waiting.awaitingAcceptance, true);
  const accepted = engine.acceptAgentLeg(started.call.id);
  assert.equal(accepted.commands.some((command) => command.type === "bridge"), true);
  engine.onBridged(started.call.id);
  assert.equal(engine.callById(started.call.id).state, "bridged");
});
test("IVR digits 1, 2, and 3 route to intake, referral coordination, and nurse triage", () => {
  const engine = createCallEngine();
  const expected = { "1": "q_intake", "2": "q_referral", "3": "q_triage" };
  for (const [digit, queueId] of Object.entries(expected)) {
    const started = engine.startInboundIvr({
      caller_number: "+14155550181",
      destination_number: "+12028675300",
      call_control_id: `cust-ivr-route-${digit}`,
    });
    const routed = engine.routeIvr(started.call.id, digit);
    assert.equal(routed.routed_by, digit);
    assert.equal(routed.queue.id, queueId);
    assert.equal(routed.call.queue_id, queueId);
    routeToLine(engine, started.call.id, routed.queueId);
    assert.equal(engine.callById(started.call.id).state, "queued");
    assert.equal(engine.callById(started.call.id).queue_id, queueId);
    engine.hangup(started.call.id);
  }
});
