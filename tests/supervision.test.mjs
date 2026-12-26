import test from "node:test";
import assert from "node:assert/strict";
import {
  supervisionWanted,
  canListen,
  canSwitch,
  startListen,
  onSocketConnected,
  setMode,
  stopListen,
  onSocketLost,
  onCallChanged,
  onConfirmTimeout,
  onUserLive,
  reapSupervision,
  reconcileLog,
  staffHint,
  engagedIds,
} from "../lib/supervision.mjs";
import { relayWanted, transferInvolved, removeStaffFromCall } from "../lib/transfers.mjs";

const NOW = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const CALL_ID = "call_sup";
const MAYA = "agt_maya";
const LUIS = "agt_luis";
const PRIYA = "agt_priya";
const OWEN = "agt_owen";

function part(agentId, seq, extra = {}) {
  return {
    id: `part_${CALL_ID}_${seq}`,
    seq,
    agent_id: agentId,
    name: agentId === MAYA ? "Maya Chen" : agentId === LUIS ? "Luis Ortega" : agentId,
    role: "owner",
    started_at: iso(NOW - 10000),
    ended_at: null,
    end_reason: null,
    preset: null,
    outcome: null,
    recorded_at: null,
    became_owner_at: iso(NOW - 10000),
    ...extra,
  };
}

function entry(fields = {}) {
  return {
    id: `sv_${fields.supervisor_id ?? PRIYA}_1`,
    supervisor_id: PRIYA,
    name: "Priya Shah",
    mode: "listen",
    target_id: null,
    state: "active",
    started_at: iso(NOW - 5000),
    socket: 7,
    joined_at: null,
    connected_at: iso(NOW - 4000),
    ...fields,
  };
}

function baseCall(extra = {}) {
  return {
    id: CALL_ID,
    direction: "inbound",
    state: "bridged",
    queue_id: "q_intake",
    line_id: "q_intake",
    agent_id: MAYA,
    offered_agent_id: MAYA,
    connected_at: iso(NOW - 10000),
    created_at: iso(NOW - 30000),
    updated_at: iso(NOW - 10000),
    staff_audio: "browser",
    relay_version: 4,
    parts: [part(MAYA, 1)],
    transfer: null,
    joining: null,
    disposition: null,
    gate_staff: [],
    supervision: [],
    ...extra,
  };
}

test("canListen: ended, not_staffed, busy and already reasons", () => {
  const call = baseCall();
  assert.deepEqual(canListen(call, PRIYA, [call], {}), { ok: true });
  assert.equal(canListen({ ...call, state: "ended" }, PRIYA, [call], {}).reason, "ended");
  const queued = { ...call, state: "queued", agent_id: null, offered_agent_id: null, parts: [] };
  assert.equal(canListen(queued, PRIYA, [queued], {}).reason, "not_staffed");
  // Already listening on this call.
  const listening = { ...call, supervision: [entry()] };
  assert.equal(canListen(listening, PRIYA, [listening], {}).reason, "already");
  // Owns a call.
  assert.equal(canListen(call, MAYA, [call], {}).reason, "busy");
  // Has an offer on another call.
  const offered = baseCall({ id: "call_offer", offered_agent_id: PRIYA, agent_id: null, parts: [] });
  assert.equal(canListen(call, PRIYA, [call, offered], {}).reason, "busy");
  // Supervises another call.
  const other = baseCall({ id: "call_other", supervision: [entry({ id: "sv_other" })] });
  assert.equal(canListen(call, PRIYA, [call, other], {}).reason, "busy");
  // Consults a call.
  const consulting = baseCall({
    id: "call_consult",
    state: "transferring",
    transfer: {
      id: "tr_1",
      kind: "talk_first",
      target: { kind: "agent", id: PRIYA },
      state: "consulting",
      from: MAYA,
      to: PRIYA,
      expires_at: iso(NOW + 30000),
    },
  });
  assert.equal(canListen(call, PRIYA, [call, consulting], {}).reason, "busy");
  // Presence says the person has an offer.
  assert.equal(canListen(call, PRIYA, [call], { [PRIYA]: { offered: true } }).reason, "busy");
});

test("startListen: starting entry, started row, save-first, grant, no body yet", () => {
  const call = baseCall();
  const started = startListen(call, { id: PRIYA, name: "Priya Shah" }, { now: NOW, liveCalls: [call] });
  assert.equal(started.ok, true);
  assert.equal(started.saveFirst, true);
  assert.deepEqual(started.grant, { room: CALL_ID, user: PRIYA });
  assert.deepEqual(started.commands, []);
  assert.equal(started.call.supervision.length, 1);
  const sv = started.call.supervision[0];
  assert.equal(sv.supervisor_id, PRIYA);
  assert.equal(sv.name, "Priya Shah");
  assert.equal(sv.mode, "listen");
  assert.equal(sv.state, "starting");
  assert.equal(sv.socket, null);
  assert.equal(sv.joined_at, null);
  assert.equal(sv.connected_at, null);
  assert.equal(sv.started_at, iso(NOW));
  assert.equal(started.log.length, 1);
  assert.deepEqual(started.log[0], {
    action: "supervision.started",
    userId: PRIYA,
    role: null,
    resource: CALL_ID,
    detail: `session=${sv.id}; mode=listen`,
  });
  const again = startListen(started.call, { id: PRIYA, name: "Priya Shah" }, { now: NOW + 10, liveCalls: [started.call] });
  assert.equal(again.ok, false);
  assert.equal(again.error, "already");
  assert.equal(again.session.id, sv.id);
});

test("startListen keeps staff id and signed-in user id with role on entry and log rows", () => {
  const started = startListen(baseCall(), { id: PRIYA, name: "Priya Shah" }, {
    now: NOW,
    userId: "usr_priya",
    role: "supervisor",
  });
  assert.equal(started.ok, true);
  const sv = started.call.supervision[0];
  assert.equal(sv.supervisor_id, PRIYA);
  assert.equal(sv.user_id, "usr_priya");
  assert.equal(sv.role, "supervisor");
  assert.deepEqual(started.log[0], {
    action: "supervision.started",
    userId: "usr_priya",
    role: "supervisor",
    resource: CALL_ID,
    detail: `session=${sv.id}; mode=listen`,
  });
  const connected = onSocketConnected(started.call, {
    supervisorId: PRIYA,
    sessionId: sv.id,
    socket: 3,
    at: NOW + 100,
    now: NOW + 100,
  });
  const changed = setMode(connected.call, {
    actorId: PRIYA,
    sessionId: sv.id,
    mode: "coach",
    targetId: MAYA,
    now: NOW + 200,
  });
  assert.equal(changed.log[0].userId, "usr_priya");
  assert.equal(changed.log[0].role, "supervisor");
  const stopped = stopListen(changed.call, {
    actorId: PRIYA,
    sessionId: sv.id,
    now: NOW + 300,
  });
  assert.equal(stopped.log[0].userId, "usr_priya");
  assert.equal(stopped.log[0].role, "supervisor");
});

test("onSocketConnected: starting to active, idempotent, newer socket update, stale", () => {
  const started = startListen(baseCall(), { id: PRIYA, name: "Priya Shah" }, { now: NOW });
  const sid = started.call.supervision[0].id;
  const connected = onSocketConnected(started.call, {
    supervisorId: PRIYA,
    sessionId: sid,
    socket: 11,
    at: NOW + 500,
    now: NOW + 600,
  });
  assert.equal(connected.ok, true);
  assert.equal(connected.call.supervision[0].state, "active");
  assert.equal(connected.call.supervision[0].socket, 11);
  assert.equal(connected.call.supervision[0].connected_at, iso(NOW + 500));
  assert.deepEqual(connected.commands, [{ t: "body" }]);
  const same = onSocketConnected(connected.call, { supervisorId: PRIYA, sessionId: sid, socket: 11, at: NOW + 900, now: NOW + 1000 });
  assert.equal(same.ok, true);
  assert.deepEqual(same.commands, []);
  assert.equal(same.call.supervision[0].connected_at, iso(NOW + 500));
  const newer = onSocketConnected(connected.call, { supervisorId: PRIYA, sessionId: sid, socket: 15, at: NOW + 800, now: NOW + 900 });
  assert.equal(newer.ok, true);
  assert.equal(newer.call.supervision[0].socket, 15);
  assert.equal(newer.call.supervision[0].connected_at, iso(NOW + 500));
  assert.deepEqual(newer.commands, []);
  const older = onSocketConnected(connected.call, { supervisorId: PRIYA, sessionId: sid, socket: 3, at: NOW + 100, now: NOW + 900 });
  assert.equal(older.ok, true);
  assert.equal(older.call.supervision[0].socket, 11);
  assert.equal(onSocketConnected(baseCall(), { supervisorId: PRIYA, sessionId: "missing", socket: 1, now: NOW }).error, "stale");
});

test("setMode: coach, gate from coach to join, back to listen, refusals", () => {
  const active = baseCall({ supervision: [entry()] });
  const coached = setMode(active, { actorId: PRIYA, sessionId: entry().id, mode: "coach", targetId: MAYA, now: NOW + 100 });
  assert.equal(coached.ok, true);
  assert.equal(coached.call.supervision[0].mode, "coach");
  assert.equal(coached.call.supervision[0].target_id, MAYA);
  assert.deepEqual(coached.commands, [{ t: "body" }]);
  assert.equal(coached.log[0].action, "supervision.mode_changed");
  assert.equal(coached.log[0].detail, `session=${entry().id}; from=listen; to=coach`);
  assert.equal(coached.log[0].resource, CALL_ID);
  assert.equal(coached.log[0].userId, PRIYA);

  const gated = setMode(coached.call, { actorId: PRIYA, sessionId: entry().id, mode: "join", now: NOW + 200 });
  assert.equal(gated.ok, true);
  assert.equal(gated.call.supervision[0].mode, "join");
  assert.equal(gated.call.supervision[0].target_id, MAYA);
  assert.deepEqual(gated.call.gate_staff, [PRIYA]);
  assert.equal(gated.log[0].detail, `session=${entry().id}; from=coach; to=join`);

  const ungatedCall = baseCall({ supervision: [entry()] });
  const joined = setMode(ungatedCall, { actorId: PRIYA, sessionId: entry().id, mode: "join", now: NOW + 200 });
  assert.equal(joined.ok, true);
  assert.equal(joined.call.gate_staff?.includes(PRIYA) ?? false, false);

  const unjoined = setMode(gated.call, { actorId: PRIYA, sessionId: entry().id, mode: "listen", now: NOW + 300 });
  assert.equal(unjoined.ok, true);
  assert.equal(unjoined.call.supervision[0].mode, "listen");
  assert.equal(unjoined.call.supervision[0].target_id, null);
  assert.equal(unjoined.call.gate_staff?.includes(PRIYA) ?? false, false);

  // Refusals.
  const held = baseCall({ state: "held", supervision: [entry({ mode: "coach", target_id: MAYA })] });
  assert.equal(canSwitch(held, held.supervision[0], { mode: "join" }).reason, "not_allowed");
  assert.equal(canSwitch(held, held.supervision[0], { mode: "coach", targetId: MAYA }).reason, "not_allowed");
  const twoStaff = baseCall({ parts: [part(MAYA, 1), part(LUIS, 2, { role: "colleague" })] });
  assert.equal(canSwitch(twoStaff, entry(), { mode: "join" }).reason, "not_allowed");
  assert.equal(canSwitch(baseCall(), entry(), { mode: "coach", targetId: LUIS }).reason, "not_allowed");
  const otherJoin = baseCall({
    state: "bridged",
    agent_id: MAYA,
    supervision: [entry(), entry({ id: "sv_other", supervisor_id: OWEN, name: "Owen Blake", mode: "join", target_id: MAYA })],
  });
  assert.equal(canSwitch(otherJoin, entry(), { mode: "join" }).reason, "already_joined");
  assert.equal(canSwitch(baseCall(), entry({ id: "gone" }), { mode: "listen" }).reason, "stale");
  assert.equal(canSwitch({ ...baseCall(), state: "ended" }, entry(), { mode: "listen" }).reason, "ended");
  // Actor mismatch is stale.
  const mismatch = setMode(active, { actorId: OWEN, sessionId: entry().id, mode: "coach", targetId: MAYA, now: NOW });
  assert.equal(mismatch.ok, false);
  assert.equal(mismatch.error, "stale");
});

test("stopListen: body, ended row with last mode, socket rules, joined own part", () => {
  const call = baseCall({ supervision: [entry({ socket: 7, mode: "coach", target_id: MAYA })] });
  const sid = entry().id;
  const wrongSocket = stopListen(call, { actorId: PRIYA, sessionId: sid, socket: 6, reason: "relay_lost", now: NOW + 3000 });
  assert.equal(wrongSocket.ok, false);
  assert.equal(wrongSocket.error, "stale");
  const stopped = stopListen(call, { actorId: PRIYA, sessionId: sid, socket: 7, reason: "left", now: NOW + 4000 });
  assert.equal(stopped.ok, true);
  assert.deepEqual(stopped.call.supervision, []);
  assert.deepEqual(stopped.commands, [{ t: "body" }]);
  assert.equal(stopped.log[0].action, "supervision.ended");
  assert.equal(stopped.log[0].detail, `session=${sid}; mode=coach; reason=left; seconds=9`);
  const second = stopListen(stopped.call, { actorId: PRIYA, sessionId: sid, socket: 7, now: NOW + 5000 });
  assert.equal(second.ok, false);
  assert.equal(second.error, "not_listening");
  // No socket (Leave / logins hook) is accepted.
  const noSocket = stopListen(call, { actorId: PRIYA, sessionId: sid, reason: "access_removed", now: NOW + 1000 });
  assert.equal(noSocket.ok, true);
  assert.match(noSocket.log[0].detail, /reason=access_removed/);

  // Joined supervisor gets their own history part with Joined to help preselected.
  const live = onUserLive(
    baseCall({ supervision: [entry({ mode: "join", target_id: MAYA, gate_staff: [PRIYA] })] }),
    { supervisorId: PRIYA, v: 5, now: NOW + 500 },
  );
  assert.equal(live.ok, true);
  assert.equal(live.call.gate_staff?.includes(PRIYA) ?? false, false);
  const ownPart = live.call.parts.find((p) => p.agent_id === PRIYA);
  assert.ok(ownPart);
  assert.equal(ownPart.role, "joined_out_loud");
  assert.equal(ownPart.preset, "Joined to help");
  assert.equal(ownPart.outcome, null);
  assert.equal(ownPart.ended_at, null);
  const left = stopListen(live.call, { actorId: PRIYA, sessionId: entry().id, socket: 7, reason: "left", now: NOW + 1500 });
  assert.equal(left.ok, true);
  const closed = left.call.parts.find((p) => p.id === ownPart.id);
  assert.notEqual(closed.ended_at, null);
  assert.equal(closed.preset, "Joined to help");
  assert.equal(closed.outcome, null);
});

test("onSocketLost: only the current socket removes; never compares relay at to connected_at", () => {
  const call = baseCall({ supervision: [entry({ socket: 9 })] });
  const noEntry = onSocketLost(baseCall(), { supervisorId: PRIYA, socket: 9, at: NOW, now: NOW });
  assert.equal(noEntry.ok, true);
  assert.deepEqual(noEntry.commands, []);
  const wrong = onSocketLost(call, { supervisorId: PRIYA, socket: 8, at: NOW, now: NOW });
  assert.equal(wrong.ok, true);
  assert.equal(wrong.call.supervision.length, 1);
  assert.equal(wrong.call.supervision[0].socket, 9);
  const lost = onSocketLost(call, { supervisorId: PRIYA, socket: 9, at: NOW - 999999, now: NOW + 1000 });
  assert.equal(lost.ok, true);
  assert.deepEqual(lost.call.supervision, []);
  assert.deepEqual(lost.commands, [{ t: "body" }]);
  assert.equal(lost.log[0].detail, `session=${entry().id}; mode=listen; reason=tab_closed; seconds=6`);
});

test("onCallChanged: ended, no staff, owner lost window, hold with owner, join drops", () => {
  const ended = onCallChanged(
    baseCall({ state: "ended", supervision: [entry(), entry({ id: "sv_2", supervisor_id: OWEN, name: "Owen Blake", mode: "coach", target_id: MAYA })] }),
    { now: NOW + 6000 },
  );
  assert.equal(ended.ok, true);
  assert.deepEqual(ended.call.supervision, []);
  assert.deepEqual(ended.commands, [{ t: "body" }]);
  assert.equal(ended.log.length, 2);
  assert.match(ended.log[0].detail, /reason=call_ended; seconds=11$/);
  assert.equal(ended.log[1].detail, `session=sv_2; mode=coach; reason=call_ended; seconds=11`);
  assert.deepEqual(ended.notices, [
    { to: PRIYA, text: "Call ended" },
    { to: OWEN, text: "Call ended" },
  ]);

  const noOwner = onCallChanged(
    baseCall({ agent_id: null, state: "transferring", supervision: [entry()] }),
    { now: NOW + 1000 },
  );
  assert.deepEqual(noOwner.call.supervision, []);
  assert.match(noOwner.log[0].detail, /reason=no_staff/);
  assert.deepEqual(noOwner.notices, [{ to: PRIYA, text: "Call ended" }]);

  // Inside the 45 s owner-lost window listening keeps; coach and join drop to listen.
  const lost = onCallChanged(
    baseCall({
      agent_id: null,
      owner_lost_at: iso(NOW - 1000),
      state: "transferring",
      supervision: [
        entry({ id: "sv_l" }),
        entry({ id: "sv_c", supervisor_id: OWEN, name: "Owen Blake", mode: "coach", target_id: MAYA }),
        entry({ id: "sv_j", supervisor_id: LUIS, name: "Luis Ortega", mode: "join", target_id: MAYA }),
      ],
    }),
    { now: NOW },
  );
  assert.equal(lost.ok, true);
  assert.equal(lost.log.some((row) => row.action === "supervision.ended"), false);
  assert.equal(lost.call.supervision[0].mode, "listen");
  assert.equal(lost.call.supervision[1].mode, "listen");
  assert.equal(lost.call.supervision[1].target_id, null);
  assert.equal(lost.call.supervision[2].mode, "listen");
  assert.equal(lost.call.supervision[2].target_id, null);
  assert.equal(lost.log.filter((row) => row.action === "supervision.mode_changed").length, 2);
  assert.ok(lost.notices.some((n) => n.to === OWEN && /went into private talk|left the call/.test(n.text)));
  assert.ok(lost.notices.some((n) => n.to === LUIS));

  // Plain hold with owner keeps listening and join; coach drops to listen.
  const held = onCallChanged(
    baseCall({
      state: "held",
      supervision: [
        entry({ id: "sv_l" }),
        entry({ id: "sv_c", supervisor_id: OWEN, name: "Owen Blake", mode: "coach", target_id: MAYA }),
        entry({ id: "sv_j", supervisor_id: LUIS, name: "Luis Ortega", mode: "join", target_id: MAYA }),
      ],
    }),
    { now: NOW + 1000 },
  );
  assert.equal(held.ok, true);
  assert.equal(held.log.some((row) => row.action === "supervision.ended"), false);
  assert.equal(held.call.supervision.find((e) => e.id === "sv_l").mode, "listen");
  assert.equal(held.call.supervision.find((e) => e.id === "sv_c").mode, "listen");
  assert.equal(held.call.supervision.find((e) => e.id === "sv_j").mode, "join");
  assert.ok(held.notices.some((n) => n.to === OWEN && /Maya went into private talk\. You are listening\./.test(n.text)));
  assert.equal(held.notices.some((n) => n.to === LUIS), false);
  // Listen-only hold changes nothing and sends no body.
  const listenOnly = onCallChanged(baseCall({ state: "held", supervision: [entry()] }), { now: NOW + 1000 });
  assert.deepEqual(listenOnly.commands, []);
  assert.equal(listenOnly.log.length, 0);

  // Coach target left the call.
  const targetLeft = onCallChanged(
    baseCall({
      agent_id: LUIS,
      parts: [part(MAYA, 1, { ended_at: iso(NOW - 500) }), part(LUIS, 2, { role: "owner" })],
      supervision: [entry({ mode: "coach", target_id: MAYA })],
    }),
    { now: NOW },
  );
  assert.equal(targetLeft.call.supervision[0].mode, "listen");
  assert.ok(targetLeft.notices.some((n) => /Maya left the call\. You are listening\./.test(n.text)));

  // Join drops on second staff in talk, transfer active, or owner changed.
  const joinedPart = { id: `part_${CALL_ID}_3`, seq: 3, agent_id: PRIYA, name: "Priya Shah", role: "joined_out_loud", started_at: iso(NOW - 2000), ended_at: null, end_reason: null, preset: "Joined to help", outcome: null, recorded_at: null, became_owner_at: null };
  const secondStaff = onCallChanged(
    baseCall({
      parts: [part(MAYA, 1), part(LUIS, 2, { role: "colleague" }), joinedPart],
      supervision: [entry({ mode: "join", target_id: MAYA, joined_at: iso(NOW - 2000) })],
    }),
    { now: NOW },
  );
  assert.equal(secondStaff.call.supervision[0].mode, "listen");
  assert.equal(secondStaff.call.supervision[0].joined_at, null);
  assert.notEqual(secondStaff.call.parts.find((p) => p.id === joinedPart.id).ended_at, null);
  const transferActive = onCallChanged(
    baseCall({
      transfer: { id: "tr_1", kind: "talk_first", target: { kind: "agent", id: LUIS }, state: "offering", from: MAYA, to: LUIS, expires_at: iso(NOW + 30000) },
      supervision: [entry({ mode: "join", target_id: MAYA })],
    }),
    { now: NOW },
  );
  assert.equal(transferActive.call.supervision[0].mode, "listen");
  const ownerChanged = onCallChanged(
    baseCall({
      agent_id: LUIS,
      parts: [part(MAYA, 1, { ended_at: iso(NOW - 500) }), part(LUIS, 2, { role: "owner" })],
      supervision: [entry({ mode: "join", target_id: MAYA })],
    }),
    { now: NOW },
  );
  assert.equal(ownerChanged.call.supervision[0].mode, "listen");
});

test("onConfirmTimeout and onUserLive: gated join only, own part and joined_at", () => {
  const gated = baseCall({ supervision: [entry({ mode: "join", target_id: MAYA })], gate_staff: [PRIYA] });
  const dropped = onConfirmTimeout(gated, { supervisorId: PRIYA, v: 9, now: NOW + 1000 });
  assert.equal(dropped.ok, true);
  assert.equal(dropped.call.supervision[0].mode, "listen");
  assert.equal(dropped.call.supervision[0].target_id, null);
  assert.equal(dropped.call.gate_staff?.includes(PRIYA) ?? false, false);
  assert.deepEqual(dropped.commands, [{ t: "body" }]);
  assert.equal(dropped.log[0].action, "supervision.mode_changed");
  assert.equal(dropped.log[0].detail, `session=${entry().id}; from=join; to=listen`);
  assert.deepEqual(dropped.notices, [{ to: PRIYA, text: "Could not join. You are listening." }]);
  // An ungated join or a listener belongs to transfers, not here.
  assert.equal(onConfirmTimeout(baseCall({ supervision: [entry({ mode: "join", target_id: MAYA })] }), { supervisorId: PRIYA, v: 9, now: NOW }).ok, false);
  assert.equal(onConfirmTimeout(baseCall({ supervision: [entry()] }), { supervisorId: PRIYA, v: 9, now: NOW }).ok, false);

  const call = baseCall({
    supervision: [entry({ id: "sv_j", mode: "join", target_id: MAYA, gate_staff: [PRIYA] })],
    gate_staff: [PRIYA],
  });
  const live = onUserLive(call, { supervisorId: PRIYA, v: 8, now: NOW + 200 });
  assert.equal(live.ok, true);
  assert.equal(live.call.supervision[0].joined_at, iso(NOW + 200));
  assert.equal(live.call.gate_staff?.includes(PRIYA) ?? false, false);
  assert.deepEqual(live.commands, []);
  const own = live.call.parts.filter((p) => p.agent_id === PRIYA);
  assert.equal(own.length, 1);
  assert.equal(own[0].role, "joined_out_loud");
  assert.equal(own[0].preset, "Joined to help");
  // Duplicate user_live is idempotent; listen entries add no part.
  const dup = onUserLive(live.call, { supervisorId: PRIYA, v: 8, now: NOW + 300 });
  assert.equal(dup.ok, true);
  assert.equal(dup.call.parts.filter((p) => p.agent_id === PRIYA).length, 1);
  const listenLive = onUserLive(baseCall({ supervision: [entry()] }), { supervisorId: PRIYA, v: 8, now: NOW + 300 });
  assert.equal(listenLive.ok, true);
  assert.equal(listenLive.call.parts.some((p) => p.agent_id === PRIYA), false);
});

test("reapSupervision: 10 s starting timeout and relay-reported socket check", () => {
  const call = baseCall({
    supervision: [
      entry({ id: "sv_start", supervisor_id: LUIS, name: "Luis Ortega", state: "starting", socket: null, connected_at: null, started_at: iso(NOW - 11000) }),
      entry({ id: "sv_live", socket: 12 }),
    ],
  });
  const reaped = reapSupervision(call, { now: NOW, connectedSockets: [{ user: PRIYA, socket: 12 }] });
  assert.equal(reaped.ok, true);
  assert.equal(reaped.call.supervision.length, 1);
  assert.equal(reaped.call.supervision[0].id, "sv_live");
  assert.equal(reaped.log.length, 1);
  assert.equal(reaped.log[0].detail, "session=sv_start; mode=listen; reason=failed; seconds=unknown");
  assert.deepEqual(reaped.notices, [{ to: LUIS, text: "Could not listen. Try again." }]);
  assert.deepEqual(reaped.commands, []);
  // A starting entry under 10 s stays.
  const young = reapSupervision(
    baseCall({ supervision: [entry({ state: "starting", socket: null, started_at: iso(NOW - 5000) })] }),
    { now: NOW, connectedSockets: [] },
  );
  assert.equal(young.call.supervision.length, 1);
  assert.equal(young.log.length, 0);
  // Active entry not in relay sockets ends relay_lost with a body.
  const lost = reapSupervision(call, { now: NOW, connectedSockets: [{ user: LUIS, socket: 2 }] });
  assert.equal(lost.ok, true);
  assert.equal(lost.call.supervision.some((e) => e.id === "sv_live"), false);
  assert.ok(lost.commands.some((c) => c.t === "body"));
  assert.ok(lost.log.some((row) => /session=sv_live; mode=listen; reason=relay_lost; seconds=5/.test(row.detail)));
  // Without a relay reply active entries are not reaped.
  const noReply = reapSupervision(baseCall({ supervision: [entry({ started_at: iso(NOW - 1000) })] }), { now: NOW });
  assert.equal(noReply.call.supervision.length, 1);
});

test("reconcileLog: one ended row per orphaned started row, idempotent", () => {
  const startedRow = {
    kind: "audit",
    audit: {
      userId: PRIYA,
      role: "supervisor",
      action: "supervision.started",
      resource: CALL_ID,
      detail: "session=sv_old; mode=coach",
      at: iso(NOW - 60000),
    },
    finishedAt: NOW - 60000,
  };
  const liveCall = baseCall({ supervision: [entry({ id: "sv_live" })] });
  const first = reconcileLog([liveCall], [startedRow], { now: NOW });
  assert.equal(first.ok, true);
  assert.equal(first.log.length, 1);
  assert.deepEqual(first.log[0], {
    action: "supervision.ended",
    userId: PRIYA,
    role: "supervisor",
    resource: CALL_ID,
    detail: "session=sv_old; mode=coach; reason=ended; seconds=unknown",
  });
  const second = reconcileLog([liveCall], [startedRow, first.log[0]], { now: NOW + 60000 });
  assert.equal(second.log.length, 0);
  // A session with a live entry is not ended.
  const liveStarted = {
    ...startedRow,
    audit: { ...startedRow.audit, detail: "session=sv_live; mode=listen" },
  };
  const withLive = reconcileLog([liveCall], [liveStarted], { now: NOW });
  assert.equal(withLive.log.length, 0);
});

test("staffHint and engagedIds", () => {
  const one = baseCall({ supervision: [entry()] });
  assert.equal(staffHint(one, MAYA), "Priya is listening");
  const two = baseCall({
    supervision: [entry(), entry({ id: "sv_o", supervisor_id: OWEN, name: "Owen Blake" })],
  });
  assert.equal(staffHint(two, MAYA), "Priya Shah and Owen Blake are listening");
  const coach = baseCall({ supervision: [entry({ mode: "coach", target_id: MAYA })] });
  assert.equal(staffHint(coach, MAYA), "Priya is coaching you");
  assert.equal(staffHint(coach, LUIS), "");
  const join = baseCall({ supervision: [entry({ mode: "join", target_id: MAYA })] });
  assert.equal(staffHint(join, MAYA), "Priya joined");
  const starting = baseCall({ supervision: [entry({ state: "starting" })] });
  assert.equal(staffHint(starting, MAYA), "");
  assert.deepEqual(engagedIds([one, baseCall({ id: "call_2", supervision: [entry({ id: "sv_o", supervisor_id: OWEN })] })]), [PRIYA, OWEN]);
  assert.deepEqual(engagedIds([]), []);
});

test("supervisionWanted and relayWanted: active only, join talk merge, hold, gate, pruning", () => {
  const call = baseCall({
    supervision: [
      entry({ id: "sv_l" }),
      entry({ id: "sv_s", supervisor_id: OWEN, name: "Owen Blake", mode: "coach", target_id: MAYA, state: "starting" }),
    ],
  });
  assert.deepEqual(supervisionWanted(call), { listen: [PRIYA], coach: [], talk: [] });
  assert.deepEqual(relayWanted(call).listen, [PRIYA]);
  assert.deepEqual(relayWanted(call).coach, []);

  const joined = baseCall({
    gate_staff: [OWEN],
    supervision: [
      entry({ id: "sv_l" }),
      entry({ id: "sv_j", supervisor_id: OWEN, name: "Owen Blake", mode: "join", target_id: MAYA }),
    ],
  });
  const body = relayWanted(joined);
  assert.deepEqual(body.talk, [MAYA, OWEN]);
  assert.deepEqual(body.listen, [PRIYA]);
  assert.deepEqual(body.gate, [OWEN]);
  assert.equal(body.hold, false);
  const heldBody = relayWanted({ ...joined, state: "held" });
  assert.equal(heldBody.hold, true);
  assert.deepEqual(heldBody.talk, []);
  assert.deepEqual(heldBody.listen, [PRIYA]);

  const coaching = baseCall({
    supervision: [
      entry({ id: "sv_m", supervisor_id: MAYA, mode: "listen" }),
      entry({ id: "sv_c", mode: "coach", target_id: LUIS }),
      entry({ id: "sv_bad", supervisor_id: OWEN, name: "Owen Blake", mode: "coach", target_id: "agt_ghost" }),
    ],
  });
  const pruned = relayWanted(coaching);
  assert.deepEqual(pruned.listen, []);
  assert.deepEqual(pruned.coach, []);

  const offer = baseCall({
    state: "transferring",
    transfer: {
      id: "tr_1",
      kind: "talk_first",
      target: { kind: "agent", id: LUIS },
      state: "consulting",
      from: MAYA,
      to: LUIS,
      expires_at: iso(NOW + 30000),
    },
    supervision: [entry({ id: "sv_l2", supervisor_id: OWEN, name: "Owen Blake" })],
  });
  const consultBody = relayWanted(offer);
  assert.deepEqual(consultBody.consult, [MAYA, LUIS]);
  assert.deepEqual(consultBody.listen, [OWEN]);

  assert.equal(transferInvolved(baseCall({ supervision: [entry()] }), PRIYA), true);
  assert.equal(transferInvolved(baseCall({ supervision: [entry({ mode: "coach", target_id: LUIS })] }), LUIS), true);
  assert.equal(transferInvolved(baseCall({ supervision: [entry({ id: "sv_x", supervisor_id: OWEN })] }), PRIYA), false);
});

test("removeStaffFromCall drops removed supervisor and downgrades their coach target", () => {
  const call = baseCall({
    supervision: [
      entry({ id: "sv_luis", supervisor_id: LUIS, name: "Luis Ortega" }),
      entry({ id: "sv_priya", mode: "coach", target_id: LUIS }),
      entry({ id: "sv_owen", supervisor_id: OWEN, name: "Owen Blake", mode: "coach", target_id: MAYA }),
    ],
    gate_staff: [LUIS],
  });
  const result = removeStaffFromCall(call, { staffId: LUIS, now: NOW, reason: "removed" });
  assert.equal(result.ok, true);
  assert.deepEqual(result.call.supervision.map((e) => e.id), ["sv_priya", "sv_owen"]);
  const priya = result.call.supervision.find((e) => e.id === "sv_priya");
  assert.equal(priya.mode, "listen");
  assert.equal(priya.target_id, null);
  const body = result.commands.find((c) => c.t === "body")?.body;
  assert.ok(body);
  assert.equal(body.listen.includes(LUIS), false);
  assert.equal(body.coach.some((item) => item.by === LUIS), false);
});
