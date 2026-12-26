import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { openApp, closeApp } from "../lib/center/app.mjs";
import { withViewer } from "../lib/viewer.mjs";
import { signedInUser } from "./helpers/person.mjs";

const SERVICE = "+12028675300";
const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);

test("agent.status becoming Available offers a due callback and a waiting caller", async () => {
  process.env.CC_LOCAL_DB_PATH = ":memory:";
  await closeApp();
  try {
    const settings = {
      autoRing: true,
      softphone: false,
      mode: "live",
      connectionId: "conn_fake_qa_0001",
      fromNumber: SERVICE,
      requireAcceptance: false,
    };
    const store = new MemoryStore({ records: seedCallRecords({ settings }) });
    const app = await openApp({ store, clock: () => NOW, start: false });
    const maya = await signedInUser({
      username: "offers.maya",
      role: "admin",
      staffId: "agt_maya",
    });
    const luis = await signedInUser({
      username: "offers.luis",
      role: "admin",
      staffId: "agt_luis",
    });
    const priya = await signedInUser({
      username: "offers.priya",
      role: "admin",
      staffId: "agt_priya",
    });
    const submit = (event) => app.submit(event);
    const asAgent = (signed, event) => app.submit(withViewer(signed.viewer, event));

    await asAgent(maya, {
      type: "call.setAgentEndpoint",
      agentId: "agt_maya",
      endpointType: "pstn",
      endpointValue: "+12127654321",
    });
    await asAgent(luis, {
      type: "call.setAgentEndpoint",
      agentId: "agt_luis",
      endpointType: "pstn",
      endpointValue: "+12127654322",
    });
    await asAgent(maya, { type: "call.setAgentStatus", agentId: "agt_maya", status: "Away" });
    await asAgent(luis, { type: "call.setAgentStatus", agentId: "agt_luis", status: "Away" });
    await asAgent(priya, { type: "call.setAgentStatus", agentId: "agt_priya", status: "Away" });

    await asAgent(maya, {
      type: "callbacks:create",
      phone: "+12028675309",
      name: "Fictional Caller",
      reason: "Callback requested",
      lineId: "q_intake",
    });
    let records = app.center.read();
    const callbackKey = Object.keys(records).find((key) => key.startsWith("callback:"));
    assert.ok(callbackKey);
    assert.ok(records[callbackKey].order_since, "callback is ordered while staff are Away");
    assert.equal(records[callbackKey].offered_agent_id, null);

    await asAgent(maya, { type: "agent.status", agentId: "agt_maya", status: "Available" });
    records = app.center.read();
    assert.equal(records[callbackKey].offered_agent_id, "agt_maya");
    assert.equal(records[callbackKey].offer_expires_at, new Date(NOW + 25000).toISOString());

    const statusStarted = await submit({
      type: "call.inboundInitiated",
      internal: true,
      callControlId: "cc-status-offers-1",
      from: "+12125550188",
      to: SERVICE,
    });
    await submit({
      type: "call.inboundAnswered",
      internal: true,
      sessionId: statusStarted.result.sessionId,
      callControlId: "cc-status-offers-1",
    });
    await submit({
      type: "call.dtmfReceived",
      internal: true,
      callControlId: "cc-status-offers-1",
      digits: "1",
    });
    records = app.center.read();
    const callKey = Object.keys(records).find(
      (key) => key.startsWith("call:") && records[key]?.caller_number === "+12125550188",
    );
    assert.ok(callKey, "waiting caller exists");
    assert.equal(records[callKey].state, "queued");
    assert.equal(records[callKey].agent_id, null);
    assert.equal(records[callKey].offered_agent_id, null);

    await asAgent(luis, { type: "agent.status", agentId: "agt_luis", status: "Available" });
    records = app.center.read();
    assert.equal(records[callbackKey].offered_agent_id, "agt_maya", "the callback keeps its offer");
    assert.equal(records[callKey].state, "agent_ringing");
    assert.equal(records[callKey].agent_id, "agt_luis");
  } finally {
    await closeApp();
  }
});
