import test from "node:test";
import assert from "node:assert/strict";
import { callFacts } from "../lib/history/facts.mjs";

const baseCall = {
  id: "call_1",
  direction: "inbound",
  created_at: "2026-12-24T14:00:00.000Z",
  queue_id: "line_intake",
  line_id: "line_intake",
  queue_entered_at: "2026-12-24T14:00:00.000Z",
  connected_at: "2026-12-24T14:00:18.000Z",
  ended_at: "2026-12-24T14:07:24.000Z",
  updated_at: "2026-12-24T14:07:59.000Z",
  caller_label: "Private Person",
  caller_number: "+15550101",
  wrap_notes: "private notes",
  agent_id: "maya",
  disposition: "Resolved",
};

const sampleParts = [
  {
    id: "part_1",
    seq: 1,
    agent_id: "maya",
    name: "Maya",
    role: "owner",
    started_at: "2026-12-24T14:00:18.000Z",
    ended_at: "2026-12-24T14:03:24.000Z",
    outcome: "Passed to Luis",
    recorded_at: "2026-12-24T14:03:40.000Z",
    end_reason: "transferred",
    preset: ["Passed to Luis"],
    became_owner_at: "2026-12-24T14:00:18.000Z",
  },
  {
    id: "part_2",
    seq: 2,
    agent_id: "luis",
    name: "Luis",
    role: "owner",
    started_at: "2026-12-24T14:03:24.000Z",
    ended_at: "2026-12-24T14:07:24.000Z",
    outcome: "Resolved",
    recorded_at: "2026-12-24T14:07:59.000Z",
  },
];

test("facts: old call without parts uses saved owner as one part and drops private fields", () => {
  const facts = callFacts(baseCall);
  assert.equal(facts.id, "call_1");
  assert.equal(facts.direction, "inbound");
  assert.equal(facts.created_at, baseCall.created_at);
  assert.equal(facts.connected_at, baseCall.connected_at);
  assert.equal(facts.live_at, baseCall.connected_at);
  assert.equal(facts.ended_at, baseCall.ended_at);
  assert.equal(facts.callback_id, null);
  assert.equal(facts.final_result, "Resolved");
  assert.deepEqual(facts.waits, [
    {
      line_id: "line_intake",
      line_name: null,
      entered_at: "2026-12-24T14:00:00.000Z",
      ended_at: "2026-12-24T14:00:18.000Z",
      how: "answered",
    },
  ]);
  assert.deepEqual(facts.parts, [
    {
      id: "part_call_1_1",
      agent_id: "maya",
      name: null,
      role: "owner",
      started_at: "2026-12-24T14:00:18.000Z",
      ended_at: "2026-12-24T14:07:24.000Z",
      outcome: "Resolved",
      recorded_at: "2026-12-24T14:07:59.000Z",
    },
  ]);
  const text = JSON.stringify(facts);
  assert.equal(text.includes("Private Person"), false);
  assert.equal(text.includes("+15550101"), false);
  assert.equal(text.includes("private notes"), false);
  assert.ok(Buffer.byteLength(text) < 800, `facts too big: ${Buffer.byteLength(text)}`);
});

test("facts: keeps only the compact part fields and uses finalResult for last-ended part", () => {
  const call = {
    ...baseCall,
    parts: sampleParts,
    waits: [
      {
        line_id: "line_intake",
        line_name: "Intake",
        entered_at: "2026-12-24T14:00:00.000Z",
        ended_at: "2026-12-24T14:00:18.000Z",
        how: "answered",
      },
    ],
  };
  const facts = callFacts(call);
  assert.deepEqual(facts.parts, [
    {
      id: "part_1",
      agent_id: "maya",
      name: "Maya",
      role: "owner",
      started_at: "2026-12-24T14:00:18.000Z",
      ended_at: "2026-12-24T14:03:24.000Z",
      outcome: "Passed to Luis",
      recorded_at: "2026-12-24T14:03:40.000Z",
    },
    {
      id: "part_2",
      agent_id: "luis",
      name: "Luis",
      role: "owner",
      started_at: "2026-12-24T14:03:24.000Z",
      ended_at: "2026-12-24T14:07:24.000Z",
      outcome: "Resolved",
      recorded_at: "2026-12-24T14:07:59.000Z",
    },
  ]);
  assert.equal(facts.final_result, "Resolved");
  assert.equal(facts.live_at, "2026-12-24T14:00:18.000Z");
  assert.deepEqual(facts.waits, call.waits);
});

test("facts: live_at is the first time a person was live even when connected_at was cleared", () => {
  const call = {
    ...baseCall,
    connected_at: "2026-12-24T14:05:00.000Z",
    parts: [
      { ...sampleParts[0], started_at: "2026-12-24T14:00:18.000Z", ended_at: "2026-12-24T14:01:00.000Z" },
      { ...sampleParts[1], started_at: "2026-12-24T14:05:00.000Z", ended_at: "2026-12-24T14:07:24.000Z" },
    ],
  };
  assert.equal(callFacts(call).live_at, "2026-12-24T14:00:18.000Z");
  assert.equal(callFacts({ ...call, connected_at: null }).live_at, "2026-12-24T14:00:18.000Z");
});

test("facts: an unanswered part stays Not recorded and no part is invented without a person live", () => {
  const call = { ...baseCall, connected_at: null, agent_id: "luis", disposition: null };
  delete call.parts;
  const facts = callFacts(call);
  assert.deepEqual(facts.parts, []);
  assert.equal(facts.final_result, "Not recorded");
  assert.equal(facts.waits[0].how, "abandoned");
  assert.equal(facts.waits[0].ended_at, call.ended_at);
});

test("facts: callback requests keep a callback wait; outbound callback calls have no wait", () => {
  const request = {
    ...baseCall,
    connected_at: null,
    disposition: "Callback requested",
    callback_id: "cb_1",
    queue_id: null,
    ended_at: "2026-12-24T14:00:12.000Z",
  };
  delete request.parts;
  const asked = callFacts(request);
  assert.equal(asked.callback_id, "cb_1");
  assert.deepEqual(asked.waits, [
    {
      line_id: "line_intake",
      line_name: null,
      entered_at: "2026-12-24T14:00:00.000Z",
      ended_at: "2026-12-24T14:00:12.000Z",
      how: "callback_asked",
    },
  ]);
  const callbackCall = callFacts({
    ...baseCall,
    direction: "outbound",
    callback_id: "cb_1",
    connected_at: "2026-12-24T14:05:14.000Z",
  });
  assert.deepEqual(callbackCall.waits, []);
});

test("facts: explicit waits are authoritative, including an empty list", () => {
  const call = { ...baseCall, waits: [] };
  assert.deepEqual(callFacts(call).waits, []);
  const moved = {
    ...baseCall,
    waits: [
      {
        line_id: "line_intake",
        line_name: "Intake",
        entered_at: "2026-12-24T15:00:00.000Z",
        ended_at: "2026-12-24T15:10:00.000Z",
        how: "moved_on",
      },
      {
        line_id: "line_triage",
        line_name: "Triage",
        entered_at: "2026-12-24T15:10:00.000Z",
        ended_at: "2026-12-24T15:10:20.000Z",
        how: "answered",
      },
    ],
    extra: "ignored",
  };
  assert.deepEqual(callFacts(moved).waits, moved.waits);
});
