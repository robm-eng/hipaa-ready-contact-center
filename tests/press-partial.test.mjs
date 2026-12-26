// Point 2 of connect-3: a press answer that would be huge or slow carries only
// the changed part (this call, this person, their callbacks, the version), and
// the page merges or discards answers by version so an older answer never
// overwrites a newer one.
import test from "node:test";
import assert from "node:assert/strict";
import { permissionsForRole } from "../lib/roles.mjs";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
delete process.env.TELNYX_API_KEY;
delete process.env.TELNYX_PUBLIC_KEY;
delete process.env.CENTER_URL;
delete process.env.CENTER_SECRET;
// This file drives the press with a direct admin viewer to check answer shape;
// pin sign-in off so it passes in both the legacy and sign-in suites.
delete process.env.CC_PERSON_LOGIN;

const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { seedCallRecords } = await import("../lib/center/calls.mjs");
const { applyDeskState } = await import("../lib/ui-state.mjs");

const NOW = Date.UTC(2026, 11, 25, 12, 0, 0);
const ISO = (ms) => new Date(ms).toISOString();
const ADMIN = {
  id: "person_admin",
  name: "Admin",
  kind: "person",
  role: "admin",
  permissions: permissionsForRole([], "admin"),
  agentId: null,
};
const MAYA = "agt_maya";
const LUIS = "agt_luis";

function addLeg(records, callId, role, index, extra = {}) {
  const id = `leg_${callId}_${role}`;
  records[`leg:${id}`] = {
    id,
    work_item_id: callId,
    call_control_id: `cc_${callId}_${role}`,
    leg_role: role,
    state: "answered",
    endpoint_type: "pstn",
    endpoint_value:
      role === "customer"
        ? `+1415555${String(1000 + index).slice(-4)}`
        : `+1415555${String(5000 + (index % 9)).slice(-4)}`,
    created_at: ISO(NOW - 600000),
    updated_at: ISO(NOW - 1000),
    ...extra,
  };
}

function heavyRecords() {
  const records = seedCallRecords({
    settings: { softphone: false, autoRing: false, mode: "demo" },
  });
  const baseAgents = Object.keys(records)
    .filter((key) => key.startsWith("agent:"))
    .map((key) => key.slice("agent:".length));
  const extras = [];
  for (let i = baseAgents.length; i < 30; i += 1) {
    const id = `agt_extra_${String(i).padStart(2, "0")}`;
    extras.push(id);
    records[`agent:${id}`] = {
      id,
      display_name: `Staff ${i}`,
      role_label: "Care Coordinator",
      skills: [
        { skill: "intake", proficiency: 5 },
        { skill: "referral", proficiency: 4 },
      ],
      status: "Away",
      endpoint_type: "pstn",
      pstn_endpoint: `+1415555${String(1000 + i).slice(-4)}`,
      endpoint_value: `+1415555${String(1000 + i).slice(-4)}`,
      softphone_notice: null,
    };
  }
  for (const key of Object.keys(records).filter((item) => item.startsWith("agent:"))) {
    const agent = records[key];
    agent.status = "Away";
  }
  records[`agent:${MAYA}`] = {
    ...(records[`agent:${MAYA}`] ?? { id: MAYA }),
    status: "Available",
    endpoint_type: "pstn",
    endpoint_value: "+14155550101",
    skills: [
      { skill: "intake", proficiency: 9 },
      { skill: "referral", proficiency: 6 },
    ],
  };

  let legIndex = 0;
  for (let i = 0; i < 40; i += 1) {
    const id = `call_wait_${String(i).padStart(2, "0")}`;
    records[`call:${id}`] = {
      id,
      state: "queued",
      direction: "inbound",
      queue_id: "q_intake",
      skill: "intake",
      caller_label: `Waiting Caller ${i}`,
      caller_number: `+1415555${String(2000 + i).slice(-4)}`,
      destination_number: "+12028675300",
      reason: "Questions about services and scheduling",
      created_at: ISO(NOW - (60 + i) * 1000),
      queue_entered_at: ISO(NOW - (60 + i) * 1000),
      updated_at: ISO(NOW - (60 + i) * 1000),
      offered_agent_id: i === 0 ? MAYA : null,
      disposition: null,
      queue_attempts: 1,
      transcript_summary:
        "Caller is asking about home health intake, insurance coverage, and the next available appointment. Needs a Spanish interpreter.",
    };
    addLeg(records, id, "customer", legIndex++);
  }

  const liveAgents = extras.slice(0, 20);
  for (let i = 0; i < 20; i += 1) {
    const id = `call_live_${String(i).padStart(2, "0")}`;
    const agentId = liveAgents[i];
    records[`agent:${agentId}`].status = "Busy";
    records[`call:${id}`] = {
      id,
      state: "bridged",
      direction: "inbound",
      queue_id: "q_intake",
      skill: "intake",
      agent_id: agentId,
      offered_agent_id: agentId,
      caller_label: `Live Caller ${i}`,
      caller_number: `+1415555${String(3000 + i).slice(-4)}`,
      destination_number: "+12028675300",
      reason: "Questions about services and scheduling",
      created_at: ISO(NOW - (200 + i) * 1000),
      queue_entered_at: ISO(NOW - (200 + i) * 1000),
      connected_at: ISO(NOW - (150 + i) * 1000),
      updated_at: ISO(NOW - 1000),
      disposition: null,
      muted: false,
      held: false,
      control_state: {},
      notes: "",
      transcript_summary:
        "Caller is asking about home health intake, insurance coverage, and next steps.",
      parts: [
        {
          id: `part_${id}_0`,
          agent_id: agentId,
          from: ISO(NOW - (200 + i) * 1000),
          started_at: ISO(NOW - (150 + i) * 1000),
          ended_at: null,
          outcome: null,
        },
      ],
    };
    addLeg(records, id, "customer", legIndex++);
    addLeg(records, id, "agent", legIndex++);
  }
  const baseCallback = {
    phone: "+14155550188",
    reason: "Callback requested",
    queue_id: "q_intake",
    skill: "intake",
    source: "queue",
    status: "pending",
    call_id: null,
    agent_id: null,
    offered_agent_id: null,
    disposition: null,
    last_error: null,
    waiting_since: ISO(NOW - 100000),
    order_since: ISO(NOW - 100000),
    next_try_at: null,
    attempts: 0,
    asked_count: 1,
    claimed_at: null,
    offer_expires_at: null,
    skipped_agent_ids: [],
    created_at: ISO(NOW - 100000),
    updated_at: ISO(NOW - 100000),
    started_at: null,
    ended_at: null,
  };
  records["callback:cb_maya"] = {
    ...baseCallback,
    id: "cb_maya",
    name: "Maya Callback",
    agent_id: MAYA,
  };
  records["callback:cb_offered"] = {
    ...baseCallback,
    id: "cb_offered",
    name: "Offered Callback",
    offered_agent_id: MAYA,
    created_at: ISO(NOW - 105000),
    updated_at: ISO(NOW - 105000),
  };
  records["callback:cb_luis"] = {
    ...baseCallback,
    id: "cb_luis",
    name: "Luis Callback",
    agent_id: LUIS,
    created_at: ISO(NOW - 110000),
    updated_at: ISO(NOW - 110000),
  };
  return records;
}

function byteLength(value) {
  return Buffer.byteLength(JSON.stringify(value));
}

test("with 40 waiting, 30 staff and 20 live calls, Answer answers with the changed part only", async (t) => {
  const records = heavyRecords();
  const app = await openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => NOW,
    start: false,
  });
  t.after(() => closeApp());
  try {
    const full = await app.ask("state", { viewer: ADMIN });
    const fullBytes = byteLength(full);
    assert.equal(full.snapshot.agents.length, 30);
    assert.equal(full.snapshot.calls.length, 60, "40 waiting + 20 live calls");
    assert.ok(fullBytes > 60 * 1024, `full state is ${fullBytes} bytes`);

    const res = await app.press({
      viewer: ADMIN,
      agentId: MAYA,
      event: { type: "call.answerQueued", callId: "call_wait_00", agentId: MAYA },
    });
    assert.equal(res.ok, true, JSON.stringify(res));
    const state = res.state;
    assert.equal(state.partial, true, "answer above 60 KB or 5 ms carries the changed part");
    assert.equal(state.version, full.version + 1);
    const answerBytes = byteLength(state);
    assert.ok(answerBytes < 10 * 1024, `changed-part answer is ${answerBytes} bytes`);
    assert.ok(answerBytes < fullBytes / 5, "changed-part answer is far smaller than full state");

    assert.deepEqual(state.snapshot.calls.map((call) => call.id), ["call_wait_00"]);
    assert.equal(state.snapshot.calls[0].state, "agent_ringing");
    assert.equal(state.snapshot.calls[0].agent_id, MAYA);
    assert.ok(state.snapshot.legs.length >= 1);
    assert.ok(
      state.snapshot.legs.every((leg) => leg.work_item_id === "call_wait_00"),
      "only legs for this call travel",
    );
    assert.deepEqual(state.snapshot.agents.map((agent) => agent.id), [MAYA]);
    assert.deepEqual(
      state.snapshot.callbacks.map((callback) => callback.id).sort(),
      ["cb_maya", "cb_offered"],
      "only this person's callbacks travel",
    );
    assert.deepEqual(state.removedCallIds, []);
    assert.deepEqual(state.removedCallbackIds, []);
  } finally {
    await closeApp();
  }
});

test("a small answer stays whole; forced limits send changed part with removals", async () => {
  const records = seedCallRecords({
    settings: { softphone: false, autoRing: false, mode: "demo" },
  });
  records[`agent:${MAYA}`] = {
    ...(records[`agent:${MAYA}`] ?? { id: MAYA }),
    status: "Busy",
    endpoint_type: "pstn",
    endpoint_value: "+14155550101",
  };
  records["call:call_done"] = {
    id: "call_done",
    state: "ended",
    direction: "inbound",
    queue_id: "q_intake",
    skill: "intake",
    agent_id: MAYA,
    offered_agent_id: MAYA,
    caller_label: "Done Caller",
    caller_number: "+14155550181",
    created_at: ISO(NOW - 5000),
    queue_entered_at: ISO(NOW - 5000),
    connected_at: ISO(NOW - 4000),
    ended_at: ISO(NOW - 1000),
    updated_at: ISO(NOW - 1000),
    disposition: null,
  };
  addLeg(records, "call_done", "customer", 0);
  const callback = {
    id: "cb_open",
    phone: "+14155550189",
    name: "Open Callback",
    reason: "Callback requested",
    queue_id: "q_intake",
    skill: "intake",
    source: "queue",
    status: "pending",
    call_id: null,
    agent_id: MAYA,
    offered_agent_id: null,
    disposition: null,
    last_error: null,
    waiting_since: ISO(NOW - 10000),
    order_since: ISO(NOW - 10000),
    next_try_at: null,
    attempts: 0,
    asked_count: 1,
    claimed_at: null,
    offer_expires_at: null,
    skipped_agent_ids: [],
    created_at: ISO(NOW - 10000),
    updated_at: ISO(NOW - 10000),
    started_at: null,
    ended_at: null,
  };
  records["callback:cb_open"] = callback;
  const app = await openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => NOW,
    start: false,
  });
  try {
    const loose = await app.press({
      viewer: ADMIN,
      limits: { bytes: 10 * 1024 * 1024, ms: 60000 },
      event: {
        type: "call.dispose",
        callId: "call_done",
        disposition: "Resolved",
        notes: "done",
      },
    });
    assert.equal(loose.ok, true, JSON.stringify(loose));
    assert.equal(loose.state.partial, undefined, "under the limits the whole state answers");
    assert.ok(loose.state.snapshot);
    assert.equal(
      loose.state.snapshot.calls.some((call) => call.id === "call_done"),
      false,
      "disposed call left live state",
    );
  } finally {
    await closeApp();
  }

  // Same removal, but with forced limits, reports the removed call id.
  const app2 = await openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => NOW,
    start: false,
  });
  try {
    const disposed = await app2.press({
      viewer: ADMIN,
      limits: { bytes: 1 },
      event: {
        type: "call.dispose",
        callId: "call_done",
        disposition: "Resolved",
        notes: "done",
      },
    });
    assert.equal(disposed.ok, true, JSON.stringify(disposed));
    assert.equal(disposed.state.partial, true);
    assert.deepEqual(disposed.state.removedCallIds, ["call_done"]);
    assert.deepEqual(disposed.state.snapshot.calls, []);
    assert.deepEqual(disposed.state.removedCallbackIds, []);

    const closed = await app2.press({
      viewer: ADMIN,
      limits: { bytes: 1 },
      event: { type: "callbacks:close", callbackId: "cb_open", reason: "cancelled" },
    });
    assert.equal(closed.ok, true, JSON.stringify(closed));
    assert.equal(closed.state.partial, true);
    assert.deepEqual(closed.state.removedCallbackIds, ["cb_open"]);
    assert.deepEqual(closed.state.snapshot.callbacks, []);
  } finally {
    await closeApp();
  }
});

test("applyDeskState ignores an older version and merges a partial answer by row", () => {
  const previous = {
    version: 5,
    mode: "demo",
    viewer: { id: "person_admin", role: "admin" },
    snapshot: {
      calls: [
        { id: "call_a", state: "queued" },
        { id: "call_b", state: "queued" },
        { id: "call_c", state: "bridged" },
      ],
      legs: [
        { id: "leg_a", work_item_id: "call_a" },
        { id: "leg_b", work_item_id: "call_b" },
        { id: "leg_c", work_item_id: "call_c" },
      ],
      agents: [
        { id: MAYA, status: "Available" },
        { id: LUIS, status: "Available" },
      ],
      callbacks: [
        { id: "cb_maya_old", agent_id: MAYA },
        { id: "cb_luis", agent_id: LUIS },
        { id: "cb_maya_removed", agent_id: MAYA },
      ],
      queues: [{ id: "q_intake" }],
      settings: { autoRing: false },
    },
  };

  const olderFull = { ...previous, version: 4, snapshot: { ...previous.snapshot, calls: [] } };
  assert.equal(applyDeskState(previous, olderFull), previous, "an older answer never overwrites");

  const olderPartial = {
    version: 4,
    partial: true,
    agentId: MAYA,
    snapshot: { calls: [{ id: "call_a", state: "ended" }], legs: [], agents: [], callbacks: [] },
  };
  assert.equal(applyDeskState(previous, olderPartial), previous, "an older partial never overwrites");

  const unchanged = applyDeskState(previous, {
    version: 5,
    unchanged: true,
    message: "nothing since version 5",
    viewer: { id: "person_admin", role: "admin" },
  });
  assert.equal(unchanged.version, 5);
  assert.equal(unchanged.snapshot, previous.snapshot, "nothing new keeps the same snapshot");

  const merged = applyDeskState(previous, {
    version: 6,
    partial: true,
    agentId: MAYA,
    mode: "demo",
    removedCallIds: ["call_b"],
    removedCallbackIds: ["cb_maya_removed"],
    snapshot: {
      calls: [{ id: "call_a", state: "agent_ringing", agent_id: MAYA }],
      legs: [{ id: "leg_a", work_item_id: "call_a", state: "answered" }],
      agents: [{ id: MAYA, status: "Busy" }],
      callbacks: [{ id: "cb_maya_new", agent_id: MAYA, offered_agent_id: MAYA }],
    },
  });
  assert.equal(merged.version, 6);
  assert.deepEqual(
    merged.snapshot.calls.map((call) => call.id).sort(),
    ["call_a", "call_c"],
    "changed call updated, removed call dropped, other calls kept",
  );
  assert.equal(merged.snapshot.calls.find((call) => call.id === "call_a").state, "agent_ringing");
  assert.deepEqual(
    merged.snapshot.legs.map((leg) => leg.id).sort(),
    ["leg_a", "leg_c"],
    "legs of removed calls dropped",
  );
  assert.equal(merged.snapshot.legs.find((leg) => leg.id === "leg_a").state, "answered");
  assert.deepEqual(
    merged.snapshot.agents.map((agent) => agent.id).sort(),
    [LUIS, MAYA],
    "agents merged by id",
  );
  assert.equal(merged.snapshot.agents.find((agent) => agent.id === MAYA).status, "Busy");
  assert.deepEqual(
    merged.snapshot.callbacks.map((callback) => callback.id).sort(),
    ["cb_luis", "cb_maya_new"],
    "this person's callbacks replaced, other people's kept",
  );
  assert.deepEqual(merged.snapshot.queues, previous.snapshot.queues, "untouched state kept");
  assert.deepEqual(merged.snapshot.settings, previous.snapshot.settings);
  assert.deepEqual(merged.viewer, previous.viewer);
});

test("two press answers arriving in the wrong order keep the newer answer", async (t) => {
  const records = seedCallRecords({
    settings: { softphone: false, autoRing: false, mode: "demo" },
  });
  records[`agent:${MAYA}`] = {
    ...(records[`agent:${MAYA}`] ?? { id: MAYA }),
    status: "Available",
    endpoint_type: "pstn",
    endpoint_value: "+14155550101",
    skills: [{ skill: "intake", proficiency: 9 }],
  };
  records[`agent:${LUIS}`] = {
    ...(records[`agent:${LUIS}`] ?? { id: LUIS }),
    status: "Available",
    endpoint_type: "pstn",
    endpoint_value: "+14155550102",
    skills: [{ skill: "intake", proficiency: 9 }],
  };
  for (const [id, offered] of [
    ["call_first", MAYA],
    ["call_second", LUIS],
  ]) {
    records[`call:${id}`] = {
      id,
      state: "queued",
      direction: "inbound",
      queue_id: "q_intake",
      skill: "intake",
      caller_label: `Caller ${id}`,
      caller_number: "+14155550181",
      created_at: ISO(NOW - 1000),
      queue_entered_at: ISO(NOW - 1000),
      updated_at: ISO(NOW - 1000),
      offered_agent_id: offered,
      disposition: null,
    };
    addLeg(records, id, "customer", 0);
  }
  const app = await openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => NOW,
    start: false,
  });
  t.after(() => closeApp());
  try {
    const initial = await app.ask("state", { viewer: ADMIN });
    const first = await app.press({
      viewer: ADMIN,
      agentId: MAYA,
      limits: { bytes: 1 },
      event: { type: "call.answerQueued", callId: "call_first", agentId: MAYA },
    });
    const second = await app.press({
      viewer: ADMIN,
      agentId: LUIS,
      limits: { bytes: 1 },
      event: { type: "call.answerQueued", callId: "call_second", agentId: LUIS },
    });
    assert.equal(first.ok, true, JSON.stringify(first));
    assert.equal(second.ok, true, JSON.stringify(second));
    assert.equal(first.state.partial, true);
    assert.equal(second.state.partial, true);
    assert.ok(second.state.version > first.state.version);

    // The newer answer arrives first, then the older one comes back late.
    const afterNewer = applyDeskState(initial, second.state);
    const afterLateOlder = applyDeskState(afterNewer, first.state);
    assert.equal(afterLateOlder, afterNewer, "the late older answer is discarded");
    assert.equal(afterLateOlder.version, second.state.version);
    assert.equal(
      afterLateOlder.snapshot.calls.find((call) => call.id === "call_second").agent_id,
      LUIS,
    );
    assert.equal(
      afterLateOlder.snapshot.agents.find((agent) => agent.id === LUIS).status !== "Available",
      true,
      "the newer press's person update stays",
    );
    // In the natural order both changes merge.
    const natural = applyDeskState(applyDeskState(initial, first.state), second.state);
    assert.equal(natural.version, second.state.version);
    assert.equal(natural.snapshot.calls.find((call) => call.id === "call_first").agent_id, MAYA);
    assert.equal(natural.snapshot.calls.find((call) => call.id === "call_second").agent_id, LUIS);
  } finally {
    await closeApp();
  }
});

test("changed-part answer builds only the part", async () => {
  // Counted rows replace the old wall-clock bound: a 2 ms deadline fails on a
  // busy machine without saying anything about how much the answer built.
  const { press } = await import("../lib/center/press.mjs");
  const { answerQuestion } = await import("../lib/center/questions.mjs");
  const records = heavyRecords();
  const app = await openApp({
    store: new MemoryStore({ records, version: 1 }),
    clock: () => NOW,
    start: false,
  });
  try {
    await app.ask("state", { viewer: ADMIN });
    const event = { type: "call.answerQueued", callId: "call_wait_00", agentId: MAYA };
    const asked = [];
    const ctx = {
      center: app.center,
      historyStore: app.historyStore,
      async answerQuestion(inner, name, args) {
        asked.push(name);
        return answerQuestion(inner, name, args);
      },
    };
    const res = await press(ctx, { viewer: ADMIN, agentId: MAYA, event });
    assert.equal(res.ok, true, JSON.stringify(res));
    assert.equal(res.state.partial, true);
    assert.deepEqual(asked, ["pressPart"], "the whole state is never built for a changed-part press");
    assert.deepEqual(
      res.state.snapshot.calls.map((call) => call.id),
      ["call_wait_00"],
      "only the changed call is built",
    );
    const legCalls = res.state.snapshot.legs.map((leg) => leg.work_item_id);
    assert.ok(legCalls.length > 0, "the changed call's legs are present");
    assert.equal(
      legCalls.every((id) => id === "call_wait_00"),
      true,
      "only the changed call's legs are built",
    );
    assert.deepEqual(
      res.state.snapshot.agents.map((agent) => agent.id),
      [MAYA],
      "only the acting staff row is built",
    );
    assert.equal(
      res.state.snapshot.callbacks.some((callback) => callback.id === "cb_luis"),
      false,
      "another staff member's callback is not built",
    );

    for (let i = 0; i < 9; i += 1) {
      const part = await answerQuestion(ctx, "pressPart", {
        viewer: ADMIN,
        payload: event,
        result: res.result,
        agentId: MAYA,
      });
      assert.equal(part.partial, true);
      assert.equal(part.snapshot.calls.length, 1, "part stays one call on repeat builds");
      assert.equal(part.snapshot.agents.length, 1, "part stays one staff row on repeat builds");
      assert.ok(
        part.snapshot.legs.every((leg) => leg.work_item_id === "call_wait_00"),
        "part stays one call's legs on repeat builds",
      );
    }
  } finally {
    await closeApp();
  }
});
