import test from "node:test";
import assert from "node:assert/strict";
import { openWorld } from "./storm/world.mjs";

const AGENTS = ["agt_maya", "agt_luis", "agt_priya", "agt_owen"];

for (const seed of [1, 2, 3, 4, 5]) {
  test(`storm callers: seed ${seed} runs 30 callers through queues to history`, async () => {
    const world = await openWorld({ seed });
    try {
      await world.agentOff("agt_maya");
      const callers = [];
      for (let index = 0; index < 30; index += 1) {
        const from = `+1202867${String(1000 + index).padStart(4, "0")}`;
        const inbound = await world.inbound({ from });
        const callId = await world.callIdForControl(inbound.call_control_id);
        assert.ok(callId, `caller ${index} has a call record`);
        callers.push({ index, from, cc: inbound.call_control_id, callId });
      }
      assert.equal((await world.activeCalls()).length, 30);

      for (const caller of callers) {
        if (caller.index % 7 === 0) {
          await world.press(caller.cc, "9");
        }
        const digit = String((caller.index % 3) + 1);
        await world.press(caller.cc, digit);
      }
      const recordsAfterMenu = await world.read();
      for (const caller of callers) {
        const call = recordsAfterMenu[`call:${caller.callId}`];
        assert.ok(call, `caller ${caller.index} still live after menu key`);
        assert.equal(call.state, "queued");
        assert.equal(call.queue_id, `q_${["intake", "referral", "triage"][caller.index % 3]}`);
      }

      const hangingUp = new Set(callers.filter((caller) => caller.index % 6 === 0).map((c) => c.index));
      for (const caller of callers) {
        if (hangingUp.has(caller.index)) await world.callerHangup(caller.cc);
      }

      for (const agentId of AGENTS) await world.agentOn(agentId);

      const finished = new Set();
      let guard = 0;
      while (guard < 300) {
        guard += 1;
        const active = await world.activeCalls();
        const ringing = active.filter(
          (item) =>
            item.call.state === "agent_ringing" &&
            item.call.agent_id &&
            AGENTS.includes(item.call.agent_id),
        );
        if (ringing.length === 0) {
          if (active.length === 0) break;
          await world.tick();
          const progressed = (await world.activeCalls()).some(
            (item) => item.call.state === "agent_ringing",
          );
          if (!progressed) break;
          continue;
        }
        const offered = ringing[0];
        const callId = offered.call.id;
        const agentId = offered.call.agent_id;
        const caller = callers.find((item) => item.callId === callId);
        await world.answer(agentId, callId);
        if (caller.index % 5 === 0) {
          await world.hold(callId);
          await world.unhold(callId);
        }
        await world.hangup(callId);
        await world.dispose(callId, { disposition: "Resolved", agentId });
        finished.add(callId);
      }

      assert.equal(guard < 300, true, "storm loop settled before guard");
      assert.equal((await world.activeCalls()).length, 0, "nobody is left waiting");
      const history = await world.history();
      const counts = new Map();
      for (const entry of history) counts.set(entry.id, (counts.get(entry.id) ?? 0) + 1);
      assert.equal(history.length, 30, "every call is in History once");
      for (const caller of callers) {
        assert.equal(counts.get(caller.callId), 1, `history has ${caller.callId} once`);
      }
      assert.equal(finished.size, 30 - hangingUp.size);
      const endRecords = await world.read();
      for (const agentId of AGENTS) {
        assert.notEqual(endRecords[`agent:${agentId}`]?.status, "Busy", `${agentId} is free`);
      }
    } finally {
      await world.close();
    }
  });
}
