import test from "node:test";
import assert from "node:assert/strict";
import { openWorld, CALLERS } from "./storm/world.mjs";

test("storm seed 1: one caller, one agent, answer, hang up", async () => {
  const world = await openWorld({ seed: 1 });
  try {
    await world.ready("agt_maya");
    const inbound = await world.inbound({ from: CALLERS[0] });
    let [entry] = await world.activeCalls();
    assert.ok(entry, "inbound call record exists");
    const callId = entry.key.slice("call:".length);
    assert.equal(entry.call.state, "ivr");

    await world.press(inbound.call_control_id, "1");
    [entry] = await world.activeCalls();
    assert.equal(entry.call.state, "agent_ringing");
    assert.equal(entry.call.agent_id, "agt_maya");

    await world.answer("agt_maya", callId);
    [entry] = await world.activeCalls();
    assert.equal(entry.call.state, "bridged");
    assert.ok(entry.call.connected_at);

    await world.hangup(callId);
    const records = await world.read();
    const call = records[`call:${callId}`]?.state ?? records[`history:${callId}`]?.call?.state;
    assert.equal(call, "ended");
  } finally {
    await world.close();
  }
});
