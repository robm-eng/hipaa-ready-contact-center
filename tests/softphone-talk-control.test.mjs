import test from "node:test";
import assert from "node:assert/strict";
import { createCallEngine } from "../lib/call-engine.mjs";
import { offerWaiting } from "./helpers/offer.mjs";

function makeEngine(extra = {}) {
  return createCallEngine({ settings: { softphone: true, mode: "demo", ...extra } });
}

function ready(engine, agentId) {
  engine.setBrowserPresence(agentId, {
    tab: `tab-${agentId}`,
    ready: true,
    mic: "granted",
    lastSeenMs: Date.now(),
  });
}

function inbound(engine) {
  const result = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Fictional caller",
    caller_number: "+14155550181",
    call_control_id: "cust-cc-1",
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

function relayCommand(result) {
  return result.commands.find((command) => command.type === "relay_control");
}

function bridgedCall(engine, agentId = "agt_maya") {
  ready(engine, agentId);
  const queued = inbound(engine);
  const callId = queued.call.id;
  engine.answerQueued(agentId, callId);
  engine.onStreamStarted(callId);
  return callId;
}

test("one shared control reflects the call: no talk before Answer, talk when bridged, hold when held", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const queued = inbound(engine);
  const callId = queued.call.id;

  assert.equal(engine.relayControlForCall(callId).body.talk.length, 0);
  assert.equal(engine.relayControlForCall(callId).body.hold, true);

  offerWaiting(engine, Date.now());
  const ringing = engine.relayControlForCall(callId);
  assert.equal(ringing.type, "relay_control");
  assert.equal(ringing.room, callId);
  assert.deepEqual(ringing.body.talk, []);
  assert.equal(ringing.body.hold, true);
  assert.equal(ringing.body.end, false);

  engine.answerQueued("agt_maya", callId);
  engine.onStreamStarted(callId);
  const bridged = engine.relayControlForCall(callId);
  assert.deepEqual(bridged.body.talk, ["agt_maya"]);
  assert.equal(bridged.body.hold, false);

  engine.hold(callId);
  // Hold pending already matches the control the relay was sent.
  const holdPending = engine.relayControlForCall(callId);
  assert.deepEqual(holdPending.body.talk, []);
  assert.equal(holdPending.body.hold, true);
  engine.confirmControl(callId, "hold", true);
  const held = engine.relayControlForCall(callId);
  assert.deepEqual(held.body.talk, []);
  assert.equal(held.body.hold, true);

  engine.unhold(callId);
  const unholdPending = engine.relayControlForCall(callId);
  assert.deepEqual(unholdPending.body.talk, ["agt_maya"]);
  assert.equal(unholdPending.body.hold, false);
  engine.confirmControl(callId, "unhold", true);
  const resumed = engine.relayControlForCall(callId);
  assert.deepEqual(resumed.body.talk, ["agt_maya"]);
  assert.equal(resumed.body.hold, false);
});

test("telnyx_connected after a relay restart restores talk permission for a bridged call", () => {
  const engine = makeEngine();
  const callId = bridgedCall(engine);
  const before = snapshotCall(engine, callId).relay_version;

  const lost = engine.onRelayTelnyxLost(callId);
  assert.equal(lost.changed, true);
  const reconnected = engine.onRelayTelnyxConnected(callId);
  const control = relayCommand(reconnected);
  assert.ok(control, "reconnect must send the current relay control again");
  assert.deepEqual(control.body.talk, ["agt_maya"]);
  assert.equal(control.body.hold, false);
  assert.equal(control.body.end, false);
  assert.ok(control.body.v > before);
  const call = snapshotCall(engine, callId);
  assert.equal(call.state, "bridged");
  assert.equal(call.relay_version, control.body.v);
});

test("telnyx_connected replays talk even when no telnyx_lost event arrived", () => {
  const engine = makeEngine();
  const callId = bridgedCall(engine);
  const before = snapshotCall(engine, callId).relay_version;

  const reconnected = engine.onRelayTelnyxConnected(callId);
  const control = relayCommand(reconnected);
  assert.ok(control, "a fresh relay room gets talk permission again");
  assert.deepEqual(control.body.talk, ["agt_maya"]);
  assert.equal(control.body.hold, false);
  assert.ok(control.body.v > before);
  assert.equal(snapshotCall(engine, callId).state, "bridged");
});

test("held call reconnect restores hold with no talk instead of leaking audio", () => {
  const engine = makeEngine();
  const callId = bridgedCall(engine);
  engine.hold(callId);
  engine.confirmControl(callId, "hold", true);

  const telnyx = relayCommand(engine.onRelayTelnyxConnected(callId));
  assert.ok(telnyx);
  assert.deepEqual(telnyx.body.talk, []);
  assert.equal(telnyx.body.hold, true);

  const staff = relayCommand(engine.onStaffConnected(callId, "agt_maya", Date.now() + 1000));
  assert.ok(staff);
  assert.deepEqual(staff.body.talk, []);
  assert.equal(staff.body.hold, true);
  assert.ok(staff.body.v > telnyx.body.v);
});

test("staff_connected re-sends talk permission after the staff socket reconnects", () => {
  const engine = makeEngine();
  const callId = bridgedCall(engine);
  const lostAt = Date.now();
  engine.onStaffLost(callId, "agt_maya", lostAt);
  const before = snapshotCall(engine, callId).relay_version;

  const connected = engine.onStaffConnected(callId, "agt_maya", lostAt + 1000);
  const control = relayCommand(connected);
  assert.ok(control, "staff reconnect must restore talk permission");
  assert.deepEqual(control.body.talk, ["agt_maya"]);
  assert.equal(control.body.hold, false);
  assert.equal(control.body.end, false);
  assert.ok(control.body.v > before);
  assert.equal(snapshotCall(engine, callId).state, "bridged");
});

test("stale staff_connected is ignored and sends no control", () => {
  const engine = makeEngine();
  const callId = bridgedCall(engine);
  const lostAt = Date.now();
  engine.onStaffLost(callId, "agt_maya", lostAt);
  const stale = engine.onStaffConnected(callId, "agt_maya", lostAt - 1000);
  assert.equal(stale.changed, false);
  assert.equal(relayCommand(stale), undefined);
});

test("before Answer both reconnect events say no talk and no caller sound to staff", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const queued = inbound(engine);
  const callId = queued.call.id;
  offerWaiting(engine, Date.now());
  assert.equal(snapshotCall(engine, callId).state, "agent_ringing");

  const staff = relayCommand(engine.onStaffConnected(callId, "agt_maya", Date.now()));
  assert.ok(staff, "staff join while ringing is told the room stays silent");
  assert.deepEqual(staff.body.talk, []);
  assert.equal(staff.body.hold, true);
  assert.equal(staff.body.end, false);

  const telnyx = relayCommand(engine.onRelayTelnyxConnected(callId));
  assert.ok(telnyx, "relay reconnect while ringing stays silent");
  assert.deepEqual(telnyx.body.talk, []);
  assert.equal(telnyx.body.hold, true);
  assert.equal(snapshotCall(engine, callId).state, "agent_ringing");
});
