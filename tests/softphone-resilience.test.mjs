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

function inbound(engine, overrides = {}) {
  const result = engine.enqueueInbound({
    queue_id: "q_intake",
    caller_label: "Fictional caller",
    caller_number: "+14155550181",
    call_control_id: "cust-cc-a",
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

test("offer sets a 45 s stream-start limit; Answer keeps it, Telnyx acceptance replaces it with 20 s", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const offerAt = Date.now();
  const queued = inbound(engine);
  const callId = queued.call.id;
  const enteredAt = queued.call.queue_entered_at;
  const answerAt = Date.now();
  const answered = engine.answerQueued("agt_maya", callId);
  const startedAt = Date.parse(answered.call.stream_expires_at);
  assert.ok(Number.isFinite(startedAt));
  assert.ok(
    startedAt - offerAt >= 44000 && startedAt - offerAt <= 46000,
    `stream limit at offer was ${startedAt - offerAt} ms`,
  );
  assert.ok(startedAt - answerAt >= 44000 && startedAt - answerAt <= 46000);
  assert.equal(answered.call.stream_started_at, null);

  // Before the 45 s limit nothing takes the call away from the person.
  const early = engine.expireSoftphone(startedAt - 1);
  assert.equal(early.expired.length, 0);
  assert.equal(snapshotCall(engine, callId).state, "agent_answered");

  // Telnyx accepts streaming_start: the wait becomes 20 s from acceptance.
  const streamCommandId = answered.call.stream_command_id;
  const acceptedAt = answerAt + 2000;
  const accepted = engine.onStreamStartAccepted(callId, streamCommandId, acceptedAt);
  assert.equal(accepted.changed, true);
  assert.equal(Date.parse(accepted.call.stream_expires_at) - acceptedAt, 20000);

  const before = engine.expireSoftphone(acceptedAt + 19999);
  assert.equal(before.expired.length, 0);
  const expired = engine.expireSoftphone(acceptedAt + 20000);
  assert.equal(expired.expired.length, 1);
  assert.equal(expired.expired[0].reason, "stream_timeout");
  const call = snapshotCall(engine, callId);
  assert.equal(call.state, "queued");
  assert.equal(call.queue_entered_at, enteredAt);
  assert.equal(call.agent_id, null);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "stream_failed");
  assert.equal(
    snapshotAgent(engine, "agt_maya").softphone_notice.message,
    "Could not connect the call. The caller is back in line.",
  );
  const release = expired.commands.find((command) => command.type === "relay_control");
  assert.deepEqual(release.body.talk, []);
  assert.equal(release.body.hold, true);
  assert.equal(release.body.end, false);
});

test("a hung streaming_start or a restart before acceptance ends the call at 45 s", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const queued = inbound(engine, { call_control_id: "cust-cc-hang" });
  const callId = queued.call.id;
  const enteredAt = queued.call.queue_entered_at;
  const answered = engine.answerQueued("agt_maya", callId);
  const expiresAt = Date.parse(answered.call.stream_expires_at);

  // Nobody accepted streaming_start: before 45 s the person keeps the call.
  assert.equal(engine.expireSoftphone(expiresAt - 1).expired.length, 0);
  assert.equal(snapshotCall(engine, callId).state, "agent_answered");

  // At 45 s the caller returns to the same place in line, the person is free.
  const expired = engine.expireSoftphone(expiresAt);
  assert.equal(expired.expired.length, 1);
  assert.equal(expired.expired[0].reason, "stream_timeout");
  const call = snapshotCall(engine, callId);
  assert.equal(call.state, "queued");
  assert.equal(call.queue_entered_at, enteredAt);
  assert.equal(call.stream_state, null);
  assert.equal(call.stream_expires_at, null);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "stream_failed");
});

test("a late streaming.failed from an earlier stream attempt never touches a talking call", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  ready(engine, "agt_luis");
  const queued = inbound(engine, { call_control_id: "cust-cc-f" });
  const callId = queued.call.id;
  const first = engine.answerQueued("agt_maya", callId);
  const firstCmd = first.call.stream_command_id;
  engine.onStreamStartAccepted(callId, firstCmd, Date.now(), "stream-old-attempt");
  const failed = engine.browserStreamFailed(callId, "connection_failed", {
    streamId: "stream-old-attempt",
  });
  assert.equal(failed.changed, true);

  const second = engine.answerQueued("agt_luis", callId);
  const secondCmd = second.commands.find((c) => c.type === "stream_start").commandId;
  engine.onStreamStartAccepted(callId, secondCmd, Date.now(), "stream-new-attempt");
  engine.onStreamStarted(callId);
  assert.equal(snapshotCall(engine, callId).state, "bridged");
  assert.equal(snapshotAgent(engine, "agt_luis").status, "Busy");

  // Late failure from the superseded first attempt changes nothing.
  const late = engine.browserStreamFailed(callId, "connection_failed", {
    streamId: "stream-old-attempt",
  });
  assert.equal(late.changed, false);
  assert.equal(snapshotCall(engine, callId).state, "bridged");
  assert.equal(snapshotCall(engine, callId).agent_id, "agt_luis");
  assert.equal(snapshotAgent(engine, "agt_luis").status, "Busy");

  // The current attempt's failure still gives up the call.
  const current = engine.browserStreamFailed(callId, "connection_failed", {
    streamId: "stream-new-attempt",
  });
  assert.equal(current.changed, true);
  assert.notEqual(snapshotCall(engine, callId).state, "bridged");
  assert.equal(snapshotAgent(engine, "agt_luis").status, "Available");
});

test("restart presence grace never offers new calls or dials, only protects a call already ringing", () => {
  const engine = makeEngine();
  const stale = Date.now() - 5 * 60 * 1000;
  engine.setBrowserPresence("agt_maya", { tab: "tab-maya", ready: true, mic: "granted", lastSeenMs: stale });
  engine.setPresenceGraceUntil(Date.now() + 60000);

  // Absent person (stale saved presence) is not offered a new incoming call.
  const queued = inbound(engine, { call_control_id: "cust-cc-g" });
  const offered = snapshotCall(engine, queued.call.id);
  assert.notEqual(offered.state, "agent_ringing");
  assert.equal(offered.offered_agent_id ?? null, null);
  offerWaiting(engine, Date.now());
  assert.notEqual(snapshotCall(engine, queued.call.id).state, "agent_ringing");

  // Absent person also cannot start a new outgoing call during grace.
  assert.throws(
    () => engine.startOutbound({ agentId: "agt_maya", destination: "+14155550199" }),
    (error) => error?.code === "SOFTPHONE_NOT_READY",
  );

  // A call already ringing for that person before the restart can still be answered.
  const live = makeEngine();
  live.setBrowserPresence("agt_maya", { tab: "tab-maya", ready: true, mic: "granted", lastSeenMs: Date.now() });
  const ringing = inbound(live, { call_control_id: "cust-cc-g2" });
  assert.equal(snapshotCall(live, ringing.call.id).state, "agent_ringing");
  live.setBrowserPresence("agt_maya", { tab: "tab-maya", ready: true, mic: "granted", lastSeenMs: stale });
  live.setPresenceGraceUntil(Date.now() + 60000);
  const answered = live.answerQueued("agt_maya", ringing.call.id);
  assert.equal(answered.call.state, "agent_answered");
});
