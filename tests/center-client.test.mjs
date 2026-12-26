import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { createClient } from "../lib/center/client.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };
const AGENT_SAFE_SETTINGS = ["autoRing", "mode", "retentionDays", "softphone"];
const QUEUE_VIEW_KEYS = [
  "active",
  "available_agents",
  "busy_agents",
  "id",
  "longest_wait_seconds",
  "name",
  "skill",
  "waiting",
];

async function openClient() {
  const store = new MemoryStore({ records: seedCallRecords(SEED) });
  const center = await openCenter({ store, plans: callPlans(), clock: () => Date.now() });
  return { client: createClient({ center }), center, store };
}

async function seedWork(client) {
  const ownCb = (
    await client.submit({
      type: "callbacks:create",
      phone: "+12125550107",
      name: "Fictional Own",
      reason: "Callback requested",
      lineId: "q_intake",
    })
  ).result.callback;
  await client.submit({
    type: "callbacks:claim",
    callbackId: ownCb.id,
    agentId: "agt_maya",
  });
  await client.submit({
    type: "call.enqueueInbound",
    input: { caller_number: "+12125550102", queue_id: "q_referral" },
  });
  await client.submit({
    type: "call.enqueueInbound",
    input: { caller_number: "+12125550103", queue_id: "q_triage" },
  });
  const intakeCb = (
    await client.submit({
      type: "callbacks:create",
      phone: "+12125550109",
      name: "Fictional Intake",
      reason: "Callback requested",
      lineId: "q_intake",
    })
  ).result.callback;
  const triageCb = (
    await client.submit({
      type: "callbacks:create",
      phone: "+12125550108",
      name: "Fictional Triage",
      reason: "Callback requested",
      lineId: "q_triage",
    })
  ).result.callback;
  const cancelledCb = (
    await client.submit({
      type: "callbacks:create",
      phone: "+12125550106",
      name: "Fictional Cancelled",
      reason: "Callback requested",
      lineId: "q_intake",
    })
  ).result.callback;
  await client.submit({
    type: "callbacks:close",
    callbackId: cancelledCb.id,
    reason: "test",
  });
  return { intakeCb, triageCb, ownCb, cancelledCb };
}

test("client: admin, supervisor and operator read the full live state with open callbacks only", async () => {
  const { client, center } = await openClient();
  const callbacks = await seedWork(client);
  const state = client.read({ role: "admin" });
  assert.equal(state.version, center.version);
  assert.equal(state.mode, "demo");
  assert.deepEqual(state.softphone, { enabled: false });
  assert.equal(state.snapshot.agents.length, 7);
  assert.equal(state.snapshot.contacts.length > 0, true);
  assert.equal(state.snapshot.routes.length > 0, true);
  assert.equal(state.snapshot.dispositions.length > 0, true);
  // Two queued calls and one callback call.
  assert.equal(state.snapshot.calls.length, 3);
  assert.equal(
    state.snapshot.legs.every((leg) =>
      state.snapshot.calls.some((call) => call.id === leg.work_item_id),
    ),
    true,
  );
  const callbackIds = state.snapshot.callbacks.map((callback) => callback.id).sort();
  assert.deepEqual(
    callbackIds,
    [callbacks.intakeCb.id, callbacks.triageCb.id, callbacks.ownCb.id].sort(),
  );
  assert.equal(
    state.snapshot.callbacks.some(
      (callback) => callback.id === callbacks.cancelledCb.id,
    ),
    false,
  );
  assert.equal(state.snapshot.callbacks.find((cb) => cb.id === callbacks.ownCb.id).status, "calling");
  assert.ok("connectionId" in state.snapshot.settings);
  const referralQueue = state.snapshot.queuesView.find(
    (queue) => queue.id === "q_referral",
  );
  assert.equal(referralQueue.waiting, 1);

  for (const viewer of [
    { role: "supervisor" },
    { kind: "operator" },
    { kind: "local" },
  ]) {
    const full = client.read(viewer);
    assert.equal(full.snapshot.agents.length, 7);
    assert.equal(full.snapshot.calls.length, 3);
    assert.equal(full.snapshot.contacts.length > 0, true);
  }
});

test("client: an agent sees only their own work and skill-matched queues, with other callers redacted", async () => {
  const { client } = await openClient();
  const callbacks = await seedWork(client);
  const state = client.read({ role: "agent", agentId: "agt_maya" });
  assert.deepEqual(state.viewer, {
    scoped: true,
    agentId: "agt_maya",
    role: "agent",
  });
  assert.deepEqual(
    state.snapshot.agents.map((agent) => agent.id),
    ["agt_maya"],
  );
  assert.deepEqual(state.snapshot.contacts, []);
  assert.deepEqual(state.snapshot.routes, []);
  assert.equal(state.snapshot.dispositions.length > 0, true);

  // Own callback call is visible with its real number; the queued referral
  // call matches Maya's referral skill but is offered to Luis, so it is
  // redacted; triage is hidden.
  const calls = state.snapshot.calls;
  assert.equal(calls.length, 2);
  const ownCall = calls.find((call) => call.agent_id === "agt_maya");
  assert.ok(ownCall);
  assert.equal(ownCall.caller_number, "+12125550107");
  const queued = calls.find((call) => call.state === "queued");
  assert.ok(queued);
  assert.equal(queued.queue_id, "q_referral");
  assert.equal(queued.offered_agent_id, "agt_luis");
  assert.equal(queued.caller_number, "[redacted]");
  assert.equal(queued.caller_label, "Caller");
  assert.equal(
    calls.some((call) => call.queue_id === "q_triage" && call.state === "queued"),
    false,
  );
  const visibleIds = new Set(calls.map((call) => call.id));
  assert.equal(
    state.snapshot.legs.every((leg) => visibleIds.has(leg.work_item_id)),
    true,
  );

  // Own callback is whole; the unassigned intake callback is redacted; the
  // triage callback is hidden.
  const visibleCallbacks = state.snapshot.callbacks;
  assert.deepEqual(
    visibleCallbacks.map((callback) => callback.id).sort(),
    [callbacks.ownCb.id, callbacks.intakeCb.id].sort(),
  );
  const ownCallback = visibleCallbacks.find((cb) => cb.id === callbacks.ownCb.id);
  assert.equal(ownCallback.phone, "+12125550107");
  const unknownCallback = visibleCallbacks.find((cb) => cb.id === callbacks.intakeCb.id);
  assert.equal(unknownCallback.phone, "[redacted]");
  assert.equal(unknownCallback.name, "Caller");

  assert.deepEqual(Object.keys(state.snapshot.settings).sort(), AGENT_SAFE_SETTINGS);
  assert.equal(state.snapshot.settings.connectionId, undefined);
  assert.equal(state.snapshot.queuesView.length, 3);
  for (const queue of state.snapshot.queuesView) {
    assert.deepEqual(Object.keys(queue).sort(), QUEUE_VIEW_KEYS);
  }
});

test("client: failed open callbacks and live offers follow visibility; agent queues hide line settings", async () => {
  const records = seedCallRecords(SEED);
  const stamp = new Date(Date.now() - 60000).toISOString();
  records["callback:cb_failed_intake"] = {
    id: "cb_failed_intake",
    phone: "+12125550144",
    name: "Fictional Failed",
    reason: "Callback requested",
    queue_id: "q_intake",
    skill: "intake",
    source: "staff",
    status: "failed",
    agent_id: null,
    offered_agent_id: null,
    attempts: 3,
    asked_count: 2,
    created_at: stamp,
    updated_at: stamp,
  };
  records["callback:cb_failed_other"] = {
    id: "cb_failed_other",
    phone: "+12125550145",
    name: "Fictional Luis Failed",
    reason: "Callback requested",
    queue_id: "q_triage",
    skill: "triage",
    source: "staff",
    status: "failed",
    agent_id: "agt_luis",
    offered_agent_id: null,
    attempts: 3,
    asked_count: 1,
    created_at: stamp,
    updated_at: stamp,
  };
  records["callback:cb_offered_maya"] = {
    id: "cb_offered_maya",
    phone: "+12125550146",
    name: "Fictional Offered",
    reason: "Callback requested",
    queue_id: "q_referral",
    skill: "referral",
    source: "staff",
    status: "pending",
    agent_id: null,
    offered_agent_id: "agt_maya",
    offered_expires_at: new Date(Date.now() + 20000).toISOString(),
    attempts: 0,
    asked_count: 1,
    created_at: stamp,
    updated_at: stamp,
  };
  records["callback:cb_offered_luis"] = {
    id: "cb_offered_luis",
    phone: "+12125550147",
    name: "Fictional Luis Offered",
    reason: "Callback requested",
    queue_id: "q_referral",
    skill: "referral",
    source: "staff",
    status: "pending",
    agent_id: null,
    offered_agent_id: "agt_luis",
    attempts: 0,
    asked_count: 1,
    created_at: stamp,
    updated_at: stamp,
  };
  for (const key of Object.keys(records)) {
    if (key.startsWith("queue:")) records[key] = { ...records[key], max_waiting: 4 };
  }
  const store = new MemoryStore({ records });
  const center = await openCenter({ store, plans: callPlans(), clock: () => Date.now() });
  const client = createClient({ center });

  const admin = client.read({ role: "admin" });
  assert.deepEqual(
    admin.snapshot.callbacks.map((cb) => cb.id).sort(),
    [
      "cb_failed_intake",
      "cb_failed_other",
      "cb_offered_luis",
      "cb_offered_maya",
    ],
  );
  for (const queue of admin.snapshot.queues) {
    for (const field of [
      "business_hours",
      "after_hours_message",
      "max_wait_seconds",
      "max_waiting",
      "overflow_queue_id",
    ]) {
      assert.ok(field in queue, `admin queue keeps ${field}`);
    }
  }

  const maya = client.read({ role: "agent", agentId: "agt_maya" });
  const mayaCallbacks = new Map(
    maya.snapshot.callbacks.map((cb) => [cb.id, cb]),
  );
  // Own failed: whole. Offered to Maya: whole. Offered to Luis: hidden.
  // Luis's failed row: hidden. Failed intake (Maya has intake skill): redacted.
  assert.equal(mayaCallbacks.has("cb_failed_other"), false);
  assert.equal(mayaCallbacks.has("cb_offered_luis"), false);
  assert.equal(mayaCallbacks.get("cb_offered_maya").phone, "+12125550146");
  assert.equal(mayaCallbacks.get("cb_offered_maya").name, "Fictional Offered");
  assert.equal(mayaCallbacks.get("cb_failed_intake").phone, "[redacted]");
  assert.equal(mayaCallbacks.get("cb_failed_intake").name, "Caller");

  for (const queue of maya.snapshot.queues) {
    for (const field of [
      "business_hours",
      "after_hours_message",
      "max_wait_seconds",
      "max_waiting",
      "overflow_queue_id",
    ]) {
      assert.equal(field in queue, false, `agent queue hides ${field}`);
    }
    assert.ok(queue.id && queue.name && queue.skill);
  }
  const agentLight = client.read(
    { role: "agent", agentId: "agt_maya" },
    { light: true },
  );
  assert.equal(agentLight.light, true);
  assert.equal(
    agentLight.snapshot.queues.some((queue) => "business_hours" in queue),
    false,
  );
  assert.equal(
    agentLight.snapshot.callbacks.some((cb) => cb.id === "cb_offered_luis"),
    false,
  );
});

test("client: a missing, unknown or role-less viewer gets a fail-closed empty snapshot", async () => {
  const { client } = await openClient();
  await seedWork(client);
  for (const viewer of [null, undefined, {}, { role: "mystery" }, { role: "agent" }]) {
    const state = client.read(viewer);
    assert.equal(state.version > 0, true);
    assert.deepEqual(state.snapshot.agents, []);
    assert.deepEqual(state.snapshot.calls, []);
    assert.deepEqual(state.snapshot.legs, []);
    assert.deepEqual(state.snapshot.callbacks, []);
    assert.deepEqual(state.snapshot.queues, []);
    assert.deepEqual(state.snapshot.contacts, []);
    assert.deepEqual(state.snapshot.routes, []);
    assert.deepEqual(state.snapshot.dispositions, []);
    assert.deepEqual(state.snapshot.queuesView, []);
    assert.deepEqual(state.snapshot.settings, {});
    const light = client.read(viewer, { light: true });
    assert.equal(light.light, true);
    assert.deepEqual(light.snapshot.calls, []);
  }
});

test("client: light view leaves out legs, contacts, routes and endpoint details", async () => {
  const { client } = await openClient();
  await seedWork(client);
  const light = client.read({ role: "admin" }, { light: true });
  assert.equal(light.light, true);
  assert.equal(light.version > 0, true);
  assert.equal(light.snapshot.calls.length, 3);
  assert.equal(light.snapshot.legs, undefined);
  assert.equal(light.snapshot.contacts, undefined);
  assert.equal(light.snapshot.routes, undefined);
  for (const agent of light.snapshot.agents) {
    assert.equal("endpoint_value" in agent, false);
    assert.equal("endpoint_type" in agent, false);
    assert.ok(agent.id);
  }
  assert.deepEqual(Object.keys(light.snapshot.settings).sort(), AGENT_SAFE_SETTINGS);

  const agentLight = client.read(
    { role: "agent", agentId: "agt_maya" },
    { light: true },
  );
  assert.equal(agentLight.light, true);
  assert.deepEqual(agentLight.viewer, {
    scoped: true,
    agentId: "agt_maya",
    role: "agent",
  });
  assert.deepEqual(agentLight.snapshot.agents.map((agent) => agent.id), ["agt_maya"]);
  assert.equal(agentLight.snapshot.calls.length, 2);
  assert.equal(
    agentLight.snapshot.calls.some((call) => call.caller_number === "[redacted]"),
    true,
  );
});

test("client: submit saves a turn and subscribe hears commits until unsubscribe", async () => {
  const { client, center } = await openClient();
  const seen = [];
  const unsubscribe = client.subscribe((change) => seen.push(change));
  const result = await client.submit({
    type: "call.setAgentStatus",
    agentId: "agt_owen",
    status: "Away",
  });
  assert.equal(result.version, center.version);
  assert.equal(client.version, center.version);
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { version: result.version, type: "call.setAgentStatus" });
  assert.equal(
    client.read({ role: "admin" }).snapshot.agents.find((agent) => agent.id === "agt_owen").status,
    "Away",
  );
  unsubscribe();
  await client.submit({
    type: "call.setAgentStatus",
    agentId: "agt_owen",
    status: "Available",
  });
  assert.equal(seen.length, 1);
  assert.throws(() => client.subscribe("not a function"), TypeError);
});
