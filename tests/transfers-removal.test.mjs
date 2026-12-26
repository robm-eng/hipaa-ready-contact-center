import test from "node:test";
import assert from "node:assert/strict";
import {
  removeStaffFromCall,
  relayWanted,
  openOwnerPart,
  OWNER_LOST_MS,
} from "../lib/transfers.mjs";

const NOW = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const FUTURE = iso(NOW + 20_000);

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

function baseCall(extra = {}) {
  return {
    id: "call_1",
    direction: "inbound",
    state: "bridged",
    queue_id: "q_intake",
    line_id: "q_intake",
    agent_id: "agt_a",
    offered_agent_id: "agt_a",
    connected_at: iso(NOW - 10000),
    waiting_since: iso(NOW - 30000),
    queue_entered_at: iso(NOW - 30000),
    created_at: iso(NOW - 30000),
    updated_at: iso(NOW - 10000),
    callback_id: null,
    staff_audio: "browser",
    relay_version: 3,
    parts: [part("agt_a", 1)],
    transfer: null,
    joining: null,
    disposition: null,
    supervision: [],
    gate_staff: [],
    ...extra,
  };
}

function transfer(kind, target, state, extra = {}) {
  return {
    id: "tr_1",
    kind,
    target: { kind: target.kind, id: target.id, label: target.label ?? target.id },
    state,
    from: "agt_a",
    to: target.id,
    outside_leg_id: target.kind === "outside" ? "leg_outside" : null,
    outside_connected: false,
    outside_answered: false,
    outside_sound_at: null,
    offer_id: "off_1",
    offered_at: iso(NOW - 5000),
    expires_at: FUTURE,
    answered_at: iso(NOW - 4000),
    socket_connected: true,
    handed_off_at: null,
    ...extra,
  };
}

const scenarios = [
  {
    name: "bridged owner + colleague + supervisor",
    call: baseCall({
      parts: [part("agt_a", 1), part("agt_c", 2, { role: "colleague" })],
      supervision: [sup("agt_s")],
    }),
    people: ["agt_a", "agt_c", "agt_s"],
  },
  {
    name: "queued offer to agent",
    call: baseCall({
      state: "queued",
      agent_id: null,
      offered_agent_id: "agt_b",
      connected_at: null,
      parts: [],
      offer_expires_at: FUTURE,
    }),
    people: ["agt_b"],
  },
  {
    name: "send_straight offering",
    call: baseCall({
      state: "transferring",
      transfer: transfer("send_straight", { kind: "agent", id: "agt_b" }, "offering"),
    }),
    people: ["agt_a", "agt_b"],
  },
  {
    name: "talk_first offering",
    call: baseCall({
      state: "transferring",
      transfer: transfer("talk_first", { kind: "agent", id: "agt_b" }, "offering"),
    }),
    people: ["agt_a", "agt_b"],
  },
  {
    name: "bring_in offering",
    call: baseCall({
      state: "bridged",
      transfer: transfer("bring_in", { kind: "agent", id: "agt_b" }, "offering"),
    }),
    people: ["agt_a", "agt_b"],
  },
  {
    name: "send_straight accepting (owner still owner)",
    call: baseCall({
      state: "transferring",
      transfer: transfer("send_straight", { kind: "agent", id: "agt_b" }, "accepting", {
        socket_connected: false,
      }),
    }),
    people: ["agt_a", "agt_b"],
  },
  {
    name: "talk_first accepting",
    call: baseCall({
      state: "transferring",
      transfer: transfer("talk_first", { kind: "agent", id: "agt_b" }, "accepting", {
        socket_connected: false,
      }),
    }),
    people: ["agt_a", "agt_b"],
  },
  {
    name: "send_straight handover pending (B is owner)",
    call: baseCall({
      state: "bridged",
      agent_id: "agt_b",
      offered_agent_id: "agt_b",
      parts: [part("agt_a", 1), part("agt_b", 2, { role: "colleague" })],
      transfer: transfer("send_straight", { kind: "agent", id: "agt_b" }, "accepting"),
    }),
    people: ["agt_a", "agt_b"],
  },
  {
    name: "talk_first consulting with target B",
    call: baseCall({
      state: "transferring",
      transfer: transfer("talk_first", { kind: "agent", id: "agt_b" }, "consulting"),
    }),
    people: ["agt_a", "agt_b"],
  },
  {
    name: "talk_first consulting with target B already a live part",
    call: baseCall({
      state: "transferring",
      parts: [part("agt_a", 1), part("agt_b", 2, { role: "colleague" })],
      transfer: transfer("talk_first", { kind: "agent", id: "agt_b" }, "consulting"),
    }),
    people: ["agt_a", "agt_b"],
  },
  {
    name: "bring_in joining colleague",
    call: baseCall({
      state: "bridged",
      parts: [part("agt_a", 1), part("agt_b", 2, { role: "brought_in" })],
      joining: { agentId: "agt_b", name: "B", transferId: "tr_1", role: "brought_in" },
    }),
    people: ["agt_a", "agt_b"],
  },
  {
    name: "bring_in accepting",
    call: baseCall({
      state: "bridged",
      transfer: transfer("bring_in", { kind: "agent", id: "agt_b" }, "accepting", {
        socket_connected: false,
      }),
    }),
    people: ["agt_a", "agt_b"],
  },
  {
    name: "owner_lost with target B",
    call: baseCall({
      state: "transferring",
      agent_id: null,
      offered_agent_id: null,
      owner_lost_at: iso(NOW - 1000),
      owner_lost_kind: "take",
      owner_lost_candidates: [{ agentId: "agt_a", name: "A", role: "owner" }],
      transfer: transfer("talk_first", { kind: "agent", id: "agt_b" }, "owner_lost"),
    }),
    people: ["agt_a", "agt_b"],
  },
  {
    name: "line dialing",
    call: baseCall({
      state: "bridged",
      transfer: transfer("send_straight", { kind: "line", id: "q_intake" }, "dialing"),
    }),
    people: ["agt_a"],
  },
  {
    name: "outside dialing",
    call: baseCall({
      state: "transferring",
      transfer: transfer("send_straight", { kind: "outside", id: "+12125550199" }, "dialing"),
    }),
    people: ["agt_a"],
  },
  {
    name: "outside consulting",
    call: baseCall({
      state: "transferring",
      transfer: transfer("talk_first", { kind: "outside", id: "+12125550199" }, "consulting", {
        outside_answered: true,
      }),
    }),
    people: ["agt_a"],
  },
  {
    name: "outside_live transferred",
    call: baseCall({
      state: "transferred",
      agent_id: null,
      offered_agent_id: null,
      outside_live_at: iso(NOW - 2000),
      parts: [part("agt_a", 1)],
      transfer: transfer("send_straight", { kind: "outside", id: "+12125550199" }, "outside_live"),
      supervision: [sup("agt_s")],
    }),
    people: ["agt_a", "agt_s"],
  },
  {
    name: "held with supervisor listener and coach",
    call: baseCall({
      state: "held",
      supervision: [sup("agt_s"), sup("agt_t", "coach", "agt_a")],
      transfer: transfer("talk_first", { kind: "agent", id: "agt_b" }, "consulting"),
    }),
    people: ["agt_s", "agt_t", "agt_a", "agt_b"],
  },
];

function busyAgentsFor(call, staffId) {
  const ids = new Set([staffId]);
  if (call.agent_id) ids.add(call.agent_id);
  if (call.offered_agent_id) ids.add(call.offered_agent_id);
  if (call.joining?.agentId) ids.add(call.joining.agentId);
  if (call.transfer?.target?.kind === "agent" && call.transfer.target.id) {
    ids.add(call.transfer.target.id);
  }
  for (const p of call.parts ?? []) {
    if (!p.ended_at) ids.add(p.agent_id);
  }
  return ids;
}

function applyRuleEffects(call, commands, removedId) {
  const statuses = {};
  for (const id of busyAgentsFor(call, removedId)) statuses[id] = "Busy";
  statuses[removedId] = "Offline";
  let body = null;
  for (const cmd of commands) {
    if (cmd.t === "cancelOffer" || cmd.t === "releaseAgent") {
      if (cmd.agentId !== removedId) statuses[cmd.agentId] = "Available";
    } else if (cmd.t === "closeBrowser") {
      const list = call.pending_byes ?? [];
      if (!list.some((e) => e.user === cmd.agentId && e.reason === cmd.reason)) {
        list.push({ user: cmd.agentId, reason: cmd.reason });
      }
      call.pending_byes = list;
      const mine = (call.parts ?? []).some(
        (p) => p.agent_id === cmd.agentId && (p.ended_at == null || p.outcome == null),
      );
      if (cmd.agentId !== removedId && call.agent_id !== cmd.agentId && !mine) {
        statuses[cmd.agentId] = "Available";
      }
    } else if (cmd.t === "body") {
      body = { ...cmd.body };
      if (call.pending_byes?.length) {
        body.bye = call.pending_byes;
        delete call.pending_byes;
      }
    }
  }
  for (const [id, status] of Object.entries(statuses)) {
    if (id === removedId) continue;
    if (status !== "Busy") continue;
    assert.ok(
      busyAgentsFor(call, removedId).has(id),
      `${id} left Busy with no live place on the call`,
    );
  }
  return { body, statuses };
}

function assertSane(call, removedId, beforeCall, { beenClosed }) {
  const active = !["ended", "transferred"].includes(call.state);
  if (active) {
    const hasOwner = Boolean(call.agent_id);
    const onLine = call.state === "queued" && Boolean(call.queue_id || call.line_id);
    if (!call.transfer && call.owner_lost_at == null) {
      assert.ok(
        hasOwner !== onLine,
        `${removedId}: expected exactly one owner or place in line (owner=${call.agent_id}, state=${call.state})`,
      );
    }
    assert.ok(
      !(call.state === "transferring" && !call.transfer && call.owner_lost_at == null),
      `${removedId}: caller stuck transferring with no transfer and no deadline`,
    );
  }
  const wants = relayWanted(call);
  if (wants.hold && active && call.state !== "queued") {
    const hasEnd = Boolean(call.transfer || call.owner_lost_at != null || call.agent_id);
    assert.ok(hasEnd, `${removedId}: caller on hold with no owner, transfer or deadline`);
  }
  // Any transfer that survived a supervision-only removal keeps its deadline.
  if (beforeCall.transfer && call.transfer && call.transfer.id === beforeCall.transfer.id) {
    assert.ok(["ended", "transferred"].includes(call.state) || call.transfer.expires_at || call.transfer.expires_at === null);
    assert.equal(call.transfer.from, beforeCall.transfer.from);
  }
  if (call.owner_lost_at != null) {
    assert.ok(Date.parse(call.owner_lost_at) + OWNER_LOST_MS > NOW);
  }
}

test("removal table: every transfer state × every involved person leaves cleanly", () => {
  for (const scenario of scenarios) {
    for (const staffId of scenario.people) {
      const call = structuredClone(scenario.call);
      if (!call.parts) call.parts = [];
      if (call.parts.length === 0 && call.agent_id) {
        call.parts = openOwnerPart(call, { agentId: call.agent_id, now: NOW - 9000 }).parts;
      }
      const before = structuredClone(call);
      const result = removeStaffFromCall(call, {
        staffId,
        now: NOW,
        reason: "removed",
      });
      assert.equal(result.ok, true, `${scenario.name} / ${staffId}: ${result.error}`);
      const finalCall = structuredClone(result.call);
      const { body } = applyRuleEffects(finalCall, result.commands, staffId);
      const label = `${scenario.name} / remove ${staffId}`;
      assertSane(finalCall, staffId, before, { label, beenClosed: body });
      const removedPart = (finalCall.parts ?? []).find((p) => p.agent_id === staffId);
      if (removedPart && !["ended", "transferred"].includes(finalCall.state)) {
        assert.notEqual(removedPart.ended_at, null, `${label}: removed part must end`);
      }
      if (!["ended", "queued"].includes(finalCall.state) && finalCall.staff_audio === "browser") {
        const close = result.commands.find(
          (cmd) => cmd.t === "closeBrowser" && cmd.agentId === staffId,
        );
        assert.ok(close, `${label}: removed socket must get a bye`);
        assert.equal(close.reason, "removed");
        assert.ok(body, `${label}: sound body must be rebuilt`);
        assert.ok(
          (body.bye ?? []).some((entry) => entry.user === staffId && entry.reason === "removed"),
          `${label}: relay body must carry the bye reason`,
        );
      }
    }
  }
});

test("removal rule: removing transfer target mid-consult returns caller to owner and frees target", () => {
  const call = baseCall({
    state: "transferring",
    transfer: transfer("talk_first", { kind: "agent", id: "agt_b" }, "consulting"),
  });
  const result = removeStaffFromCall(call, { staffId: "agt_b", now: NOW, reason: "removed" });
  assert.equal(result.ok, true);
  assert.equal(result.call.transfer, null);
  assert.equal(result.call.state, "bridged");
  assert.equal(result.call.agent_id, "agt_a");
  assert.equal(relayWanted(result.call).hold, false);
  assert.deepEqual(relayWanted(result.call).talk, ["agt_a"]);
  assert.ok(result.commands.some((c) => c.t === "closeBrowser" && c.agentId === "agt_b"));
  assert.ok(result.commands.some((c) => c.t === "body"));
});

test("removal rule: removing owner with a live colleague promotes the colleague and keeps the caller", () => {
  const call = baseCall({
    parts: [part("agt_a", 1), part("agt_b", 2, { role: "colleague" })],
  });
  const result = removeStaffFromCall(call, { staffId: "agt_a", now: NOW, reason: "removed" });
  assert.equal(result.ok, true);
  assert.equal(result.call.state, "bridged");
  assert.equal(result.call.agent_id, "agt_b");
  assert.equal(result.call.transfer, null);
  const ownerPart = result.call.parts.find((p) => p.agent_id === "agt_a");
  assert.equal(ownerPart.ended_at, iso(NOW));
  assert.equal(ownerPart.end_reason, "removed");
  assert.notEqual(ownerPart.outcome, null);
  const colleague = result.call.parts.find((p) => p.agent_id === "agt_b");
  assert.equal(colleague.role, "owner");
  assert.equal(colleague.ended_at, null);
  assert.equal(relayWanted(result.call).hold, false);
  assert.deepEqual(relayWanted(result.call).talk, ["agt_b"]);
  assert.ok(result.commands.some((c) => c.t === "closeBrowser" && c.agentId === "agt_a" && c.reason === "removed"));
  assert.ok(result.commands.some((c) => c.t === "body"));
  assert.equal(result.commands.some((c) => c.t === "hangupCallerLeg"), false);
  assert.equal(result.events.some((e) => e.type === "call.ended"), false);
});

test("removal rule: joined supervisor is not promoted when the owner is removed", () => {
  const call = baseCall({
    parts: [
      part("agt_a", 1),
      part("agt_c", 2, { role: "joined_out_loud", preset: "Joined to help" }),
    ],
  });
  const result = removeStaffFromCall(call, { staffId: "agt_a", now: NOW, reason: "removed" });
  assert.equal(result.ok, true);
  assert.equal(result.call.state, "queued");
  assert.equal(result.call.agent_id, null);
  assert.equal(
    result.call.parts.some((p) => p.agent_id === "agt_c" && p.role === "owner"),
    false,
  );
  assert.equal(
    result.events.some((e) => e.type === "owner_changed" && e.owner === "agt_c"),
    false,
  );
});

test("removal rule: removing a live colleague leaves the owner, caller and call alone", () => {
  const call = baseCall({
    parts: [part("agt_a", 1), part("agt_b", 2, { role: "colleague" })],
  });
  const result = removeStaffFromCall(call, { staffId: "agt_b", now: NOW, reason: "removed" });
  assert.equal(result.ok, true);
  assert.equal(result.call.state, "bridged");
  assert.equal(result.call.agent_id, "agt_a");
  assert.deepEqual(relayWanted(result.call).talk, ["agt_a"]);
  assert.ok(result.commands.some((c) => c.t === "closeBrowser" && c.agentId === "agt_b"));
  assert.ok(result.commands.some((c) => c.t === "body"));
  assert.equal(result.commands.some((c) => c.t === "hangupCallerLeg"), false);
});

test("removal rule: removing owner with offered colleague frees colleague and requeues caller", () => {
  const call = baseCall({
    state: "transferring",
    transfer: transfer("send_straight", { kind: "agent", id: "agt_b" }, "offering"),
  });
  const result = removeStaffFromCall(call, { staffId: "agt_a", now: NOW, reason: "removed" });
  assert.equal(result.ok, true);
  assert.equal(result.call.state, "queued");
  assert.equal(result.call.agent_id, null);
  assert.equal(result.call.queue_id, "q_intake");
  assert.equal(result.call.transfer, null);
  assert.ok(result.commands.some((c) => c.t === "cancelOffer" && c.agentId === "agt_b"));
  assert.ok(result.commands.some((c) => c.t === "closeBrowser" && c.agentId === "agt_b"));
  assert.ok(result.commands.some((c) => c.t === "hangupAgentLegs"));
  assert.ok(result.commands.some((c) => c.t === "body"));
});

test("removal rule: supervisor-only removal keeps active transfer deadline", () => {
  const call = baseCall({
    state: "transferring",
    transfer: transfer("talk_first", { kind: "agent", id: "agt_b" }, "offering"),
    supervision: [sup("agt_s")],
  });
  const result = removeStaffFromCall(call, { staffId: "agt_s", now: NOW, reason: "removed" });
  assert.equal(result.ok, true);
  assert.equal(result.call.transfer.id, "tr_1");
  assert.equal(result.call.transfer.expires_at, FUTURE);
  assert.deepEqual(result.call.supervision, []);
  assert.ok(result.commands.some((c) => c.t === "closeBrowser" && c.agentId === "agt_s"));
  assert.ok(result.commands.some((c) => c.t === "body"));
});

test("removal rule: outside caller is never hung up when staff are removed, even if the call lost its line", () => {
  const call = baseCall({ queue_id: null, line_id: null });
  const result = removeStaffFromCall(call, { staffId: "agt_a", now: NOW, reason: "removed" });
  assert.equal(result.ok, true);
  assert.notEqual(result.call.state, "ended");
  assert.equal(result.call.state, "queued");
  assert.equal(result.call.agent_id, null);
  assert.equal(result.call.queue_id, "q_intake");
  assert.ok(!result.commands.some((c) => c.t === "hangupCallerLeg"));
});

test("removal rule: inbound caller whose handover owner is removed goes back to the line, not ended", () => {
  const call = baseCall({
    agent_id: "agt_a",
    queue_id: null,
    line_id: null,
    transfer: transfer("talk_first", { kind: "agent", id: "agt_a" }, "consulting", {
      from: "agt_b",
      to: "agt_a",
    }),
  });
  const result = removeStaffFromCall(call, { staffId: "agt_a", now: NOW, reason: "removed" });
  assert.equal(result.ok, true);
  assert.equal(result.call.state, "queued");
  assert.equal(result.call.queue_id, "q_intake");
  assert.ok(!result.commands.some((c) => c.t === "hangupCallerLeg"));
});

test("removal rule: inbound caller with no owner goes to the line when the transfer target is removed", () => {
  const call = baseCall({
    state: "transferring",
    agent_id: null,
    offered_agent_id: null,
    queue_id: null,
    line_id: null,
    parts: [],
    transfer: transfer("send_straight", { kind: "agent", id: "agt_b" }, "offering", {
      from: "agt_a",
      to: "agt_b",
    }),
  });
  const result = removeStaffFromCall(call, { staffId: "agt_b", now: NOW, reason: "removed" });
  assert.equal(result.ok, true);
  assert.equal(result.call.state, "queued");
  assert.equal(result.call.queue_id, "q_intake");
  assert.ok(!result.commands.some((c) => c.t === "hangupCallerLeg"));
});

test("removal rule: offered agent removed with no owner returns outside caller to the callback's line", () => {
  const call = baseCall({
    direction: "outbound",
    state: "transferring",
    agent_id: null,
    offered_agent_id: "agt_b",
    queue_id: null,
    line_id: null,
    parts: [],
    callback_id: "cb_1",
    transfer: transfer("send_straight", { kind: "agent", id: "agt_b" }, "accepting", {
      from: "agt_a",
      to: "agt_b",
    }),
  });
  const result = removeStaffFromCall(call, {
    staffId: "agt_b", now: NOW, reason: "removed", callback: { id: "cb_1", queue_id: "q_billing" },
  });
  assert.equal(result.ok, true);
  assert.equal(result.call.state, "queued");
  assert.equal(result.call.queue_id, "q_billing");
  assert.ok(!result.commands.some((c) => c.t === "hangupCallerLeg"));
});

test("removal rule: staff-started outbound call still ends when nobody is left", () => {
  const call = baseCall({ direction: "outbound", queue_id: null, line_id: null });
  const result = removeStaffFromCall(call, { staffId: "agt_a", now: NOW, reason: "removed" });
  assert.equal(result.ok, true);
  assert.equal(result.call.state, "ended");
  assert.ok(result.commands.some((c) => c.t === "hangupCallerLeg"));
});
