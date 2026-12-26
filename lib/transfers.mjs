// Transfers, bringing in a colleague, and per-part outcomes.
// Pure functions: call/state snapshots and timestamps in, a Result out.
// No storage, network, timers, or Date.now() here. The Center owns saving,
// command delivery, relay version numbers, and staff/session records.
import { engagedIds, supervisionWanted } from "./supervision.mjs";

export const OFFER_MS = 25000;
export const ACCEPT_MS = 10000;
export const OUTSIDE_ANSWER_MS = 45000;
export const OUTSIDE_SOUND_MS = 8000;
export const HANDOVER_MS = 10000;
export const LINE_REPLY_MS = 10000;
export const JOIN_MS = 10000;
export const OWNER_LOST_MS = 45000;
export const OUTSIDE_LIMIT_SECS = 14000;
export const OUTSIDE_LIMIT_MS = OUTSIDE_LIMIT_SECS * 1000;
export const OUTSIDE_REAP_MS = OUTSIDE_LIMIT_MS + 120 * 1000;
export const REJOIN_MS = 45000;
export const PRESENCE_MS = 60000;
export const NOT_RECORDED = "Not recorded";

const clone = (value) => structuredClone(value);
const iso = (ms) => new Date(ms).toISOString();
export const msOf = (value) => {
  if (value == null) return null;
  const n = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(n) ? n : null;
};
const clock = (now) => {
  const n = typeof now === "number" ? now : msOf(now);
  if (!Number.isFinite(n)) throw new TypeError("transfers: finite now required");
  return n;
};
const fail = (error) => ({ ok: false, error });
const done = (call, extra = {}) => ({
  ok: true,
  call,
  commands: extra.commands ?? [],
  notices: extra.notices ?? [],
  events: extra.events ?? [],
});
const ev = (call, type, data = {}) => ({ type, callId: call.id, ...data });

function norm(call) {
  const c = clone(call);
  if (!c.parts) c.parts = [];
  if (!("transfer" in c)) c.transfer = null;
  return c;
}
const begin = (call, now) => [norm(call), clock(now)];
export const ownerOf = (call) => call?.agent_id ?? null;
export const liveParts = (call) => (call?.parts ?? []).filter((p) => p.ended_at == null);

// One rule for who has a place in a transfer call: the owner, an offered or
// brought-in colleague, the sender or target, someone who had a part, a lost
// owner candidate, or staff at the confirmation gate.
export function transferInvolved(call, agentId) {
  if (!call || !agentId) return false;
  if (call.agent_id === agentId || call.offered_agent_id === agentId) return true;
  const tr = call.transfer;
  if (tr && (tr.from === agentId || tr.to === agentId || tr.target?.id === agentId)) return true;
  if (call.joining && call.joining.agentId === agentId) return true;
  if (Array.isArray(call.parts) && call.parts.some((part) => part.agent_id === agentId)) return true;
  if (
    Array.isArray(call.owner_lost_candidates) &&
    call.owner_lost_candidates.some((entry) => (entry?.agentId ?? entry?.id) === agentId)
  ) {
    return true;
  }
  if (Array.isArray(call.gate_staff) && call.gate_staff.includes(agentId)) return true;
  if (
    Array.isArray(call.supervision) &&
    call.supervision.some(
      (entry) => entry?.supervisor_id === agentId || entry?.target_id === agentId,
    )
  ) {
    return true;
  }
  return false;
}
const nextSeq = (c) => c.parts.reduce((m, p) => Math.max(m, p.seq || 0), 0) + 1;

export function openOwnerPart(call, { agentId, name, now }) {
  const [c, t] = begin(call, now);
  openPart(c, { agentId, name: name ?? agentId, role: "owner", now: t });
  return c;
}

function openPart(c, { agentId, name, role, now, preset = null }) {
  const seq = nextSeq(c);
  const at = iso(now);
  const part = {
    id: `part_${c.id}_${seq}`, seq, agent_id: agentId, name: name ?? agentId, role,
    started_at: at, ended_at: null, end_reason: null, preset, outcome: null, recorded_at: null,
    became_owner_at: role === "owner" ? at : null,
  };
  c.parts.push(part);
  return part;
}

const findOpenPart = (c, agentId) =>
  [...c.parts].reverse().find((p) => p.agent_id === agentId && p.ended_at == null) ?? null;

function closePart(c, part, reason, preset, now) {
  part.ended_at = iso(now);
  part.end_reason = reason;
  part.preset = preset ?? null;
  return part;
}

const partStarted = (c, events, p, role = p.role) =>
  events.push(ev(c, "part.started", { partId: p.id, agentId: p.agent_id, role, seq: p.seq }));
const partEnded = (c, events, p) =>
  events.push(ev(c, "part.ended", {
    partId: p.id, agentId: p.agent_id, role: p.role, endReason: p.end_reason, preset: p.preset,
  }));

function finishPart(c, p, reason, preset, t, events, { wrap = true, close = "left" } = {}) {
  if (!p) return [];
  closePart(c, p, reason, preset, t);
  partEnded(c, events, p);
  refreshResult(c, events, { partId: p.id, agentId: p.agent_id, role: p.role, outcome: p.outcome ?? null });
  const commands = [];
  if (wrap) commands.push({ t: "startWrapUp", agentId: p.agent_id, partId: p.id, preset: preset ?? null });
  if (close) commands.push({ t: "closeBrowser", agentId: p.agent_id, reason: close });
  return commands;
}

// Rob's rule: the final result is worked out from the latest-ended part, never authored.
// Tie at call end: the owner at end counts last; otherwise highest seq.
export function finalResult(call) {
  const ended = (call?.parts ?? []).filter((p) => p.ended_at != null);
  if (!ended.length) return call?.disposition ?? null;
  const owner = (p) => call?.state === "ended" && call.agent_id != null && p.agent_id === call.agent_id;
  ended.sort((a, b) =>
    (msOf(a.ended_at) - msOf(b.ended_at)) ||
    (Number(owner(a)) - Number(owner(b))) ||
    ((a.seq || 0) - (b.seq || 0)));
  return ended.at(-1).outcome ?? NOT_RECORDED;
}

function refreshResult(c, events, cause = {}) {
  if (!c.parts.length) return;
  c.disposition = finalResult(c);
  events.push(ev(c, "call.final_result_changed", { ...cause, finalOutcome: c.disposition }));
}

export function wrapUpFor(call, agentId) {
  const mine = (call?.parts ?? []).filter((p) => p.agent_id === agentId && p.ended_at != null && p.outcome == null);
  if (!mine.length) return null;
  mine.sort((a, b) => (msOf(a.ended_at) - msOf(b.ended_at)) || ((a.seq || 0) - (b.seq || 0)));
  const p = mine[0];
  return { partId: p.id, preset: p.preset ?? null, startedAt: p.started_at, endedAt: p.ended_at, outcome: p.outcome };
}

export const agentHasPendingWrap = (call, agentId) =>
  (call?.parts ?? []).some((p) => p.agent_id === agentId && p.ended_at != null && p.outcome == null);

const isStaff = (v) => typeof v === "string" && v !== "" && !v.startsWith("@");
const avoidAgent = (c, staffId) => {
  const list = Array.isArray(c.avoid_agent_ids) ? c.avoid_agent_ids : [];
  if (staffId && !list.includes(staffId)) c.avoid_agent_ids = [...list, staffId];
};
const dedupe = (list) => [...new Set(list.filter(Boolean))];

function setGate(c, ids) {
  const next = dedupe(ids.filter(isStaff));
  if (next.length) c.gate_staff = next;
  else delete c.gate_staff;
}
const gateStaff = (c, ...ids) => setGate(c, [...(c.gate_staff ?? []), ...ids]);
const clearGate = (c, id) => { if (c.gate_staff) setGate(c, c.gate_staff.filter((x) => x !== id)); };

function bodyCmd(c) {
  const body = relayWanted(c);
  if (c.gate_staff) setGate(c, body.gate);
  return { t: "body", body };
}

function presentStaff(c) {
  const ids = new Set();
  if (c.agent_id) ids.add(c.agent_id);
  if (c.joining?.agentId) ids.add(c.joining.agentId);
  for (const p of liveParts(c)) ids.add(p.agent_id);
  const tr = c.transfer;
  if (tr && ["offering", "accepting", "consulting", "owner_lost"].includes(tr.state)) {
    if (tr.from) ids.add(tr.from);
    if (tr.target?.kind === "agent" && tr.to && !tr.handed_off_at) ids.add(tr.to);
  }
  return ids;
}

const outsideLive = (c) =>
  Boolean(c.transfer && c.transfer.target?.kind === "outside" && c.transfer.state === "outside_live");

export function handoverPending(c) {
  const tr = c.transfer;
  if (!tr || tr.target?.kind !== "agent" || tr.handed_off_at || c.agent_id !== tr.to) return false;
  return (tr.kind === "send_straight" && tr.state === "accepting") ||
    (tr.kind === "talk_first" && tr.state === "consulting");
}
const capStaff = (list) => dedupe(list.filter(isStaff)).slice(0, 2);

// The only builder of hearing lists. No v here; Center stamps v.
export function relayWanted(call) {
  const c = call ?? {};
  const waiting =
    c.staff_audio === "browser" &&
    c.direction === "inbound" &&
    ["queued", "agent_ringing"].includes(c.state);
  const speaking =
    waiting &&
    ((c.caller_speech?.state ?? "unknown") !== "none" || c.say_active === true);
  const body = {
    hold: false, waiting, speaking, end: c.state === "ended",
    talk: [], consult: [], gate: [], listen: [], coach: [],
    say: Array.isArray(c.say) ? [...c.say] : [], rec: c.rec ?? null,
  };
  if (body.end) return body;
  const present = presentStaff(c);
  // A joined supervisor's own part is on the list, but their voice reaches
  // talk only through the supervision mode (and only when not held).
  const live = liveParts(c)
    .filter((p) => p.role !== "joined_out_loud")
    .map((p) => p.agent_id)
    .filter(isStaff);
  const owner = isStaff(c.agent_id) ? c.agent_id : null;
  const tr = c.transfer;
  const talking = (...ids) => {
    body.talk = capStaff(ids);
    body.hold = body.talk.length === 0;
  };
  if (tr) {
    if (handoverPending(c)) body.talk = [tr.to];
    else if (tr.kind === "bring_in" && ["offering", "accepting"].includes(tr.state)) talking(owner, ...live);
    else if (["offering", "accepting", "dialing"].includes(tr.state)) {
      if (tr.state === "dialing" && tr.target?.kind === "line") talking(owner, ...live);
      else body.hold = true;
    } else if (tr.state === "consulting") {
      if (tr.target?.kind === "outside") {
        body.consult = dedupe([tr.from, "@outside"]).filter((id) => id === "@outside" || present.has(id));
      } else if (tr.target?.kind === "agent") {
        body.consult = dedupe([tr.from, tr.to]).filter((id) => present.has(id));
      }
      body.hold = true;
    } else if (tr.state === "owner_lost") body.hold = true;
    else if (tr.state === "outside_live") body.talk = ["@outside"];
  } else if (c.joining && c.state === "bridged") talking(owner, ...live, c.joining.agentId);
  else if (outsideLive(c) || c.state === "transferred") body.talk = ["@outside"];
  else if (c.state === "bridged") talking(owner, ...live);
  else body.hold = true;
  if (body.hold) body.talk = [];
  const sv = supervisionWanted(c);
  const svIds = new Set([
    ...sv.listen,
    ...sv.talk,
    ...sv.coach.map((item) => item.by),
  ]);
  if (!body.hold && sv.talk.length) body.talk = capStaff([...body.talk, ...sv.talk]);
  const talkSet = new Set(body.talk);
  const consultSet = new Set(body.consult);
  for (const id of talkSet) consultSet.delete(id);
  const gateIn = Array.isArray(c.gate_staff) ? c.gate_staff : [];
  body.gate = dedupe(gateIn.filter((id) => isStaff(id) && talkSet.has(id)));
  const known = (id) => present.has(id) || svIds.has(id);
  body.listen = dedupe(
    sv.listen.filter((id) => isStaff(id) && known(id) && !talkSet.has(id) && !consultSet.has(id)),
  );
  const seenBy = new Set();
  for (const item of sv.coach) {
    const by = item?.by;
    if (!isStaff(by) || !known(by) || talkSet.has(by) || consultSet.has(by) || seenBy.has(by)) continue;
    const to = dedupe((Array.isArray(item.to) ? item.to : []).filter((id) => talkSet.has(id) || consultSet.has(id)));
    if (!to.length) continue;
    seenBy.add(by);
    body.coach.push({ by, to });
  }
  return body;
}

export const relayControlForCall = (call) => relayWanted(call);

export function pickable(staff, call, presence = {}, now, liveCalls = []) {
  const c = call ?? {};
  const refNow = clock(now ?? 0);
  const rows = [];
  const owner = c.agent_id ?? null;
  const live = new Set(liveParts(c).map((p) => p.agent_id));
  const engagedSupervisors = new Set(
    engagedIds([c, ...(Array.isArray(liveCalls) ? liveCalls : [])]),
  );
  const tr = c.transfer;
  const engaged = tr && !tr.handed_off_at && tr.state !== "owner_lost" && tr.target?.kind === "agent"
    ? tr.target.id : null;
  for (const s of staff ?? []) {
    const id = s.agentId;
    const p = presence?.[id] ?? {};
    const state = p.state ?? "Unavailable";
    let reason = null;
    if (owner === id) reason = "owner";
    else if (live.has(id)) reason = "on_call";
    else if (engaged === id || engagedSupervisors.has(id)) reason = "engaged";
    else if ((c.parts ?? []).some((part) => part.agent_id === id && part.ended_at != null && part.outcome == null)) reason = "wrap_up";
    else if (state !== "Available") reason = "not_available";
    else if (p.ready === false) reason = "not_ready";
    else if (p.mic_granted === false) reason = "mic_not_granted";
    else {
      const seen = msOf(p.seen_at);
      if (seen == null || refNow - seen > PRESENCE_MS) reason = "stale_presence";
    }
    rows.push({ agentId: id, name: s.name ?? id, role: s.role ?? null, state, ok: reason == null, reason });
  }
  return rows;
}

export function offerPreview(call, staff = []) {
  const c = call ?? {};
  const list = Array.isArray(staff) ? staff : [];
  const ownerRow = list.find((s) => s.agentId === c.agent_id);
  return {
    callerName: c.caller_label ?? "",
    phone: c.caller_number ?? "",
    queueName: c.queue_id ?? "",
    reason: c.reason ?? "",
    fromName: ownerRow?.name ?? "",
    notes: c.notes ?? "",
    waitingSince: c.queue_entered_at ?? null,
  };
}

function nextTransferNumber(c) {
  const n = (Number(c.transfer_seq) || 0) + 1;
  c.transfer_seq = n;
  return n;
}
const lineIdFor = (c, tr) =>
  c.queue_id ?? (tr?.target?.kind === "line" ? tr.target.id : null) ?? null;

function newTransfer(c, { kind, target, actorId, now, n }) {
  const tr = {
    id: `tr_${c.id}_${n}`, kind, target: { kind: target.kind, id: target.id, label: target.label ?? target.name ?? target.id },
    state: "offering", from: actorId, to: target.id,
    outside_leg_id: target.kind === "outside" ? `leg_outside_${c.id}_${n}` : null,
    outside_connected: false, outside_answered: false, outside_sound_at: null,
    offer_id: null, offered_at: null, expires_at: null, answered_at: null,
    socket_connected: false, handed_off_at: null,
  };
  if (target.kind === "agent") {
    tr.offer_id = `off_${c.id}_${n}`;
    tr.offered_at = iso(now);
    tr.expires_at = iso(now + OFFER_MS);
  } else if (target.kind === "line") {
    tr.state = "dialing";
    tr.expires_at = iso(now + LINE_REPLY_MS);
  } else if (target.kind === "outside") {
    tr.state = "dialing";
    tr.expires_at = iso(now + OUTSIDE_ANSWER_MS);
  }
  return tr;
}

const isOwnerActor = (c, actorId) => Boolean(c.agent_id) && c.agent_id === actorId;
const transferMatches = (c, transferId) => Boolean(c.transfer) && (transferId == null || c.transfer.id === transferId);

// A picked person who became busy in the moment before the press is refused
// with its own code so the screen can say so and keep the caller connected.
function targetFailure(row) {
  if (!row) return "not_ready";
  if (row.reason === "not_available" && (row.state === "Busy" || row.state === "On call")) return "agent_busy";
  if (["on_call", "engaged", "wrap_up"].includes(row.reason)) return "agent_busy";
  return "not_ready";
}

export function startTransfer(call, staff, { actorId, kind, target, now, presence, liveCalls } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  if (!isOwnerActor(c, actorId)) return fail("not_owner");
  if (c.transfer || c.joining) return fail("not_free");
  if (!["talk_first", "send_straight"].includes(kind) || !target || !["agent", "line", "outside"].includes(target.kind) ||
      (target.kind === "line" && kind !== "send_straight")) return fail("not_ready");
  const events = [];
  if (target.kind === "agent") {
    const row = pickable(staff, c, presence ?? target.presence ?? {}, t, liveCalls).find((r) => r.agentId === target.id);
    if (!row || !row.ok) return fail(targetFailure(row));
  }
  if (c.state !== "bridged" && !(c.state === "held" && target.kind === "agent")) return fail("not_ready");
  const tr = newTransfer(c, { kind, target, actorId, now: t, n: nextTransferNumber(c) });
  c.transfer = tr;
  const commands = [];
  if (target.kind === "line") {
    c.state = "bridged";
    commands.push({ t: "lineCheck", lineId: target.id });
  } else {
    c.state = "transferring";
    if (target.kind === "agent") {
      commands.push({ t: "offerAgent", agentId: target.id, preview: offerPreview(c, staff), expiresAt: tr.expires_at });
    } else {
      commands.push({ t: "dialOutside", to: target.id, legRole: "outside", stream: "@outside",
        timeoutSecs: 30, timeLimitSecs: OUTSIDE_LIMIT_SECS });
    }
    commands.push(bodyCmd(c));
  }
  events.push(ev(c, "transfer.started", { transferId: tr.id, kind, target: tr.target, from: actorId }));
  return done(c, { commands, events });
}

export function startBringIn(call, staff, { actorId, agentId, now, presence, liveCalls } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  if (!isOwnerActor(c, actorId)) return fail("not_owner");
  if (c.transfer || c.joining) return fail("not_free");
  if (c.state !== "bridged") return fail("not_ready");
  const row = pickable(staff, c, presence ?? {}, t, liveCalls).find((r) => r.agentId === agentId);
  if (!row || !row.ok) return fail(targetFailure(row));
  const tr = newTransfer(c, {
    kind: "bring_in", target: { kind: "agent", id: agentId, label: row.name },
    actorId, now: t, n: nextTransferNumber(c),
  });
  c.transfer = tr;
  c.state = "bridged";
  const commands = [{ t: "offerAgent", agentId, preview: offerPreview(c, staff), expiresAt: tr.expires_at }];
  const events = [ev(c, "transfer.started", { transferId: tr.id, kind: "bring_in", target: tr.target, from: actorId })];
  return done(c, { commands, events });
}

const clearOwnerLost = (c) => Object.assign(c, {
  owner_lost_at: null, owner_lost_kind: null, owner_lost_candidates: null,
});

function answerClear(c, tr, t) {
  tr.expires_at = null;
  tr.answered_at = iso(t);
  tr.socket_connected = true;
  clearOwnerLost(c);
}

function completeHandover(c, tr, t, events) {
  // Owner save first (wrapper saves this copy before commands). A stays open until user_live.
  c.agent_id = tr.to;
  c.state = "bridged";
  tr.state = "accepting";
  answerClear(c, tr, t);
  tr.expires_at = iso(t + HANDOVER_MS);
  events.push(ev(c, "owner_changed", { owner: tr.to, previous: tr.from, pending: true }));
  return bodyCmd(c);
}

function enterConsulting(c, tr, t, events) {
  tr.state = "consulting";
  tr.expires_at = null;
  tr.answered_at = iso(t);
  tr.socket_connected = true;
  clearOwnerLost(c);
  c.state = "transferring";
  events.push(ev(c, "transfer.consulting", { transferId: tr.id, target: tr.target }));
  return bodyCmd(c);
}

function answerBringIn(c, tr, t, events) {
  clearOwnerLost(c);
  c.joining = {
    agentId: tr.target.id,
    name: tr.target.label,
    transferId: tr.id,
    role: "brought_in",
    started_at: iso(t),
    expires_at: iso(t + JOIN_MS),
  };
  c.transfer = null;
  c.state = "bridged";
  tr.socket_connected = true;
  events.push(ev(c, "transfer.joining", { transferId: tr.id, agentId: tr.target.id }));
  return bodyCmd(c);
}

function connectTarget(c, tr, t) {
  const events = [];
  tr.socket_connected = true;
  const fn = tr.kind === "send_straight" ? completeHandover : tr.kind === "talk_first" ? enterConsulting : answerBringIn;
  return { commands: [fn(c, tr, t, events)], events };
}

export function onOfferAnswer(call, { agentId, transferId, socketConnected, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  const tr = c.transfer;
  if (!tr || tr.target.kind !== "agent" || tr.id !== transferId || tr.to !== agentId || tr.state !== "offering") {
    return fail("stale");
  }
  if (tr.expires_at && t >= msOf(tr.expires_at)) return fail("stale");
  if (socketConnected !== true) {
    tr.state = "accepting";
    tr.expires_at = iso(t + ACCEPT_MS);
    tr.answered_at = iso(t);
    if (tr.kind !== "bring_in") c.state = "transferring";
    return done(c, { events: [ev(c, "transfer.accepted", { transferId: tr.id, agentId })] });
  }
  return done(c, connectTarget(c, tr, t));
}

export function onTargetConnected(call, { agentId, transferId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  const tr = c.transfer;
  if (!tr || tr.target.kind !== "agent" || tr.target.id !== agentId || !transferMatches(c, transferId)) {
    return fail("stale");
  }
  if (tr.state === "offering" || tr.state === "accepting") return done(c, connectTarget(c, tr, t));
  if (tr.state === "consulting" && tr.from === c.agent_id) return done(c);
  return fail("stale");
}

function abandonTargetAgent(c, tr, t, { reason, lost = false } = {}) {
  const events = [], commands = [], notices = [];
  const A = tr.from;
  const accepting = tr.state === "accepting";
  if (tr.state === "offering" || accepting) commands.push({ t: "cancelOffer", agentId: tr.to });
  if (tr.state !== "offering") {
    commands.push({ t: "closeBrowser", agentId: tr.to, reason: lost ? "not_live" : "left" });
  }
  if (c.owner_lost_at != null && c.agent_id == null) {
    if (tr.kind === "send_straight") {
      return returnToLine(c, t, tr, { commands, events, extra: [ev(c, "transfer.ended", { transferId: tr.id, reason })] });
    }
    c.transfer = null;
    c.state = "transferring";
    commands.push(bodyCmd(c));
    notices.push({ to: A, text: "The caller is waiting for the original line." });
    events.push(ev(c, "transfer.ended", { transferId: tr.id, reason }));
    return done(c, { commands, notices, events });
  }
  if (!findOpenPart(c, A)) {
    // Sender is no longer live (for example, lost while the handover was pending).
    commands.push(senderGone(c, A, t, events));
    events.push(ev(c, "transfer.ended", { transferId: tr.id, reason }));
    return done(c, { commands, notices, events });
  }
  const mode = tr.kind === "talk_first" ? "held" : tr.kind === "bring_in" ? "straight" : "gated";
  events.push(ev(c, "transfer.ended", { transferId: tr.id, reason }));
  commands.push(backToA(c, A, mode));
  notices.push({ to: A, text: "The transfer did not connect. The caller is back with you." });
  return done(c, { commands, notices, events });
}

export function onOfferDecline(call, { agentId, transferId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  const tr = c.transfer;
  if (!tr || tr.target.kind !== "agent" || tr.to !== agentId || !transferMatches(c, transferId) ||
      !["offering", "accepting", "consulting"].includes(tr.state)) return fail("stale");
  return abandonTargetAgent(c, tr, t, { reason: "declined" });
}

export function onOfferExpired(call, { transferId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  const tr = c.transfer;
  if (!tr || tr.target.kind !== "agent" || tr.state !== "offering" || !transferMatches(c, transferId)) {
    return fail("stale");
  }
  if (t < msOf(tr.expires_at)) return fail("stale");
  return abandonTargetAgent(c, tr, t, { reason: "expired" });
}

export function cancelTransfer(call, { actorId, transferId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  if (!isOwnerActor(c, actorId)) return fail("not_owner");
  const tr = c.transfer;
  const cancellable = tr && (["offering", "accepting"].includes(tr.state) ||
    (tr.state === "dialing" && ["outside", "line"].includes(tr.target.kind)));
  if (!cancellable || !transferMatches(c, transferId)) return fail("stale");
  const commands = [];
  if (tr.target.kind === "agent") {
    commands.push({ t: "cancelOffer", agentId: tr.target.id });
    if (tr.state !== "offering") commands.push({ t: "closeBrowser", agentId: tr.target.id, reason: "not_live" });
  }
  if (tr.target.kind === "outside") commands.push({ t: "hangupOutside", legId: tr.outside_leg_id });
  commands.push(backToA(c, c.agent_id ?? tr.from, "straight"));
  const events = [ev(c, "transfer.ended", { transferId: tr.id, reason: "cancelled" })];
  return done(c, { commands, events });
}

export function goBack(call, { actorId, transferId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  if (!isOwnerActor(c, actorId)) return fail("not_owner");
  const tr = c.transfer;
  if (!tr || tr.state !== "consulting" || !transferMatches(c, transferId) || tr.from !== c.agent_id) {
    return fail("stale");
  }
  const commands = [];
  if (tr.target.kind === "agent") commands.push({ t: "closeBrowser", agentId: tr.target.id, reason: "left" });
  if (tr.target.kind === "outside") commands.push({ t: "hangupOutside", legId: tr.outside_leg_id });
  commands.push(backToA(c, c.agent_id, "gated"));
  const events = [ev(c, "transfer.ended", { transferId: tr.id, reason: "went_back" })];
  return done(c, { commands, events });
}

function senderGone(c, A, t, events) {
  c.transfer = null;
  c.agent_id = null;
  c.state = "transferring";
  if (c.owner_lost_at == null) {
    c.owner_lost_at = iso(t);
    c.owner_lost_kind = "single";
    const cands = episodeCandidates(c).filter((x) => x.agentId === A);
    c.owner_lost_candidates = cands.length ? cands : [{ agentId: A, name: A, role: "owner" }];
    events.push(ev(c, "owner_lost", { agentId: A, kind: "single" }));
  }
  return bodyCmd(c);
}

// Caller goes back to A: "held" (private talk), "gated" (needs to hear the
// caller was put back) or "straight" (already audible). Emits the body command.
function backToA(c, A, mode, { clearOwner = false } = {}) {
  c.transfer = null;
  c.outside_live_at = null;
  if (clearOwner) clearOwnerLost(c);
  c.agent_id = A;
  c.state = mode === "held" ? "held" : "bridged";
  if (mode === "gated") gateStaff(c, A);
  return bodyCmd(c);
}

function returnToLine(c, t, tr, {
  commands = [], events = [], notices = [], extra = [],
  lineId = null, waitingSince = null, avoidId = null,
} = {}) {
  for (const p of liveParts(c)) dropPart(c, p, t, events);
  const targetLine = lineId ?? lineIdFor(c, tr) ?? c.line_id ?? c.queue_id ?? null;
  const stamp = iso(t);
  c.transfer = null;
  c.joining = null;
  c.state = "queued";
  c.agent_id = null;
  c.offered_agent_id = null;
  c.queue_id = targetLine;
  c.line_id = targetLine;
  c.waiting_since = c.waiting_since ?? waitingSince ?? c.queue_entered_at ?? c.created_at ?? stamp;
  c.wait_entered_at = stamp;
  c.queue_entered_at = c.queue_entered_at ?? waitingSince ?? c.waiting_since ?? stamp;
  c.updated_at = stamp;
  c.outside_live_at = null;
  c.bring_in_returners = null;
  c.answer_deadline = null;
  c.acceptance_required = false;
  c.acceptance_started_at = null;
  c.last_offer_clip_at = null;
  c.last_clip_at = null;
  if (avoidId) avoidAgent(c, avoidId);
  clearOwnerLost(c);
  commands.push({ t: "lineCheck", lineId: targetLine, return: true, alwaysAccept: true });
  commands.push(bodyCmd(c));
  events.push(...extra);
  events.push(ev(c, "call.queued", { lineId: targetLine, returned: true }));
  return done(c, { commands, notices, events });
}

// From a private talk with a colleague, the sender brings the caller into the
// conversation so all three talk. Uses the same joining path as bring-in:
// the colleague part opens on relay user_live, and the sender may Leave.
export function bringEveryoneIn(call, { actorId, transferId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  if (!isOwnerActor(c, actorId)) return fail("not_owner");
  const tr = c.transfer;
  if (!tr || tr.state !== "consulting" || tr.kind !== "talk_first" ||
      tr.target?.kind !== "agent" || !transferMatches(c, transferId) ||
      tr.from !== c.agent_id) {
    return fail("stale");
  }
  const events = [];
  const command = answerBringIn(c, tr, t, events);
  return done(c, { commands: [command], events });
}

export function sendNow(call, { actorId, transferId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  if (!isOwnerActor(c, actorId)) return fail("not_owner");
  const tr = c.transfer;
  if (!tr || tr.state !== "consulting" || !transferMatches(c, transferId)) return fail("stale");
  if (tr.from !== c.agent_id) return fail("stale");
  const events = [];
  if (tr.target.kind === "agent") {
    if (!tr.socket_connected) return fail("not_connected");
    c.agent_id = tr.to;
    c.state = "bridged";
    tr.expires_at = iso(t + HANDOVER_MS);
    gateStaff(c, tr.to);
    events.push(ev(c, "owner_changed", { owner: tr.to, previous: tr.from, pending: true }));
    events.push(ev(c, "transfer.handover_pending", { transferId: tr.id, agentId: tr.to }));
    return done(c, { commands: [bodyCmd(c)], events });
  }
  if (tr.target.kind === "outside") {
    tr.state = "outside_live";
    tr.expires_at = null;
    tr.handed_off_at = null;
    c.agent_id = null;
    c.state = "transferred";
    c.outside_live_at = iso(t);
    events.push(ev(c, "owner_changed", { owner: null, previous: tr.from }));
    events.push(ev(c, "outside.live", { transferId: tr.id, legId: tr.outside_leg_id }));
    return done(c, { commands: [bodyCmd(c)], events });
  }
  return fail("stale");
}

function outsideTransfer(c, legId) {
  const tr = c.transfer;
  if (!tr || tr.target?.kind !== "outside" || tr.outside_leg_id !== legId) return null;
  return tr;
}

export function onOutsideEvent(call, { legId, event, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return done(c);
  const tr = c.transfer;
  if (!tr || tr.target?.kind !== "outside" || tr.outside_leg_id !== legId) return fail("stale");
  const events = [], commands = [], notices = [];
  if (event === "connected") {
    if (!["dialing", "consulting", "outside_live"].includes(tr.state)) return fail("stale");
    tr.outside_connected = true;
    return done(c, { events: [ev(c, "outside.connected", { legId })] });
  }
  if (event === "answered") {
    if (!["dialing", "consulting"].includes(tr.state) || tr.outside_sound_at) return done(c);
    if (tr.state === "dialing" && tr.expires_at && t >= msOf(tr.expires_at)) return fail("stale");
    tr.outside_answered = true;
    tr.answered_at = iso(t);
    tr.expires_at = iso(t + OUTSIDE_SOUND_MS);
    return done(c, { events: [ev(c, "outside.answered", { legId })] });
  }
  if (event === "first_sound") {
    if (tr.state === "outside_live") return done(c);
    if (tr.state !== "dialing") return fail("stale");
    if (!tr.outside_answered) {
      // Relay media can beat Telnyx's answered webhook. Sound proves the
      // outside leg connected, so record the answer now and let the late
      // webhook be a no-op instead of rejecting sound and timing out.
      if (tr.expires_at && t >= msOf(tr.expires_at)) return fail("stale");
      tr.outside_answered = true;
      tr.answered_at = iso(t);
    }
    if (!tr.answered_at) return fail("not_connected");
    if (t - msOf(tr.answered_at) >= OUTSIDE_SOUND_MS) return fail("stale");
    tr.outside_sound_at = iso(t);
    tr.expires_at = null;
    if (tr.kind === "talk_first") {
      tr.state = "consulting";
      c.state = "transferring";
      events.push(ev(c, "outside.joined", { legId, transferId: tr.id }));
    } else {
      tr.state = "outside_live";
      c.agent_id = null;
      c.state = "transferred";
      c.outside_live_at = iso(t);
      events.push(ev(c, "outside.live", { legId, transferId: tr.id }));
      events.push(ev(c, "owner_changed", { owner: null, previous: tr.from }));
    }
    commands.push(bodyCmd(c));
    return done(c, { commands, events });
  }
  if (event === "ended" || event === "failed") {
    if (tr.state === "outside_live") {
      return endCall(c, t, "outside_ended", { hangupOutside: true, extraEvents: [ev(c, "outside.ended", { legId, event })] });
    }
    if (!["dialing", "consulting"].includes(tr.state)) return fail("stale");
    if (event === "failed") commands.push({ t: "hangupOutside", legId });
    const A = c.agent_id ?? tr.from;
    const mode = tr.state === "consulting" || tr.kind === "talk_first" ? "held" : "gated";
    commands.push(backToA(c, A, mode));
    notices.push({ to: A, text: "The outside call ended before connecting." });
    events.push(ev(c, "transfer.ended", { transferId: tr.id, reason: event }));
    return done(c, { commands, notices, events });
  }
  return fail("stale");
}

export function onOutsideTimer(call, { transferId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  const tr = c.transfer;
  if (!tr || tr.target.kind !== "outside" || tr.state !== "dialing" || !transferMatches(c, transferId) ||
      !tr.outside_answered || !tr.answered_at || tr.outside_sound_at) return fail("stale");
  if (t < msOf(tr.answered_at) + OUTSIDE_SOUND_MS) return fail("stale");
  const A = c.agent_id ?? tr.from;
  const commands = [
    { t: "hangupOutside", legId: tr.outside_leg_id },
    backToA(c, A, tr.kind === "talk_first" ? "held" : "gated"),
  ];
  return done(c, {
    commands,
    notices: [{ to: A, text: "No sound from the outside call. The caller is back with you." }],
    events: [ev(c, "transfer.ended", { transferId: tr.id, reason: "no_sound" })],
  });
}

function endCall(c, t, by, { hangupOutside = false, extraEvents = [] } = {}) {
  const tr = c.transfer;
  const events = [], commands = [];
  if (tr?.target?.kind === "agent" && !tr.handed_off_at &&
      ["offering", "accepting", "consulting", "owner_lost"].includes(tr.state)) {
    commands.push({ t: "cancelOffer", agentId: tr.target.id });
    if (!findOpenPart(c, tr.target.id)) commands.push({ t: "closeBrowser", agentId: tr.target.id, reason: "not_live" });
  }
  if (tr?.outside_leg_id && (hangupOutside || tr.target?.kind === "outside")) {
    commands.push({ t: "hangupOutside", legId: tr.outside_leg_id });
  }
  if (c.joining) commands.push({ t: "closeBrowser", agentId: c.joining.agentId, reason: "not_live" });
  commands.push({ t: "hangupCallerLeg" });
  Object.assign(c, { state: "ended", ended_at: iso(t), transfer: null, joining: null, outside_live_at: null, bring_in_returners: null });
  clearOwnerLost(c);
  for (const p of liveParts(c)) {
    const preset = p.role === "joined_out_loud" ? "Joined to help" : null;
    commands.push(...finishPart(c, p, "call_ended", preset, t, events));
  }
  commands.push(bodyCmd(c));
  events.push(...extraEvents);
  events.push(ev(c, "call.ended", { by }));
  return done(c, { commands, events });
}

export function hangUp(call, { actorId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return done(c);
  if (!isOwnerActor(c, actorId)) return fail("not_owner");
  return endCall(c, t, "owner_hangup");
}

export function onCallerEnded(call, { now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return done(c);
  return endCall(c, t, "caller_hangup", { hangupOutside: true });
}

export function reapOutside(call, { now, legMissing = false } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return done(c);
  const tr = c.transfer;
  if (!tr || tr.target?.kind !== "outside" || tr.state !== "outside_live") return fail("stale");
  const since = msOf(c.outside_live_at ?? tr.answered_at);
  if (!legMissing && (since == null || t < since + OUTSIDE_REAP_MS)) return fail("stale");
  return endCall(c, t, "outside_reaped", {
    hangupOutside: true,
    extraEvents: [ev(c, "outside.reaped", { legId: tr.outside_leg_id, legMissing })],
  });
}

export function onLineAnswer(call, { transferId, accepted, reason, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  const tr = c.transfer;
  if (!tr || tr.target.kind !== "line" || tr.state !== "dialing" || !transferMatches(c, transferId) ||
      (tr.expires_at && t >= msOf(tr.expires_at))) return fail("stale");
  const events = [], commands = [], notices = [];
  const A = c.agent_id;
  if (accepted === true) {
    if (A) {
      const open = findOpenPart(c, A);
      if (open) commands.push(...finishPart(c, open, "line", `Passed to ${tr.target.label}`, t, events));
      avoidAgent(c, A);
    }
    Object.assign(c, { state: "queued", agent_id: null, transfer: null, outside_live_at: null, joining: null });
    clearOwnerLost(c);
    commands.push(bodyCmd(c));
    events.push(ev(c, "transfer.ended", { transferId: tr.id, reason: "line_accepted" }));
    events.push(ev(c, "call.queued", { lineId: tr.target.id, returned: false }));
    return done(c, { commands, events });
  }
  if (A) {
    commands.push(backToA(c, A, "straight"));
    notices.push({ to: A, text: reason || "The line did not accept the caller." });
    events.push(ev(c, "transfer.ended", { transferId: tr.id, reason: "line_refused" }));
    return done(c, { commands, notices, events });
  }
  return returnToLine(c, t, tr, { events: [ev(c, "transfer.ended", { transferId: tr.id, reason: "line_refused_return" })] });
}

export function leaveCall(call, { actorId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  // A joined supervisor leaves through supervision, never by the transfer
  // leave control: closing their part here would leave the join entry live.
  const joinedSupervisor =
    (Array.isArray(c.supervision) &&
      c.supervision.some(
        (entry) => entry?.supervisor_id === actorId && (entry.mode === "join" || entry.joined_at),
      )) ||
    (c.parts ?? []).some(
      (part) => part.agent_id === actorId && part.role === "joined_out_loud" && part.ended_at == null,
    );
  if (joinedSupervisor && c.agent_id !== actorId) return fail("not_owner");
  const tr = c.transfer;
  // Colleague B leaving an offer / consult / pending bring-in join.
  if (tr && tr.target.kind === "agent" && tr.target.id === actorId &&
      ["offering", "accepting", "consulting"].includes(tr.state)) {
    return abandonTargetAgent(c, tr, t, { reason: "left", lost: true });
  }
  if (c.joining && c.joining.agentId === actorId) {
    if (c.agent_id === actorId) return fail("not_ready");
    c.joining = null;
    c.state = "bridged";
    return done(c, {
      commands: [{ t: "closeBrowser", agentId: actorId, reason: "left" }, bodyCmd(c)],
      events: [ev(c, "transfer.join_cancelled", { agentId: actorId })],
    });
  }
  if (c.joining && c.agent_id === actorId) {
    const open = findOpenPart(c, actorId);
    if (!open) return fail("not_owner");
    const j = c.joining;
    const events = [];
    const commands = finishPart(c, open, "handed_off", `Passed to ${j.name}`, t, events);
    j.role = "owner";
    j.became_owner_at = iso(t);
    c.agent_id = j.agentId;
    c.state = "bridged";
    commands.push(bodyCmd(c));
    events.push(ev(c, "owner_changed", { owner: j.agentId, previous: actorId }));
    return done(c, { commands, events });
  }
  const open = findOpenPart(c, actorId);
  if (!open) return fail("not_owner");
  if (actorId !== c.agent_id) {
    // The previous owner stays in no list until user_live; that person is not
    // a brought-in colleague and cannot use Leave to close early.
    if (open.role === "owner") return fail("not_owner");
    const events = [];
    const commands = finishPart(c, open, "left", "Joined to help", t, events);
    commands.push(bodyCmd(c));
    events.push(ev(c, "participant.left", { agentId: actorId, partId: open.id }));
    return done(c, { commands, events });
  }
  // Owner A leaves; only valid when a colleague is live with the caller.
  if (tr) return fail("not_free");
  const others = c.parts.filter(
    (p) => p.ended_at == null && p.role !== "joined_out_loud" && p.agent_id !== actorId,
  );
  if (!others.length) return fail("not_ready");
  const next = others[0];
  const events = [];
  const commands = finishPart(c, open, "handed_off", `Passed to ${next.name}`, t, events);
  next.became_owner_at = iso(t);
  c.agent_id = next.agent_id;
  c.state = "bridged";
  commands.push(bodyCmd(c));
  events.push(ev(c, "owner_changed", { owner: next.agent_id, previous: actorId }));
  return done(c, { commands, events });
}

const labelFor = (tr) => tr?.target?.label ?? tr?.target?.id ?? "outside";

export function onRelayUserLive(call, { userId, transferId, v, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return done(c);
  const events = [], commands = [];
  const tr = c.transfer;
  if (tr && handoverPending(c) && userId === tr.to && (transferId == null || transferId === tr.id)) {
    commands.push(...finishPart(c, findOpenPart(c, tr.from), "handed_off", `Passed to ${labelFor(tr)}`, t, events));
    const open = openPart(c, { agentId: tr.to, name: tr.target.label, role: "owner", now: t });
    partStarted(c, events, open);
    Object.assign(c, { agent_id: tr.to, state: "bridged", transfer: null });
    clearOwnerLost(c);
    clearGate(c, tr.to);
    events.push(ev(c, "transfer.handed_off", { transferId: tr.id, from: tr.from, to: tr.to }));
    return done(c, { commands, events });
  }
  if (tr && tr.target.kind === "outside" && tr.state === "outside_live" &&
      (userId === "@outside" || userId === tr.outside_leg_id) && (transferId == null || transferId === tr.id)) {
    const old = tr.handed_off_at ? null : findOpenPart(c, tr.from);
    if (!old) return done(c);
    tr.handed_off_at = iso(t);
    commands.push(...finishPart(c, old, "outside", `Passed to ${labelFor(tr)}`, t, events));
    events.push(ev(c, "transfer.handed_off", { transferId: tr.id, from: tr.from, to: "@outside", label: labelFor(tr) }));
    return done(c, { commands, events });
  }
  if (c.joining && userId === c.joining.agentId && (transferId == null || transferId === c.joining.transferId)) {
    const j = c.joining;
    c.joining = null;
    let role = j.role ?? "brought_in";
    if (!c.agent_id || c.agent_id === j.agentId) {
      if (!c.agent_id) c.agent_id = j.agentId;
      role = "owner";
    }
    const open = openPart(c, { agentId: j.agentId, name: j.name, role, now: t });
    if (role === "owner" && j.became_owner_at) open.became_owner_at = j.became_owner_at;
    partStarted(c, events, open);
    c.state = "bridged";
    clearGate(c, j.agentId);
    events.push(ev(c, "transfer.joined", { agentId: j.agentId, transferId: j.transferId }));
    return done(c, { commands, events });
  }
  if (userId && c.gate_staff?.includes(userId) && relayWanted(c).talk.includes(userId)) clearGate(c, userId);
  return done(c);
}

export function onRelayConfirmTimeout(call, { userId, transferId, v, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return done(c);
  const tr = c.transfer;
  if (tr && handoverPending(c) && userId === tr.to && (transferId == null || transferId === tr.id)) {
    return expireHandover(c, tr, t);
  }
  if (!tr && c.agent_id && userId === c.agent_id) {
    return done(c, { notices: [{ to: userId, text: "Confirm live with the caller, then try again." }] });
  }
  return done(c);
}

function expireHandover(c, tr, t) {
  const commands = [{ t: "closeBrowser", agentId: tr.to, reason: "not_live" }];
  const notices = [{ to: tr.to, text: "The caller is back with the sender." }];
  const events = [ev(c, "transfer.ended", { transferId: tr.id, reason: "not_live" })];
  if (findOpenPart(c, tr.from)) {
    commands.push(backToA(c, tr.from, "gated", { clearOwner: true }));
    events.push(ev(c, "owner_changed", { owner: tr.from, previous: tr.to }));
    return done(c, { commands, notices, events });
  }
  // Sender has gone too: hold the caller and use the 45 s owner-lost grace.
  commands.push(senderGone(c, tr.from, t, events));
  return done(c, { commands, notices, events });
}

function expireOutsideDial(c, tr, t) {
  const A = c.agent_id ?? tr.from;
  const commands = [{ t: "hangupOutside", legId: tr.outside_leg_id }];
  const events = [ev(c, "transfer.ended", { transferId: tr.id, reason: "no_answer" })];
  if (!A || !findOpenPart(c, A)) {
    return returnToLine(c, t, tr, { commands, events });
  }
  commands.push(backToA(c, A, tr.kind === "talk_first" ? "held" : "gated"));
  const notices = [{ to: A, text: "The outside call did not answer. The caller is back with you." }];
  return done(c, { commands, notices, events });
}

function expireJoin(c, t) {
  const j = c.joining;
  if (!j) return done(c);
  c.joining = null;
  const owner = findOpenPart(c, c.agent_id);
  const ownerName = owner?.name ?? c.agent_id ?? "the sender";
  const commands = [{ t: "closeBrowser", agentId: j.agentId, reason: "not_live" }];
  const notices = [
    { to: j.agentId, code: "join_timeout", text: `The call went back to ${ownerName}.` },
  ];
  const events = [ev(c, "transfer.join_failed", { agentId: j.agentId, reason: "timeout" })];
  if (!owner) {
    return returnToLine(c, t, null, { commands, notices, events });
  }
  c.state = "bridged";
  commands.push(bodyCmd(c));
  return done(c, { commands, notices, events });
}

function expireLine(c, tr, t) {
  const A = c.agent_id;
  const events = [ev(c, "transfer.ended", { transferId: tr.id, reason: "line_no_reply" })];
  if (!A || !findOpenPart(c, A)) {
    return returnToLine(c, t, tr, { events });
  }
  const commands = [backToA(c, A, "straight")];
  const notices = [{ to: A, text: "The line did not answer. The caller is back with you." }];
  return done(c, { commands, notices, events });
}

function dropPart(c, p, t, events) {
  finishPart(c, p, "dropped", null, t, events, { wrap: false, close: null });
}

function episodeCandidates(c) {
  let boundary = -1;
  c.parts.forEach((p, i) => {
    if (p.ended_at != null && p.end_reason && p.end_reason !== "dropped") boundary = i;
  });
  const ep = c.parts
    .slice(boundary + 1)
    .filter((p) => p.role !== "joined_out_loud");
  return dedupe(ep.map((p) => p.agent_id)).map((id) => {
    const last = [...ep].reverse().find((p) => p.agent_id === id);
    return { agentId: id, name: last?.name ?? id, role: last?.role ?? "owner" };
  });
}

function ownerLost(c, t, A) {
  const events = [], commands = [], notices = [];
  const tr = c.transfer;
  const others = c.parts.filter(
    (p) => p.ended_at == null && p.role !== "joined_out_loud" && p.agent_id !== A,
  );
  const ownPart = findOpenPart(c, A);
  const self = [{ agentId: A, name: ownPart?.name ?? A, role: "owner" }];
  c.bring_in_returners = null;
  dropPart(c, ownPart, t, events);
  const markLost = (kind, candidates) => {
    Object.assign(c, { agent_id: null, state: "transferring", owner_lost_at: iso(t),
      owner_lost_kind: kind, owner_lost_candidates: candidates });
    events.push(ev(c, "owner_lost", { agentId: A, kind }));
  };
  if (tr) {
    if (["bring_in", "talk_first"].includes(tr.kind) && ["offering", "accepting"].includes(tr.state)) {
      commands.push({ t: "cancelOffer", agentId: tr.target.id });
      if (tr.state === "accepting") commands.push({ t: "closeBrowser", agentId: tr.target.id, reason: "not_live" });
      c.transfer = null;
      markLost("single", self);
      commands.push(bodyCmd(c));
      return done(c, { commands, notices, events });
    }
    if (tr.kind === "send_straight" && ["offering", "accepting"].includes(tr.state)) {
      markLost("offer", self);
      if (tr.state === "offering") events.push(ev(c, "offer.kept", { transferId: tr.id }));
      return done(c, { commands, notices, events });
    }
    if (tr.state === "consulting" && tr.target.kind === "agent") {
      tr.state = "owner_lost";
      markLost("take", self);
      commands.push(bodyCmd(c));
      notices.push({ to: tr.to, text: "Take the caller." });
      return done(c, { commands, notices, events });
    }
    if (tr.target.kind === "outside" && ["consulting", "dialing"].includes(tr.state)) {
      if (tr.outside_leg_id) commands.push({ t: "hangupOutside", legId: tr.outside_leg_id });
      tr.state = "owner_lost";
      markLost("outside_take", self);
      commands.push(bodyCmd(c));
      return done(c, { commands, notices, events });
    }
    if (tr.state === "dialing" && tr.target.kind === "line") {
      markLost("line", self);
      commands.push(bodyCmd(c));
      return done(c, { commands, notices, events });
    }
    return done(c, { commands, notices, events });
  }
  if (others.length) {
    const next = others[0];
    if (!next.became_owner_at) next.became_owner_at = iso(t);
    Object.assign(c, { agent_id: next.agent_id, state: "bridged" });
    commands.push(bodyCmd(c));
    notices.push({ to: next.agent_id, text: "You own the call now." });
    events.push(ev(c, "owner_changed", { owner: next.agent_id, previous: A }));
    return done(c, { commands, notices, events });
  }
  const cands = episodeCandidates(c);
  markLost(cands.length >= 2 ? "bring_in" : "single", cands);
  commands.push(bodyCmd(c));
  return done(c, { commands, notices, events });
}

export function onParticipantLost(call, { agentId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return done(c);
  const tr = c.transfer;
  if (tr && tr.target.kind === "agent" && tr.target.id === agentId &&
      ["offering", "accepting", "consulting"].includes(tr.state)) {
    return abandonTargetAgent(c, tr, t, { reason: "staff_lost", lost: true });
  }
  if (c.joining && c.joining.agentId === agentId) {
    if (c.agent_id === agentId) {
      c.joining = null;
      return ownerLost(c, t, agentId);
    }
    c.joining = null;
    c.state = "bridged";
    return done(c, {
      commands: [{ t: "closeBrowser", agentId, reason: "not_live" }, bodyCmd(c)],
      notices: c.agent_id ? [{ to: c.agent_id, text: "The colleague could not join." }] : [],
      events: [ev(c, "transfer.join_failed", { agentId })],
    });
  }
  if (c.agent_id === agentId && c.joining) {
    // Owner lost while a brought-in colleague is already connected and in talk:
    // hand the caller and ownership to that colleague at once.
    const j = c.joining;
    const events = [];
    dropPart(c, findOpenPart(c, agentId), t, events);
    Object.assign(j, { role: "owner", became_owner_at: iso(t) });
    Object.assign(c, { agent_id: j.agentId, state: "bridged" });
    events.push(ev(c, "owner_changed", { owner: j.agentId, previous: agentId }));
    return done(c, {
      commands: [bodyCmd(c)],
      notices: [{ to: j.agentId, text: "You own the call now." }],
      events,
    });
  }
  if (c.agent_id === agentId) return ownerLost(c, t, agentId);
  const p = findOpenPart(c, agentId);
  if (p && c.agent_id && c.agent_id !== agentId) {
    const events = [];
    dropPart(c, p, t, events);
    return done(c, { commands: [bodyCmd(c)], events });
  }
  return done(c);
}

export function takeCaller(call, { actorId, transferId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return fail("stale");
  const tr = c.transfer;
  if (!tr || tr.state !== "owner_lost" || tr.target.kind !== "agent" || !transferMatches(c, transferId)) {
    return fail("stale");
  }
  if (actorId !== tr.to) return fail("not_owner");
  Object.assign(c, { agent_id: tr.to, state: "bridged", transfer: null });
  clearOwnerLost(c);
  clearGate(c, tr.to);
  gateStaff(c, tr.to);
  const events = [];
  const open = openPart(c, { agentId: tr.to, name: tr.target.label, role: "owner", now: t });
  partStarted(c, events, open);
  events.push(ev(c, "transfer.taken", { transferId: tr.id, agentId: tr.to }));
  events.push(ev(c, "owner_changed", { owner: tr.to, previous: tr.from }));
  return done(c, { commands: [bodyCmd(c)], events });
}

export function onTakeExpired(call, { transferId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended" || c.owner_lost_at == null || (transferId != null && c.transfer?.id !== transferId) ||
      t < msOf(c.owner_lost_at) + OWNER_LOST_MS) return fail("stale");
  const tr = c.transfer;
  const commands = [];
  if (tr?.target.kind === "agent" && ["offering", "accepting"].includes(tr.state)) {
    commands.push({ t: "cancelOffer", agentId: tr.target.id });
  }
  const events = tr ? [ev(c, "transfer.ended", { transferId: tr.id, reason: "take_expired" })] : [];
  return returnToLine(c, t, tr, { commands, events });
}

function reopenDroppedPart(c, agentId) {
  const p = [...c.parts].reverse().find((x) => x.agent_id === agentId && x.ended_at != null &&
    x.end_reason === "dropped" && x.outcome == null && x.recorded_at == null);
  if (!p) return null;
  Object.assign(p, { ended_at: null, end_reason: null, preset: null });
  return p;
}

function resumeDroppedOwnerPart(c, agentId, t, events) {
  const reopen = reopenDroppedPart(c, agentId);
  if (reopen) {
    refreshResult(c, events, { partId: reopen.id, agentId, role: reopen.role, outcome: reopen.outcome ?? null });
    events.push(ev(c, "part.resumed", { partId: reopen.id, agentId, role: reopen.role }));
    return reopen;
  }
  const last = [...c.parts].reverse().find((p) => p.agent_id === agentId);
  const open = openPart(c, { agentId, name: last?.name ?? agentId, role: last?.role ?? "owner", now: t });
  partStarted(c, events, open);
  return open;
}

export function onParticipantBack(call, { agentId, now } = {}) {
  const [c, t] = begin(call, now);
  if (c.state === "ended") return done(c);
  const block = c.bring_in_returners;
  if (Array.isArray(block?.others) && block.others.includes(agentId) && t <= msOf(block.until)) {
    return done(c, { notices: [{ to: agentId, text: `${block.winnerName} has the caller.` }] });
  }
  if (c.owner_lost_at != null && c.state === "transferring") {
    const lostAt = msOf(c.owner_lost_at);
    if (t >= lostAt + OWNER_LOST_MS) return fail("stale");
    const tr = c.transfer;
    const events = [];
    const backFromTransfer = (commands = [], event = { resuming: true }) => {
      resumeDroppedOwnerPart(c, agentId, t, events);
      Object.assign(c, { transfer: null, agent_id: agentId, state: "bridged" });
      clearOwnerLost(c);
      gateStaff(c, agentId);
      commands.push(bodyCmd(c));
      events.push(ev(c, "owner_changed", { owner: agentId, ...event }));
      return done(c, { commands, events });
    };
    if (tr && tr.state === "owner_lost") {
      if (agentId !== tr.from) return done(c);
      if (tr.target.kind !== "agent") return backFromTransfer();
      resumeDroppedOwnerPart(c, agentId, t, events);
      Object.assign(c, { agent_id: agentId, state: "transferring" });
      clearOwnerLost(c);
      tr.state = "consulting";
      events.push(ev(c, "owner_changed", { owner: agentId, resuming: true }));
      return done(c, { commands: [bodyCmd(c)], events });
    }
    if (tr && (tr.state === "offering" || (tr.kind === "send_straight" && tr.state === "accepting")) &&
        agentId === tr.from) {
      const commands = [{ t: "cancelOffer", agentId: tr.target.id }];
      if (tr.state === "accepting") commands.push({ t: "closeBrowser", agentId: tr.target.id, reason: "not_live" });
      return backFromTransfer(commands);
    }
    if (tr && tr.state === "dialing" && agentId === tr.from) return backFromTransfer();
    if (!tr) {
      const cands = c.owner_lost_candidates ?? [];
      const cand = cands.find((x) => x.agentId === agentId);
      if (!cand) return done(c);
      if (c.owner_lost_kind === "bring_in") {
        const open = openPart(c, { agentId, name: cand.name, role: "owner", now: t });
        partStarted(c, events, open);
        Object.assign(c, { agent_id: agentId, state: "bridged" });
        clearOwnerLost(c);
        const others = cands.filter((x) => x.agentId !== agentId).map((x) => x.agentId);
        c.bring_in_returners = { winner: agentId, winnerName: cand.name, others, until: iso(lostAt + OWNER_LOST_MS) };
        events.push(ev(c, "owner_changed", { owner: agentId, previous: null, returned: true }));
        events.push(ev(c, "bring_in.returned", { winner: agentId, others }));
        return done(c, { commands: [bodyCmd(c)], events });
      }
      return backFromTransfer([], { previous: null, returned: true });
    }
    return done(c);
  }
  if (c.state === "queued") {
    const had = c.parts.some((p) => p.agent_id === agentId && p.end_reason === "dropped") ||
      c.bring_in_returners?.others?.includes(agentId);
    if (had) return done(c, { notices: [{ to: agentId, text: "The caller is with the line." }] });
    return done(c);
  }
  if (c.state === "bridged") {
    if (agentId === c.agent_id || findOpenPart(c, agentId) || c.transfer || c.joining) return done(c);
    const last = [...c.parts].reverse().find((p) => p.agent_id === agentId && p.ended_at != null);
    if (!last || last.end_reason !== "dropped") return done(c);
    if (last.role === "owner") {
      if (t - msOf(last.ended_at) > REJOIN_MS) return done(c);
      const holder = c.parts.find((p) => p.agent_id === c.agent_id && p.ended_at == null);
      return done(c, { notices: [{ to: agentId, text: `${holder?.name ?? c.agent_id} has the caller.` }] });
    }
    if (t - msOf(last.ended_at) > REJOIN_MS) return done(c);
    const events = [ev(c, "participant.rejoined", { agentId })];
    const open = openPart(c, { agentId, name: last.name, role: last.role, now: t });
    partStarted(c, events, open);
    return done(c, { commands: [bodyCmd(c)], events });
  }
  return done(c);
}


// One rule for "this person leaves the call now": access removal and role
// demotion both call this instead of editing transfer/call state by hand.
export function removeStaffFromCall(call, {
  staffId, now, reason = "removed", callback = null, supervisionOnly = false,
  supervisionRights = null,
} = {}) {
  const [c, t] = begin(call, now);
  if (!staffId) return fail("stale");
  const stamp = iso(t);
  const originalState = c.state;
  const wasOwner = c.agent_id === staffId;
  const wasOffered = c.offered_agent_id === staffId;
  const wasJoining = c.joining?.agentId === staffId;
  const tr = c.transfer;
  const targetHere = Boolean(
    tr && tr.target?.kind === "agent" && tr.target.id === staffId &&
    !tr.handed_off_at &&
    (["offering", "accepting", "consulting"].includes(tr.state) ||
      (tr.state === "owner_lost" && c.owner_lost_at != null)),
  );
  const inSupervision = Array.isArray(c.supervision) && c.supervision.some(
    (entry) => entry?.supervisor_id === staffId || entry?.target_id === staffId,
  );
  const inLegacySupervision = Boolean(
    (Array.isArray(c.listen) && c.listen.includes(staffId)) ||
    (Array.isArray(c.coach) &&
      c.coach.some(
        (item) => item?.by === staffId || (Array.isArray(item?.to) && item.to.includes(staffId)),
      )) ||
    (Array.isArray(c.present_agents) && c.present_agents.includes(staffId)),
  );
  const candidates = Array.isArray(c.owner_lost_candidates) &&
    c.owner_lost_candidates.some((entry) => (entry?.agentId ?? entry?.id) === staffId);
  const involved = Boolean(
    wasOwner || wasOffered || wasJoining || targetHere ||
    (tr && tr.from === staffId) ||
    (c.parts ?? []).some((part) => part.agent_id === staffId) ||
    (Array.isArray(c.gate_staff) && c.gate_staff.includes(staffId)) ||
    inSupervision || inLegacySupervision || candidates,
  );
  if (!involved) return done(c);

  const commands = [];
  const events = [];
  const notices = [];
  const closed = new Set();
  let bodySent = false;
  let changed = false;

  const closeBrowser = (agentId, closeReason = reason) => {
    if (!agentId || closed.has(agentId)) return;
    closed.add(agentId);
    commands.push({ t: "closeBrowser", agentId, reason: closeReason });
  };
  const addBody = () => {
    if (bodySent) return;
    bodySent = true;
    commands.push(bodyCmd(c));
  };

  // Supervision entries never keep a removed supervisor and never coach or
  // join a removed person.
  if (Array.isArray(c.supervision)) {
    const next = [];
    let supervisionChanged = false;
    for (const entry of c.supervision) {
      if (entry?.supervisor_id === staffId) {
        if (supervisionRights && supervisionRights.listen === true) {
          const lostCoach = entry.mode === "coach" && supervisionRights.coach === false;
          const lostJoin = entry.mode === "join" && supervisionRights.join === false;
          if (lostCoach || lostJoin) {
            if (entry.mode === "join" || entry.joined_at) {
              const part = [...(c.parts ?? [])].reverse().find(
                (p) => p.agent_id === staffId && p.role === "joined_out_loud" && p.ended_at == null,
              );
              if (part) {
                part.ended_at = stamp;
                part.end_reason = reason;
                part.preset = "Joined to help";
              }
            }
            entry.mode = "listen";
            entry.target_id = null;
            entry.joined_at = null;
            if (Array.isArray(c.gate_staff) && c.gate_staff.includes(entry.supervisor_id)) {
              const gate = c.gate_staff.filter((id) => id !== entry.supervisor_id);
              if (gate.length) c.gate_staff = gate;
              else delete c.gate_staff;
            }
            supervisionChanged = true;
          }
          next.push(entry);
          continue;
        }
        if (entry.mode === "join" || entry.joined_at) {
          const part = [...(c.parts ?? [])].reverse().find(
            (p) => p.agent_id === staffId && p.role === "joined_out_loud" && p.ended_at == null,
          );
          if (part) {
            part.ended_at = stamp;
            part.end_reason = reason;
            part.preset = "Joined to help";
          }
        }
        supervisionChanged = true;
        continue;
      }
      if (entry?.target_id === staffId) {
        if (entry.mode === "coach" || entry.mode === "join") {
          if (entry.mode === "join") {
            const part = [...(c.parts ?? [])].reverse().find(
              (p) => p.agent_id === entry.supervisor_id && p.role === "joined_out_loud" && p.ended_at == null,
            );
            if (part) {
              part.ended_at = stamp;
              part.end_reason = reason;
              part.preset = "Joined to help";
            }
            entry.joined_at = null;
          }
          entry.mode = "listen";
        }
        entry.target_id = null;
        if (c.gate_staff) {
          const gate = c.gate_staff.filter((id) => id !== entry.supervisor_id);
          if (gate.length) c.gate_staff = gate;
          else delete c.gate_staff;
        }
        supervisionChanged = true;
      }
      next.push(entry);
    }
    if (supervisionChanged) {
      c.supervision = next;
      changed = true;
    }
  }
  // Older call records kept listen/coach/present lists directly on the call.
  // Keep those cleared too when a role change or removal takes the right.
  if (Array.isArray(c.listen) && c.listen.includes(staffId)) {
    if (!supervisionRights || supervisionRights.listen !== true) {
      c.listen = c.listen.filter((id) => id !== staffId);
      changed = true;
    }
  }
  if (Array.isArray(c.coach)) {
    const keepCoach = Boolean(supervisionRights && supervisionRights.coach === true);
    const nextCoach = c.coach
      .map((item) => ({
        ...item,
        to: Array.isArray(item?.to)
          ? item.to.filter((id) => id !== staffId)
          : item?.to,
      }))
      .filter(
        (item) =>
          (keepCoach || item?.by !== staffId) &&
          (!Array.isArray(item?.to) || item.to.length > 0),
      );
    if (JSON.stringify(nextCoach) !== JSON.stringify(c.coach)) {
      c.coach = nextCoach;
      changed = true;
    }
  }
  if (Array.isArray(c.present_agents) && c.present_agents.includes(staffId)) {
    c.present_agents = c.present_agents.filter((id) => id !== staffId);
    changed = true;
  }
  if (Array.isArray(c.gate_staff) && c.gate_staff.includes(staffId)) {
    c.gate_staff = c.gate_staff.filter((id) => id !== staffId);
    changed = true;
  }
  if (candidates) {
    c.owner_lost_candidates = c.owner_lost_candidates.filter(
      (entry) => (entry?.agentId ?? entry?.id) !== staffId,
    );
    changed = true;
  }

  const endStaffParts = () => {
    for (const part of Array.isArray(c.parts) ? c.parts : []) {
      if (part.agent_id !== staffId) continue;
      if (part.ended_at == null) {
        part.ended_at = stamp;
        part.end_reason = part.end_reason ?? reason;
        changed = true;
      }
      if (part.outcome == null) {
        part.outcome = NOT_RECORDED;
        changed = true;
      }
    }
  };
  if (!supervisionOnly) endStaffParts();

  const promotePart = (agentId) => {
    c.parts ??= [];
    let part = c.parts.find((p) => p.agent_id === agentId && p.ended_at == null) ??
      c.parts.find((p) => p.agent_id === agentId);
    if (!part) {
      const seq = c.parts.reduce((max, p) => Math.max(max, Number(p.seq) || 0), 0) + 1;
      part = {
        id: `part_${c.id}_${seq}`, seq, agent_id: agentId, name: agentId, role: "owner",
        started_at: stamp, ended_at: null, end_reason: null, preset: null, outcome: null,
        recorded_at: null, became_owner_at: stamp,
      };
      c.parts.push(part);
      return;
    }
    part.role = "owner";
    part.became_owner_at = part.became_owner_at ?? stamp;
  };

  const endCallForRemoval = () => {
    Object.assign(c, {
      state: "ended",
      ended_at: c.ended_at ?? stamp,
      agent_id: null,
      offered_agent_id: null,
      queue_id: null,
      line_id: null,
      transfer: null,
      joining: null,
      outside_live_at: null,
      answer_deadline: null,
      acceptance_required: false,
      acceptance_started_at: null,
      last_offer_clip_at: null,
      last_clip_at: null,
    });
    clearOwnerLost(c);
    if (!c.disposition) c.disposition = NOT_RECORDED;
    for (const p of liveParts(c)) dropPart(c, p, t, events);
    commands.push({ t: "hangupCallerLeg" });
    events.push(ev(c, "call.ended", { by: "staff_removed" }));
  };

  const freeOtherTarget = () => {
    if (!tr || tr.target?.kind !== "agent") return;
    const id = tr.target.id;
    if (!id || id === staffId) return;
    if (["offering", "accepting"].includes(tr.state)) {
      commands.push({ t: "cancelOffer", agentId: id });
    }
    if (["offering", "accepting", "consulting"].includes(tr.state) && !tr.handed_off_at) {
      closeBrowser(id, reason);
    }
  };

  const finishTransfer = (reasonName) => {
    if (tr) {
      events.push(ev(c, "transfer.ended", { transferId: tr.id, reason: reasonName }));
    }
  };

  if (supervisionOnly) {
    // Role demotion takes supervision but not ownership; a target offer still
    // goes back to the owner if the target loses the ability to take it.
    if (targetHere && c.agent_id && c.agent_id !== staffId) {
      freeOtherTarget();
      commands.push(backToA(c, c.agent_id, "straight"));
      finishTransfer("permission_lost");
      changed = true;
    }
    if (changed) {
      addBody();
      return done(c, { commands, events, notices });
    }
    return done(c);
  }

  if (originalState === "queued") {
    if (wasOffered) {
      c.offered_agent_id = null;
      avoidAgent(c, staffId);
      changed = true;
    }
    if (wasOwner) {
      c.agent_id = null;
      changed = true;
    }
    if (wasJoining) {
      c.joining = null;
      changed = true;
    }
    endStaffParts();
    if (changed) {
      c.updated_at = stamp;
      return done(c, { commands, events, notices });
    }
    return done(c);
  }

  if (originalState === "ended") {
    if (changed) c.updated_at = stamp;
    return done(c, { commands, events, notices });
  }

  // A live call: the removed person's browser socket gets a bye with a reason.
  closeBrowser(staffId, reason);

  // An outside caller is never hung up because staff were removed: the caller
  // goes to a colleague on the call or back to the front of their line. Only
  // a call staff started themselves with nobody left may end.
  const callbackLine = callback?.queue_id ?? callback?.line_id ?? null;
  const knownLine = c.line_id ?? c.queue_id ?? callbackLine ??
    (tr?.target?.kind === "line" ? tr.target.id : null);
  const callerLine = knownLine ?? "q_intake";
  const endOrPark = () => {
    if (c.direction === "outbound" && !knownLine) {
      endCallForRemoval();
      return false;
    }
    returnToLine(c, t, tr, {
      lineId: callerLine,
      waitingSince:
        callback?.waiting_since ?? callback?.order_since ??
        c.waiting_since ?? c.queue_entered_at,
      avoidId: staffId, commands, events, notices,
    });
    commands.push({ t: "hangupAgentLegs" });
    return true;
  };

  const ownerLost = c.owner_lost_at != null && c.agent_id == null;

  if (wasOwner) {
    // Handover pending: the new owner (staffId) goes before confirming live.
    if (tr && tr.to === staffId && tr.from && tr.from !== staffId && handoverPending(c)) {
      const prev = tr.from;
      c.transfer = null;
      c.joining = null;
      clearOwnerLost(c);
      finishTransfer(reason);
      if ((c.parts ?? []).some((p) => p.agent_id === prev && p.ended_at == null)) {
        c.agent_id = prev;
        c.state = "bridged";
        events.push(ev(c, "owner_changed", { owner: prev, previous: staffId }));
        notices.push({ to: prev, text: "You own the call now." });
        addBody();
      } else if (endOrPark()) {
        return done(c, { commands, events, notices });
      } else {
        addBody();
      }
      changed = true;
      return done(c, { commands, events, notices });
    }

    const joiningId = c.joining?.agentId && c.joining.agentId !== staffId ? c.joining.agentId : null;
    const liveOther = (c.parts ?? []).find(
      (p) =>
        p.ended_at == null &&
        p.role !== "joined_out_loud" &&
        p.agent_id &&
        p.agent_id !== staffId,
    )?.agent_id ?? null;
    const colleagueId = joiningId ?? liveOther;
    const targetId = tr && tr.target?.kind === "agent" && !tr.handed_off_at &&
      ["offering", "accepting", "consulting"].includes(tr.state) ? tr.target.id : null;
    if (targetId && targetId !== colleagueId) freeOtherTarget();
    if (tr?.target?.kind === "outside" && tr.outside_leg_id) {
      commands.push({ t: "hangupOutside", legId: tr.outside_leg_id });
    }
    if (colleagueId) {
      // A colleague already on the call (or joining) takes the caller.
      if (joiningId === colleagueId) c.joining = null;
      c.agent_id = colleagueId;
      c.state = "bridged";
      c.transfer = null;
      c.joining = c.joining?.agentId === colleagueId ? null : c.joining;
      clearOwnerLost(c);
      promotePart(colleagueId);
      finishTransfer(reason);
      avoidAgent(c, staffId);
      events.push(ev(c, "owner_changed", { owner: colleagueId, previous: staffId }));
      notices.push({ to: colleagueId, text: "You own the call now." });
      addBody();
    } else {
      if (c.direction === "outbound" && !knownLine) {
        commands.push({
          t: "speak",
          payload: "This call has ended because the staff member who placed it is no longer available.",
        });
      }
      if (endOrPark()) {
        finishTransfer(reason);
        return done(c, { commands, events, notices });
      }
      addBody();
    }
    changed = true;
    c.updated_at = stamp;
    return done(c, { commands, events, notices });
  }

  if (targetHere) {
    // Removing the transfer target: cancel the offer, free them, caller goes
    // back to the owner (or the line when the owner is gone).
    freeOtherTarget();
    if (c.agent_id && c.agent_id !== staffId) {
      commands.push(backToA(c, c.agent_id, "straight"));
      bodySent = true;
      finishTransfer(reason);
      notices.push({ to: c.agent_id, text: "The colleague left. The caller is back with you." });
      changed = true;
      c.updated_at = stamp;
      return done(c, { commands, events, notices });
    }
    if (ownerLost && c.direction === "outbound" && !knownLine) {
      // Keep the existing owner-lost grace deadline (no hold without an end).
      c.transfer = null;
      c.state = "transferring";
      finishTransfer(reason);
      addBody();
      changed = true;
      return done(c, { commands, events, notices });
    }
    if (c.agent_id == null && endOrPark()) {
      finishTransfer(reason);
      return done(c, { commands, events, notices });
    }
    endCallForRemoval();
    addBody();
    changed = true;
    return done(c, { commands, events, notices });
  }

  if (tr && tr.from === staffId && c.agent_id === tr.to && handoverPending(c)) {
    // The previous owner left while the new owner's live confirmation is pending.
    c.transfer = null;
    clearOwnerLost(c);
    finishTransfer(reason);
    commands.push(bodyCmd(c));
    bodySent = true;
    changed = true;
    c.updated_at = stamp;
    return done(c, { commands, events, notices });
  }

  if (wasOffered && !wasOwner) {
    c.offered_agent_id = null;
    avoidAgent(c, staffId);
    if (!c.agent_id) {
      if (endOrPark()) bodySent = true;
    }
    changed = true;
    addBody();
    c.updated_at = stamp;
    return done(c, { commands, events, notices });
  }

  if (wasJoining) {
    c.joining = null;
    c.state = c.agent_id ? "bridged" : c.state;
    changed = true;
  }

  if (targetHere === false && tr && (tr.state === "consulting" || tr.state === "offering" || tr.state === "accepting")) {
    // Removed staff was in an outside/line transfer as sender (covered by
    // wasOwner) or another supervisor: nothing else to change here.
  }

  if (changed || originalState === "transferred") {
    c.updated_at = stamp;
  }
  addBody();
  return done(c, { commands, events, notices });
}

export function savePartOutcome(call, { actorId, partId, outcome, notes, now } = {}) {
  const [c, t] = begin(call, now);
  const p = c.parts.find((x) => x.id === partId);
  if (!p) return fail("stale");
  if (p.agent_id !== actorId) return fail("not_owner");
  if (p.ended_at == null) return fail("not_ended");
  const text = typeof outcome === "string" ? outcome.trim() : "";
  if (!text) return fail("not_ready");
  p.outcome = text;
  if (typeof notes === "string") c.wrap_notes = notes.trim();
  p.recorded_at = iso(t);
  const events = [ev(c, "part.outcome_saved", { partId: p.id, agentId: p.agent_id, role: p.role, outcome: p.outcome })];
  refreshResult(c, events, { partId: p.id, agentId: p.agent_id, role: p.role, outcome: p.outcome });
  const commands = [{ t: "releaseAgent", agentId: actorId, offerQueued: !agentHasPendingWrap(c, actorId) }];
  return done(c, { commands, events });
}

// Every caller-on-hold state names its stored deadline here; tick is the only
// clock. Each row returns the deadline ISO string (or null) and what to run.
const trOf = (c, kind, state) => {
  const tr = c.transfer;
  return tr && tr.target?.kind === kind && tr.state === state ? tr : null;
};
const HOLD_DEADLINES = [
  { what: "offer", centerKind: "transfer_offer",
    due: (c) => trOf(c, "agent", "offering")?.expires_at,
    run: (c, t) => onOfferExpired(c, { transferId: c.transfer.id, now: t }) },
  { what: "join", centerKind: "transfer_join",
    due: (c) => c.joining?.expires_at ?? null,
    run: (c, t) => expireJoin(c, t) },
  { what: "handover", centerKind: "transfer_handover",
    due: (c) => handoverPending(c) ? c.transfer.expires_at : null,
    run: (c, t) => expireHandover(c, c.transfer, t) },
  { what: "accepting", centerKind: "transfer_accepting",
    due: (c) => !handoverPending(c) && trOf(c, "agent", "accepting")?.expires_at,
    run: (c, t) => abandonTargetAgent(c, c.transfer, t, { reason: "expired", lost: true }) },
  { what: "outside_sound", centerKind: "transfer_outside_sound",
    due: (c) => {
      const tr = trOf(c, "outside", "dialing");
      return tr?.outside_answered && tr.answered_at && !tr.outside_sound_at
        ? iso(msOf(tr.answered_at) + OUTSIDE_SOUND_MS) : null;
    }, run: (c, t) => onOutsideTimer(c, { transferId: c.transfer.id, now: t }) },
  { what: "outside_dial", centerKind: "transfer_outside_dial",
    due: (c) => {
      const tr = trOf(c, "outside", "dialing");
      return tr && !tr.outside_answered ? tr.expires_at : null;
    }, run: (c, t) => expireOutsideDial(c, c.transfer, t) },
  { what: "line", centerKind: "transfer_line",
    due: (c) => c.owner_lost_at == null ? trOf(c, "line", "dialing")?.expires_at : null,
    run: (c, t) => expireLine(c, c.transfer, t) },
  { what: "owner_lost", centerKind: "transfer_owner_lost",
    due: (c) => c.owner_lost_at == null ? null : iso(msOf(c.owner_lost_at) + OWNER_LOST_MS),
    run: (c, t) => onTakeExpired(c, { transferId: c.transfer?.id, now: t }) },
  { what: "outside_reap", centerKind: "transfer_reap",
    due: (c) => {
      const tr = trOf(c, "outside", "outside_live");
      if (!tr) return null;
      const since = msOf(c.outside_live_at ?? tr.answered_at);
      return since == null ? null : iso(since + OUTSIDE_REAP_MS);
    }, run: (c, t) => reapOutside(c, { now: t }) },
];

// One list of caller-on-hold deadlines for a call, derived from stored times.
// tick runs the same rows; the Center ticker reads this list.
export function deadlinesFor(call) {
  if (!call || typeof call !== "object" || call.state === "ended") return [];
  const out = [];
  for (const rule of HOLD_DEADLINES) {
    const at = msOf(rule.due(call));
    if (at != null) out.push({ kind: rule.centerKind, at });
  }
  return out;
}

export function tick(call, when) {
  const { now, legMissing = false } = when && typeof when === "object" ? when : { now: when };
  let c = norm(call);
  const t = clock(now);
  const commands = [], notices = [], events = [];
  const add = (r) => {
    c = r.call;
    commands.push(...r.commands);
    notices.push(...r.notices);
    events.push(...r.events);
  };
  if (c.state === "ended") return done(c);
  for (let guard = 0; guard < 16; guard += 1) {
    if (c.state === "ended") break;
    const rule = HOLD_DEADLINES.find(({ due }) => {
      const at = msOf(due(c));
      return at != null && t >= at;
    });
    if (rule) {
      const r = rule.run(c, t);
      if (r.ok) { add(r); continue; }
    }
    const tr = c.transfer;
    if (legMissing && tr?.target?.kind === "outside" && tr.state === "outside_live") {
      const r = reapOutside(c, { now: t, legMissing });
      if (r.ok) { add(r); continue; }
    }
    break;
  }
  return done(c, { commands, notices, events });
}
