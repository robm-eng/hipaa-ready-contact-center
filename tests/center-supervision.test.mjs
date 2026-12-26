// Supervision tests exercise transfer actions; the feature switch is off by default.
process.env.CC_TRANSFERS = "1";
process.env.CC_SUPERVISION = "1";

import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { supervisionPlans, createSupervisionSweeper } from "../lib/center/supervision.mjs";
import { peoplePlans } from "../lib/center/people.mjs";
import { START_TIMEOUT_MS } from "../lib/supervision.mjs";
import { wrapUpFor } from "../lib/transfers.mjs";

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const CALL_ID = "call_jordan";
const MAYA = "agt_maya";
const LUIS = "agt_luis";
const PRIYA = "agt_priya";
const OWEN = "agt_owen";

function baseRecords(now = T0) {
  const records = seedCallRecords({ settings: { softphone: true, autoRing: false, mode: "demo" } });
  records[`call:${CALL_ID}`] = {
    id: CALL_ID,
    state: "bridged",
    direction: "inbound",
    agent_id: MAYA,
    queue_id: "q_intake",
    caller_label: "Jordan Alvarez",
    caller_number: "+14155550181",
    connected_at: iso(now - 5000),
    created_at: iso(now - 5000),
    queue_entered_at: iso(now - 5000),
    disposition: null,
    transfer: null,
    joining: null,
    parts: [
      {
        id: `part_${CALL_ID}_1`,
        seq: 1,
        agent_id: MAYA,
        name: "Maya Chen",
        role: "owner",
        started_at: iso(now - 5000),
        ended_at: null,
        end_reason: null,
        preset: null,
        outcome: null,
        recorded_at: null,
        became_owner_at: iso(now - 5000),
      },
    ],
    staff_audio: "browser",
  };
  for (const id of [MAYA, LUIS]) {
    records[`presence:${id}`] = {
      tab: "t1",
      ready: true,
      mic: "granted",
      last_seen_ms: now,
      updated_at: iso(now),
    };
  }
  return records;
}

async function openSupervisionCenter({ now = T0, records = null } = {}) {
  const store = new MemoryStore({ records: records ?? baseRecords(now) });
  let clock = now;
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...supervisionPlans(), ...peoplePlans() },
    clock: () => clock,
  });
  return {
    center,
    store,
    get now() { return clock; },
    setNow(value) { clock = value; return clock; },
  };
}

function auditRows(records) {
  return Object.values(records)
    .filter((row) => row?.kind === "audit" && String(row.audit?.action ?? "").startsWith("supervision."))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)));
}

function relayBodies(records, callId = CALL_ID) {
  return Object.values(records)
    .filter((row) => row?.kind === "relay_control" && row.callId === callId)
    .sort((a, b) => Number(a.seq ?? 0) - Number(b.seq ?? 0));
}

async function startAndConnect(ctx, supervisorId = PRIYA, socket = 11) {
  const started = await ctx.center.submit({
    type: "supervision.start",
    callId: CALL_ID,
    supervisorId,
  });
  assert.equal(started.result.ok, true);
  const sessionId = started.result.session.id;
  ctx.setNow(ctx.now + 500);
  const connected = await ctx.center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "staff_connected",
    user: supervisorId,
    userId: supervisorId,
    socket,
    at: ctx.now,
  });
  assert.equal(connected.result.ok, true);
  return { sessionId, started, connected };
}

test("Center change flags supervision work only and keeps the flag internal", async () => {
  const ctx = await openSupervisionCenter();
  const changes = [];
  const unsubscribe = ctx.center.subscribe((change) => changes.push(change));
  try {
    await ctx.center.submit({ type: "call.mute", callId: CALL_ID, muted: true });
    assert.equal(changes.length >= 1, true);
    assert.equal(
      changes.some((change) => change.supervisionChanged === true),
      false,
      "an ordinary call change is not supervision work",
    );
    const started = await ctx.center.submit({
      type: "supervision.start",
      callId: CALL_ID,
      supervisorId: PRIYA,
    });
    assert.equal(started.result.ok, true);
    const change = changes.at(-1);
    assert.equal(change.supervisionChanged, true);
    assert.equal(Object.keys(change).includes("supervisionChanged"), false);
  } finally {
    unsubscribe();
  }
});

test("supervision.start saves a starting entry and one audit row in the same turn with no body", async () => {
  const ctx = await openSupervisionCenter();
  const before = ctx.center.version;
  const started = await ctx.center.submit({
    type: "supervision.start",
    callId: CALL_ID,
    supervisorId: PRIYA,
  });
  assert.equal(started.result.ok, true);
  assert.equal(started.result.session.callId, CALL_ID);
  assert.equal(started.result.session.mode, "listen");
  assert.equal(started.result.session.state, "starting");
  assert.match(started.result.session.id, /^sv_agt_priya_/);
  assert.equal(started.version, before + 1);

  const records = ctx.center.read();
  const call = records[`call:${CALL_ID}`];
  assert.equal(call.supervision.length, 1);
  assert.equal(call.supervision[0].supervisor_id, PRIYA);
  assert.equal(call.supervision[0].name, "Priya Shah");
  assert.equal(call.supervision[0].state, "starting");
  assert.equal(call.supervision[0].socket, null);
  assert.equal(call.supervision[0].started_at, iso(T0));

  const rows = auditRows(records);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].audit.action, "supervision.started");
  assert.equal(rows[0].audit.userId, PRIYA);
  assert.equal(rows[0].audit.resource, CALL_ID);
  assert.equal(rows[0].audit.detail, `session=${started.result.session.id}; mode=listen`);
  assert.equal(rows[0].finishedAt, T0);
  assert.equal(relayBodies(records).length, 0);

  // Second press returns the same session and writes nothing new.
  const again = await ctx.center.submit({
    type: "supervision.start",
    callId: CALL_ID,
    supervisorId: PRIYA,
  });
  assert.equal(again.result.ok, true);
  assert.equal(again.result.session.id, started.result.session.id);
  assert.equal(again.version, started.version);
  assert.equal(auditRows(ctx.center.read()).length, 1);
  assert.equal(ctx.center.read()[`call:${CALL_ID}`].supervision.length, 1);
});

test("supervision.start refuses ended, not staffed and busy with no changes or rows", async () => {
  const endedRecords = baseRecords();
  endedRecords[`call:${CALL_ID}`].state = "ended";
  const endedCtx = await openSupervisionCenter({ records: endedRecords });
  const ended = await endedCtx.center.submit({
    type: "supervision.start",
    callId: CALL_ID,
    supervisorId: PRIYA,
  });
  assert.equal(ended.result.ok, false);
  assert.equal(ended.result.error, "ended");
  assert.equal(auditRows(endedCtx.center.read()).length, 0);

  const heldRecords = baseRecords();
  heldRecords[`call:${CALL_ID}`].state = "held";
  const heldCtx = await openSupervisionCenter({ records: heldRecords });
  const held = await heldCtx.center.submit({
    type: "supervision.start",
    callId: CALL_ID,
    supervisorId: PRIYA,
  });
  assert.equal(held.result.ok, false);
  assert.equal(held.result.error, "not_staffed");

  const busyRecords = baseRecords();
  busyRecords["call:call_other"] = {
    id: "call_other",
    state: "bridged",
    direction: "inbound",
    agent_id: PRIYA,
    queue_id: "q_intake",
    caller_label: "Sam Lee",
    caller_number: "+14155550182",
    connected_at: iso(T0 - 4000),
    created_at: iso(T0 - 4000),
    parts: [],
  };
  const busyCtx = await openSupervisionCenter({ records: busyRecords });
  const busy = await busyCtx.center.submit({
    type: "supervision.start",
    callId: CALL_ID,
    supervisorId: PRIYA,
  });
  assert.equal(busy.result.ok, false);
  assert.equal(busy.result.error, "busy");
  assert.equal(auditRows(busyCtx.center.read()).length, 0);
});

test("staff_connected activates the entry, saves socket and sends a listen body", async () => {
  const ctx = await openSupervisionCenter();
  const { sessionId } = await startAndConnect(ctx, PRIYA, 11);
  const records = ctx.center.read();
  const call = records[`call:${CALL_ID}`];
  assert.equal(call.supervision[0].id, sessionId);
  assert.equal(call.supervision[0].state, "active");
  assert.equal(call.supervision[0].socket, 11);
  assert.equal(call.supervision[0].connected_at, iso(T0 + 500));
  const rows = auditRows(records);
  assert.equal(rows.length, 1);
  const bodies = relayBodies(records);
  assert.equal(bodies.length, 1);
  assert.deepEqual(bodies[0].body.listen, [PRIYA]);
  assert.deepEqual(bodies[0].body.talk, [MAYA]);
  assert.deepEqual(bodies[0].body.coach, []);

  // Duplicate same socket is idempotent and sends nothing new.
  const version = ctx.center.version;
  const same = await ctx.center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "staff_connected",
    user: PRIYA,
    socket: 11,
    at: T0 + 600,
  });
  assert.equal(same.result.ok, true);
  assert.equal(same.version, version);
  assert.equal(relayBodies(ctx.center.read()).length, 1);

  // A newer socket only updates the stored socket, no new body.
  const newer = await ctx.center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "staff_connected",
    user: PRIYA,
    socket: 15,
    at: T0 + 700,
  });
  assert.equal(newer.result.ok, true);
  assert.equal(ctx.center.read()[`call:${CALL_ID}`].supervision[0].socket, 15);
  assert.equal(relayBodies(ctx.center.read()).length, 1);
  assert.equal(auditRows(ctx.center.read()).length, 1);
});

test("supervision.mode saves the new mode and audit row with the body command, stop ends it", async () => {
  const ctx = await openSupervisionCenter();
  const { sessionId } = await startAndConnect(ctx, PRIYA, 11);
  const coach = await ctx.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
    mode: "coach",
    targetId: MAYA,
  });
  assert.equal(coach.result.ok, true);
  let records = ctx.center.read();
  let call = records[`call:${CALL_ID}`];
  assert.equal(call.supervision[0].mode, "coach");
  assert.equal(call.supervision[0].target_id, MAYA);
  let rows = auditRows(records);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].audit.action, "supervision.mode_changed");
  assert.equal(rows[1].audit.detail, `session=${sessionId}; from=listen; to=coach`);
  let body = relayBodies(records).at(-1);
  assert.deepEqual(body.body.coach, [{ by: PRIYA, to: [MAYA] }]);
  assert.deepEqual(body.body.listen, []);
  assert.deepEqual(body.body.talk, [MAYA]);

  // coach -> join goes through the gate and keeps the supervisor in talk.
  const join = await ctx.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
    mode: "join",
    targetId: MAYA,
  });
  assert.equal(join.result.ok, true);
  records = ctx.center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.supervision[0].mode, "join");
  assert.deepEqual(call.gate_staff, [PRIYA]);
  body = relayBodies(records).at(-1);
  assert.deepEqual(body.body.talk, [MAYA, PRIYA]);
  assert.deepEqual(body.body.gate, [PRIYA]);
  assert.deepEqual(body.body.coach, []);

  ctx.setNow(ctx.now + 4000);
  const stopped = await ctx.center.submit({
    type: "supervision.stop",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
  });
  assert.equal(stopped.result.ok, true);
  records = ctx.center.read();
  call = records[`call:${CALL_ID}`];
  assert.deepEqual(call.supervision, []);
  assert.equal(call.gate_staff, undefined);
  rows = auditRows(records);
  assert.equal(rows.at(-1).audit.action, "supervision.ended");
  assert.equal(
    rows.at(-1).audit.detail,
    `session=${sessionId}; mode=join; reason=left; seconds=4`,
  );
  body = relayBodies(records).at(-1);
  assert.deepEqual(body.body.talk, [MAYA]);
  assert.deepEqual(body.body.listen, []);
  assert.deepEqual(body.body.gate, []);

  const again = await ctx.center.submit({
    type: "supervision.stop",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
  });
  assert.equal(again.result.ok, false);
  assert.equal(again.result.error, "not_listening");
  assert.equal(auditRows(ctx.center.read()).length, rows.length);
});

test("relay staff_lost with the current socket ends the session; older sockets are ignored", async () => {
  const ctx = await openSupervisionCenter();
  await startAndConnect(ctx, PRIYA, 11);
  await ctx.center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "staff_lost",
    user: PRIYA,
    socket: 9,
    at: T0 + 900,
  });
  assert.equal(ctx.center.read()[`call:${CALL_ID}`].supervision.length, 1);
  assert.equal(auditRows(ctx.center.read()).length, 1);

  ctx.setNow(T0 + 6000);
  const lost = await ctx.center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "staff_lost",
    user: PRIYA,
    socket: 11,
    at: T0 + 5900,
  });
  assert.equal(lost.result.ok, true);
  const records = ctx.center.read();
  assert.deepEqual(records[`call:${CALL_ID}`].supervision, []);
  const rows = auditRows(records);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].audit.action, "supervision.ended");
  assert.match(rows[1].audit.detail, /reason=tab_closed;/);
  const body = relayBodies(records).at(-1);
  assert.deepEqual(body.body.listen, []);
  assert.deepEqual(body.body.talk, [MAYA]);
  assert.equal(lost.result.notices?.[0]?.text, "Connection lost. Listen again.");
});

test("relay user_live records the joined part and confirm_timeout drops a gated join to listen", async () => {
  const ctx = await openSupervisionCenter();
  const { sessionId } = await startAndConnect(ctx, PRIYA, 11);
  await ctx.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
    mode: "coach",
    targetId: MAYA,
  });
  await ctx.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
    mode: "join",
    targetId: MAYA,
  });
  const bodyBefore = relayBodies(ctx.center.read()).at(-1);
  ctx.setNow(T0 + 2500);
  const live = await ctx.center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "user_live",
    user: PRIYA,
    v: 7,
  });
  assert.equal(live.result.ok, true);
  let records = ctx.center.read();
  let call = records[`call:${CALL_ID}`];
  assert.equal(call.supervision[0].joined_at, iso(T0 + 2500));
  assert.equal(call.gate_staff, undefined);
  const part = call.parts.find((p) => p.agent_id === PRIYA);
  assert.ok(part);
  assert.equal(part.role, "joined_out_loud");
  assert.equal(part.preset, "Joined to help");
  assert.equal(part.outcome, null);
  const dueAfter = relayBodies(records).filter((row) => row.phase === "due");
  assert.equal(dueAfter.length, 1);
  assert.equal(dueAfter[0].seq, bodyBefore.seq);
  assert.deepEqual(dueAfter[0].body, bodyBefore.body);
  assert.equal(auditRows(records).length, 3);

  // Once live, the gate is gone and a late confirm_timeout is ignored.
  const late = await ctx.center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "confirm_timeout",
    user: PRIYA,
    v: 9,
  });
  assert.equal(late.result.ok, true);
  assert.equal(late.result.ignored, true);
  assert.equal(ctx.center.read()[`call:${CALL_ID}`].supervision[0].mode, "join");
  assert.equal(auditRows(ctx.center.read()).length, 3);

  // A gated join that never confirms drops back to listening.
  const ctx2 = await openSupervisionCenter();
  const second = await startAndConnect(ctx2, PRIYA, 21);
  await ctx2.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId: second.sessionId,
    mode: "coach",
    targetId: MAYA,
  });
  await ctx2.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId: second.sessionId,
    mode: "join",
    targetId: MAYA,
  });
  ctx2.setNow(T0 + 3500);
  const timeout = await ctx2.center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "confirm_timeout",
    user: PRIYA,
    v: 9,
  });
  assert.equal(timeout.result.ok, true);
  const records2 = ctx2.center.read();
  const call2 = records2[`call:${CALL_ID}`];
  assert.equal(call2.supervision[0].mode, "listen");
  assert.equal(call2.supervision[0].target_id, null);
  assert.equal(call2.supervision[0].joined_at, null);
  const rows2 = auditRows(records2);
  assert.equal(rows2.length, 4);
  assert.equal(rows2.at(-1).audit.detail, `session=${second.sessionId}; from=join; to=listen`);
  const body = relayBodies(records2).at(-1);
  assert.deepEqual(body.body.talk, [MAYA]);
  assert.deepEqual(body.body.listen, [PRIYA]);
  assert.equal(timeout.result.notices?.[0]?.text, "Could not join. You are listening.");
});

test("reaper sweep ends a stale starting entry and active entries missing from relay sockets", async () => {
  const records = baseRecords();
  records[`call:${CALL_ID}`].supervision = [
    {
      id: "sv_priya_active",
      supervisor_id: PRIYA,
      name: "Priya Shah",
      mode: "listen",
      target_id: null,
      state: "active",
      started_at: iso(T0 - 20000),
      socket: 7,
      joined_at: null,
      connected_at: iso(T0 - 19000),
    },
    {
      id: "sv_owen_starting",
      supervisor_id: OWEN,
      name: "Owen Blake",
      mode: "listen",
      target_id: null,
      state: "starting",
      started_at: iso(T0 - START_TIMEOUT_MS - 500),
      socket: null,
      joined_at: null,
      connected_at: null,
    },
  ];
  const ctx = await openSupervisionCenter({ records });
  const probes = [];
  const sweeper = createSupervisionSweeper({
    center: ctx.center,
    probeSockets: async (callId) => {
      probes.push(callId);
      return [];
    },
    logger: { warn() {} },
  });
  await sweeper.due(T0);
  assert.deepEqual(probes, [CALL_ID]);
  let call = ctx.center.read()[`call:${CALL_ID}`];
  assert.deepEqual(call.supervision, []);
  let rows = auditRows(ctx.center.read());
  const ended = rows.filter((row) => row.audit.action === "supervision.ended");
  assert.equal(ended.length, 2);
  assert.ok(ended.some((row) => row.audit.detail.includes("reason=relay_lost")));
  assert.ok(ended.some((row) => row.audit.detail.includes("reason=failed")));
  const body = relayBodies(ctx.center.read()).at(-1);
  assert.deepEqual(body.body.listen, []);
  assert.deepEqual(body.body.talk, [MAYA]);

  // A second full sweep does not add duplicate ended rows.
  await sweeper.due(T0 + 61000);
  rows = auditRows(ctx.center.read());
  assert.equal(rows.filter((row) => row.audit.action === "supervision.ended").length, 2);
});

test("reaper keeps active listeners when the relay probe fails and still ends stale starting entries", async () => {
  const records = baseRecords();
  records[`call:${CALL_ID}`].supervision = [
    {
      id: "sv_priya_active",
      supervisor_id: PRIYA,
      name: "Priya Shah",
      mode: "listen",
      target_id: null,
      state: "active",
      started_at: iso(T0 - 20000),
      socket: 7,
      joined_at: null,
      connected_at: iso(T0 - 19000),
    },
    {
      id: "sv_owen_starting",
      supervisor_id: OWEN,
      name: "Owen Blake",
      mode: "listen",
      target_id: null,
      state: "starting",
      started_at: iso(T0 - START_TIMEOUT_MS - 500),
      socket: null,
      joined_at: null,
      connected_at: null,
    },
  ];
  const ctx = await openSupervisionCenter({ records });
  const sweeper = createSupervisionSweeper({
    center: ctx.center,
    probeSockets: async () => {
      throw Object.assign(new Error("relay down"), { code: "RELAY_CONTROL_FAILED", status: 502 });
    },
    logger: { warn() {} },
  });
  await sweeper.due(T0);
  const call = ctx.center.read()[`call:${CALL_ID}`];
  assert.equal(call.supervision.length, 1);
  assert.equal(call.supervision[0].supervisor_id, PRIYA);
  const rows = auditRows(ctx.center.read());
  assert.equal(rows.filter((row) => row.audit.action === "supervision.ended").length, 1);
  assert.match(rows.at(-1).audit.detail, /reason=failed/);
});

test("reconcile sweep adds one ended row for a started row with no live session", async () => {
  const records = baseRecords();
  records["history:audit:000009"] = {
    id: "audit:000009",
    kind: "audit",
    finishedAt: T0 - 5000,
    audit: {
      userId: PRIYA,
      role: null,
      action: "supervision.started",
      resource: CALL_ID,
      detail: "session=sv_priya_gone; mode=listen",
      at: iso(T0 - 5000),
    },
  };
  const ctx = await openSupervisionCenter({ records });
  const sweeper = createSupervisionSweeper({
    center: ctx.center,
    historyStore: { async readAudits() { return []; } },
    probeSockets: null,
    logger: { warn() {} },
  });
  await sweeper.due(T0);
  let rows = auditRows(ctx.center.read());
  const ended = rows.filter((row) => row.audit.action === "supervision.ended");
  assert.equal(ended.length, 1);
  assert.equal(ended[0].audit.userId, PRIYA);
  assert.equal(ended[0].audit.resource, CALL_ID);
  assert.equal(
    ended[0].audit.detail,
    "session=sv_priya_gone; mode=listen; reason=ended; seconds=unknown",
  );
  await sweeper.due(T0 + 61000);
  await sweeper.due(T0 + 122000);
  rows = auditRows(ctx.center.read());
  assert.equal(rows.filter((row) => row.audit.action === "supervision.ended").length, 1);
});

test("hold keeps listening and drops coaching to listen with a same-turn row and body", async () => {
  const ctx = await openSupervisionCenter();
  const { sessionId } = await startAndConnect(ctx, PRIYA, 11);
  await ctx.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
    mode: "coach",
    targetId: MAYA,
  });
  const held = await ctx.center.submit({ type: "call.hold", callId: CALL_ID });
  let records = ctx.center.read();
  let call = records[`call:${CALL_ID}`];
  assert.equal(call.state, "held");
  assert.equal(call.supervision.length, 1);
  assert.equal(call.supervision[0].mode, "listen");
  assert.equal(call.supervision[0].target_id, null);
  const rows = auditRows(records);
  assert.equal(rows.length, 3);
  assert.equal(rows.at(-1).audit.action, "supervision.mode_changed");
  assert.equal(rows.at(-1).audit.detail, `session=${sessionId}; from=coach; to=listen`);
  assert.equal(held.result.notices?.[0]?.text, "Maya went into private talk. You are listening.");
  let body = relayBodies(records).at(-1);
  assert.equal(body.body.hold, true);
  assert.deepEqual(body.body.talk, []);
  assert.deepEqual(body.body.listen, [PRIYA]);
  assert.deepEqual(body.body.coach, []);

  // A late confirmation of the same hold changes nothing.
  await ctx.center.submit({
    type: "call.confirmControl",
    callId: CALL_ID,
    control: "hold",
    ok: true,
  });
  records = ctx.center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.state, "held");
  assert.equal(call.supervision[0].mode, "listen");
  assert.equal(auditRows(records).length, 3);
  body = relayBodies(records).at(-1);
  assert.equal(body.body.hold, true);
  assert.deepEqual(body.body.listen, [PRIYA]);
  assert.deepEqual(body.body.coach, []);

  // Resume keeps the listener; no session ends and no ended row appears.
  await ctx.center.submit({ type: "call.unhold", callId: CALL_ID });
  const resumed = await ctx.center.submit({
    type: "call.confirmControl",
    callId: CALL_ID,
    control: "unhold",
    ok: true,
  });
  records = ctx.center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.state, "bridged");
  assert.equal(call.supervision[0].mode, "listen");
  assert.equal(call.supervision[0].state, "active");
  body = relayBodies(records).at(-1);
  assert.deepEqual(body.body.talk, [MAYA]);
  assert.deepEqual(body.body.listen, [PRIYA]);
  assert.equal(body.body.hold, false);
  assert.equal(auditRows(records).some((row) => row.audit.action === "supervision.ended"), false);
});

test("listening survives transfer handover; coach and join drop to listen when the call moves", async () => {
  const ctx = await openSupervisionCenter();
  await startAndConnect(ctx, PRIYA, 11);
  const started = await ctx.center.submit({
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
  });
  assert.equal(started.result.ok, true);
  let records = ctx.center.read();
  let call = records[`call:${CALL_ID}`];
  assert.equal(call.supervision.length, 1);
  assert.equal(call.supervision[0].mode, "listen");
  let body = relayBodies(records).at(-1);
  assert.equal(body.body.hold, true);
  assert.deepEqual(body.body.listen, [PRIYA]);
  assert.equal(auditRows(records).length, 1);

  const transferId = call.transfer.id;
  await ctx.center.submit({
    type: "transfer.answer",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
    socketConnected: true,
  });
  records = ctx.center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.agent_id, LUIS);
  assert.equal(call.supervision[0].mode, "listen");
  assert.equal(call.supervision[0].state, "active");
  body = relayBodies(records).at(-1);
  assert.deepEqual(body.body.talk, [LUIS]);
  assert.deepEqual(body.body.listen, [PRIYA]);
  assert.equal(auditRows(records).length, 1);

  await ctx.center.submit({
    type: "transfer.userLive",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
    v: 7,
  });
  records = ctx.center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.transfer, null);
  assert.equal(call.agent_id, LUIS);
  assert.equal(call.supervision[0].mode, "listen");
  assert.equal(call.supervision[0].state, "active");
  body = relayBodies(records).at(-1);
  assert.deepEqual(body.body.talk, [LUIS]);
  assert.deepEqual(body.body.listen, [PRIYA]);
  assert.equal(auditRows(records).length, 1);

  // A coach drops to listen as soon as the owner enters a transfer.
  const coachCtx = await openSupervisionCenter();
  const coach = await startAndConnect(coachCtx, PRIYA, 12);
  await coachCtx.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId: coach.sessionId,
    mode: "coach",
    targetId: MAYA,
  });
  const moved = await coachCtx.center.submit({
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
  });
  assert.equal(moved.result.ok, true);
  const cRecords = coachCtx.center.read();
  const cCall = cRecords[`call:${CALL_ID}`];
  assert.equal(cCall.supervision[0].mode, "listen");
  assert.equal(cCall.supervision[0].target_id, null);
  const cRows = auditRows(cRecords);
  assert.equal(cRows.at(-1).audit.action, "supervision.mode_changed");
  assert.equal(cRows.at(-1).audit.detail, `session=${coach.sessionId}; from=coach; to=listen`);
  assert.equal(moved.result.notices?.[0]?.text, "Maya went into private talk. You are listening.");
  const cBody = relayBodies(cRecords).at(-1);
  assert.deepEqual(cBody.body.listen, [PRIYA]);
  assert.deepEqual(cBody.body.coach, []);

  // A join drops to listen when the owner starts a transfer.
  const joinCtx = await openSupervisionCenter();
  const join = await startAndConnect(joinCtx, PRIYA, 13);
  await joinCtx.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId: join.sessionId,
    mode: "join",
    targetId: MAYA,
  });
  const joined = await joinCtx.center.submit({
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
  });
  assert.equal(joined.result.ok, true);
  const jRecords = joinCtx.center.read();
  const jCall = jRecords[`call:${CALL_ID}`];
  assert.equal(jCall.supervision[0].mode, "listen");
  assert.equal(jCall.supervision[0].joined_at, null);
  const jRows = auditRows(jRecords);
  assert.equal(jRows.at(-1).audit.action, "supervision.mode_changed");
  assert.equal(jRows.at(-1).audit.detail, `session=${join.sessionId}; from=join; to=listen`);
  assert.equal(joined.result.notices?.[0]?.text, "You are listening.");
});

test("an ended call ends every supervision session in the same turn with an audit row", async () => {
  const ctx = await openSupervisionCenter();
  const { sessionId } = await startAndConnect(ctx, PRIYA, 11);
  ctx.setNow(T0 + 7000);
  const ended = await ctx.center.submit({
    type: "call.hangup",
    callId: CALL_ID,
    agentId: MAYA,
  });
  const records = ctx.center.read();
  const call = records[`call:${CALL_ID}`];
  assert.equal(call.state, "ended");
  assert.deepEqual(call.supervision, []);
  const rows = auditRows(records);
  assert.equal(rows.length, 2);
  assert.equal(rows[1].audit.action, "supervision.ended");
  assert.equal(
    rows[1].audit.detail,
    `session=${sessionId}; mode=listen; reason=call_ended; seconds=7`,
  );
  assert.equal(ended.result.notices?.[0]?.text, "Call ended");
  const body = relayBodies(records).at(-1);
  assert.equal(body.body.end, true);
  assert.deepEqual(body.body.listen, []);
});

test("join puts the supervisor in talk, never makes them owner, and leaves an own part ready to save", async () => {
  const ctx = await openSupervisionCenter();
  const { sessionId } = await startAndConnect(ctx, PRIYA, 11);
  const joined = await ctx.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
    mode: "join",
    targetId: MAYA,
  });
  assert.equal(joined.result.ok, true);
  let records = ctx.center.read();
  let call = records[`call:${CALL_ID}`];
  assert.equal(call.supervision[0].mode, "join");
  assert.equal(call.agent_id, MAYA);
  assert.equal(call.gate_staff, undefined);
  let body = relayBodies(records).at(-1);
  assert.deepEqual(body.body.talk, [MAYA, PRIYA]);
  assert.equal(body.body.hold, false);
  assert.deepEqual(body.body.gate, []);

  // A joined supervisor cannot start a transfer on the call they joined.
  const refusedStart = await ctx.center.submit({
    type: "transfer.start",
    callId: CALL_ID,
    agentId: PRIYA,
    kind: "send_straight",
    target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
  });
  assert.deepEqual(refusedStart.result, { ok: false, error: "not_owner" });

  ctx.setNow(T0 + 2500);
  const live = await ctx.center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "user_live",
    user: PRIYA,
    v: 7,
  });
  assert.equal(live.result.ok, true);
  records = ctx.center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.agent_id, MAYA);
  const part = call.parts.find((p) => p.agent_id === PRIYA);
  assert.ok(part);
  assert.equal(part.role, "joined_out_loud");
  assert.equal(part.preset, "Joined to help");
  assert.equal(part.outcome, null);
  assert.equal(part.became_owner_at, null);

  // Leaving join ends the part with the preset chosen and the supervisor can
  // save that own part.
  const stopped = await ctx.center.submit({
    type: "supervision.stop",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
    reason: "left",
  });
  assert.equal(stopped.result.ok, true);
  records = ctx.center.read();
  call = records[`call:${CALL_ID}`];
  assert.deepEqual(call.supervision, []);
  const ended = call.parts.find((p) => p.id === part.id);
  assert.equal(ended.ended_at, iso(T0 + 2500));
  assert.equal(ended.preset, "Joined to help");
  assert.equal(ended.outcome, null);
  assert.equal(wrapUpFor(call, PRIYA).partId, part.id);
  assert.equal(wrapUpFor(call, PRIYA).preset, "Joined to help");
  body = relayBodies(records).at(-1);
  assert.deepEqual(body.body.talk, [MAYA]);
  assert.deepEqual(body.body.listen, []);

  const saved = await ctx.center.submit({
    type: "transfer.saveOutcome",
    callId: CALL_ID,
    agentId: PRIYA,
    partId: part.id,
    outcome: "Joined to help",
  });
  assert.equal(saved.result.ok, true);
  call = ctx.center.read()[`call:${CALL_ID}`];
  assert.equal(call.parts.find((p) => p.id === part.id).outcome, "Joined to help");
});

test("a joined supervisor part does not stop the owner part opening for a transfer", async () => {
  const records = baseRecords(T0);
  records[`call:${CALL_ID}`].parts = [];
  const ctx = await openSupervisionCenter({ records });
  const { sessionId } = await startAndConnect(ctx, PRIYA, 11);
  await ctx.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
    mode: "join",
    targetId: MAYA,
  });
  await ctx.center.submit({
    type: "relay.event",
    callId: CALL_ID,
    room: CALL_ID,
    event: "user_live",
    user: PRIYA,
    v: 7,
  });
  let call = ctx.center.read()[`call:${CALL_ID}`];
  assert.deepEqual(call.parts.map((p) => [p.agent_id, p.role]), [[PRIYA, "joined_out_loud"]]);

  const started = await ctx.center.submit({
    type: "transfer.start",
    callId: CALL_ID,
    agentId: MAYA,
    kind: "send_straight",
    target: { kind: "agent", id: LUIS, label: "Luis Ortega" },
  });
  assert.equal(started.result.ok, true);
  call = ctx.center.read()[`call:${CALL_ID}`];
  const owner = call.parts.find((p) => p.agent_id === MAYA && p.ended_at == null);
  assert.ok(owner, "Maya has an open owner part while the transfer is offered");
  assert.equal(owner.role, "owner");

  const transferId = call.transfer.id;
  await ctx.center.submit({
    type: "transfer.answer",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
    socketConnected: true,
  });
  await ctx.center.submit({
    type: "transfer.userLive",
    callId: CALL_ID,
    agentId: LUIS,
    transferId,
    v: 8,
  });
  call = ctx.center.read()[`call:${CALL_ID}`];
  const ended = call.parts.find((p) => p.id === owner.id);
  assert.equal(ended.end_reason, "handed_off");
  assert.equal(ended.preset, "Passed to Luis Ortega");
  const luis = call.parts.find((p) => p.agent_id === LUIS && p.ended_at == null);
  assert.equal(luis.role, "owner");
  assert.equal(call.supervision[0].mode, "listen");
  assert.equal(call.supervision[0].state, "active");
});

test("coach->join goes through gate_staff, and hold keeps join silent until resume", async () => {
  const ctx = await openSupervisionCenter();
  const { sessionId } = await startAndConnect(ctx, PRIYA, 11);
  await ctx.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
    mode: "coach",
    targetId: MAYA,
  });
  const joined = await ctx.center.submit({
    type: "supervision.mode",
    callId: CALL_ID,
    actorId: PRIYA,
    sessionId,
    mode: "join",
    targetId: MAYA,
  });
  assert.equal(joined.result.ok, true);
  let records = ctx.center.read();
  let call = records[`call:${CALL_ID}`];
  assert.deepEqual(call.gate_staff, [PRIYA]);
  let body = relayBodies(records).at(-1);
  assert.deepEqual(body.body.talk, [MAYA, PRIYA]);
  assert.deepEqual(body.body.gate, [PRIYA]);
  assert.deepEqual(body.body.coach ?? [], []);
  const rowsBefore = auditRows(records).length;

  await ctx.center.submit({ type: "call.hold", callId: CALL_ID });
  await ctx.center.submit({
    type: "call.confirmControl",
    callId: CALL_ID,
    control: "hold",
    ok: true,
  });
  records = ctx.center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.state, "held");
  assert.equal(call.supervision[0].mode, "join");
  assert.equal(auditRows(records).length, rowsBefore);
  body = relayBodies(records).at(-1);
  assert.equal(body.body.hold, true);
  assert.deepEqual(body.body.talk, []);

  await ctx.center.submit({ type: "call.unhold", callId: CALL_ID });
  await ctx.center.submit({
    type: "call.confirmControl",
    callId: CALL_ID,
    control: "unhold",
    ok: true,
  });
  records = ctx.center.read();
  call = records[`call:${CALL_ID}`];
  assert.equal(call.supervision[0].mode, "join");
  body = relayBodies(records).at(-1);
  assert.equal(body.body.hold, false);
  assert.deepEqual(body.body.talk, [MAYA, PRIYA]);
});

test("call.tick heal never stamps the call disposition on a joined supervisor part", async () => {
  const records = baseRecords();
  const call = records[`call:${CALL_ID}`];
  call.state = "ended";
  call.disposition = "Resolved";
  call.ended_at = iso(T0 + 1000);
  call.agent_id = MAYA;
  call.parts = [
    {
      id: `part_${CALL_ID}_1`,
      seq: 1,
      agent_id: PRIYA,
      name: "Priya Shah",
      role: "joined_out_loud",
      started_at: iso(T0),
      ended_at: null,
      end_reason: null,
      preset: "Joined to help",
      outcome: null,
      recorded_at: null,
      became_owner_at: null,
    },
  ];
  const ctx = await openSupervisionCenter({ records });
  const tick = await ctx.center.submit({ type: "call.tick", now: T0 + 5000 });
  assert.equal(tick.result.ok, true);
  const after = ctx.center.read()[`call:${CALL_ID}`];
  assert.ok(after, "call stays live until the listener's own part outcome is saved");
  const part = after.parts.find((row) => row.agent_id === PRIYA);
  assert.equal(part.role, "joined_out_loud");
  assert.notEqual(part.ended_at, null);
  assert.equal(part.outcome, null);
  assert.equal(ctx.center.read()[`history:${CALL_ID}`], undefined);
});

test("signing out a listening supervisor logs supervision.ended with reason=left", async () => {
  const records = baseRecords();
  records[`call:${CALL_ID}`].supervision = [
    {
      id: "sv_sup_priya_signout",
      supervisor_id: PRIYA,
      target_id: MAYA,
      mode: "listen",
      state: "active",
      socket: 11,
      started_at: iso(T0),
    },
  ];
  records["person:person_sup_priya"] = {
    id: "person_sup_priya",
    username: "sup.priya",
    display_name: "Priya Shah",
    role: "supervisor",
    staff_id: PRIYA,
    active: true,
  };
  records["session:sess_sup_priya"] = {
    id: "sess_sup_priya",
    user_id: "person_sup_priya",
    created_at: iso(T0 - 1000),
    expires_at: iso(T0 + 100000),
    idle_at: iso(T0 + 100000),
    revoked_at: null,
  };
  const ctx = await openSupervisionCenter({ records });
  const out = await ctx.center.submit({
    type: "access.signOut",
    session_id: "sess_sup_priya",
  });
  assert.equal(out.result.ok, true);
  const after = ctx.center.read();
  assert.deepEqual(after[`call:${CALL_ID}`].supervision, []);
  const ended = auditRows(after).filter((row) => row.audit.action === "supervision.ended");
  assert.equal(ended.length, 1);
  assert.match(ended[0].audit.detail, /reason=left;/);
});

test("resetting a listening supervisor's password logs supervision.ended with reason=access_removed", async () => {
  const records = baseRecords();
  records[`call:${CALL_ID}`].supervision = [
    {
      id: "sv_sup_priya_reset",
      supervisor_id: PRIYA,
      target_id: MAYA,
      mode: "listen",
      state: "active",
      socket: 11,
      started_at: iso(T0),
    },
  ];
  records["person:person_sup_admin"] = {
    id: "person_sup_admin",
    username: "sup.admin",
    display_name: "Review Admin",
    role: "admin",
    staff_id: "agt_sup_admin",
    active: true,
  };
  records["session:sess_sup_admin"] = {
    id: "sess_sup_admin",
    user_id: "person_sup_admin",
    created_at: iso(T0 - 1000),
    expires_at: iso(T0 + 100000),
    idle_at: iso(T0 + 100000),
    revoked_at: null,
  };
  records["person:person_sup_priya"] = {
    id: "person_sup_priya",
    username: "sup.priya",
    display_name: "Priya Shah",
    role: "supervisor",
    staff_id: PRIYA,
    active: true,
  };
  records["session:sess_sup_priya"] = {
    id: "sess_sup_priya",
    user_id: "person_sup_priya",
    created_at: iso(T0 - 1000),
    expires_at: iso(T0 + 100000),
    idle_at: iso(T0 + 100000),
    revoked_at: null,
  };
  const ctx = await openSupervisionCenter({ records });
  const out = await ctx.center.submit({
    type: "access.resetPerson",
    session_id: "sess_sup_admin",
    person_id: "person_sup_priya",
    password_hash: "new-hash",
    password_salt: "new-salt",
  });
  assert.equal(out.result.ok, true);
  const after = ctx.center.read();
  assert.deepEqual(after[`call:${CALL_ID}`].supervision, []);
  const ended = auditRows(after).filter((row) => row.audit.action === "supervision.ended");
  assert.equal(ended.length, 1);
  assert.match(ended[0].audit.detail, /reason=access_removed;/);
});
