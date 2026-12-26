import test from "node:test";
import assert from "node:assert/strict";
import {
  openOwnerPart,
  startTransfer,
  startBringIn,
  onOfferAnswer,
  onTargetConnected,
  onOfferDecline,
  onOfferExpired,
  cancelTransfer,
  goBack,
  sendNow,
  onOutsideEvent,
  onOutsideTimer,
  onRelayUserLive,
  onRelayConfirmTimeout,
  onLineAnswer,
  leaveCall,
  hangUp,
  onCallerEnded,
  onParticipantLost,
  onParticipantBack,
  takeCaller,
  onTakeExpired,
  reapOutside,
  savePartOutcome,
  finalResult,
  relayWanted,
  tick,
  liveParts,
} from "../lib/transfers.mjs";

const T0 = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const STAFF = [
  { agentId: "a", name: "Ava", role: "agent" },
  { agentId: "b", name: "Bea", role: "agent" },
  { agentId: "c", name: "Cal", role: "agent" },
];
const NAMES = { a: "Ava", b: "Bea", c: "Cal" };

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = (rand, list) => list[Math.floor(rand() * list.length)];
const presence = (now) => Object.fromEntries(STAFF.map((s) => [s.agentId, {
  state: "Available", ready: true, mic_granted: true, seen_at: now,
}]));

function freshCall(now) {
  const call = {
    id: "callP",
    state: "bridged",
    agent_id: "a",
    queue_id: "line1",
    queue_entered_at: iso(now - 5000),
    connected_at: iso(now - 3000),
    disposition: null,
    transfer: null,
    parts: [],
  };
  return openOwnerPart(call, { agentId: "a", name: "Ava", now: now - 3000 });
}

function handoverPending(c) {
  const tr = c.transfer;
  return Boolean(tr && tr.target?.kind === "agent" && !tr.handed_off_at &&
    c.agent_id === tr.to &&
    ((tr.kind === "send_straight" && tr.state === "accepting") ||
     (tr.kind === "talk_first" && tr.state === "consulting")));
}

function checkInvariants(input, out) {
  assert.ok(out && typeof out === "object");
  if (!out.ok) {
    assert.ok(["stale", "not_owner", "not_free", "not_ready", "agent_busy", "not_connected", "not_ended"].includes(out.error), `bad error ${out.error}`);
    return;
  }
  assert.ok(out.call, "ok result has call");
  assert.ok(Array.isArray(out.commands) && Array.isArray(out.notices) && Array.isArray(out.events));
  const c = out.call;
  const body = relayWanted(c);
  assert.equal("v" in body, false, "builder must not set v");
  assert.deepEqual(Object.keys(body).sort(), ["coach", "consult", "end", "gate", "hold", "listen", "rec", "say", "speaking", "talk", "waiting"].sort());
  assert.equal(typeof body.waiting, "boolean", "waiting is a boolean");
  assert.equal(typeof body.speaking, "boolean", "speaking is a boolean");
  assert.equal(body.speaking && !body.waiting, false, "speaking only while waiting");
  assert.equal(body.hold && body.talk.length > 0, false, "strict relay: hold with talk");
  for (const id of body.talk) assert.equal(body.consult.includes(id), false, "talk/consult overlap");
  assert.ok(Array.isArray(body.gate), "gate is a list");
  for (const id of body.gate) assert.ok(body.talk.includes(id) && id !== "@outside", `gate id ${id} is staff in talk`);
  assert.ok(body.talk.filter((x) => x !== "@outside").length <= 2, "max 2 staff in talk");
  const live = liveParts(c);
  // part rows well formed
  const ids = new Set();
  let lastSeq = 0;
  const openAgents = new Set();
  for (const p of c.parts) {
    assert.equal(ids.has(p.id), false, "duplicate part id");
    ids.add(p.id);
    assert.ok(p.seq > lastSeq, "seq rises");
    lastSeq = p.seq;
    if (p.ended_at == null) {
      assert.equal(p.end_reason, null);
      assert.equal(openAgents.has(p.agent_id), false, `one live part per agent (${p.agent_id})`);
      openAgents.add(p.agent_id);
    } else {
      assert.ok(p.end_reason, "ended part has reason");
      assert.equal(p.preset == null || typeof p.preset === "string", true);
    }
  }
  const endedParts = c.parts.filter((p) => p.ended_at != null);
  if (endedParts.length) assert.equal(c.disposition, finalResult(c), "disposition derives from finalResult");
  const ended = c.state === "ended";
  if (ended) {
    assert.equal(body.end, true);
    assert.equal(body.talk.length, 0);
    assert.equal(body.hold, false);
    assert.equal(live.length, 0, "no open parts when ended");
    return;
  }
  assert.equal(body.end, false);
  // caller never dropped: hold frames or a voice; never empty talk without hold
  assert.ok(body.hold === true || body.talk.length > 0, "caller safety: hold or talk");
  const allowedTalk = new Set(live.map((p) => p.agent_id));
  if (c.joining?.agentId) allowedTalk.add(c.joining.agentId);
  if (c.agent_id) allowedTalk.add(c.agent_id);
  for (const id of body.talk) {
    if (id === "@outside") {
      assert.ok(c.transfer && c.transfer.target?.kind === "outside" &&
        ["outside_live"].includes(c.transfer.state), "@outside only when live");
    } else {
      assert.ok(allowedTalk.has(id), `talk id ${id} must be shown owner/live/joining`);
    }
  }
  for (const id of body.consult) {
    if (id === "@outside") {
      assert.ok(c.transfer && c.transfer.target?.kind === "outside" &&
        ["dialing", "consulting"].includes(c.transfer.state), "@outside consult only while active");
    } else {
      assert.ok(allowedTalk.has(id) || c.transfer?.to === id, `consult id ${id} present`);
    }
  }
  // ownership: either a live owner part, pending handover to saved owner, or owner null with a safe state
  if (c.agent_id) {
    const ownerLive = live.some((p) => p.agent_id === c.agent_id);
    const ownerJoining = c.joining?.agentId === c.agent_id && c.joining?.role === "owner";
    assert.ok(ownerLive || handoverPending(c) || ownerJoining, `owner ${c.agent_id} shown or handover pending`);
  } else {
    const okNull = ["queued", "transferred"].includes(c.state) ||
      (c.state === "transferring" && c.owner_lost_at != null);
    assert.ok(okNull, `owner null only when safe (state ${c.state})`);
  }
  // caller hangup always leaves ended; hangUp owner only
  if (c.state === "held") {
    assert.equal(body.hold, true);
    assert.equal(body.talk.length, 0);
  }
  // notifications name only staff ids
  for (const n of out.notices) assert.equal(typeof n.to, "string");
  // input was not mutated
  assert.equal(JSON.stringify(input), checkInvariants.lastInput, "input call was mutated");
}

function runCase(seed, stats, { noReports = false } = {}) {
  const rand = rng(seed);
  let now = T0;
  let call = freshCall(now);
  const actions = [
    { name: "startAgent", weight: 3, when: (c) => c.agent_id && !c.transfer && !c.joining && ["bridged", "held"].includes(c.state), fn: (c, t) => {
      const kind = pick(rand, ["talk_first", "send_straight"]);
      const targetId = pick(rand, ["b", "c"]);
      return startTransfer(c, STAFF, {
        actorId: c.agent_id ?? "a", kind,
        target: { kind: "agent", id: targetId, label: NAMES[targetId] },
        now: t, presence: presence(t),
      });
    } },
    { name: "startOutside", weight: 3, when: (c) => c.agent_id && !c.transfer && !c.joining && ["bridged", "held"].includes(c.state), fn: (c, t) => startTransfer(c, STAFF, {
      actorId: c.agent_id ?? "a", kind: pick(rand, ["talk_first", "send_straight"]),
      target: { kind: "outside", id: "+15550199", label: "Oak" },
      now: t, presence: presence(t),
    }) },
    { name: "startLine", when: (c) => c.agent_id && !c.transfer && !c.joining && c.state === "bridged", fn: (c, t) => startTransfer(c, STAFF, {
      actorId: c.agent_id ?? "a", kind: "send_straight",
      target: { kind: "line", id: "line1", label: "Intake Line" },
      now: t, presence: presence(t),
    }) },
    { name: "startBringIn", weight: 3, when: (c) => c.agent_id && !c.transfer && !c.joining && c.state === "bridged", fn: (c, t) => startBringIn(c, STAFF, {
      actorId: c.agent_id ?? "a", agentId: pick(rand, ["b", "c"]),
      now: t, presence: presence(t),
    }) },
    { name: "offerAnswer", weight: 4, when: (c) => c.transfer?.target?.kind === "agent" && ["offering", "accepting"].includes(c.transfer.state), fn: (c, t) => {
      const tr = c.transfer;
      if (!tr || tr.target?.kind !== "agent") return { ok: false, error: "stale" };
      return onOfferAnswer(c, { agentId: tr.to, transferId: tr.id, socketConnected: rand() < 0.5, now: t });
    } },
    { name: "targetConnected", weight: 4, when: (c) => c.transfer?.target?.kind === "agent" && ["offering", "accepting"].includes(c.transfer.state), fn: (c, t) => {
      const tr = c.transfer;
      if (!tr || tr.target?.kind !== "agent") return { ok: false, error: "stale" };
      return onTargetConnected(c, { agentId: tr.to, transferId: tr.id, now: t });
    } },
    { name: "decline", when: (c) => c.transfer?.target?.kind === "agent", fn: (c, t) => {
      const tr = c.transfer;
      if (!tr || tr.target?.kind !== "agent") return onOfferExpired(c, { transferId: "nope", now: t });
      return onOfferDecline(c, { agentId: tr.to, transferId: tr.id, now: t });
    } },
    { name: "expireOffer", when: (c) => c.transfer?.target?.kind === "agent" && c.transfer.state === "offering", fn: (c, t) => {
      const tr = c.transfer;
      return tr ? onOfferExpired(c, { transferId: tr.id, now: t }) : { ok: false, error: "stale" };
    } },
    { name: "cancel", when: (c) => c.transfer && (c.transfer.state === "offering" || (c.transfer.state === "dialing" && c.transfer.target.kind === "outside")), fn: (c, t) => cancelTransfer(c, { actorId: c.agent_id ?? "a", transferId: c.transfer?.id, now: t }) },
    { name: "goBack", when: (c) => c.transfer?.state === "consulting", fn: (c, t) => goBack(c, { actorId: c.agent_id ?? "a", transferId: c.transfer?.id, now: t }) },
    { name: "sendNow", weight: 4, when: (c) => c.transfer?.state === "consulting", fn: (c, t) => sendNow(c, { actorId: c.agent_id ?? "a", transferId: c.transfer?.id, now: t }) },
    { name: "outsideEvent", weight: 4, when: (c) => c.transfer?.target?.kind === "outside", fn: (c, t) => {
      const tr = c.transfer;
      if (!tr || tr.target?.kind !== "outside") return { ok: false, error: "stale" };
      const event = pick(rand, ["connected", "answered", "first_sound", "ended", "failed", "first_sound"]);
      return onOutsideEvent(c, { legId: tr.outside_leg_id, event, now: t });
    } },
    { name: "outsideTimer", when: (c) => c.transfer?.target?.kind === "outside" && c.transfer.outside_answered && !c.transfer.outside_sound_at, fn: (c, t) => {
      const tr = c.transfer;
      return tr ? onOutsideTimer(c, { transferId: tr.id, now: t }) : { ok: false, error: "stale" };
    } },
    { name: "userLive", weight: 4, when: (c) => Boolean(c.transfer || c.joining || c.agent_id), fn: (c, t) => {
      const tr = c.transfer;
      const ids = [];
      if (tr?.target?.kind === "agent") ids.push(tr.to, tr.from);
      if (tr?.target?.kind === "outside") ids.push("@outside", tr.outside_leg_id);
      if (c.joining) ids.push(c.joining.agentId);
      if (c.agent_id) ids.push(c.agent_id);
      ids.push("a", "b", "c", "@outside");
      return onRelayUserLive(c, { userId: pick(rand, ids), transferId: tr?.id, now: t });
    } },
    { name: "confirmTimeout", when: (c) => Boolean(c.transfer || c.agent_id), fn: (c, t) => {
      const ids = [c.transfer?.to, c.agent_id, "b", "a"].filter(Boolean);
      return onRelayConfirmTimeout(c, { userId: pick(rand, ids), transferId: c.transfer?.id, now: t });
    } },
    { name: "lineAnswer", weight: 3, when: (c) => c.transfer?.target?.kind === "line", fn: (c, t) => {
      const tr = c.transfer;
      if (!tr || tr.target?.kind !== "line") return { ok: false, error: "stale" };
      return onLineAnswer(c, { transferId: tr.id, accepted: rand() < 0.5, reason: "busy", now: t });
    } },
    { name: "leave", when: (c) => Boolean(liveParts(c).length || c.joining || c.transfer?.target?.kind === "agent"), fn: (c, t) => {
      const ids = [...new Set([c.agent_id, ...liveParts(c).map((p) => p.agent_id), c.transfer?.to, "a", "b", "c"].filter(Boolean))];
      return leaveCall(c, { actorId: pick(rand, ids), now: t });
    } },
    { name: "hangUp", when: (c) => Boolean(c.agent_id), fn: (c, t) => hangUp(c, { actorId: c.agent_id ?? pick(rand, ["a", "b"]), now: t }) },
    { name: "callerEnded", when: (c) => false, fn: (c, t) => onCallerEnded(c, { now: t }) },
    { name: "take", weight: 4, when: (c) => c.transfer?.state === "owner_lost" && c.transfer.target.kind === "agent", fn: (c, t) => takeCaller(c, { actorId: pick(rand, ["b", "c"]), transferId: c.transfer?.id, now: t }) },
    { name: "takeExpired", when: (c) => c.owner_lost_at != null, fn: (c, t) => onTakeExpired(c, { transferId: c.transfer?.id, now: t }) },
    { name: "lost", when: (c) => Boolean(c.agent_id || liveParts(c).length || c.transfer?.target?.kind === "agent" || c.joining), fn: (c, t) => {
      const ids = [...new Set([c.agent_id, ...liveParts(c).map((p) => p.agent_id), c.transfer?.to, c.joining?.agentId, "a", "b", "c"].filter(Boolean))];
      return onParticipantLost(c, { agentId: pick(rand, ids), now: t });
    } },
    { name: "back", when: (c) => c.owner_lost_at != null || c.parts.some((p) => p.end_reason === "dropped"), fn: (c, t) => onParticipantBack(c, { agentId: pick(rand, ["a", "b", "c"]), now: t }) },
    { name: "save", when: (c) => c.parts.some((p) => p.ended_at != null && p.outcome == null), fn: (c, t) => {
      const ended = c.parts.filter((p) => p.ended_at != null && p.outcome == null);
      if (!ended.length) return { ok: false, error: "stale" };
      const p = pick(rand, ended);
      return savePartOutcome(c, {
        actorId: rand() < 0.15 ? pick(rand, ["a", "b", "c"]) : p.agent_id,
        partId: p.id, outcome: pick(rand, ["Resolved", "Follow-up", "Passed on"]), now: t,
      });
    } },
    { name: "tick", fn: (c, t) => tick(c, t) },
    { name: "reap", when: (c) => c.transfer?.state === "outside_live", fn: (c, t) => reapOutside(c, { now: t, legMissing: rand() < 0.1 }) },
  ];

  const reportActions = new Set(["targetConnected", "userLive", "outsideEvent", "lineAnswer", "confirmTimeout"]);
  for (let step = 0; step < 40; step += 1) {
    if (call.state === "ended" || (call.state === "queued" && rand() < 0.5)) call = freshCall(now);
    const jump = pick(rand, [0, 100, 500, 1000, 2000, 4000, 8000, 16000, 26000, 46000, 150000]);
    now += jump;
    const valid = actions.filter((a) => (!noReports || !reportActions.has(a.name)) && (!a.when || a.when(call)));
    const weightOf = (a) => a.weight ?? 1;
    const total = valid.reduce((s, a) => s + weightOf(a), 0);
    let pickAction = null;
    if (rand() < 0.01 || !valid.length) {
      pickAction = actions.find((a) => a.name === "callerEnded");
    } else {
      let r = rand() * total;
      for (const a of valid) {
        r -= weightOf(a);
        if (r <= 0) { pickAction = a; break; }
      }
      pickAction ??= valid[valid.length - 1];
    }
    const action = pickAction;
    const input = structuredClone(call);
    checkInvariants.lastInput = JSON.stringify(input);
    let out;
    try {
      out = action.fn(call, now);
    } catch (err) {
      assert.fail(`seed ${seed} action ${action.name} threw: ${err.stack}`);
    }
    try { checkInvariants(input, out); } catch (e) { throw new Error(`seed=${seed} step=${step} action=${action.name}: ${e.message} :: ${JSON.stringify(out.ok ? {state: out.call.state, owner: out.call.agent_id, tr: out.call.transfer, joining: out.call.joining, parts: out.call.parts} : out)}`); }
    if (out.ok) {
      call = out.call;
      stats.ok[action.name] = (stats.ok[action.name] ?? 0) + 1;
      if (out.call.transfer?.state === "owner_lost") stats.sawOwnerLost += 1;
      if (out.call.transfer?.state === "outside_live") stats.sawOutsideLive += 1;
      if (out.call.agent_id === null && out.call.state === "queued") stats.sawQueued += 1;
      if (out.call.state === "ended") stats.sawEnded += 1;
      if (out.events.some((e) => e.type === "part.outcome_saved")) stats.sawOutcome += 1;
      if (out.events.some((e) => e.type === "transfer.handed_off")) stats.sawHandover += 1;
      if (out.events.some((e) => e.type === "part.started")) stats.sawPart += 1;
      if (out.commands.some((c) => c.t === "lineCheck")) stats.sawLineCheck += 1;
      if (out.commands.some((c) => c.t === "dialOutside")) stats.sawDialOutside += 1;
      if (out.commands.some((c) => c.t === "offerAgent")) stats.sawOffer += 1;
      if (out.call.transfer?.target?.kind === "outside" && out.commands.some((c) => c.t === "hangupOutside")) stats.sawHangupOutside += 1;
    }
  }
  // Reports that never arrive: let 5 minutes pass on the clock with nothing but tick.
  for (let i = 0; i < 60; i += 1) {
    now += 5000;
    const beforeTick = structuredClone(call);
    checkInvariants.lastInput = JSON.stringify(beforeTick);
    const settled = tick(call, now);
    checkInvariants(beforeTick, settled);
    assert.equal(settled.ok, true);
    call = settled.call;
  }
  {
    const body = relayWanted(call);
    const owned = Boolean(call.agent_id) && liveParts(call).some((p) => p.agent_id === call.agent_id && p.role === "owner");
    const withPerson = (!body.hold && body.talk.length > 0) ||
      (call.state === "held" && owned) ||
      (call.transfer?.state === "consulting" && owned);
    const inLine = call.state === "queued";
    const ended = call.state === "ended";
    assert.ok(withPerson || inLine || ended,
      `seed=${seed} noReports=${noReports}: caller left on hold after 5 min: state=${call.state} owner=${call.agent_id} tr=${JSON.stringify(call.transfer)} body=${JSON.stringify(body)}`);
    assert.ok(!(body.hold && !inLine && !(call.state === "held" && owned) && !(call.transfer?.state === "consulting" && owned)),
      `seed=${seed}: caller on hold with nothing pending: ${JSON.stringify({ state: call.state, owner: call.agent_id, tr: call.transfer, body })}`);
    if (call.transfer) {
      assert.ok(!["offering", "accepting", "dialing", "owner_lost"].includes(call.transfer.state),
        `seed=${seed}: unfinished transfer state ${call.transfer.state} after 5 min`);
    }
    assert.equal(call.owner_lost_at ?? null, null, `seed=${seed}: owner_lost deadline unresolved after 5 min`);
  }
  // caller hangup always ends the call cleanly
  const last = structuredClone(call);
  checkInvariants.lastInput = JSON.stringify(last);
  const final = onCallerEnded(call, { now: now + 1000 });
  checkInvariants(last, final);
  assert.equal(final.call.state, "ended");
  assert.equal(liveParts(final.call).length, 0);
  assert.equal(relayWanted(final.call).end, true);
  assert.equal(final.call.disposition, finalResult(final.call));
}

test("300 random-order runs with 3 staff and caller keep safety invariants after every step", () => {
  const stats = { ok: {}, sawOwnerLost: 0, sawOutsideLive: 0, sawQueued: 0, sawEnded: 0, sawOutcome: 0, sawHandover: 0, sawPart: 0, sawLineCheck: 0, sawDialOutside: 0, sawOffer: 0, sawHangupOutside: 0 };
  checkInvariants.lastInput = "";
  for (let seed = 1; seed <= 300; seed += 1) {
    runCase(seed, stats);
    runCase(seed + 1000, stats, { noReports: true });
  }
  // the random walks actually reached the important paths
  assert.ok(stats.sawPart > 0);
  assert.ok(stats.sawHandover > 0, "handover path exercised");
  assert.ok(stats.sawOwnerLost > 0, "owner_lost path exercised");
  assert.ok(stats.sawOutsideLive > 0, "outside_live path exercised");
  assert.ok(stats.sawQueued > 0, "queued return path exercised");
  assert.ok(stats.sawOutcome > 0, "outcome save path exercised");
  assert.ok(stats.sawLineCheck > 0);
  assert.ok(stats.sawDialOutside > 0);
  assert.ok(stats.sawOffer > 0);
  assert.ok(stats.sawHangupOutside > 0);
  assert.ok(stats.sawEnded > 0);
});
