import test from "node:test";
import assert from "node:assert/strict";
import { openWorld, CALLERS } from "./storm/world.mjs";

function callOf(records, callId) {
  return records[`call:${callId}`] ?? records[`history:${callId}`]?.call ?? null;
}

test("storm actions: menu keys route, invalid key re-offers, and agents on/off", async () => {
  const world = await openWorld({ seed: 2 });
  try {
    await world.agentOff("agt_maya");

    const first = await world.inbound({ from: CALLERS[0] });
    let [entry] = await world.activeCalls();
    const firstId = entry.key.slice("call:".length);
    await world.press(first.call_control_id, "9");
    entry = (await world.activeCalls()).find((item) => item.call.id === firstId);
    assert.equal(entry.call.state, "ivr", "invalid key keeps the menu open");
    await world.press(first.call_control_id, "2");
    entry = (await world.activeCalls()).find((item) => item.call.id === firstId);
    assert.equal(entry.call.state, "queued");
    assert.equal(entry.call.queue_id, "q_referral");
    await world.callerHangup(first.call_control_id);
    let records = await world.read();
    assert.equal(
      (await world.activeCalls()).some((item) => item.call.id === firstId),
      false,
      "caller hangup clears the queued call",
    );

    const second = await world.inbound({ from: CALLERS[1] });
    entry = (await world.activeCalls()).find((item) => item.call.id !== firstId);
    const secondId = entry.key.slice("call:".length);
    await world.press(second.call_control_id, "3");
    entry = (await world.activeCalls()).find((item) => item.call.id === secondId);
    assert.equal(entry.call.queue_id, "q_triage");
    await world.callerHangup(second.call_control_id);

    const third = await world.inbound({ from: CALLERS[2] });
    entry = (await world.activeCalls()).find((item) => item.key.startsWith("call:"));
    const thirdId = entry.key.slice("call:".length);
    await world.press(third.call_control_id, "1");
    entry = (await world.activeCalls()).find((item) => item.call.id === thirdId);
    assert.equal(entry.call.queue_id, "q_intake");
    assert.equal(entry.call.state, "queued");

    await world.agentOn("agt_maya");
    records = await world.read();
    assert.equal(callOf(records, thirdId).state, "agent_ringing");
    assert.equal(callOf(records, thirdId).agent_id, "agt_maya");
    await world.answer("agt_maya", thirdId);
    records = await world.read();
    assert.equal(callOf(records, thirdId).state, "bridged");
    await world.hangup(thirdId);
    records = await world.read();
    assert.equal(callOf(records, thirdId).state, "ended");
  } finally {
    await world.close();
  }
});

test("storm actions: hold silences the caller until unhold", async () => {
  const world = await openWorld({ seed: 3 });
  try {
    const inbound = await world.inbound({ from: CALLERS[0] });
    await world.press(inbound.call_control_id, "1");
    const [entry] = await world.activeCalls();
    const callId = entry.key.slice("call:".length);
    await world.answer("agt_maya", callId);
    let records = await world.read();
    assert.equal(callOf(records, callId).state, "bridged");

    await world.hold(callId);
    records = await world.read();
    assert.equal(callOf(records, callId).state, "held");
    let body = world.relay.lastFor(callId)?.body;
    assert.equal(body?.hold, true);
    assert.deepEqual(body?.talk ?? [], []);

    await world.unhold(callId);
    records = await world.read();
    assert.equal(callOf(records, callId).state, "bridged");
    body = world.relay.lastFor(callId)?.body;
    assert.equal(body?.hold, false);
    assert.ok((body?.talk ?? []).length > 0, "unhold puts the staff back in talk");

    await world.mute(callId, true);
    await world.mute(callId, false);
    await world.hangup(callId);
    records = await world.read();
    assert.equal(callOf(records, callId).state, "ended");
  } finally {
    await world.close();
  }
});

test("storm actions: colleague transfer hands off the call to Luis", async () => {
  const world = await openWorld({ seed: 4 });
  try {
    const inbound = await world.inbound({ from: CALLERS[0] });
    await world.press(inbound.call_control_id, "1");
    let [entry] = await world.activeCalls();
    const callId = entry.key.slice("call:".length);
    await world.answer("agt_maya", callId);
    await world.agentOn("agt_luis");

    await world.transferStart(callId, "agt_maya", {
      kind: "agent",
      id: "agt_luis",
      label: "Luis Ortega",
    });
    let records = await world.read();
    let call = callOf(records, callId);
    assert.equal(call.state, "transferring");
    assert.equal(call.transfer.to, "agt_luis");
    const transferId = call.transfer.id;

    await world.transferAnswer(callId, "agt_luis", transferId);
    await world.transferUserLive(callId, "agt_luis", transferId);
    records = await world.read();
    call = callOf(records, callId);
    assert.equal(call.agent_id, "agt_luis");
    assert.equal(call.state, "bridged");
    const body = world.relay.lastFor(callId)?.body;
    assert.equal(body?.hold, false);
    assert.deepEqual(body?.talk ?? [], ["agt_luis"]);

    const [mayaPart, luisPart] = call.parts;
    await world.transferHangUp(callId, "agt_luis");
    records = await world.read();
    call = callOf(records, callId);
    assert.equal(call.state, "ended");
    assert.equal(world.relay.lastFor(callId)?.body?.end, true);
    await world.transferSaveOutcome(callId, "agt_maya", mayaPart.id, "Resolved");
    await world.transferSaveOutcome(callId, "agt_luis", luisPart.id, "Follow-up booked");
    await world.pump();
    const history = await world.history();
    const historyEntry = history.find((item) => item.id === callId);
    assert.ok(historyEntry, "finished transfer call is in History");
    assert.equal(historyEntry.call.disposition, "Follow-up booked");
  } finally {
    await world.close();
  }
});

test("storm actions: outside transfer answers, hears first sound and finishes", async () => {
  const world = await openWorld({ seed: 5 });
  try {
    const inbound = await world.inbound({ from: CALLERS[0] });
    await world.press(inbound.call_control_id, "1");
    let [entry] = await world.activeCalls();
    const callId = entry.key.slice("call:".length);
    await world.answer("agt_maya", callId);

    await world.transferStart(callId, "agt_maya", {
      kind: "outside",
      id: "+12127654321",
      label: "Dr. Outside",
    });
    let records = await world.read();
    let call = callOf(records, callId);
    const legId = call.transfer.outside_leg_id;
    const leg = records[`leg:${legId}`];
    assert.ok(leg?.call_control_id, "outside leg got a control id from the fake dial");
    assert.deepEqual(world.relay.lastFor(callId)?.body?.talk ?? [], []);

    world.fake.simulateAnswer(leg.call_control_id);
    await world.pump();
    records = await world.read();
    call = callOf(records, callId);
    assert.equal(call.transfer.outside_answered, true);

    await world.relayEventPumped("outside_sound", callId, {});
    records = await world.read();
    call = callOf(records, callId);
    assert.equal(call.transfer.state, "outside_live");
    assert.equal(call.state, "transferred");
    let body = world.relay.lastFor(callId)?.body;
    assert.equal(body?.hold, false);
    assert.deepEqual(body?.talk ?? [], ["@outside"]);

    await world.transferUserLive(callId, "@outside", call.transfer.id);
    records = await world.read();
    call = callOf(records, callId);
    const partId = call.parts[0].id;
    assert.equal(call.parts[0].end_reason, "outside");

    await world.callerHangup(inbound.call_control_id);
    await world.transferSaveOutcome(callId, "agt_maya", partId, "Follow up");
    await world.pump();
    records = await world.read();
    assert.equal(callOf(records, callId), null);
    const history = await world.history();
    assert.equal(history.find((item) => item.id === callId)?.call?.disposition, "Follow up");
  } finally {
    await world.close();
  }
});

test("storm actions: bring in Luis, then he leaves with a preset", async () => {
  const world = await openWorld({ seed: 6 });
  try {
    const inbound = await world.inbound({ from: CALLERS[0] });
    await world.press(inbound.call_control_id, "1");
    let [entry] = await world.activeCalls();
    const callId = entry.key.slice("call:".length);
    await world.answer("agt_maya", callId);
    await world.agentOn("agt_luis");

    await world.transferBringIn(callId, "agt_maya", "agt_luis");
    let records = await world.read();
    let call = callOf(records, callId);
    assert.equal(call.transfer.kind, "bring_in");
    const transferId = call.transfer.id;
    await world.transferAnswer(callId, "agt_luis", transferId);
    await world.transferUserLive(callId, "agt_luis", transferId);
    records = await world.read();
    call = callOf(records, callId);
    assert.equal(call.parts.length, 2);
    assert.equal(call.agent_id, "agt_maya");
    let body = world.relay.lastFor(callId)?.body;
    assert.ok((body?.talk ?? []).includes("agt_maya"));
    assert.ok((body?.talk ?? []).includes("agt_luis") || (body?.consult ?? []).includes("agt_luis"));

    await world.transferLeave(callId, "agt_luis");
    records = await world.read();
    call = callOf(records, callId);
    assert.deepEqual(world.relay.lastFor(callId)?.body?.talk ?? [], ["agt_maya"]);
    const mayaPart = call.parts[0].id;
    const luisPart = call.parts[1].id;
    await world.transferSaveOutcome(callId, "agt_luis", luisPart, "Resolved");

    await world.transferHangUp(callId, "agt_maya");
    await world.transferSaveOutcome(callId, "agt_maya", mayaPart, "Resolved");
    await world.pump();
    const history = await world.history();
    assert.equal(history.find((item) => item.id === callId)?.call?.state, "ended");
  } finally {
    await world.close();
  }
});

test("storm actions: menu 4 callback is saved, claimed, answered and completes on dispose", async () => {
  const world = await openWorld({ seed: 7 });
  try {
    const inbound = await world.inbound({ from: CALLERS[1] });
    await world.press(inbound.call_control_id, "4");
    let records = await world.read();
    const callbackId = Object.keys(records)
      .find((key) => key.startsWith("callback:"))
      ?.slice("callback:".length);
    assert.ok(callbackId, "callback record exists");
    assert.equal(records[`callback:${callbackId}`].status, "pending");
    assert.equal(records[`callback:${callbackId}`].phone, CALLERS[1]);
    const [entry] = await world.activeCalls();
    const requestCallId = entry.key.slice("call:".length);
    const confirm = world.relay.lastFor(requestCallId)?.body;
    assert.ok(Array.isArray(confirm?.say) && confirm.say.includes("callback_confirm"));
    await world.relayEventPumped("say_done", requestCallId, {
      say_id: confirm.say_id,
      reason: "ended",
      clips: confirm.say,
    });
    assert.equal((await world.activeCalls()).length, 0, "callback request call finished");

    await world.ready("agt_maya");
    await world.callbackClaim(callbackId, "agt_maya");
    records = await world.read();
    assert.equal(records[`callback:${callbackId}`].status, "calling");
    const callbackEntry = (await world.activeCalls())[0];
    assert.ok(callbackEntry, "callback call is active");
    const callbackCallId = callbackEntry.key.slice("call:".length);
    assert.equal(callbackEntry.call.callback_id, callbackId);

    await world.answerFake(CALLERS[1]);
    records = await world.read();
    assert.equal(callOf(records, callbackCallId).state, "agent_answered");
    await world.relayEventPumped("telnyx_connected", callbackCallId, {});
    records = await world.read();
    assert.equal(callOf(records, callbackCallId).state, "bridged");

    await world.hangup(callbackCallId);
    records = await world.read();
    assert.equal(records[`callback:${callbackId}`].status, "calling");
    await world.dispose(callbackCallId, { disposition: "Resolved" });
    await world.pump();
    records = await world.read();
    assert.equal(records[`callback:${callbackId}`].status, "completed");
    assert.equal(records[`callback:${callbackId}`].disposition, "Resolved");
    const history = await world.history();
    assert.equal(history.find((item) => item.id === callbackCallId)?.call?.disposition, "Resolved");
  } finally {
    await world.close();
  }
});

test("storm actions: supervisor listens, coaches and stops without joining the caller", async () => {
  const previousSupervision = process.env.CC_SUPERVISION;
  process.env.CC_SUPERVISION = "1";
  try {
    const world = await openWorld({ seed: 8 });
    try {
      const inbound = await world.inbound({ from: CALLERS[0] });
      await world.press(inbound.call_control_id, "1");
      const [entry] = await world.activeCalls();
      const callId = entry.key.slice("call:".length);
      await world.answer("agt_maya", callId);

      const supervisor = await world.signInStaff({
        staffId: "agt_priya",
        role: "supervisor",
      });
      const signed = { sessionId: supervisor.sessionId };
      await world.supervise("listen", callId, "agt_priya", signed);
      let records = await world.read();
      let call = callOf(records, callId);
      assert.deepEqual(call.supervision.map((entry) => [entry.supervisor_id, entry.mode, entry.state]), [
        ["agt_priya", "listen", "active"],
      ]);
      let body = world.relay.lastFor(callId)?.body;
      assert.deepEqual(body.listen, ["agt_priya"]);
      assert.deepEqual(body.talk, ["agt_maya"]);

      await world.supervise("coach", callId, "agt_priya", signed);
      records = await world.read();
      call = callOf(records, callId);
      assert.deepEqual(call.supervision.map((entry) => [entry.supervisor_id, entry.mode, entry.target_id]), [
        ["agt_priya", "coach", "agt_maya"],
      ]);
      body = world.relay.lastFor(callId)?.body;
      assert.deepEqual(body.listen, []);
      assert.deepEqual(body.coach, [{ by: "agt_priya", to: ["agt_maya"] }]);
      assert.equal(body.talk.includes("agt_priya"), false, "the caller never hears the coach");

      await world.supervise("stop", callId, "agt_priya", signed);
      records = await world.read();
      call = callOf(records, callId);
      assert.deepEqual(call.supervision, []);
      assert.equal(call.parts?.length ?? 0, 0, "supervision never opens an owner part");
      body = world.relay.lastFor(callId)?.body;
      assert.deepEqual(body.listen, []);
      assert.deepEqual(body.coach, []);

      await world.hangup(callId);
      await world.dispose(callId, { disposition: "Resolved", agentId: "agt_maya" });
      const { history } = await world.drainAndCheck({ minutes: 10 });
      assert.equal(history.filter((item) => item.id === callId).length, 1);
    } finally {
      await world.close();
    }
  } finally {
    if (previousSupervision === undefined) delete process.env.CC_SUPERVISION;
    else process.env.CC_SUPERVISION = previousSupervision;
  }
});

test("storm actions: plain hangup and plain outcome close parts for that staff person", async () => {
  const world = await openWorld({ seed: 12 });
  try {
    const inbound = await world.inbound({ from: CALLERS[0] });
    await world.press(inbound.call_control_id, "1");
    const [entry] = await world.activeCalls();
    const callId = entry.key.slice("call:".length);
    await world.answer("agt_maya", callId);
    await world.agentOn("agt_luis");

    await world.transferStart(callId, "agt_maya", {
      kind: "agent",
      id: "agt_luis",
      label: "Luis Ortega",
    });
    let call = callOf(await world.read(), callId);
    const transferId = call.transfer.id;
    await world.submit({
      type: "transfer.cancel",
      callId,
      agentId: "agt_maya",
      transferId,
    });
    await world.pump();
    const mayaPartId = callOf(await world.read(), callId).parts[0].id;

    await world.hangup(callId);
    const records = await world.read();
    call = callOf(records, callId);
    assert.equal(call.state, "ended");
    const mayaAfterHangup = call.parts.find((part) => part.id === mayaPartId);
    assert.ok(mayaAfterHangup.ended_at, "plain hangup closes the owner part");
    assert.equal(mayaAfterHangup.outcome, null);

    await world.dispose(callId, { disposition: "Resolved", agentId: "agt_maya" });
    const { history } = await world.drainAndCheck({ minutes: 10 });
    const finished = history.find((item) => item.id === callId);
    assert.ok(finished, "finished call moved to History");
    const mayaPart = finished.call.parts.find((part) => part.id === mayaPartId);
    assert.equal(mayaPart.outcome, "Resolved");
  } finally {
    await world.close();
  }
});

test("storm actions: an already stuck ended call heals its parts on the next tick", async () => {
  const world = await openWorld({ seed: 13 });
  try {
    const inbound = await world.inbound({ from: CALLERS[0] });
    await world.press(inbound.call_control_id, "1");
    const [entry] = await world.activeCalls();
    const callId = entry.key.slice("call:".length);
    await world.answer("agt_maya", callId);
    const loaded = await world.app.store.load();
    const call = loaded.records[`call:${callId}`];
    const at = new Date(world.clock.now).toISOString();
    call.state = "ended";
    call.disposition = "Resolved";
    call.ended_at = at;
    call.parts = [{
      id: `part_${callId}_1`,
      seq: 1,
      agent_id: "agt_maya",
      name: "Maya Chen",
      role: "owner",
      started_at: call.connected_at,
      ended_at: null,
      end_reason: null,
      preset: null,
      outcome: null,
      recorded_at: null,
      became_owner_at: call.connected_at,
    }];
    const changed = { [`call:${callId}`]: call };
    for (const [key, leg] of Object.entries(loaded.records)) {
      if (key.startsWith("leg:") && leg?.work_item_id === callId && leg.state !== "ended") {
        changed[key] = { ...leg, state: "ended", updated_at: at };
      }
    }
    await world.app.store.commit(changed, { expectedVersion: loaded.version });
    await world.app.center.resync();
    await world.app.center.submit({
      type: "call.tick",
      now: world.clock.now,
      internal: true,
    });
    const records = world.app.center.read();
    assert.equal(records[`call:${callId}`], undefined, "stuck call leaves Center records");
    const healed = records[`history:${callId}`]?.call?.parts?.[0];
    assert.ok(healed?.ended_at, "healed part has an end time");
    assert.equal(healed?.outcome, "Resolved");
  } finally {
    await world.close();
  }
});

test("storm actions: removing a person on a call frees them and requeues the caller", async () => {
  const world = await openWorld({ seed: 9 });
  try {
    await world.agentOn("agt_luis");
    const inbound = await world.inbound({ from: CALLERS[0] });
    await world.press(inbound.call_control_id, "1");
    let [entry] = await world.activeCalls();
    const callId = entry.key.slice("call:".length);
    await world.answer("agt_luis", callId);
    const personId = (await world.personForStaff("agt_luis"))?.id ?? (await world.addPerson({ username: "luis.ortega", staffId: "agt_luis" }));
    assert.ok(personId);

    await world.removePerson(personId);
    const records = await world.read();
    assert.equal(records["agent:agt_luis"].status, "Offline");
    const call = callOf(records, callId);
    assert.equal(call.state, "queued");
    assert.equal(call.agent_id, null);
    assert.equal(call.queue_id, "q_intake");
    const body = world.relay.lastFor(callId)?.body;
    assert.deepEqual(body?.bye, [{ user: "agt_luis", reason: "removed" }]);

    await world.agentOn("agt_maya");
    const recordsAfter = await world.read();
    assert.equal(callOf(recordsAfter, callId).state, "agent_ringing");
    assert.equal(callOf(recordsAfter, callId).agent_id, "agt_maya");
    await world.answer("agt_maya", callId);
    await world.hangup(callId);
    await world.dispose(callId, { disposition: "Resolved", agentId: "agt_maya" });
    await world.pump();
    const history = await world.history();
    assert.equal(history.filter((item) => item.id === callId).length, 1);
  } finally {
    await world.close();
  }
});
