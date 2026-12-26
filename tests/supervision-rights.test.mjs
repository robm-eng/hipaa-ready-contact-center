import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_SUPERVISION = "1";

const { MemoryStore } = await import("../lib/center/store.mjs");
const { openCenter } = await import("../lib/center/center.mjs");
const { callPlans, seedCallRecords } = await import("../lib/center/calls.mjs");
const { guardedPlans } = await import("../lib/center/people.mjs");
const { supervisionPlans } = await import("../lib/center/supervision.mjs");
const { applySupervisionDrop } = await import("../lib/center/access-removal.mjs");

const NOW = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const CALL_ID = "call_1";
const MAYA = "agt_maya";
const PRIYA = "agt_priya";
const LUIS = "agt_luis";

function entry(id, supervisorId, mode = "listen", targetId = null, extra = {}) {
  return {
    id,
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

function part(agentId, seq, role = "owner", extra = {}) {
  return {
    id: `part_${CALL_ID}_${seq}`,
    seq,
    agent_id: agentId,
    name: agentId,
    role,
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

function callRecord(overrides = {}) {
  return {
    id: CALL_ID,
    direction: "inbound",
    state: "bridged",
    queue_id: "q_intake",
    line_id: "q_intake",
    skill: "intake",
    priority: 5,
    agent_id: MAYA,
    offered_agent_id: MAYA,
    connected_at: iso(NOW - 10000),
    waiting_since: iso(NOW - 30000),
    queue_entered_at: iso(NOW - 30000),
    created_at: iso(NOW - 30000),
    updated_at: iso(NOW - 10000),
    callback_id: null,
    staff_audio: "browser",
    relay_version: 3,
    parts: [part(MAYA, 1)],
    transfer: null,
    joining: null,
    disposition: null,
    supervision: [],
    ...overrides,
  };
}

function person(id, username, role, staffId) {
  return {
    id,
    username,
    display_name: username,
    role,
    staff_id: staffId,
    active: true,
    password_hash: "hash",
    password_salt: "salt",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: iso(NOW - 1000),
    updated_at: iso(NOW - 1000),
  };
}

function session(id, userId) {
  return {
    id,
    user_id: userId,
    created_at: iso(NOW - 1000),
    expires_at: iso(NOW + 12 * 60 * 60 * 1000),
    idle_at: iso(NOW - 1000),
    revoked_at: null,
  };
}

function baseState(supervision, extraParts = []) {
  const records = seedCallRecords({ settings: { autoRing: false, softphone: false, mode: "demo" } });
  records[`call:${CALL_ID}`] = callRecord({ supervision, parts: [part(MAYA, 1), ...extraParts] });
  records["person:p_priya"] = person("p_priya", "priya", "supervisor", PRIYA);
  records["session:s_priya"] = session("s_priya", "p_priya");
  records["person:p_maya"] = person("p_maya", "maya", "agent", MAYA);
  records["session:s_maya"] = session("s_maya", "p_maya");
  return records;
}

async function openRightsCenter(supervision) {
  const store = new MemoryStore({ records: baseState(supervision) });
  return {
    store,
    center: await openCenter({
      store,
      plans: guardedPlans({ ...callPlans(), ...supervisionPlans() }),
      clock: () => NOW,
    }),
  };
}

test("center rights: mode uses coach/join right and stop always works for own signed-in session", async () => {
  const { center } = await openRightsCenter([
    entry("sv_priya", PRIYA),
    entry("sv_maya", MAYA, "coach", MAYA),
  ]);
  const coach = await center.submit({
    type: "supervision.mode",
    session_id: "s_priya",
    callId: CALL_ID,
    sessionId: "sv_priya",
    mode: "coach",
    targetId: MAYA,
    actorId: PRIYA,
    supervisorId: PRIYA,
  });
  assert.equal(coach.result.ok, true, JSON.stringify(coach.result));
  assert.equal(coach.result.session.mode, "coach");

  const joined = await center.submit({
    type: "supervision.mode",
    session_id: "s_priya",
    callId: CALL_ID,
    sessionId: "sv_priya",
    mode: "join",
    actorId: PRIYA,
    supervisorId: PRIYA,
  });
  assert.equal(joined.result.ok, true, JSON.stringify(joined.result));
  assert.equal(joined.result.session.mode, "join");

  const agentCoach = await center.submit({
    type: "supervision.mode",
    session_id: "s_maya",
    callId: CALL_ID,
    sessionId: "sv_maya",
    mode: "join",
    actorId: MAYA,
    supervisorId: MAYA,
  });
  assert.equal(agentCoach.result.ok, false);
  assert.equal(agentCoach.result.denied, true);

  const forged = await center.submit({
    type: "supervision.stop",
    session_id: "s_maya",
    callId: CALL_ID,
    sessionId: "sv_priya",
    actorId: PRIYA,
    supervisorId: PRIYA,
  });
  assert.equal(forged.result.ok, false);
  assert.equal(forged.result.denied, true);

  const stopped = await center.submit({
    type: "supervision.stop",
    session_id: "s_maya",
    callId: CALL_ID,
    sessionId: "sv_maya",
    actorId: MAYA,
    supervisorId: MAYA,
  });
  assert.equal(stopped.result.ok, true, JSON.stringify(stopped.result));
  const call = center.read()[`call:${CALL_ID}`];
  assert.deepEqual(call.supervision.map((row) => row.id), ["sv_priya"]);

  const signedOut = await center.submit({
    type: "supervision.stop",
    callId: CALL_ID,
    sessionId: "sv_priya",
    actorId: PRIYA,
    supervisorId: PRIYA,
  });
  assert.equal(signedOut.result.denied, true);
});

test("applySupervisionDrop: lost coach/join falls back to listen, lost listen ends session", () => {
  const state = baseState(
    [
      entry("sv_listen", LUIS, "listen"),
      entry("sv_coach", LUIS, "coach", MAYA, { id: "sv_coach" }),
      entry("sv_join", LUIS, "join", MAYA, { id: "sv_join" }),
    ],
    [part(LUIS, 2, "joined_out_loud", { preset: "Joined to help" })],
  );

  const coachLost = applySupervisionDrop(state, {
    staffId: LUIS,
    now: NOW + 1000,
    rights: { listen: true, coach: false, join: true },
  });
  let call = coachLost.changes[`call:${CALL_ID}`];
  assert.equal(call.supervision.find((row) => row.id === "sv_listen").mode, "listen");
  assert.equal(call.supervision.find((row) => row.id === "sv_coach").mode, "listen");
  assert.equal(call.supervision.find((row) => row.id === "sv_coach").target_id, null);
  assert.equal(call.supervision.find((row) => row.id === "sv_join").mode, "join");
  assert.equal(call.gate_staff, undefined);

  const joinLost = applySupervisionDrop(
    baseState(
      [entry("sv_join", LUIS, "join", MAYA), entry("sv_coach", LUIS, "coach", MAYA)],
      [part(LUIS, 2, "joined_out_loud", { preset: "Joined to help" })],
    ),
    {
      staffId: LUIS,
      now: NOW + 1000,
      rights: { listen: true, coach: true, join: false },
    },
  );
  call = joinLost.changes[`call:${CALL_ID}`];
  assert.equal(call.supervision.find((row) => row.id === "sv_join").mode, "listen");
  assert.equal(call.supervision.find((row) => row.id === "sv_coach").mode, "coach");
  const joinedPart = call.parts.find((p) => p.agent_id === LUIS);
  assert.ok(joinedPart.ended_at, "joined part closed");

  const listenLost = applySupervisionDrop(state, {
    staffId: LUIS,
    now: NOW + 1000,
    rights: { listen: false, coach: true, join: true },
  });
  call = listenLost.changes[`call:${CALL_ID}`];
  assert.equal(call.supervision.some((row) => row.supervisor_id === LUIS), false);
  const endedRows = listenLost.log.filter((row) => row.action === "supervision.ended");
  assert.equal(endedRows.length, 3);
  for (const row of endedRows) {
    assert.equal(row.userId, LUIS);
    assert.equal(row.resource, CALL_ID);
    assert.match(row.detail, /reason=access_removed/);
    assert.match(row.detail, /seconds=/);
  }
  assert.deepEqual(
    endedRows.map((row) => /session=([^;]+); mode=([^;]+)/.exec(row.detail).slice(1)).sort(),
    [["sv_coach", "coach"], ["sv_join", "join"], ["sv_listen", "listen"]],
  );

  // Losing only coach or join writes one mode_changed row for that session
  // and an ended row only for a session that loses listening.
  const onlyCoach = coachLost.log.filter((row) => row.action === "supervision.mode_changed");
  assert.equal(onlyCoach.length, 1);
  assert.match(onlyCoach[0].detail, /^session=sv_coach; from=coach; to=listen$/);
  assert.equal(coachLost.log.some((row) => row.action === "supervision.ended"), false);
  const onlyJoin = joinLost.log.filter((row) => row.action === "supervision.mode_changed");
  assert.equal(onlyJoin.length, 1);
  assert.match(onlyJoin[0].detail, /^session=sv_join; from=join; to=listen$/);
  assert.equal(joinLost.log.some((row) => row.action === "supervision.ended"), false);
});
