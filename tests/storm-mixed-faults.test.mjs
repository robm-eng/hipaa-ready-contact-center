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

async function bridged(world, agentId = "agt_maya", from = CALLERS[0]) {
  await world.ready(agentId);
  await world.agentOn(agentId);
  const inbound = await world.inbound({ from });
  const callId = await world.callIdForControl(inbound.call_control_id);
  await world.press(inbound.call_control_id, "1");
  await world.answer(agentId, callId);
  assert.equal((await world.read())[`call:${callId}`]?.state, "bridged");
  return { inbound, callId };
}

function countHistory(history, callId) {
  return history.filter((entry) => entry.id === callId).length;
}

test("storm mixed seed 41: sender stops between send and mark, resends same command_id", async () => {
  await withWorld(41, async (world) => {
    const { callId } = await bridged(world);
    assert.equal(world.faultSenderStop({ callId, action: "hangup" }), true);
    const error = await world.hangup(callId).catch((caught) => caught);
    assert.equal(error?.code, "TELNYX_TIMEOUT");
    assert.equal(world.faultExplains({ callId }), true);
    assert.equal(world.faultExplains({ callId: "call_other" }), false);
    await world.pump();
    const attempts = world
      .sentCommands()
      .filter((entry) => entry.kind === "telnyx" && entry.action === "hangup");
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].status, 0);
    assert.equal(attempts[0].crashed, true);
    assert.equal(attempts[1].status, 200);
    assert.equal(attempts[0].commandId, attempts[1].commandId);
    assert.ok(world.sentCommands().some((entry) => entry.kind === "sender_restart"));
    assert.ok(
      world.fake.commands.some(
        (entry) =>
          entry.type === "duplicate_ignored" &&
          entry.body?.command_id === attempts[0].commandId,
      ),
      "the fake Telnyx saw the repeated command_id and ignored the duplicate",
    );
    await world.dispose(callId, { disposition: "Resolved", agentId: "agt_maya" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
  });
});

test("storm mixed seed 42: relay room restart replays the current room body", async () => {
  await withWorld(42, async (world) => {
    const { callId } = await bridged(world);
    const beforeEntry = world.relay.lastFor(callId);
    assert.deepEqual(beforeEntry?.body?.talk, ["agt_maya"]);
    const restarted = await world.restartRelayRoom(callId);
    assert.notEqual(restarted, beforeEntry, "a new room body went out after restart");
    assert.deepEqual(restarted?.body?.talk, ["agt_maya"]);
    assert.equal((await world.read())[`call:${callId}`]?.state, "bridged");
    await world.hangup(callId);
    await world.dispose(callId, { disposition: "Resolved", agentId: "agt_maya" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
  });
});

test("storm mixed seed 43: relay away targeted at one room leaves another call alone", async () => {
  await withWorld(43, async (world) => {
    const first = await bridged(world, "agt_maya", CALLERS[0]);
    const second = await bridged(world, "agt_luis", CALLERS[1]);
    assert.equal(world.faultRelayAway({ room: first.callId, ms: 1000 }), true);
    const failed = await world.hold(first.callId).catch((caught) => caught);
    assert.ok(failed instanceof Error);
    assert.equal(world.faultExplains({ callId: first.callId }), true);
    assert.equal(world.faultExplains({ callId: second.callId }), false);
    // Hold is saved held at once; a transient relay outage retries the row in
    // the background instead of undoing the confirmed hold.
    assert.equal((await world.read())[`call:${first.callId}`]?.state, "held");
    await world.hold(second.callId);
    assert.equal((await world.read())[`call:${second.callId}`]?.state, "held");
    await world.advance(1000);
    await world.pump();
    await world.hold(first.callId);
    assert.equal((await world.read())[`call:${first.callId}`]?.state, "held");
    await world.hangup(first.callId);
    await world.hangup(second.callId);
    await world.dispose(first.callId, { disposition: "Resolved", agentId: "agt_maya" });
    await world.dispose(second.callId, { disposition: "Resolved", agentId: "agt_luis" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, first.callId), 1);
    assert.equal(countHistory(history, second.callId), 1);
  });
});

test("storm mixed seed 44: signing out during a call ends only the session", async () => {
  await withWorld(44, async (world) => {
    const staff = await world.signInStaff({ staffId: "agt_maya", role: "agent" });
    const { callId } = await bridged(world);
    const out = await world.signOutSession(staff.sessionId);
    assert.equal(out?.ok, true);
    const records = await world.read();
    assert.ok(records[`session:${staff.sessionId}`]?.revoked_at);
    const call = records[`call:${callId}`];
    assert.equal(call.state, "bridged");
    assert.equal(call.agent_id, "agt_maya");
    await world.hangup(callId);
    await world.dispose(callId, { disposition: "Resolved", agentId: "agt_maya" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, callId), 1);
  });
});

test("storm mixed seed 45: demoting a supervisor during a call drops supervision only", async () => {
  const previousSupervision = process.env.CC_SUPERVISION;
  process.env.CC_SUPERVISION = "1";
  try {
    await withWorld(45, async (world) => {
      let personId = (await world.personForStaff("agt_luis"))?.id ?? null;
      if (personId) {
        const existing = (await world.read())[`person:${personId}`];
        if (existing?.role !== "supervisor") await world.setPersonRole(personId, "supervisor");
      } else {
        personId = await world.addPerson({
          username: "storm.supervisor.45",
          staffId: "agt_luis",
          role: "supervisor",
        });
      }
      assert.ok(personId);
      const supervisor = await world.signInStaff({ staffId: "agt_luis", role: "supervisor" });
      const { callId } = await bridged(world);
      await world.supervise("listen", callId, "agt_luis", { sessionId: supervisor.sessionId });
      let call = (await world.read())[`call:${callId}`];
      assert.ok(call.supervision.some((entry) => entry.supervisor_id === "agt_luis" && entry.mode === "listen"));
      assert.ok(world.relay.lastFor(callId)?.body?.listen?.includes("agt_luis"));
      const changed = await world.setPersonRole(personId, "agent");
      assert.deepEqual(changed.dropped_supervision_ids, ["agt_luis"]);
      call = (await world.read())[`call:${callId}`];
      assert.equal(call.state, "bridged");
      assert.equal(call.agent_id, "agt_maya");
      assert.equal((call.supervision ?? []).some((entry) => entry.supervisor_id === "agt_luis"), false);
      assert.ok(!(world.relay.lastFor(callId)?.body?.listen ?? []).includes("agt_luis"));
      await world.hangup(callId);
      await world.dispose(callId, { disposition: "Resolved", agentId: "agt_maya" });
      const { history } = await world.drainAndCheck({ minutes: 10 });
      assert.equal(countHistory(history, callId), 1);
    });
  } finally {
    if (previousSupervision === undefined) delete process.env.CC_SUPERVISION;
    else process.env.CC_SUPERVISION = previousSupervision;
  }
});

test("storm mixed seed 46: closing a line or lowering its limit leaves waiting callers queued", async () => {
  await withWorld(46, async (world) => {
    await world.ready("agt_maya");
    await world.agentOff("agt_maya");
    const waiting = await world.inbound({ from: CALLERS[0] });
    const waitingId = await world.callIdForControl(waiting.call_control_id);
    await world.press(waiting.call_control_id, "1");
    let records = await world.read();
    assert.equal(records[`call:${waitingId}`]?.state, "queued");
    assert.equal(records[`call:${waitingId}`]?.queue_id, "q_intake");

    await world.closeLine("q_intake");
    const closed = await world.inbound({ from: CALLERS[1] });
    const closedId = await world.callIdForControl(closed.call_control_id);
    await world.press(closed.call_control_id, "1");
    records = await world.read();
    assert.equal(records[`call:${closedId}`]?.line_result, "line_closed");
    assert.equal(records[`call:${closedId}`]?.queue_id, null);
    assert.equal(records[`call:${waitingId}`]?.state, "queued");
    assert.equal(records[`call:${waitingId}`]?.queue_id, "q_intake");
    await world.callerHangup(closed.call_control_id);

    await world.saveLineSettings("q_intake", { business_hours: null });
    await world.lowerLineLimit("q_intake", 0);
    const full = await world.inbound({ from: CALLERS[2] });
    const fullId = await world.callIdForControl(full.call_control_id);
    await world.press(full.call_control_id, "1");
    records = await world.read();
    assert.equal(records[`call:${fullId}`]?.line_result, "line_full");
    assert.equal(records[`call:${fullId}`]?.queue_id, null);
    assert.equal(records[`call:${waitingId}`]?.state, "queued");
    await world.callerHangup(full.call_control_id);

    await world.lowerLineLimit("q_intake", null);
    await world.agentOn("agt_maya");
    await world.tick();
    records = await world.read();
    assert.equal(records[`call:${waitingId}`]?.state, "agent_ringing");
    assert.equal(records[`call:${waitingId}`]?.agent_id, "agt_maya");
    await world.answer("agt_maya", waitingId);
    await world.hangup(waitingId);
    await world.dispose(waitingId, { disposition: "Resolved", agentId: "agt_maya" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, waitingId), 1);
    assert.equal(countHistory(history, closedId), 1);
    assert.equal(countHistory(history, fullId), 1);
  });
});

test("storm mixed seed 47: faultExplains only accepts faults armed for that call", async () => {
  await withWorld(47, async (world) => {
    const first = await bridged(world, "agt_maya", CALLERS[0]);
    world.faultTelnyx("500", { pathIncludes: "/actions/hangup" });
    const broadError = await world.hangup(first.callId).catch((caught) => caught);
    assert.ok(broadError instanceof Error);
    assert.equal(world.faultExplains({ callId: first.callId }), false);
    await world.drain({ minutes: 10 });
    await world.dispose(first.callId, { disposition: "Resolved", agentId: "agt_maya" });

    const second = await bridged(world, "agt_luis", CALLERS[1]);
    world.faultTelnyx("500", { pathIncludes: "/actions/hangup", callId: second.callId });
    const targetedError = await world.hangup(second.callId).catch((caught) => caught);
    assert.ok(targetedError instanceof Error);
    assert.equal(world.faultExplains({ callId: second.callId }), true);
    assert.equal(world.faultExplains({ callId: first.callId }), false);
    await world.drain({ minutes: 10 });
    await world.dispose(second.callId, { disposition: "Resolved", agentId: "agt_luis" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    assert.equal(countHistory(history, first.callId), 1);
    assert.equal(countHistory(history, second.callId), 1);
  });
});
