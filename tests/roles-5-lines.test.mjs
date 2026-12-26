import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { productionPlans } from "../lib/center/plans.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";

const SERVICE = "+12028675300";
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const HOUR = 60 * 60 * 1000;
const SETTINGS = {
  autoRing: true,
  softphone: false,
  mode: "live",
  connectionId: "conn_fake_qa_0001",
  fromNumber: SERVICE,
  requireAcceptance: false,
};

function recordsFor(adminStaffId = null, settings = SETTINGS) {
  const records = seedCallRecords({ settings });
  records["person:person_admin"] = {
    id: "person_admin",
    username: "lines.admin",
    display_name: "Lines Admin",
    role: "admin",
    staff_id: adminStaffId,
    active: true,
    version: 1,
    created_at: iso(NOW - 10000),
    updated_at: iso(NOW - 10000),
  };
  records["session:sess_admin"] = {
    id: "sess_admin",
    user_id: "person_admin",
    created_at: iso(NOW - 5000),
    expires_at: iso(NOW + 12 * HOUR),
    idle_at: iso(NOW),
    revoked_at: null,
  };
  records["person:person_maya"] = {
    id: "person_maya",
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
    active: true,
    version: 1,
    created_at: iso(NOW - 10000),
    updated_at: iso(NOW - 10000),
  };
  return records;
}

async function open(adminStaffId = null, settings = SETTINGS) {
  const store = new MemoryStore({ records: recordsFor(adminStaffId, settings) });
  return openCenter({
    store,
    plans: productionPlans(),
    clock: () => NOW,
  });
}

async function allAway(center) {
  for (const agentId of ["agt_maya", "agt_luis", "agt_priya", "agt_owen"]) {
    const res = await center.submit({ type: "call.setAgentStatus", internal: true, agentId, status: "Away" });
    assert.equal(res.result.ok !== false, true);
  }
}

async function waitingOnTriage(center, controlId) {
  await center.submit({
    type: "call.inboundInitiated",
    internal: true,
    callControlId: controlId,
    from: "+12125550188",
    to: SERVICE,
  });
  await center.submit({
    type: "call.dtmfReceived",
    internal: true,
    callControlId: controlId,
    digits: "3",
  });
  const records = center.read();
  const callId = Object.keys(records).find(
    (key) => key.startsWith("call:") && records[key]?.caller_number === "+12125550188",
  );
  assert.ok(callId, "waiting caller exists");
  const call = records[callId];
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_triage");
  assert.equal(call.agent_id, null);
  assert.equal(call.offered_agent_id, null);
  return callId.slice("call:".length);
}

async function setStatus(center, agentId, status) {
  const res = await center.submit({ type: "call.setAgentStatus", internal: true, agentId, status });
  assert.equal(res.result.ok !== false, true);
}

function linesEvent(updates) {
  return { type: "lines.staffChanged", session_id: "sess_admin", updates };
}

function profileLinesEvent(lineIds) {
  return { type: "access.setRole", session_id: "sess_admin", person_id: "person_maya", line_ids: lineIds };
}

test("gaining a line with a caller waiting rings an Available person in the same turn", async () => {
  const center = await open();
  await allAway(center);
  const callId = await waitingOnTriage(center, "cc-lines-gain-1");
  await setStatus(center, "agt_maya", "Available");
  assert.equal(center.read()[`call:${callId}`].state, "queued");
  const res = await center.submit(
    linesEvent([{ staff_id: "agt_maya", line_ids: ["q_intake", "q_referral", "q_triage"] }]),
  );
  assert.equal(res.result.ok, true, JSON.stringify(res.result));
  const records = center.read();
  assert.equal(records[`call:${callId}`].state, "agent_ringing");
  assert.equal(records[`call:${callId}`].agent_id, "agt_maya");
  assert.equal(records[`call:${callId}`].offered_agent_id, "agt_maya");
  assert.equal(records["agent:agt_maya"].status, "Busy");
});

test("losing a line while a call is ringing sends it back to the line and to someone else", async () => {
  const center = await open();
  await allAway(center);
  const callId = await waitingOnTriage(center, "cc-lines-lose-ring-1");
  await setStatus(center, "agt_maya", "Available");
  let res = await center.submit(
    linesEvent([{ staff_id: "agt_maya", line_ids: ["q_intake", "q_referral", "q_triage"] }]),
  );
  assert.equal(res.result.ok, true);
  assert.equal(center.read()[`call:${callId}`].state, "agent_ringing");
  assert.equal(center.read()[`call:${callId}`].agent_id, "agt_maya");

  await setStatus(center, "agt_priya", "Available");
  assert.equal(center.read()[`call:${callId}`].agent_id, "agt_maya");
  res = await center.submit(
    linesEvent([{ staff_id: "agt_maya", line_ids: ["q_intake", "q_referral"] }]),
  );
  assert.equal(res.result.ok, true, JSON.stringify(res.result));
  const records = center.read();
  assert.equal(records[`call:${callId}`].state, "agent_ringing");
  assert.equal(records[`call:${callId}`].agent_id, "agt_priya");
  assert.equal(records[`call:${callId}`].offered_agent_id, "agt_priya");
  assert.equal(records["agent:agt_maya"].status, "Available");
});

test("losing a line during a connected call never touches the call", async () => {
  const center = await open("agt_maya", { ...SETTINGS, autoRing: false });
  await allAway(center);
  await setStatus(center, "agt_maya", "Available");
  let res = await center.submit(
    linesEvent([{ staff_id: "agt_maya", line_ids: ["q_intake", "q_referral", "q_triage"] }]),
  );
  assert.equal(res.result.ok, true);
  await center.submit({
    type: "call.enqueueInbound",
    session_id: "sess_admin",
    input: {
      caller_number: "+12125550199",
      destination_number: SERVICE,
      queue_id: "q_triage",
    },
  });
  let records = center.read();
  const callKey = Object.keys(records).find(
    (key) => key.startsWith("call:") && records[key]?.caller_number === "+12125550199",
  );
  assert.ok(callKey);
  const callId = callKey.slice("call:".length);
  await center.submit({ type: "call.answerQueued", session_id: "sess_admin", agentId: "agt_maya", callId });
  await center.submit({ type: "call.onAgentAnswered", internal: true, sessionId: callId, callControlId: "agent-cc-1" });
  records = center.read();
  assert.ok(records[callKey].connected_at || ["bridged", "held", "agent_answered"].includes(records[callKey].state));
  const callBefore = JSON.stringify(records[callKey]);
  const agentStatusBefore = records["agent:agt_maya"].status;

  res = await center.submit(
    linesEvent([{ staff_id: "agt_maya", line_ids: ["q_intake", "q_referral"] }]),
  );
  assert.equal(res.result.ok, true, JSON.stringify(res.result));
  records = center.read();
  assert.equal(JSON.stringify(records[callKey]), callBefore, "connected call is untouched");
  assert.equal(records["agent:agt_maya"].status, agentStatusBefore, "agent stays on the call");
});

test("profile lines change offers a waiting caller and moves a ringing call when the line is lost", async () => {
  const center = await open();
  await allAway(center);
  const callId = await waitingOnTriage(center, "cc-lines-profile-1");
  await setStatus(center, "agt_maya", "Available");
  let res = await center.submit(profileLinesEvent(["q_intake", "q_referral", "q_triage"]));
  assert.equal(res.result.ok, true, JSON.stringify(res.result));
  let records = center.read();
  assert.equal(records[`call:${callId}`].state, "agent_ringing");
  assert.equal(records[`call:${callId}`].agent_id, "agt_maya");

  await setStatus(center, "agt_priya", "Available");
  res = await center.submit(profileLinesEvent(["q_intake", "q_referral"]));
  assert.equal(res.result.ok, true, JSON.stringify(res.result));
  records = center.read();
  assert.equal(records[`call:${callId}`].state, "agent_ringing");
  assert.equal(records[`call:${callId}`].agent_id, "agt_priya");
  assert.equal(records["agent:agt_maya"].status, "Available");
});
