import test from "node:test";
import assert from "node:assert/strict";
import { createCallEngine } from "../lib/call-engine.mjs";
import { offerWaiting } from "./helpers/offer.mjs";
import { signRelayRequest } from "../lib/softphone.mjs";

function makeEngine() {
  return createCallEngine({ settings: { softphone: true, mode: "demo" } });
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

function connectedInbound(engine, agentId = "agt_maya") {
  ready(engine, agentId);
  const queued = inbound(engine);
  const callId = queued.call.id;
  engine.answerQueued(agentId, callId);
  engine.onStreamStarted(callId);
  return callId;
}

test("staff_lost opens a 45 s return window once and staff_connected closes it", () => {
  const engine = makeEngine();
  const callId = connectedInbound(engine);
  const lostAt = Date.parse("2026-12-23T16:00:00.000Z");
  const lost = engine.onStaffLost(callId, "agt_maya", lostAt);
  assert.equal(lost.changed, true);
  assert.equal(lost.commands.length, 0);
  const call = lost.call;
  assert.equal(call.state, "bridged");
  assert.equal(call.staff_lost_at, "2026-12-23T16:00:00.000Z");
  assert.equal(call.staff_reconnect_expires_at, "2026-12-23T16:00:45.000Z");
  assert.equal(lost.agent.softphone_notice.code, "browser_lost");
  assert.equal(lost.agent.softphone_notice.message, "Your browser lost the call. Reconnecting.");
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Busy");

  // A repeated lost event (relay retry or second socket close) never pushes
  // the 45 s deadline out.
  const repeat = engine.onStaffLost(callId, "agt_maya", lostAt);
  assert.equal(repeat.changed, false);
  assert.equal(repeat.call.staff_lost_at, "2026-12-23T16:00:00.000Z");
  assert.equal(repeat.call.staff_reconnect_expires_at, "2026-12-23T16:00:45.000Z");

  // ISO timestamps work too (the local stand-in relay sends them).
  const connected = engine.onStaffConnected(callId, "agt_maya", "2026-12-23T16:00:05.000Z");
  assert.equal(connected.changed, true);
  assert.equal(connected.call.staff_reconnect_expires_at, null);
  assert.equal(connected.call.staff_connected_at, "2026-12-23T16:00:05.000Z");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice, null);
  assert.equal(connected.call.state, "bridged");

  // A late connected event older than the last lost is ignored.
  const lostAgain = engine.onStaffLost(callId, "agt_maya", Date.parse("2026-12-23T16:00:10.000Z"));
  assert.equal(lostAgain.changed, true);
  const stale = engine.onStaffConnected(callId, "agt_maya", Date.parse("2026-12-23T16:00:09.000Z"));
  assert.equal(stale.changed, false);
  assert.ok(snapshotCall(engine, callId).staff_reconnect_expires_at);
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "browser_lost");

  // A lost event older than the last connected is ignored as well.
  const connectedAgain = engine.onStaffConnected(callId, "agt_maya", Date.parse("2026-12-23T16:00:15.000Z"));
  assert.equal(connectedAgain.changed, true);
  const staleLost = engine.onStaffLost(callId, "agt_maya", Date.parse("2026-12-23T16:00:14.000Z"));
  assert.equal(staleLost.changed, false);
  assert.equal(snapshotCall(engine, callId).staff_reconnect_expires_at, null);
});

test("staff_lost only applies to a connected browser call owned by that person", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const queued = inbound(engine);
  const callId = queued.call.id;
  // Ringing (offered but not answered) is not a connected call.
  assert.equal(engine.onStaffLost(callId, "agt_maya", Date.now()).changed, false);

  engine.answerQueued("agt_maya", callId);
  // Answered but the sound stream has not connected yet.
  assert.equal(engine.onStaffLost(callId, "agt_maya", Date.now()).changed, false);

  engine.onStreamStarted(callId);
  // Someone else's lost event must not touch Maya's call.
  assert.equal(engine.onStaffLost(callId, "agt_luis", Date.now()).changed, false);
  assert.equal(snapshotCall(engine, callId).staff_lost_at, null);
  // Unknown calls and unknown people are ignored.
  assert.equal(engine.onStaffLost("call-nope", "agt_maya", Date.now()).changed, false);
  assert.equal(engine.onStaffLost(callId, "agt_nobody", Date.now()).changed, false);
});

test("no return within 45 s puts an inbound caller at the front of the line and does not re-offer the old person first", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const callId = connectedInbound(engine, "agt_maya");
  // A second caller is already waiting in the same queue.
  const waiting = inbound(engine, { caller_number: "+14155550182", call_control_id: "cust-cc-2" });
  assert.equal(snapshotCall(engine, waiting.call.id).state, "queued");

  const lostAt = Date.now();
  engine.onStaffLost(callId, "agt_maya", lostAt);

  // Before the deadline nothing happens.
  const early = engine.expireSoftphone(lostAt + 44999);
  assert.equal(early.expired.length, 0);
  assert.equal(snapshotCall(engine, callId).state, "bridged");

  // Luis becomes ready before the deadline passes.
  ready(engine, "agt_luis");
  const expired = engine.expireSoftphone(lostAt + 45000);
  assert.equal(expired.expired.length, 1);
  const entry = expired.expired[0];
  assert.equal(entry.call_id, callId);
  assert.equal(entry.reason, "browser_lost_timeout");
  assert.equal(entry.previous_agent_id, "agt_maya");
  assert.equal(entry.next_agent_id, null);
  const mayaAtExpiry = snapshotAgent(engine, "agt_maya");
  assert.equal(mayaAtExpiry.softphone_notice.code, "browser_lost_timeout");
  assert.equal(mayaAtExpiry.softphone_notice.message, "Your browser lost the call. The caller is back in line.");
  offerWaiting(engine, lostAt + 45000);

  const call = snapshotCall(engine, callId);
  assert.equal(call.state, "agent_ringing");
  assert.equal(call.offered_agent_id, "agt_luis");
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(call.connected_at, null);
  assert.equal(call.staff_lost_at, null);
  assert.equal(call.staff_reconnect_expires_at, null);
  // waiting_since/queue_entered_at keep the returned caller's place without a
  // priority bump: it is offered first and the newer waiting caller is not.
  assert.ok(call.queue_entered_at <= snapshotCall(engine, waiting.call.id).queue_entered_at);
  // Maya is told plainly and is not offered the returned caller first; she
  // can still be offered the other waiting caller.
  assert.ok(call.avoid_agent_ids.includes("agt_maya"));
  // The relay is told to stop playing the old talk state.
  assert.ok(expired.commands.some((command) => command.type === "relay_control" && command.body.talk.length === 0));
  // The waiting caller is not offered the returned caller's old person.
  assert.notEqual(snapshotCall(engine, waiting.call.id).offered_agent_id, "agt_luis");
});

test("no return within 45 s and nobody else ready leaves the caller waiting, not offered back to the old person", () => {
  const engine = makeEngine();
  const callId = connectedInbound(engine, "agt_maya");
  const lostAt = Date.now();
  engine.onStaffLost(callId, "agt_maya", lostAt);
  const expired = engine.expireSoftphone(lostAt + 45000);
  assert.equal(expired.expired.length, 1);
  const call = snapshotCall(engine, callId);
  assert.equal(call.state, "queued");
  assert.equal(call.offered_agent_id, null);
  assert.equal(snapshotAgent(engine, "agt_maya").status, "Available");
  // A tick right after does not immediately hand the call back to Maya.
  const next = offerWaiting(engine, Date.now());
  assert.equal(snapshotCall(engine, callId).offered_agent_id, null);
  assert.equal(next.length, 0);
});

test("no return within 45 s ends an outbound call, hangs up the customer leg and frees the person", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const outbound = engine.startOutbound({ agentId: "agt_maya", destination: "+14155550127" });
  const callId = outbound.call.id;
  engine.onCustomerAnswered(callId, "cust-cc-out");
  engine.onStreamStarted(callId);
  assert.equal(snapshotCall(engine, callId).state, "bridged");

  const lostAt = Date.now();
  const lost = engine.onStaffLost(callId, "agt_maya", lostAt);
  assert.equal(lost.changed, true);
  const expired = engine.expireSoftphone(lostAt + 45000);
  assert.equal(expired.expired.length, 1);
  assert.equal(expired.expired[0].reason, "browser_lost_timeout");
  const call = snapshotCall(engine, callId);
  assert.equal(call.state, "ended");
  assert.ok(expired.commands.some((command) => command.type === "relay_control" && command.body.end === true));
  assert.ok(expired.commands.some((command) => command.type === "hangup" && command.callControlId === "cust-cc-out"));
  const maya = snapshotAgent(engine, "agt_maya");
  assert.equal(maya.status, "Available");
  assert.equal(maya.softphone_notice.code, "browser_lost_timeout");
  assert.equal(maya.softphone_notice.message, "Your browser lost the call. The call ended.");
});

test("relay events route staff_lost and staff_connected through the engine return window", async () => {
  const runtime = await import("./helpers/center-harness.mjs");
  const saved = {
    SOFTPHONE_RELAY_URL: process.env.SOFTPHONE_RELAY_URL,
    SOFTPHONE_RELAY_SECRET: process.env.SOFTPHONE_RELAY_SECRET,
    TELNYX_API_KEY: process.env.TELNYX_API_KEY,
    TELNYX_PUBLIC_KEY: process.env.TELNYX_PUBLIC_KEY,
  };
  const secret = "reload-test-relay-secret";
  process.env.SOFTPHONE_RELAY_URL = "ws://127.0.0.1:1";
  process.env.SOFTPHONE_RELAY_SECRET = secret;
  delete process.env.TELNYX_API_KEY;
  delete process.env.TELNYX_PUBLIC_KEY;
  try {
    await runtime.resetRuntimeForTests();
    await runtime.ensureRuntime();
    const engine = runtime.getEngine();
    assert.equal(engine.snapshot().settings.softphone, true);
    const callId = (
      await runtime.mutate((current) => {
        ready(current, "agt_maya");
        const queued = current.enqueueInbound({
          queue_id: "q_intake",
          caller_label: "Fictional caller",
          caller_number: "+14155550181",
          call_control_id: "cust-cc-runtime",
        });
        current.answerQueued("agt_maya", queued.call.id);
        current.onStreamStarted(queued.call.id);
        return { callId: queued.call.id };
      })
    ).callId;
    const lostAt = Date.parse("2026-12-23T17:00:00.000Z");

    const send = async (id, event, at) => {
      const rawBody = JSON.stringify({ id, room: callId, event, user: "agt_maya", at });
      const ts = Math.floor(Date.now() / 1000);
      const signed = signRelayRequest({ secret, timestamp: ts, rawBody });
      return runtime.handleSoftphoneRelayEvent({
        rawBody,
        timestamp: String(ts),
        signature: signed["x-cc-sig"],
      });
    };

    const lostResult = await send("evt-reload-lost-1", "staff_lost", lostAt);
    assert.equal(lostResult.duplicate, false);
    let call = engine.callById(callId);
    assert.equal(call.staff_lost_at, "2026-12-23T17:00:00.000Z");
    assert.equal(call.staff_reconnect_expires_at, "2026-12-23T17:00:45.000Z");
    assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "browser_lost");

    // A stale connected event older than the lost event is ignored.
    await send("evt-reload-conn-old", "staff_connected", lostAt - 1000);
    call = engine.callById(callId);
    assert.ok(call.staff_reconnect_expires_at);

    await send("evt-reload-conn-1", "staff_connected", lostAt + 5000);
    call = engine.callById(callId);
    assert.equal(call.staff_reconnect_expires_at, null);
    assert.equal(call.staff_connected_at, "2026-12-23T17:00:05.000Z");
    assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice, null);
    assert.equal(call.state, "bridged");
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await runtime.resetRuntimeForTests();
  }
});

test("pendingStaffReconnectChecks lists overdue connected browser calls; defer waits up to 30 s then acts", () => {
  const engine = makeEngine();
  const callId = connectedInbound(engine, "agt_maya");
  const lostAt = Date.parse("2026-12-23T18:00:00.000Z");
  engine.onStaffLost(callId, "agt_maya", lostAt);
  assert.deepEqual(engine.pendingStaffReconnectChecks(lostAt + 44999), []);
  const due = engine.pendingStaffReconnectChecks(lostAt + 45000);
  assert.equal(due.length, 1);
  assert.equal(due[0].call_id, callId);
  assert.equal(due[0].room, callId);
  assert.equal(due[0].agent_id, "agt_maya");
  assert.equal(due[0].return_at, "2026-12-23T18:00:45.000Z");

  const deferred = engine.deferStaffReconnect(callId, lostAt + 45000);
  assert.equal(deferred.changed, true);
  assert.equal(deferred.retryUntil, "2026-12-23T18:01:15.000Z");
  assert.equal(
    snapshotCall(engine, callId).staff_reconnect_retry_until,
    "2026-12-23T18:01:15.000Z",
  );
  // The next relay ask waits one second, then later ticks keep asking while
  // the extra window is open.
  assert.equal(engine.pendingStaffReconnectChecks(lostAt + 45999).length, 0);
  assert.equal(
    snapshotCall(engine, callId).staff_reconnect_next_check_at,
    "2026-12-23T18:00:46.000Z",
  );
  assert.equal(engine.pendingStaffReconnectChecks(lostAt + 50000).length, 1);
  // A second failed ask advances the next check but never extends the window.
  const again = engine.deferStaffReconnect(callId, lostAt + 50000);
  assert.equal(again.changed, true);
  assert.equal(
    snapshotCall(engine, callId).staff_reconnect_retry_until,
    "2026-12-23T18:01:15.000Z",
  );
  assert.equal(
    snapshotCall(engine, callId).staff_reconnect_next_check_at,
    "2026-12-23T18:00:51.000Z",
  );
  // The deadline itself does not take the call while the relay check waits.
  const kept = engine.expireSoftphone(lostAt + 60000);
  assert.equal(kept.expired.length, 0);
  assert.equal(snapshotCall(engine, callId).state, "bridged");
  // When the retry window ends the check stops and the caller returns.
  assert.deepEqual(engine.pendingStaffReconnectChecks(lostAt + 75000), []);
  const expired = engine.expireSoftphone(lostAt + 75001);
  assert.equal(expired.expired.length, 1);
  assert.equal(expired.expired[0].reason, "browser_lost_timeout");
  const call = snapshotCall(engine, callId);
  assert.equal(call.staff_reconnect_retry_until, null);
  assert.equal(call.staff_reconnect_expires_at, null);
});

test("onStaffConnected clears both the return deadline and the relay retry window", () => {
  const engine = makeEngine();
  const callId = connectedInbound(engine, "agt_maya");
  const lostAt = Date.parse("2026-12-23T18:00:00.000Z");
  engine.onStaffLost(callId, "agt_maya", lostAt);
  engine.deferStaffReconnect(callId, lostAt + 45000);
  assert.equal(
    snapshotCall(engine, callId).staff_reconnect_retry_until,
    "2026-12-23T18:01:15.000Z",
  );
  const connected = engine.onStaffConnected(callId, "agt_maya", lostAt + 50000);
  assert.equal(connected.changed, true);
  const call = snapshotCall(engine, callId);
  assert.equal(call.staff_reconnect_expires_at, null);
  assert.equal(call.staff_reconnect_retry_until, null);
  assert.equal(call.staff_connected_at, "2026-12-23T18:00:50.000Z");
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice, null);
  assert.deepEqual(engine.pendingStaffReconnectChecks(lostAt + 60000), []);
  assert.equal(engine.expireSoftphone(lostAt + 80000).expired.length, 0);
  assert.equal(snapshotCall(engine, callId).state, "bridged");
});

test("a call ended during the reload gap is never resurrected by the return window", () => {
  const engine = makeEngine();
  const callId = connectedInbound(engine, "agt_maya");
  const lostAt = Date.parse("2026-12-23T18:00:00.000Z");
  engine.onStaffLost(callId, "agt_maya", lostAt);
  const ended = engine.hangup(callId, { actor: "caller", reason: "caller_hangup" });
  assert.equal(ended.call.state, "ended");
  assert.deepEqual(engine.pendingStaffReconnectChecks(lostAt + 45000), []);
  const expired = engine.expireSoftphone(lostAt + 45000);
  assert.equal(expired.expired.length, 0);
  const call = snapshotCall(engine, callId);
  assert.equal(call.state, "ended");
  assert.equal(call.staff_reconnect_retry_until, null);
  assert.equal(snapshotAgent(engine, "agt_maya").softphone_notice.code, "caller_hangup");
});

test("pendingStaffReconnectChecks ignores unconnected calls and disabled softphone", () => {
  const engine = makeEngine();
  ready(engine, "agt_maya");
  const queued = inbound(engine);
  const callId = queued.call.id;
  engine.answerQueued("agt_maya", callId);
  // Answered but not connected yet: no staff reconnect window exists.
  assert.deepEqual(engine.pendingStaffReconnectChecks(Date.now() + 60000), []);
  engine.onStreamStarted(callId);
  engine.onStaffLost(callId, "agt_maya", Date.now());
  assert.equal(engine.pendingStaffReconnectChecks(Date.now() + 45000).length, 1);
  engine.updateSettings({ softphone: false });
  assert.deepEqual(engine.pendingStaffReconnectChecks(Date.now() + 45000), []);
  assert.equal(engine.deferStaffReconnect("call-nope", Date.now()).changed, false);
});
