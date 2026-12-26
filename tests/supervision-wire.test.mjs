import test from "node:test";
import assert from "node:assert/strict";
import {
  supervisionOn,
  liveCallRows,
  mySession,
  barView,
  dropNotice,
  refusalText,
  viewerOf,
} from "../components/supervision/wire.mjs";

const T0 = Date.parse("2026-12-25T15:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

function snapshot(overrides = {}) {
  const calls = overrides.calls ?? [
    {
      id: "call_jordan",
      state: "bridged",
      direction: "inbound",
      agent_id: "agt_maya",
      queue_id: "q_intake",
      caller_label: "Jordan Alvarez",
      connected_at: iso(T0 - 134000),
      created_at: iso(T0 - 160000),
    },
    {
      id: "call_riley",
      state: "held",
      direction: "inbound",
      agent_id: "agt_luis",
      queue_id: "q_ref",
      caller_label: "Riley Nguyen",
      connected_at: iso(T0 - 67000),
      created_at: iso(T0 - 90000),
    },
    {
      id: "call_waiting",
      state: "queued",
      caller_label: "Waiting Person",
      created_at: iso(T0 - 40000),
    },
    {
      id: "call_ended",
      state: "ended",
      agent_id: "agt_maya",
      caller_label: "Old Caller",
      created_at: iso(T0 - 900000),
    },
  ];
  return {
    supervisionEnabled: true,
    mode: "demo",
    viewer: { id: "priya", name: "Priya Shah", role: "admin", agentId: "agt_priya" },
    snapshot: {
      calls,
      agents: [
        { id: "agt_maya", display_name: "Maya Chen" },
        { id: "agt_luis", display_name: "Luis Ortega" },
        { id: "agt_priya", display_name: "Priya Shah" },
      ],
      queues: [
        { id: "q_intake", name: "General Support" },
        { id: "q_ref", name: "Billing" },
      ],
      lines: [],
    },
    ...(overrides.state || {}),
  };
}

test("live rows show caller, line, staff, time and Listen for staffed live calls", () => {
  const state = snapshot();
  const view = liveCallRows(state, { allowed: () => true, now: T0 });
  assert.equal(view.visible, true);
  assert.equal(view.rows.length, 2);
  assert.deepEqual(
    view.rows.map((r) => [r.caller, r.line, r.staff, r.time, r.buttonLabel, r.disabled]),
    [
      ["Jordan Alvarez", "General Support", "Maya Chen", "02:14", "Listen", false],
      ["Riley Nguyen", "Billing", "Luis Ortega", "01:07", "Listen", false],
    ],
  );
  assert.equal(view.rows[0].callId, "call_jordan");
  assert.equal(view.rows[0].why, "");
});

test("live rows show a raw caller number in readable phone format", () => {
  const state = snapshot();
  state.snapshot.calls = [
    {
      id: "call_number",
      state: "bridged",
      direction: "inbound",
      agent_id: "agt_maya",
      queue_id: "q_intake",
      caller_number: "+17375550119",
      connected_at: iso(T0 - 2000),
      created_at: iso(T0 - 5000),
    },
  ];
  const view = liveCallRows(state, { allowed: () => true, now: T0 });
  assert.equal(view.rows.length, 1);
  assert.equal(view.rows[0].caller, "+1 (737) 555-0119");
});

test("live calls stay hidden without supervisionEnabled or call:listen", () => {
  assert.equal(liveCallRows({ ...snapshot(), supervisionEnabled: false }, { allowed: () => true }).visible, false);
  const state = snapshot();
  const view = liveCallRows(state, { allowed: (b) => b !== "supervisorListen" });
  assert.equal(view.visible, false);
  assert.deepEqual(view.rows, []);
});

test("my session row disables Listen and names the current mode", () => {
  const state = snapshot({
    calls: [
      {
        id: "call_jordan",
        state: "bridged",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        caller_label: "Jordan Alvarez",
        connected_at: iso(T0 - 134000),
        supervision: [
          { id: "s1", supervisor_id: "agt_priya", name: "Priya Shah", mode: "coach", target_id: "agt_maya", state: "active", started_at: iso(T0 - 20000) },
          { id: "s2", supervisor_id: "agt_owen", name: "Owen Blake", mode: "listen", target_id: "agt_maya", state: "active", started_at: iso(T0 - 10000) },
        ],
      },
    ],
  });
  const view = liveCallRows(state, { allowed: () => true, now: T0 });
  assert.equal(view.rows[0].buttonLabel, "Coaching");
  assert.equal(view.rows[0].disabled, true);
  assert.equal(view.rows[0].mine, true);
  assert.equal(view.rows[0].mode, "coach");
});

test("other live calls explain why Listen is unavailable while I supervise or take a call", () => {
  const supervise = snapshot({
    calls: [
      {
        id: "call_jordan",
        state: "bridged",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        caller_label: "Jordan Alvarez",
        connected_at: iso(T0 - 134000),
        supervision: [
          { id: "s1", supervisor_id: "agt_priya", name: "Priya Shah", mode: "listen", target_id: "agt_maya", state: "active", started_at: iso(T0 - 20000) },
        ],
      },
      { id: "call_riley", state: "bridged", agent_id: "agt_luis", queue_id: "q_ref", caller_label: "Riley Nguyen", connected_at: iso(T0 - 67000) },
    ],
  });
  const row = liveCallRows(supervise, { allowed: () => true, now: T0 }).rows[1];
  assert.equal(row.buttonLabel, "Listen");
  assert.equal(row.disabled, true);
  assert.match(row.why, /already listening/i);
});

test("my session and bar states: listening, coaching, joined, and caller on hold", () => {
  const base = {
    id: "s1",
    supervisor_id: "agt_priya",
    name: "Priya Shah",
    mode: "listen",
    target_id: "agt_maya",
    state: "active",
    started_at: iso(T0 - 14000),
    socket: 3,
  };
  const at = (session, callPatch = {}) =>
    snapshot({
      calls: [
        {
          id: "call_jordan",
          state: "bridged",
          agent_id: "agt_maya",
          queue_id: "q_intake",
          caller_label: "Jordan Alvarez",
          connected_at: iso(T0 - 134000),
          supervision: [session],
          ...callPatch,
        },
      ],
    });

  let state = at(base);
  let mine = mySession(state, { allowed: () => true });
  assert.equal(mine.session.id, "s1");
  assert.equal(mine.callId, "call_jordan");
  let bar = barView(state, { allowed: () => true, now: T0 });
  assert.equal(bar.label, "Listening");
  assert.equal(bar.hint, "Only you can hear this");
  assert.equal(bar.showMute, false);
  assert.equal(bar.callerOnHold, false);

  state = at({ ...base, mode: "coach" });
  bar = barView(state, { allowed: () => true, now: T0 });
  assert.equal(bar.label, "Coaching");
  assert.equal(bar.hint, "Only Maya hears you");
  assert.equal(bar.showMute, true);
  assert.equal(bar.pressed, "coach");
  assert.equal(bar.showCoach, true);

  state = at({ ...base, mode: "join" });
  bar = barView(state, { allowed: () => true, now: T0 });
  assert.equal(bar.label, "On the call");
  assert.equal(bar.hint, "Everyone hears you");
  assert.equal(bar.showMute, true);

  state = at({ ...base, mode: "coach" }, { state: "held" });
  bar = barView(state, { allowed: () => true, now: T0 });
  assert.equal(bar.callerOnHold, true);
  assert.equal(bar.hint, "Caller is on hold");

  // Bar buttons follow the supervisor* permissions.
  state = at(base);
  bar = barView(state, { allowed: (b) => b !== "supervisorJoin", now: T0 });
  assert.equal(bar.showJoin, false);
  assert.equal(bar.showListen, true);
  assert.equal(bar.showLeave, true);
});

test("drop notice appears when the server moves me from coach or join to listening", () => {
  const before = { sessionId: "s1", mode: "coach", targetName: "Maya Chen" };
  const after = { sessionId: "s1", mode: "listen", targetName: "Maya Chen" };
  assert.equal(
    dropNotice(before, after),
    "Maya went into private talk. You are listening.",
  );
  assert.equal(
    dropNotice({ ...before, mode: "join" }, after),
    "Maya went into private talk. You are listening.",
  );
  assert.equal(dropNotice(before, { ...after, mode: "coach" }), "");
  assert.equal(dropNotice(null, after), "");
  assert.equal(dropNotice({ ...before, sessionId: "old" }, after), "");
});

test("drop notice says what happened from the call in the state", () => {
  const before = { sessionId: "s1", mode: "coach", targetName: "Maya Chen", targetId: "agt_maya" };
  const after = { sessionId: "s1", mode: "listen", targetName: "Maya Chen", targetId: "agt_maya" };
  assert.equal(
    dropNotice(before, after, { state: "held", agent_id: "agt_maya" }),
    "Maya put the caller on hold. You are listening.",
  );
  assert.equal(
    dropNotice(before, { ...after, call: { state: "held", agent_id: "agt_maya" } }),
    "Maya put the caller on hold. You are listening.",
  );
  assert.equal(
    dropNotice(before, after, {
      state: "bridged",
      agent_id: "agt_luis",
      parts: [
        { agent_id: "agt_maya", ended_at: iso(T0) },
        { agent_id: "agt_luis", ended_at: null },
      ],
    }),
    "Maya left the call. You are listening.",
  );
  assert.equal(
    dropNotice(before, after, {
      state: "bridged",
      agent_id: "agt_maya",
      parts: [{ agent_id: "agt_maya", ended_at: null }],
    }),
    "Maya went into private talk. You are listening.",
  );
});

test("refusal codes map to plain sentences", () => {
  assert.match(refusalText({ code: "not_staffed" }), /staff|call/i);
  assert.match(refusalText({ code: "ended" }), /ended/i);
  assert.match(refusalText({ code: "busy" }), /already|another/i);
  assert.match(refusalText({ code: "already_joined" }), /joined/i);
  assert.ok(refusalText({ code: "off" }).length > 0);
  assert.equal(refusalText({ error: "Plain sentence" }), "Plain sentence");
});

test("each right is checked by itself and the viewer staff id never comes from a role name", () => {
  const base = {
    id: "s1",
    supervisor_id: "agt_priya",
    name: "Priya Shah",
    mode: "listen",
    target_id: "agt_maya",
    state: "active",
    started_at: iso(T0 - 14000),
    socket: 3,
  };
  const state = snapshot({
    calls: [
      {
        id: "call_jordan",
        state: "bridged",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        caller_label: "Jordan Alvarez",
        connected_at: iso(T0 - 134000),
        supervision: [base],
      },
    ],
  });
  // A person may have call:coach without call:listen or call:join.
  const coachOnly = barView(state, {
    allowed: (button) => button === "supervisorCoach",
    now: T0,
  });
  assert.equal(coachOnly.showListen, false);
  assert.equal(coachOnly.showCoach, true);
  assert.equal(coachOnly.showJoin, false);
  assert.equal(coachOnly.showLeave, true);
  // The session in the snapshot is the server's decision; the bar still shows.
  assert.equal(coachOnly.sessionId, "s1");

  const listenOnly = liveCallRows(state, {
    allowed: (button) => button === "supervisorListen",
    now: T0,
  });
  assert.equal(listenOnly.visible, true);
  assert.equal(listenOnly.rows[0].buttonLabel, "Listening");

  // Staff identity comes from agentId or staff_id, never the person id by role.
  assert.equal(viewerOf({ viewer: { id: "priya", role: "admin" } }).id, "");
  assert.equal(viewerOf({ viewer: { id: "priya", role: "agent" } }).id, "");
  assert.equal(
    viewerOf({ viewer: { id: "priya", role: "agent", staff_id: "agt_priya" } }).id,
    "agt_priya",
  );
  assert.equal(
    viewerOf({}, { id: "priya", name: "Priya Shah", staffId: "agt_priya" }).id,
    "agt_priya",
  );
});

test("SupervisionBar's wire imports are exported", async () => {
  const wire = await import("../components/supervision/wire.mjs");
  for (const name of ["barView", "clockText", "dropNotice", "refusalText", "staffInTalk"]) {
    assert.equal(typeof wire[name], "function", `${name} export`);
  }
});
