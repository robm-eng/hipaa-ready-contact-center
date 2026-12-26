import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.TELNYX_API_KEY;

const { MemoryStore } = await import("../lib/center/store.mjs");
const { openCenter } = await import("../lib/center/center.mjs");
const { callPlans, seedCallRecords } = await import("../lib/center/calls.mjs");
const { webhookPlans } = await import("../lib/center/webhooks.mjs");
const { recordingPlans } = await import("../lib/center/recording.mjs");

test("review 7 part 1: an outgoing call starts recording when the customer answers, before bridge", async () => {
  const records = seedCallRecords({ settings: { autoRing: false, softphone: false, mode: "demo" } });
  records["recording:settings"] = { recordCalls: true, noticeText: "", version: 1 };
  const center = await openCenter({
    store: new MemoryStore({ records }),
    plans: { ...callPlans(), ...webhookPlans(), ...recordingPlans() },
    clock: () => 1_700_000_000_000,
  });
  const out = await center.submit({
    type: "call.startOutbound",
    input: { agentId: "agt_maya", destination: "+12125550111" },
  });
  const callId =
    out.result?.call?.id ??
    Object.keys(center.read())
      .find((key) => key.startsWith("call:"))
      .slice("call:".length);
  await center.submit({
    type: "call.onAgentAnswered",
    sessionId: callId,
    callControlId: "cc-agent",
  });
  await center.submit({
    type: "call.onCustomerAnswered",
    sessionId: callId,
    callControlId: "cc-cust",
    agentCallControlId: "cc-agent",
  });
  const call = center.read()[`call:${callId}`];
  assert.equal(call.recording?.status, "starting");
  assert.equal(call.recording?.leg, "cc-cust");
  const starts = Object.values(center.read()).filter(
    (row) => row && row.kind === "command" && row.command === "record_start",
  );
  assert.equal(starts.length, 1);
  assert.equal(starts[0].params.call_control_id ?? starts[0].leg, "cc-cust");
});
