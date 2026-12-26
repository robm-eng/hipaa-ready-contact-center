import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { createClient } from "../lib/center/client.mjs";
import { liveCall, partAwaitingOutcome } from "../lib/ui-state.mjs";

const NOW = Date.UTC(2026, 11, 24, 12, 0, 0);
const iso = (ms) => new Date(ms).toISOString();
const MAYA = "agt_maya";
const LUIS = "agt_luis";
const PRIYA = "agt_priya";
const OWEN = "agt_owen";
const JORDAN = "call_jordan";
const QUEUED = "call_queue";
const HIDDEN = "call_hidden";
const HANDOVER = "call_handover";
const ENDED = "call_ended_part";

function callRecord(id, extra = {}) {
  return {
    id,
    state: "bridged",
    direction: "inbound",
    agent_id: MAYA,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    reason: "New home-health intake after hospital discharge",
    notes: "Prefers morning visits.",
    queue_entered_at: iso(NOW - 41_000),
    connected_at: iso(NOW - 133_000),
    created_at: iso(NOW - 133_000),
    disposition: null,
    transfer: null,
    joining: null,
    owner_lost_at: null,
    parts: [],
    ...extra,
  };
}

function records() {
  const base = seedCallRecords({ settings: { autoRing: false, softphone: false, mode: "demo" } });
  for (const agentId of [MAYA, LUIS, PRIYA]) {
    base[`presence:${agentId}`] = {
      tab: "tab_1",
      ready: true,
      mic: "granted",
      epoch: 1,
      seq: 1,
      last_seen_ms: NOW,
      updated_at: iso(NOW),
    };
  }
  const mayaPart = {
    id: "part_maya",
    seq: 1,
    agent_id: MAYA,
    name: "Maya Chen",
    role: "owner",
    started_at: iso(NOW - 133_000),
    ended_at: null,
    end_reason: null,
    preset: null,
    outcome: null,
    recorded_at: null,
  };
  base[`call:${JORDAN}`] = callRecord(JORDAN, {
    parts: [mayaPart],
    transfer_seq: 1,
    transfer: {
      id: "tr_1",
      kind: "talk_first",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
      state: "offering",
      from: MAYA,
      to: LUIS,
      offered_at: iso(NOW),
      expires_at: iso(NOW + 25_000),
    },
  });
  base[`call:${QUEUED}`] = callRecord(QUEUED, {
    state: "queued",
    agent_id: null,
    created_at: iso(NOW),
    connected_at: null,
    parts: [],
  });
  base[`call:${HIDDEN}`] = callRecord(HIDDEN, {
    state: "queued",
    agent_id: MAYA,
    caller_label: "Hidden Caller",
    caller_number: "+14155550177",
    parts: [],
    transfer_seq: 1,
    transfer: {
      id: "tr_2",
      kind: "send_straight",
      target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
      state: "accepting",
      from: MAYA,
      to: LUIS,
      offered_at: iso(NOW),
      expires_at: iso(NOW + 25_000),
    },
  });
  base[`call:${HANDOVER}`] = callRecord(HANDOVER, {
    agent_id: LUIS,
    parts: [
      {
        id: "part_sender",
        seq: 1,
        agent_id: MAYA,
        name: "Maya Chen",
        role: "owner",
        started_at: iso(NOW - 133_000),
        ended_at: iso(NOW - 3_000),
        end_reason: "handed_off",
        preset: "Passed to Luis Ortega",
        outcome: null,
        recorded_at: null,
      },
      {
        id: "part_owner",
        seq: 2,
        agent_id: LUIS,
        name: "Luis Ortega",
        role: "owner",
        started_at: iso(NOW - 3_000),
        ended_at: null,
        end_reason: null,
        preset: null,
        outcome: null,
        recorded_at: null,
      },
    ],
  });
  base[`call:${ENDED}`] = callRecord(ENDED, {
    state: "ended",
    agent_id: LUIS,
    disposition: "Resolved",
    ended_at: iso(NOW - 1_000),
    parts: [
      {
        id: "part_ended_sender",
        seq: 1,
        agent_id: MAYA,
        name: "Maya Chen",
        role: "owner",
        started_at: iso(NOW - 133_000),
        ended_at: iso(NOW - 60_000),
        end_reason: "handed_off",
        preset: "Passed to Luis Ortega",
        outcome: null,
        recorded_at: null,
      },
      {
        id: "part_ended_owner",
        seq: 2,
        agent_id: LUIS,
        name: "Luis Ortega",
        role: "owner",
        started_at: iso(NOW - 60_000),
        ended_at: iso(NOW - 1_000),
        end_reason: "call_ended",
        preset: null,
        outcome: "Resolved",
        recorded_at: iso(NOW - 900),
      },
    ],
  });
  return base;
}

async function openClient() {
  const store = new MemoryStore({ records: records(), version: 1 });
  const center = await openCenter({ store, plans: callPlans(), clock: () => NOW });
  return { client: createClient({ center }), center };
}

const agentViewer = (agentId) => ({ id: `user_${agentId}`, name: agentId, kind: "user", role: "agent", agentId });
const callById = (state, id) => state.snapshot.calls.find((call) => call.id === id) ?? null;

test("offered colleague and owner see the transfer call unredacted; others do not", async () => {
  const { client } = await openClient();

  const luis = client.read(agentViewer(LUIS));
  const luisJordan = callById(luis, JORDAN);
  assert.ok(luisJordan, "offered colleague sees the call");
  assert.equal(luisJordan.caller_label, "Jordan Alvarez", "offer preview caller");
  assert.equal(luisJordan.caller_number, "+14155550181");
  assert.match(luisJordan.reason, /home-health intake/);
  assert.equal(luisJordan.notes, "Prefers morning visits.");
  assert.equal(luisJordan.transfer.target.id, LUIS);

  const maya = client.read(agentViewer(MAYA));
  const mayaJordan = callById(maya, JORDAN);
  assert.ok(mayaJordan, "sender sees the call");
  assert.equal(mayaJordan.caller_label, "Jordan Alvarez");
  assert.equal(mayaJordan.caller_number, "+14155550181");

  const priya = client.read(agentViewer(PRIYA));
  assert.equal(callById(priya, JORDAN), null, "unrelated colleague does not see the transfer call");
  assert.equal(callById(priya, HANDOVER), null, "unrelated colleague does not see the handed-over call");
  assert.equal(
    JSON.stringify(priya.snapshot).includes("Jordan Alvarez"),
    false,
    "no caller preview leaks to an unrelated colleague",
  );
  assert.equal(callById(priya, HIDDEN), null, "skill match does not reveal a transfer call");
  assert.equal(callById(priya, QUEUED).caller_label, "Caller", "ordinary queued call stays redacted");
  assert.equal(callById(priya, QUEUED).caller_number, "[redacted]");

  // People with a finished or open part see the handed-over call unredacted.
  const luisHandover = callById(luis, HANDOVER);
  assert.ok(luisHandover);
  assert.equal(luisHandover.caller_label, "Jordan Alvarez");
  const mayaHandover = callById(maya, HANDOVER);
  assert.ok(mayaHandover, "sender has a finished part on the call");
  assert.equal(mayaHandover.caller_label, "Jordan Alvarez");

  // An ended call with one unsaved part stays in the live snapshot for both.
  assert.ok(callById(maya, ENDED), "sender still needs the outcome form");
  assert.ok(callById(luis, ENDED));
  assert.equal(callById(priya, ENDED), null);
});

test("transfer screen data: staff, lines and presence come from the scoped snapshot", async () => {
  const { client } = await openClient();
  const state = client.read(agentViewer(LUIS));
  assert.ok(Array.isArray(state.snapshot.staff));
  const mayaRow = state.snapshot.staff.find((row) => row.agentId === MAYA);
  assert.deepEqual(mayaRow, { agentId: MAYA, name: "Maya Chen", role: "Support Specialist" });
  assert.ok(state.snapshot.staff.some((row) => row.agentId === LUIS));
  assert.ok(state.snapshot.staff.some((row) => row.agentId === PRIYA));
  assert.ok(state.snapshot.staff.some((row) => row.agentId === OWEN));

  assert.ok(Array.isArray(state.snapshot.lines));
  const intake = state.snapshot.lines.find((line) => line.id === "q_intake");
  assert.deepEqual(intake, { id: "q_intake", name: "General Support", open: true });
  assert.ok(state.snapshot.lines.some((line) => line.id === "q_triage"));

  assert.deepEqual(state.snapshot.presence[MAYA], {
    state: "Available",
    ready: true,
    mic_granted: true,
    seen_at: NOW,
  });
  assert.equal(state.snapshot.presence[OWEN], undefined, "no presence record, no presence row");

  // Light polls (navigation/other tabs) keep the same transfer data.
  const light = client.read(agentViewer(LUIS), { light: true });
  assert.equal(light.light, true);
  assert.equal(light.snapshot.staff.length, state.snapshot.staff.length);
  assert.deepEqual(light.snapshot.lines, state.snapshot.lines);
  assert.deepEqual(light.snapshot.presence, state.snapshot.presence);
  assert.ok(callById(light, JORDAN));
});

test("full viewers get staff, lines and presence; an unknown viewer gets empty lists", async () => {
  const { client } = await openClient();
  for (const viewer of [{ role: "admin" }, { role: "supervisor" }, { kind: "operator", role: "admin", agentId: null }]) {
    const state = client.read(viewer);
    assert.equal(callById(state, JORDAN).caller_label, "Jordan Alvarez");
    assert.ok(state.snapshot.staff.some((row) => row.agentId === LUIS));
    assert.ok(state.snapshot.lines.length >= 3);
    assert.ok(state.snapshot.presence[MAYA]);
  }
  const none = client.read({ role: "guest" });
  assert.deepEqual(none.snapshot.calls, []);
  assert.deepEqual(none.snapshot.staff, []);
  assert.deepEqual(none.snapshot.lines, []);
  assert.deepEqual(none.snapshot.presence, {});
});

test("liveCall keeps a finished transfer call while any part still has no outcome", () => {
  const call = {
    state: "ended",
    disposition: "Resolved",
    connected_at: iso(NOW - 10_000),
    parts: [
      { id: "p1", ended_at: iso(NOW - 5_000), outcome: "Resolved" },
      { id: "p2", ended_at: iso(NOW - 1_000), outcome: null },
    ],
  };
  assert.equal(partAwaitingOutcome(call), true);
  assert.equal(liveCall(call), true);
  const saved = { ...call, parts: [call.parts[0], { ...call.parts[1], outcome: "Callback scheduled" }] };
  assert.equal(partAwaitingOutcome(saved), false);
  assert.equal(liveCall(saved), false, "call leaves the desk once every part has an outcome");
  assert.equal(liveCall({ state: "bridged", parts: [] }), true);
  assert.equal(liveCall({ state: "ended", disposition: "Resolved", parts: [] }), false);
});
