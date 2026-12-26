import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
  "CC_SUPERVISION",
]) {
  delete process.env[key];
}

const { MemoryStore } = await import("../lib/center/store.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { stateForViewer } = await import("../lib/center/reads.mjs");

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const ISO = new Date(NOW).toISOString();
const CALL_ID = "call_state_sup";
const MAYA = "agt_maya";
const LUIS = "agt_luis";
const PRIYA = "agt_priya";

function records() {
  const out = seedCallRecords({ settings: { mode: "demo", autoRing: false, softphone: true } });
  out[`call:${CALL_ID}`] = {
    id: CALL_ID,
    state: "bridged",
    direction: "inbound",
    agent_id: MAYA,
    offered_agent_id: LUIS,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: ISO,
    created_at: ISO,
    queue_entered_at: ISO,
    disposition: null,
    transfer: null,
    joining: null,
    parts: [
      {
        id: `part_${CALL_ID}_1`,
        seq: 1,
        agent_id: MAYA,
        name: "Maya Chen",
        role: "owner",
        started_at: ISO,
        ended_at: null,
        end_reason: null,
        preset: null,
        outcome: null,
        recorded_at: null,
        became_owner_at: ISO,
      },
    ],
    supervision: [
      {
        id: "sv_active",
        supervisor_id: PRIYA,
        name: "Priya Shah",
        mode: "coach",
        target_id: MAYA,
        state: "active",
        started_at: ISO,
        socket: 4,
        joined_at: null,
      },
      {
        id: "sv_starting",
        supervisor_id: "agt_owen",
        name: "Owen Blake",
        mode: "listen",
        target_id: null,
        state: "starting",
        started_at: ISO,
        socket: null,
        joined_at: null,
      },
    ],
    staff_audio: "browser",
  };
  return out;
}

test("/api/state supervision visibility: whole for state:full, active names for call staff, nothing for others", async () => {
  const app = await openApp({
    store: new MemoryStore({ records: records(), version: 1 }),
    clock: () => NOW,
    start: false,
  });
  try {
    const full = await stateForViewer(app, { role: "supervisor", agentId: PRIYA });
    const fullCall = full.snapshot.calls.find((call) => call.id === CALL_ID);
    assert.equal(fullCall.supervision.length, 2);
    assert.equal(fullCall.supervision[0].id, "sv_active");
    assert.equal(fullCall.supervision[0].supervisor_id, PRIYA);
    assert.equal(fullCall.supervision[0].socket, 4);
    assert.equal(fullCall.supervision[1].state, "starting");

    const staff = await stateForViewer(app, {
      role: "agent",
      id: "person_maya",
      agentId: MAYA,
    });
    const staffCall = staff.snapshot.calls.find((call) => call.id === CALL_ID);
    assert.deepEqual(staffCall.supervision, [{ name: "Priya Shah", mode: "coach" }]);

    const other = await stateForViewer(app, {
      role: "agent",
      id: "person_luis",
      agentId: LUIS,
    });
    const otherCall = other.snapshot.calls.find((call) => call.id === CALL_ID);
    assert.ok(otherCall, "offered staff still sees the call");
    assert.equal("supervision" in otherCall, false);

    const light = await stateForViewer(
      app,
      { role: "agent", id: "person_maya", agentId: MAYA },
      { light: true },
    );
    const lightCall = light.snapshot.calls.find((call) => call.id === CALL_ID);
    assert.deepEqual(lightCall.supervision, [{ name: "Priya Shah", mode: "coach" }]);
  } finally {
    await closeApp();
  }
});
