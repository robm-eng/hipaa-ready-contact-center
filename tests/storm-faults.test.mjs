import test from "node:test";
import assert from "node:assert/strict";
import { openWorld, CALLERS } from "./storm/world.mjs";

async function withWorld(seed, fn) {
  const world = await openWorld({ seed });
  try {
    await fn(world);
  } finally {
    await world.close();
  }
}

async function ringing(world, from = CALLERS[0]) {
  await world.ready("agt_maya");
  const inbound = await world.inbound({ from });
  const callId = await world.callIdForControl(inbound.call_control_id);
  await world.press(inbound.call_control_id, "1");
  return { inbound, callId };
}

async function bridged(world, from = CALLERS[0]) {
  const started = await ringing(world, from);
  await world.answer("agt_maya", started.callId);
  return started;
}

function countHistory(history, callId) {
  return history.filter((entry) => entry.id === callId).length;
}

function telnyxAttempts(world, action) {
  return world
    .sentCommands()
    .filter((entry) => entry.kind === "telnyx" && entry.action === action);
}

test("storm faults seed 21: webhook twice on DTMF and hangup stays idempotent", async () => {
  await withWorld(21, async (world) => {
    await world.ready("agt_maya");
    const inbound = await world.inbound({ from: CALLERS[0] });
    const callId = await world.callIdForControl(inbound.call_control_id);
    assert.equal(world.faultWebhook("twice", { eventType: "call.dtmf.received" }), true);
    await world.press(inbound.call_control_id, "1");
    let call = (await world.read())[`call:${callId}`];
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.queue_id, "q_intake");
    await world.answer("agt_maya", callId);
    assert.equal(world.faultWebhook("twice", { eventType: "call.hangup" }), true);
    await world.callerHangup(inbound.call_control_id);
    call = (await world.read())[`call:${callId}`];
    assert.equal(call.state, "ended");
    await world.dispose(callId, { disposition: "Resolved" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
  });
});

test("storm faults seed 22: lost hangup webhook is recovered by the 10 minute drain", async () => {
  await withWorld(22, async (world) => {
    const { inbound, callId } = await bridged(world);
    assert.equal(world.faultWebhook("lost", { eventType: "call.hangup" }), true);
    await world.callerHangup(inbound.call_control_id);
    assert.equal((await world.read())[`call:${callId}`]?.state, "bridged");
    const { history, records } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
    assert.equal(records[`call:${callId}`], undefined);
    assert.notEqual(records["agent:agt_maya"]?.status, "Busy");
  });
});

test("storm faults seed 23: late hangup webhook arrives after History and leaves no deadline", async () => {
  await withWorld(23, async (world) => {
    const { callId } = await bridged(world);
    assert.equal(world.faultWebhook("late", { eventType: "call.hangup", ms: 3000 }), true);
    await world.hangup(callId);
    assert.equal((await world.read())[`call:${callId}`]?.state, "ended");
    await world.dispose(callId, { disposition: "Resolved" });
    assert.equal((await world.history()).length, 1);
    const { history, records } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
    assert.equal(records[`call:${callId}`], undefined);
  });
});

test("storm faults seed 24: swapped DTMF webhooks are applied in arrival order", async () => {
  await withWorld(24, async (world) => {
    await world.ready("agt_maya");
    const inbound = await world.inbound({ from: CALLERS[0] });
    const callId = await world.callIdForControl(inbound.call_control_id);
    assert.equal(world.faultWebhook("swap", { eventType: "call.dtmf.received" }), true);
    world.fake.pressDigits(inbound.call_control_id, "1");
    world.fake.pressDigits(inbound.call_control_id, "2");
    await world.pump();
    let call = (await world.read())[`call:${callId}`];
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.queue_id, "q_referral", "digit 2 arrived first and won the menu");
    await world.answer(call.agent_id, callId);
    await world.hangup(callId);
    await world.dispose(callId, { disposition: "Resolved" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
  });
});

test("storm faults seed 25: 500 on hangup retries the same command_id", async () => {
  await withWorld(25, async (world) => {
    const { callId } = await bridged(world);
    assert.equal(world.faultTelnyx("500", { pathIncludes: "/actions/hangup" }), true);
    const error = await world.hangup(callId).catch((caught) => caught);
    assert.ok(error instanceof Error, "the failed command surfaces an error");
    await world.drain({ minutes: 10 });
    assert.equal((await world.read())[`call:${callId}`]?.state, "ended");
    await world.dispose(callId, { disposition: "Resolved" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
    const attempts = telnyxAttempts(world, "hangup");
    assert.equal(attempts[0].status, 500);
    assert.ok(attempts.some((entry) => entry.status === 200));
    assert.equal(new Set(attempts.map((entry) => entry.commandId)).size, 1);
  });
});

test("storm faults seed 26: 429 on hangup waits for Retry-After then resends same command_id", async () => {
  await withWorld(26, async (world) => {
    const { callId } = await bridged(world);
    assert.equal(
      world.faultTelnyx("429", { pathIncludes: "/actions/hangup", retryAfter: "1" }),
      true,
    );
    const error = await world.hangup(callId).catch((caught) => caught);
    assert.ok(error instanceof Error, "the rate-limited command surfaces an error");
    await world.drain({ minutes: 10 });
    assert.equal((await world.read())[`call:${callId}`]?.state, "ended");
    await world.dispose(callId, { disposition: "Resolved" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
    const attempts = telnyxAttempts(world, "hangup");
    assert.equal(attempts[0].status, 429);
    const retry = attempts.find((entry) => entry.status === 200);
    assert.ok(retry);
    assert.equal(retry.commandId, attempts[0].commandId);
    assert.ok(retry.at - attempts[0].at >= 1000, "retry waited for Retry-After");
  });
});

test("storm faults seed 27: 422 90018 hangup is treated as already ended", async () => {
  await withWorld(27, async (world) => {
    const { callId } = await bridged(world);
    assert.equal(world.faultTelnyx("422-90018", { pathIncludes: "/actions/hangup" }), true);
    await world.hangup(callId);
    assert.equal((await world.read())[`call:${callId}`]?.state, "ended");
    await world.dispose(callId, { disposition: "Resolved" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
    const attempts = telnyxAttempts(world, "hangup");
    assert.equal(attempts.length, 1);
    assert.equal(attempts[0].status, 422);
  });
});

test("storm faults seed 28: no response on hangup retries same command_id", async () => {
  await withWorld(28, async (world) => {
    const { callId } = await bridged(world);
    assert.equal(world.faultTelnyx("noAnswer", { pathIncludes: "/actions/hangup" }), true);
    const error = await world.hangup(callId).catch((caught) => caught);
    assert.ok(error instanceof Error, "the unanswered command surfaces an error");
    await world.drain({ minutes: 10 });
    assert.equal((await world.read())[`call:${callId}`]?.state, "ended");
    await world.dispose(callId, { disposition: "Resolved" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
    const attempts = telnyxAttempts(world, "hangup");
    assert.equal(attempts[0].status, 0);
    const retry = attempts.find((entry) => entry.status === 200);
    assert.ok(retry);
    assert.equal(retry.commandId, attempts[0].commandId);
  });
});

test("storm faults seed 29: relay away during answer recovers and drains", async () => {
  await withWorld(29, async (world) => {
    const { callId } = await ringing(world);
    assert.equal(world.faultRelayAway({ ms: 2000 }), true);
    const answerError = await world.answer("agt_maya", callId).catch((caught) => caught);
    assert.ok(answerError instanceof Error, "relay failure surfaces on answer");
    assert.equal((await world.read())[`call:${callId}`]?.state, "bridged");
    const hangupError = await world.hangup(callId).catch((caught) => caught);
    assert.ok(hangupError instanceof Error, "relay failure surfaces on hangup");
    await world.dispose(callId, { disposition: "Resolved" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
    const kinds = world
      .sentCommands()
      .filter((entry) => entry.kind === "relay" || entry.kind === "relay_away")
      .map((entry) => entry.kind);
    assert.ok(kinds.includes("relay_away"), "the relay refused at least one control");
    assert.equal(kinds.at(-1), "relay", "a relay control succeeded after recovery");
  });
});

test("storm faults seed 30: close and reopen on the same storage keeps live and queued calls", async () => {
  await withWorld(30, async (world) => {
    await world.ready("agt_maya");
    const first = await world.inbound({ from: CALLERS[0] });
    const firstId = await world.callIdForControl(first.call_control_id);
    await world.press(first.call_control_id, "1");
    await world.answer("agt_maya", firstId);
    const second = await world.inbound({ from: CALLERS[1] });
    const secondId = await world.callIdForControl(second.call_control_id);
    await world.press(second.call_control_id, "1");
    assert.equal((await world.read())[`call:${secondId}`]?.state, "queued");

    await world.faultRestart();

    let records = await world.read();
    assert.equal(records[`call:${firstId}`]?.state, "bridged");
    assert.equal(records[`call:${secondId}`]?.state, "queued");
    await world.hangup(firstId);
    await world.dispose(firstId, { disposition: "Resolved" });
    records = await world.read();
    if (records[`call:${secondId}`]?.state !== "agent_ringing") await world.tick();
    records = await world.read();
    assert.equal(records[`call:${secondId}`]?.state, "agent_ringing");
    assert.equal(records[`call:${secondId}`]?.agent_id, "agt_maya");
    await world.answer("agt_maya", secondId);
    await world.hangup(secondId);
    await world.dispose(secondId, { disposition: "Resolved" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, firstId), 1);
    assert.equal(countHistory(history, secondId), 1);
    assert.equal(history.length, 2);
  });
});

test("storm faults seed 31: same press twice does not double-queue or lose the call", async () => {
  await withWorld(31, async (world) => {
    await world.ready("agt_maya");
    const inbound = await world.inbound({ from: CALLERS[0] });
    const callId = await world.callIdForControl(inbound.call_control_id);
    assert.equal(await world.doublePress(inbound.call_control_id, "1"), true);
    const call = (await world.read())[`call:${callId}`];
    assert.equal(call.state, "agent_ringing");
    assert.equal(call.queue_id, "q_intake");
    assert.equal((await world.activeCalls()).length, 1);
    await world.answer("agt_maya", callId);
    await world.hangup(callId);
    await world.dispose(callId, { disposition: "Resolved" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
  });
});

test("storm faults seed 32: two agents answer the same call at once; one owns it", async () => {
  await withWorld(32, async (world) => {
    await world.ready("agt_maya");
    await world.ready("agt_luis");
    const inbound = await world.inbound({ from: CALLERS[0] });
    const callId = await world.callIdForControl(inbound.call_control_id);
    await world.press(inbound.call_control_id, "1");
    const results = await world.twoAnswer(callId, ["agt_maya", "agt_luis"]);
    assert.ok(Array.isArray(results) && results.length === 2);
    const winners = results.filter((item) => item.ok && (item.failures?.length ?? 0) === 0);
    assert.equal(winners.length, 1, "exactly one agent answered the call");
    const loser = results.find((item) => !item.ok || (item.failures?.length ?? 0) > 0);
    assert.ok(loser, "the other agent was refused");
    assert.ok(loser.error || loser.failures?.length > 0);
    const call = (await world.read())[`call:${callId}`];
    assert.equal(call.state, "bridged");
    assert.ok(call.agent_id);
    const activeAgentLegs = Object.values(await world.read()).filter(
      (item) =>
        item &&
        item.leg_role === "agent" &&
        item.work_item_id === callId &&
        item.state !== "ended",
    );
    assert.equal(activeAgentLegs.length, 1);
    await world.hangup(callId);
    await world.dispose(callId, { disposition: "Resolved", agentId: call.agent_id });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
  });
});

test("storm faults seed 34: a call-targeted telnyx fault leaves another call's hangup alone", async () => {
  await withWorld(34, async (world) => {
    await world.ready("agt_maya");
    await world.agentOn("agt_luis");
    const first = await world.inbound({ from: CALLERS[0] });
    const second = await world.inbound({ from: CALLERS[1] });
    await world.press(first.call_control_id, "1");
    await world.press(second.call_control_id, "2");
    const firstId = await world.callIdForControl(first.call_control_id);
    const secondId = await world.callIdForControl(second.call_control_id);
    await world.answer("agt_maya", firstId);
    await world.tick();
    const records = await world.read();
    const secondCall = records[`call:${secondId}`];
    assert.equal(secondCall.state, "agent_ringing");
    assert.ok(secondCall.agent_id, "second call offered to another agent");
    await world.answer(secondCall.agent_id, secondId);
    assert.equal(
      world.faultTelnyx("500", {
        pathIncludes: "/actions/hangup",
        callControlId: first.call_control_id,
      }),
      true,
    );
    await world.hangup(secondId);
    assert.equal((await world.read())[`call:${secondId}`].state, "ended");
    const error = await world.hangup(firstId).catch((caught) => caught);
    assert.ok(error instanceof Error, "the faulted call surfaces the injected failure");
  });
});

test("storm faults seed 33: chance zero arms no fault and chance one arms it", async () => {
  await withWorld(33, async (world) => {
    assert.equal(world.faultWebhook("lost", { eventType: "call.hangup", chance: 0 }), false);
    assert.equal(world.faultTelnyx("500", { chance: 0 }), false);
    assert.equal(world.faultRelayAway({ chance: 0 }), false);
    assert.equal(world.faultWebhook("twice", { eventType: "call.dtmf.received", chance: 1 }), true);
    assert.equal(world.faultTelnyx("500", { chance: 1, times: 1 }), true);
    assert.equal(world.fake.faults.length, 1);
    assert.equal(world.faultRelayAway({ chance: 1, ms: 500 }), true);
  });
});
