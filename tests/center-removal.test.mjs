import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { guardedPlans, peoplePlans } from "../lib/center/people.mjs";
import { rankEntries } from "../lib/lines.mjs";

const NOW = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };

function auditRows(records) {
  return Object.values(records)
    .map((row) => (row && typeof row.audit === "object" ? row.audit : row))
    .filter((row) => row && typeof row.action === "string");
}

function part(agentId, seq, extra = {}) {
  return {
    id: `part_call_1_${seq}`,
    seq,
    agent_id: agentId,
    name: agentId,
    role: seq === 1 ? "owner" : "colleague",
    started_at: iso(NOW - 9000),
    ended_at: null,
    end_reason: null,
    preset: null,
    outcome: null,
    recorded_at: null,
    became_owner_at: seq === 1 ? iso(NOW - 9000) : null,
    ...extra,
  };
}

function sup(supervisorId, mode = "listen", targetId = null, extra = {}) {
  return {
    id: `sv_${supervisorId}_${mode}`,
    supervisor_id: supervisorId,
    name: supervisorId,
    mode,
    target_id: targetId,
    state: "active",
    started_at: iso(NOW - 5000),
    socket: 1,
    joined_at: null,
    connected_at: iso(NOW - 4000),
    ...extra,
  };
}

function callRecord(overrides = {}) {
  return {
    id: "call_1",
    direction: "inbound",
    state: "bridged",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    priority: 5,
    agent_id: "agt_maya",
    offered_agent_id: "agt_maya",
    connected_at: iso(NOW - 10000),
    waiting_since: iso(NOW - 30000),
    queue_entered_at: iso(NOW - 30000),
    created_at: iso(NOW - 30000),
    updated_at: iso(NOW - 10000),
    callback_id: null,
    staff_audio: "browser",
    relay_version: 3,
    parts: [],
    transfer: null,
    joining: null,
    disposition: null,
    ...overrides,
  };
}

function agentLeg(callId, extra = {}) {
  return {
    id: "leg_agent",
    work_item_id: callId,
    leg_role: "agent",
    endpoint_type: "browser",
    endpoint_value: null,
    call_control_id: "agent-cc-1",
    state: "answered",
    ...extra,
  };
}

async function setup(extraRecords = {}, { now = NOW } = {}) {
  const records = { ...seedCallRecords(SEED), ...extraRecords };
  const store = new MemoryStore({ records });
  const clock = { now };
  const center = await openCenter({
    store,
    plans: guardedPlans({ ...peoplePlans(), ...callPlans() }),
    clock: () => clock.now,
  });
  const first = await center.submit({
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    password_hash: "hash-a",
    password_salt: "salt-a",
  });
  assert.equal(first.result.ok, true);
  const adminSession = Object.keys(center.read())
    .find((key) => key.startsWith("session:"))
    .slice("session:".length);
  const added = await center.submit({
    type: "access.addPerson",
    session_id: adminSession,
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
    password_hash: "hash-m",
    password_salt: "salt-m",
  });
  assert.equal(added.result.ok, true);
  const mayaId = added.result.people.find((person) => person.username === "maya.chen").id;
  const addedLuis = await center.submit({
    type: "access.addPerson",
    session_id: adminSession,
    username: "luis.ortega",
    display_name: "Luis Ortega",
    role: "supervisor",
    staff_id: "agt_luis",
    password_hash: "hash-l",
    password_salt: "salt-l",
  });
  assert.equal(addedLuis.result.ok, true);
  const luisId = addedLuis.result.people.find((person) => person.username === "luis.ortega").id;
  return { center, store, clock, adminSession, mayaId, luisId };
}

async function remove(center, sessionId, personId) {
  return center.submit({
    type: "access.removePerson",
    session_id: sessionId,
    person_id: personId,
  });
}

function commands(records) {
  return Object.keys(records)
    .filter((key) => key.startsWith("cmd:"))
    .map((key) => records[key])
    .sort((a, b) => Number(a.seq) - Number(b.seq));
}

function commandNamed(records, name) {
  return commands(records).filter(
    (row) => row.kind === "command" && (row.command === name || row.params?.type === name),
  );
}

function relayBodies(records) {
  return commands(records).filter((row) => row.kind === "relay_control");
}

test("removal: not on a call sets staff Offline, revokes sessions, audits and pushes an access refresh", async () => {
  const { center, store, adminSession, mayaId } = await setup();
  const before = await store.load();
  const removed = await remove(center, adminSession, mayaId);
  assert.equal(removed.result.ok, true);
  assert.deepEqual(removed.result.removed_staff_ids, ["agt_maya"]);

  const loaded = await store.load();
  assert.equal(loaded.records["agent:agt_maya"].status, "Offline");
  assert.equal(loaded.records[`person:${mayaId}`].active, false);
  assert.ok(
    auditRows(loaded.records).some(
      (row) => row?.action === "user.removed" && row.resource === mayaId,
    ),
  );
  const cs = commands(loaded.records);
  assert.ok(cs.some((row) => row.kind === "command" && row.params?.type === "pushAccess"));
  assert.equal(commandNamed(loaded.records, "removeStaffFromCalls").length, 0);
  assert.equal(commandNamed(loaded.records, "dropSupervision").length, 0);
  assert.equal(commandNamed(loaded.records, "closeBrowserSocket").length, 0);
  assert.equal(before.records["call:call_1"], undefined);
});

test("removal: queued offer and callback offer are withdrawn, waiting time stays", async () => {
  const { center, store, adminSession, mayaId } = await setup({
    "call:call_1": callRecord({
      state: "queued",
      agent_id: null,
      offered_agent_id: "agt_maya",
      connected_at: null,
      wait_entered_at: iso(NOW - 30000),
    }),
    "callback:cb_1": {
      id: "cb_1",
      phone: "+12125550144",
      queue_id: "q_intake",
      status: "pending",
      offered_agent_id: "agt_maya",
      offer_expires_at: iso(NOW + 20000),
      waiting_since: iso(NOW - 20000),
    },
  });
  const removed = await remove(center, adminSession, mayaId);
  assert.equal(removed.result.ok, true);
  const loaded = await store.load();
  const call = loaded.records["call:call_1"];
  assert.equal(call.state, "queued");
  assert.equal(call.offered_agent_id, null);
  assert.equal(call.agent_id, null);
  assert.equal(call.waiting_since, iso(NOW - 30000));
  assert.equal(call.queue_id, "q_intake");
  const callback = loaded.records["callback:cb_1"];
  assert.equal(callback.offered_agent_id, null);
  assert.equal(callback.offer_expires_at, null);
  assert.equal(callback.queue_id, "q_intake");
  assert.equal(loaded.records["agent:agt_maya"].status, "Offline");
  assert.equal(commandNamed(loaded.records, "removeStaffFromCalls").length, 0);
  assert.equal(commandNamed(loaded.records, "closeBrowserSocket").length, 0);
});

test("removal: inbound owner alone goes back to the line keeping waiting_since and hold sound", async () => {
  const { center, store, adminSession, mayaId } = await setup({
    "call:call_1": callRecord({
      waiting_since: iso(NOW - 45000),
      parts: [part("agt_maya", 1)],
    }),
    "leg:leg_agent": agentLeg("call_1"),
  });
  const removed = await remove(center, adminSession, mayaId);
  assert.equal(removed.result.ok, true);
  const loaded = await store.load();
  const call = loaded.records["call:call_1"];
  assert.equal(call.state, "queued");
  assert.equal(call.agent_id, null);
  assert.equal(call.offered_agent_id, null);
  assert.equal(call.queue_id, "q_intake");
  assert.equal(call.line_id, "q_intake");
  assert.equal(call.waiting_since, iso(NOW - 45000));
  assert.ok(call.avoid_agent_ids?.includes("agt_maya"));

  const leg = loaded.records["leg:leg_agent"];
  assert.equal(leg.state, "ended");
  const hangups = commandNamed(loaded.records, "hangup");
  assert.equal(hangups.length, 1);
  assert.equal(hangups[0].params.callControlId, "agent-cc-1");

  const bodies = relayBodies(loaded.records);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].body.talk.length, 0);
  assert.equal(bodies[0].body.hold, true);
  assert.equal(bodies[0].body.listen.includes("agt_maya"), false);
  assert.deepEqual(bodies[0].body.bye, [{ user: "agt_maya", reason: "removed" }]);
  assert.ok(Number(bodies[0].body.v) > 3);

  assert.equal(commandNamed(loaded.records, "removeStaffFromCalls").length, 0);
  assert.ok(
    auditRows(loaded.records).some(
      (row) => row?.action === "access.removed_from_call" && row.resource === "call_1",
    ),
  );
  assert.equal(loaded.records["agent:agt_maya"].status, "Offline");
});

test("removal: colleague stays on the call and removed open part becomes Not recorded", async () => {
  const { center, store, adminSession, mayaId } = await setup({
    "call:call_1": callRecord({
      parts: [
        part("agt_maya", 1),
        part("agt_luis", 2, { role: "colleague" }),
      ],
      supervision: [sup("agt_maya"), sup("agt_luis")],
    }),
    "leg:leg_agent": agentLeg("call_1"),
  });
  const removed = await remove(center, adminSession, mayaId);
  assert.equal(removed.result.ok, true);
  const loaded = await store.load();
  const call = loaded.records["call:call_1"];
  assert.equal(call.state, "bridged");
  assert.equal(call.agent_id, "agt_luis");
  const mine = call.parts.find((p) => p.agent_id === "agt_maya");
  assert.notEqual(mine.ended_at, null);
  assert.equal(mine.outcome, "Not recorded");
  const colleague = call.parts.find((p) => p.agent_id === "agt_luis");
  assert.equal(colleague.ended_at, null);
  assert.equal(colleague.role, "owner");
  assert.equal(call.supervision.some((e) => e.supervisor_id === "agt_maya"), false);
  const bodies = relayBodies(loaded.records);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].body.hold, false);
  assert.deepEqual(bodies[0].body.talk, ["agt_luis"]);
  assert.deepEqual(bodies[0].body.bye, [{ user: "agt_maya", reason: "removed" }]);
  assert.equal(commandNamed(loaded.records, "closeBrowserSocket").length, 0);
});

test("removal: a brought-in colleague already joining becomes owner", async () => {
  const { center, store, adminSession, mayaId } = await setup({
    "call:call_1": callRecord({
      parts: [
        part("agt_maya", 1),
        part("agt_luis", 2, { role: "brought_in" }),
      ],
      joining: { agentId: "agt_luis", name: "Luis Ortega", transferId: "tr_1", role: "brought_in" },
    }),
    "leg:leg_agent": agentLeg("call_1"),
  });
  const removed = await remove(center, adminSession, mayaId);
  assert.equal(removed.result.ok, true);
  const call = (await store.load()).records["call:call_1"];
  assert.equal(call.agent_id, "agt_luis");
  assert.equal(call.joining, null);
  const colleague = call.parts.find((p) => p.agent_id === "agt_luis");
  assert.equal(colleague.role, "owner");
  assert.equal(colleague.ended_at, null);
});

test("removal: callback call goes back to the callback line near the front, always accepted", async () => {
  const { center, store, adminSession, mayaId } = await setup({
    "call:call_1": callRecord({
      direction: "outbound",
      state: "bridged",
      queue_id: null,
      line_id: null,
      callback_id: "cb_9",
      caller_number: "+12125550199",
      destination_number: "+12125550199",
      offered_agent_id: "agt_maya",
      waiting_since: null,
    }),
    "call:call_2": callRecord({
      id: "call_2",
      state: "queued",
      queue_id: "q_intake",
      line_id: "q_intake",
      agent_id: null,
      offered_agent_id: null,
      connected_at: null,
      priority: 5,
      waiting_since: iso(NOW - 1000),
    }),
    "callback:cb_9": {
      id: "cb_9",
      phone: "+12125550199",
      queue_id: "q_intake",
      skill: "intake",
      status: "calling",
      agent_id: "agt_maya",
      call_id: "call_1",
      waiting_since: iso(NOW - 60000),
      order_since: iso(NOW - 60000),
      created_at: iso(NOW - 60000),
    },
    "leg:leg_agent": agentLeg("call_1"),
  });
  const removed = await remove(center, adminSession, mayaId);
  assert.equal(removed.result.ok, true);
  const loaded = await store.load();
  const call = loaded.records["call:call_1"];
  assert.equal(call.state, "queued");
  assert.equal(call.agent_id, null);
  assert.equal(call.offered_agent_id, null);
  assert.equal(call.queue_id, "q_intake");
  assert.equal(call.line_id, "q_intake");
  assert.equal(call.waiting_since, iso(NOW - 60000));
  assert.equal(call.callback_id, "cb_9");
  assert.equal(loaded.records["leg:leg_agent"].state, "ended");

  // On the line, the returned callback caller ranks ahead of the fresh queued call.
  const state = {
    agents: Object.entries(loaded.records)
      .filter(([key]) => key.startsWith("agent:"))
      .map(([, value]) => value),
    queues: Object.entries(loaded.records)
      .filter(([key]) => key.startsWith("queue:"))
      .map(([, value]) => value),
    calls: Object.entries(loaded.records)
      .filter(([key]) => key.startsWith("call:"))
      .map(([, value]) => value),
    callbacks: Object.entries(loaded.records)
      .filter(([key]) => key.startsWith("callback:"))
      .map(([, value]) => value),
  };
  const ranked = rankEntries(state, NOW);
  const ids = ranked.filter((entry) => entry.lineId === "q_intake").map((entry) => entry.id);
  assert.equal(ids[0], "call_1");
});

test("removal: unconnected callback call still returns to its callback line", async () => {
  const { center, store, adminSession, mayaId } = await setup({
    "call:call_1": callRecord({
      direction: "outbound",
      state: "agent_ringing",
      queue_id: null,
      line_id: null,
      callback_id: "cb_10",
      connected_at: null,
      offered_agent_id: "agt_maya",
      waiting_since: null,
    }),
    "callback:cb_10": {
      id: "cb_10",
      phone: "+12125550198",
      queue_id: "q_intake",
      skill: "intake",
      status: "calling",
      agent_id: "agt_maya",
      call_id: "call_1",
      waiting_since: iso(NOW - 5000),
      created_at: iso(NOW - 5000),
    },
    "leg:leg_agent": agentLeg("call_1", { state: "dialing" }),
  });
  const removed = await remove(center, adminSession, mayaId);
  assert.equal(removed.result.ok, true);
  const call = (await store.load()).records["call:call_1"];
  assert.equal(call.state, "queued");
  assert.equal(call.queue_id, "q_intake");
  assert.equal(call.agent_id, null);
  assert.equal(call.offered_agent_id, null);
  assert.equal(call.waiting_since, iso(NOW - 5000));
});

test("removal: manual outbound call plays a short message then ends, never returns to a line", async () => {
  const { center, store, adminSession, mayaId } = await setup({
    "call:call_1": callRecord({
      direction: "outbound",
      state: "bridged",
      queue_id: null,
      line_id: null,
      callback_id: null,
      destination_number: "+12125550177",
      caller_number: "+12125550177",
      waiting_since: null,
      offered_agent_id: "agt_maya",
    }),
    "leg:leg_customer": agentLeg("call_1", {
      id: "leg_customer",
      leg_role: "customer",
      call_control_id: "cust-cc-1",
      state: "answered",
    }),
    "leg:leg_agent": agentLeg("call_1"),
  });
  const removed = await remove(center, adminSession, mayaId);
  assert.equal(removed.result.ok, true);
  const loaded = await store.load();
  const call = loaded.records["call:call_1"];
  assert.equal(call.state, "ended");
  assert.equal(call.agent_id, null);
  assert.equal(call.queue_id, null);
  assert.notEqual(call.ended_at, null);
  assert.equal(call.disposition, "Not recorded");
  assert.equal(auditRows(loaded.records).some((row) => row?.action === "access.removed_from_call" && row.resource === "call_1"), true);
  const hangups = commandNamed(loaded.records, "hangup");
  assert.ok(hangups.length >= 1);
  assert.ok(hangups.some((row) => row.params.callControlId === "cust-cc-1"));
  const spoken = commands(loaded.records).filter(
    (row) =>
      (row.kind === "command" && ["speak", "say", "notice"].includes(row.params?.type)) ||
      (row.kind === "relay_control" && Array.isArray(row.body?.say) && row.body.say.length > 0),
  );
  assert.ok(spoken.length >= 1, "expected a short message command before ending");
  const legs = Object.values(loaded.records).filter((row) => row?.work_item_id === "call_1");
  assert.ok(legs.every((row) => row.state === "ended"));
});

test("removal: supervision fields drop the removed person and the sound body is rebuilt without them", async () => {
  const { center, store, adminSession, luisId } = await setup({
    "call:call_1": callRecord({
      agent_id: "agt_maya",
      offered_agent_id: "agt_maya",
      parts: [part("agt_maya", 1)],
      supervision: [
        sup("agt_luis", "listen"),
        sup("agt_priya", "listen"),
        sup("agt_luis", "coach", "agt_maya", { id: "sv_luis_coach" }),
        sup("agt_priya", "coach", "agt_maya", { id: "sv_priya_coach" }),
      ],
      gate_staff: ["agt_maya", "agt_luis"],
    }),
    "agent:agt_luis": {
      id: "agt_luis",
      display_name: "Luis Ortega",
      skills: [{ skill: "intake", proficiency: 8 }],
      status: "Available",
      endpoint_type: "pstn",
      endpoint_value: "+14155550102",
    },
  });
  const removed = await remove(center, adminSession, luisId);
  assert.equal(removed.result.ok, true);
  const loaded = await store.load();
  const call = loaded.records["call:call_1"];
  const left = call.supervision.filter((e) => e.supervisor_id === "agt_luis");
  assert.equal(left.length, 0);
  const priya = call.supervision.filter((e) => e.supervisor_id === "agt_priya");
  assert.equal(priya.length, 2);
  assert.ok(priya.some((e) => e.mode === "listen"));
  assert.ok(priya.some((e) => e.mode === "coach" && e.target_id === "agt_maya"));
  assert.deepEqual(call.gate_staff, ["agt_maya"]);
  assert.equal(call.agent_id, "agt_maya");
  assert.equal(call.state, "bridged");
  const bodies = relayBodies(loaded.records);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].body.listen.includes("agt_luis"), false);
  assert.equal(bodies[0].body.coach.some((item) => item.by === "agt_luis"), false);
  assert.equal(commandNamed(loaded.records, "dropSupervision").length, 0);
  assert.equal(commandNamed(loaded.records, "removeStaffFromCalls").length, 0);
  assert.equal(commandNamed(loaded.records, "closeBrowserSocket").length, 0);
  assert.deepEqual(bodies[0].body.bye, [{ user: "agt_luis", reason: "removed" }]);
  assert.ok(
    auditRows(loaded.records).some(
      (row) => row?.action === "access.removed_from_call" && row.resource === "call_1",
    ),
  );
});

test("removal: removing a listening supervisor writes one access_removed ended row and keeps the other listener", async () => {
  const { center, store, adminSession, luisId } = await setup({
    "call:call_1": callRecord({
      parts: [part("agt_maya", 1)],
      supervision: [
        sup("agt_luis", "listen", null, { id: "sv_luis_listen" }),
        sup("agt_priya", "coach", "agt_luis", { id: "sv_priya_coach" }),
      ],
    }),
  });
  const removed = await remove(center, adminSession, luisId);
  assert.equal(removed.result.ok, true);
  const loaded = await store.load();
  const call = loaded.records["call:call_1"];
  assert.equal(call.state, "bridged");
  assert.deepEqual(call.supervision.map((row) => row.id), ["sv_priya_coach"]);
  assert.equal(call.supervision[0].mode, "listen");
  const rows = auditRows(loaded.records).filter(
    (row) => row.action.startsWith("supervision.") && row.resource === "call_1",
  );
  const ended = rows.filter((row) => row.action === "supervision.ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].user_id ?? ended[0].userId, "agt_luis");
  assert.match(ended[0].detail, /^session=sv_luis_listen; mode=listen; reason=access_removed; seconds=/);
  const changed = rows.filter((row) => row.action === "supervision.mode_changed");
  assert.equal(changed.length, 1);
  assert.match(changed[0].detail, /^session=sv_priya_coach; from=coach; to=listen$/);
});

test("removal: owner removal ends listening supervision and clears it from the requeued call", async () => {
  const { center, store, adminSession, mayaId } = await setup({
    "call:call_1": callRecord({
      parts: [part("agt_maya", 1)],
      supervision: [sup("agt_luis"), sup("agt_priya")],
    }),
    "leg:leg_agent": agentLeg("call_1"),
  });
  const removed = await remove(center, adminSession, mayaId);
  assert.equal(removed.result.ok, true);
  const loaded = await store.load();
  const call = loaded.records["call:call_1"];
  assert.equal(call.state, "queued");
  assert.equal(call.agent_id, null);
  assert.deepEqual(call.supervision, []);
  const ended = auditRows(loaded.records).filter(
    (row) => row.action === "supervision.ended" && row.resource === "call_1",
  );
  assert.equal(ended.length, 2);
  const bodies = relayBodies(loaded.records);
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0].body.listen, []);
  assert.equal(bodies[0].body.listen.includes("agt_luis"), false);
  assert.equal(bodies[0].body.listen.includes("agt_priya"), false);
});

test("role demotion losing listen, coach and join drops supervision without cutting the call", async () => {
  const { center, store, adminSession, luisId } = await setup({
    "call:call_1": callRecord({
      agent_id: "agt_maya",
      offered_agent_id: "agt_maya",
      parts: [part("agt_maya", 1)],
      supervision: [sup("agt_luis", "coach", "agt_maya")],
    }),
  });
  const changed = await center.submit({
    type: "access.setRole",
    session_id: adminSession,
    person_id: luisId,
    role: "agent",
  });
  assert.equal(changed.result.ok, true);
  assert.deepEqual(changed.result.dropped_supervision_ids, ["agt_luis"]);
  const loaded = await store.load();
  const call = loaded.records["call:call_1"];
  assert.equal(call.state, "bridged");
  assert.equal(call.agent_id, "agt_maya");
  assert.deepEqual(call.supervision, []);
  const bodies = relayBodies(loaded.records);
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].body.listen.includes("agt_luis"), false);
  assert.equal(bodies[0].body.coach.length, 0);
  assert.equal(commandNamed(loaded.records, "dropSupervision").length, 0);
  assert.equal(commandNamed(loaded.records, "closeBrowserSocket").length, 0);
  assert.equal(loaded.records["agent:agt_luis"].status, "Available");
  assert.equal(loaded.records[`person:${luisId}`].active, true);
  assert.ok(
    auditRows(loaded.records).some(
      (row) => row?.action === "user.role_changed" && row.resource === luisId,
    ),
  );
});

test("role demotion keeps call ownership and role changes that keep supervision do not drop it", async () => {
  const { center, store, adminSession, luisId } = await setup({
    "call:call_1": callRecord({
      agent_id: "agt_luis",
      offered_agent_id: "agt_luis",
      parts: [part("agt_luis", 1)],
      supervision: [sup("agt_luis")],
    }),
  });
  // Supervisor to admin keeps listen/coach/join: nothing drops.
  const promoted = await center.submit({
    type: "access.setRole",
    session_id: adminSession,
    person_id: luisId,
    role: "admin",
  });
  assert.equal(promoted.result.ok, true);
  assert.deepEqual(promoted.result.dropped_supervision_ids, []);
  let loaded = await store.load();
  assert.equal(loaded.records["call:call_1"].agent_id, "agt_luis");
  assert.equal(loaded.records["call:call_1"].supervision.length, 1);
  assert.equal(loaded.records["call:call_1"].supervision[0].supervisor_id, "agt_luis");
  assert.equal(commandNamed(loaded.records, "dropSupervision").length, 0);

  // Admin to supervisor keeps permissions too; then to agent drops supervision
  // but the call they own stays with them (call:own remains).
  await center.submit({
    type: "access.setRole",
    session_id: adminSession,
    person_id: luisId,
    role: "supervisor",
  });
  const demoted = await center.submit({
    type: "access.setRole",
    session_id: adminSession,
    person_id: luisId,
    role: "agent",
  });
  assert.equal(demoted.result.ok, true);
  assert.deepEqual(demoted.result.dropped_supervision_ids, ["agt_luis"]);
  loaded = await store.load();
  assert.equal(loaded.records["call:call_1"].agent_id, "agt_luis");
  assert.equal(loaded.records["call:call_1"].state, "bridged");
  assert.deepEqual(loaded.records["call:call_1"].supervision, []);
});

test("removal during a call survives a Center restart from the same store", async () => {
  const { center, store, adminSession, mayaId } = await setup({
    "call:call_1": callRecord({
      waiting_since: iso(NOW - 70000),
      parts: [part("agt_maya", 1)],
      supervision: [sup("agt_luis")],
    }),
    "leg:leg_agent": agentLeg("call_1"),
  });
  const maya = center.read()[`person:${mayaId}`];
  const signedIn = await center.submit({
    type: "access.signIn",
    username: "maya.chen",
    verified: true,
    version: maya.version,
    ip: "127.0.0.1",
  });
  assert.equal(signedIn.result.ok, true);
  const mayaSession = signedIn.result.session_id;
  const removed = await remove(center, adminSession, mayaId);
  assert.equal(removed.result.ok, true);
  const reopened = await openCenter({
    store,
    plans: guardedPlans({ ...peoplePlans(), ...callPlans() }),
    clock: () => NOW + 5000,
  });
  const records = reopened.read();
  assert.equal(records["agent:agt_maya"].status, "Offline");
  assert.equal(records["call:call_1"].state, "queued");
  assert.equal(records["call:call_1"].waiting_since, iso(NOW - 70000));
  assert.equal(records[`person:${mayaId}`].active, false);
  // Removed person's old session is revoked and refused after restart.
  const session = records[`session:${mayaSession}`];
  assert.ok(session);
  assert.notEqual(session.revoked_at, null);
  const refused = await reopened.submit({
    type: "access.touchSession",
    session_id: mayaSession,
  });
  assert.equal(refused.result.ok, false);
  assert.equal(refused.result.denied, true);
  assert.equal(refused.result.reason, "signed_out");
});
