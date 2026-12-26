// Supervisor listening: pure rules for sessions, modes and the activity log.
// No actor checks, storage, sockets, timers or Telnyx calls here. The Center
// saves the returned call, log rows and body command in one save-before turn.
import { relayWanted } from "./transfers.mjs";

export const START_TIMEOUT_MS = 10000;
export const OWNER_LOST_MS = 45000;

const clone = (value) => structuredClone(value);
const iso = (ms) => new Date(ms).toISOString();
export const msOf = (value) => {
  if (value == null) return null;
  const n = typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(n) ? n : null;
};
const clock = (now) => {
  const n = typeof now === "number" ? now : msOf(now);
  if (!Number.isFinite(n)) throw new TypeError("supervision: finite now required");
  return n;
};
const isStaff = (v) => typeof v === "string" && v !== "" && !v.startsWith("@");
const fail = (error, extra = {}) => ({ ok: false, error, ...extra });
const done = (call, { commands = [], notices = [], log = [], saveFirst = false, grant } = {}) => {
  const result = { ok: true, call, commands, notices, log };
  if (saveFirst) result.saveFirst = true;
  if (grant) result.grant = grant;
  return result;
};
const body = () => [{ t: "body" }];
const norm = (call) => {
  const c = clone(call ?? {});
  if (!Array.isArray(c.parts)) c.parts = [];
  if (!Array.isArray(c.supervision)) c.supervision = [];
  return c;
};
const dedupe = (list) => [...new Set(list.filter(Boolean))];

function secondsBetween(from, to) {
  const start = msOf(from);
  const end = msOf(to);
  if (start == null || end == null) return null;
  return Math.max(0, Math.floor((end - start) / 1000));
}

function formatSeconds(value) {
  return value == null ? "unknown" : String(value);
}

function logUserId(entry) {
  return entry.user_id ?? entry.supervisor_id;
}

function startedRow(callId, entry) {
  return {
    action: "supervision.started",
    userId: logUserId(entry),
    role: entry.role ?? null,
    resource: callId,
    detail: `session=${entry.id}; mode=${entry.mode}`,
  };
}

function changedRow(callId, entry, from, to) {
  return {
    action: "supervision.mode_changed",
    userId: logUserId(entry),
    role: entry.role ?? null,
    resource: callId,
    detail: `session=${entry.id}; from=${from}; to=${to}`,
  };
}

function endedRow(callId, entry, reason, now, seconds) {
  return {
    action: "supervision.ended",
    userId: logUserId(entry),
    role: entry.role ?? null,
    resource: callId,
    detail: `session=${entry.id}; mode=${entry.mode}; reason=${reason}; seconds=${formatSeconds(seconds)}`,
  };
}

// Activity rows for supervision entries that a removal or lost right took
// away (ended, reason access_removed) or stepped down to listening
// (mode_changed). The entry itself is changed by removeStaffFromCall; this
// compares the saved entries before and after so every lost session or mode
// still gets its row in the same turn.
export function removalLog(callId, beforeEntries, afterEntries, { now, reason = "access_removed" } = {}) {
  const t = clock(now);
  const before = Array.isArray(beforeEntries) ? beforeEntries : [];
  const after = Array.isArray(afterEntries) ? afterEntries : [];
  const afterById = new Map(after.filter((e) => e?.id).map((e) => [e.id, e]));
  const log = [];
  for (const entry of before) {
    if (!entry?.id) continue;
    const kept = afterById.get(entry.id);
    if (!kept) {
      log.push(endedRow(callId, entry, reason, t, secondsBetween(entry.started_at, t)));
    } else if ((entry.mode ?? "listen") !== (kept.mode ?? "listen")) {
      log.push(changedRow(callId, entry, entry.mode ?? "listen", kept.mode ?? "listen"));
    }
  }
  return log;
}

function clearGate(c, supervisorId) {
  if (!Array.isArray(c.gate_staff)) return;
  const next = c.gate_staff.filter((id) => id !== supervisorId);
  if (next.length) c.gate_staff = next;
  else delete c.gate_staff;
}

function addGate(c, supervisorId) {
  const list = Array.isArray(c.gate_staff) ? c.gate_staff : [];
  if (!list.includes(supervisorId)) c.gate_staff = [...list, supervisorId];
}

function nextSeq(c) {
  return (c.parts ?? []).reduce((m, p) => Math.max(m, Number(p.seq) || 0), 0) + 1;
}

function openJoinedPart(c, entry, now) {
  c.parts ??= [];
  const existing = c.parts.find(
    (p) => p.agent_id === entry.supervisor_id && p.role === "joined_out_loud" && p.ended_at == null,
  );
  if (existing) return existing;
  const seq = nextSeq(c);
  const at = iso(now);
  const part = {
    id: `part_${c.id}_${seq}`,
    seq,
    agent_id: entry.supervisor_id,
    name: entry.name ?? entry.supervisor_id,
    role: "joined_out_loud",
    started_at: at,
    ended_at: null,
    end_reason: null,
    preset: "Joined to help",
    outcome: null,
    recorded_at: null,
    became_owner_at: null,
  };
  c.parts.push(part);
  return part;
}

function closeJoinedPart(c, entry, reason, now) {
  const parts = c.parts ?? [];
  const part = [...parts].reverse().find(
    (p) => p.agent_id === entry.supervisor_id && p.role === "joined_out_loud" && p.ended_at == null,
  );
  if (!part) return;
  part.ended_at = iso(now);
  part.end_reason = reason;
  part.preset = "Joined to help";
}

function firstNameFor(c, agentId) {
  const parts = (c.parts ?? []).filter((p) => p.agent_id === agentId);
  const part = parts.at(-1);
  const name = part?.name ?? agentId ?? "They";
  return String(name).trim().split(/\s+/)[0] || String(agentId ?? "They");
}

function baseTalkStaff(call) {
  const wanted = relayWanted({ ...call, supervision: [] });
  return (wanted.talk ?? []).filter(isStaff);
}

function parseDetail(detail) {
  const out = {};
  for (const piece of String(detail ?? "").split(";")) {
    const i = piece.indexOf("=");
    if (i <= 0) continue;
    out[piece.slice(0, i).trim()] = piece.slice(i + 1).trim();
  }
  return out;
}

const auditOf = (row) => (row && typeof row.audit === "object" && row.audit ? row.audit : row);

const isoOf = (value) => {
  if (value == null) return null;
  if (typeof value === "number") return Number.isFinite(value) ? iso(value) : null;
  if (typeof value === "string") {
    const n = Date.parse(value);
    return Number.isFinite(n) ? value : null;
  }
  return null;
};

export function supervisionWanted(call) {
  const listen = [];
  const coach = [];
  const talk = [];
  for (const entry of Array.isArray(call?.supervision) ? call.supervision : []) {
    if (!entry || entry.state !== "active") continue;
    const sid = entry.supervisor_id;
    if (!isStaff(sid)) continue;
    if (entry.mode === "listen") {
      if (!listen.includes(sid)) listen.push(sid);
    } else if (entry.mode === "coach") {
      if (isStaff(entry.target_id)) coach.push({ by: sid, to: [entry.target_id] });
    } else if (entry.mode === "join") {
      if (!talk.includes(sid)) talk.push(sid);
    }
  }
  return { listen, coach, talk };
}

export function canListen(call, staffId, liveCalls = [], presence = {}) {
  const c = call ?? {};
  if (c.state === "ended") return { ok: false, reason: "ended" };
  if (!isStaff(staffId)) return { ok: false, reason: "not_staffed" };
  if ((c.supervision ?? []).some((e) => e.supervisor_id === staffId)) {
    return { ok: false, reason: "already" };
  }
  const wanted = relayWanted({ ...c, supervision: [] });
  const staffInTalk = [...(wanted.talk ?? []), ...(wanted.consult ?? [])].filter(isStaff);
  if (!staffInTalk.length) return { ok: false, reason: "not_staffed" };
  if (presence?.[staffId]?.offered) return { ok: false, reason: "busy" };
  const calls = Array.isArray(liveCalls) && liveCalls.length ? liveCalls : [c];
  for (const lc of calls) {
    if (!lc || lc.state === "ended") continue;
    if (lc.agent_id === staffId || lc.offered_agent_id === staffId) {
      return { ok: false, reason: "busy" };
    }
    if (lc.joining?.agentId === staffId) return { ok: false, reason: "busy" };
    if ((lc.parts ?? []).some((p) => p.ended_at == null && p.agent_id === staffId)) {
      return { ok: false, reason: "busy" };
    }
    const tr = lc.transfer;
    if (tr && !tr.handed_off_at) {
      if (
        (tr.target?.kind === "agent" && tr.target.id === staffId &&
          ["offering", "accepting", "consulting"].includes(tr.state)) ||
        ((tr.to === staffId || tr.from === staffId) &&
          ["offering", "accepting", "consulting", "owner_lost"].includes(tr.state))
      ) {
        return { ok: false, reason: "busy" };
      }
    }
    if (lc.id !== c.id && (lc.supervision ?? []).some((e) => e.supervisor_id === staffId)) {
      return { ok: false, reason: "busy" };
    }
  }
  return { ok: true };
}

export function canSwitch(call, session, { mode, targetId } = {}) {
  const c = call ?? {};
  if (c.state === "ended") return { ok: false, reason: "ended" };
  if (mode !== "listen" && mode !== "coach" && mode !== "join") {
    return { ok: false, reason: "not_allowed" };
  }
  const entries = Array.isArray(c.supervision) ? c.supervision : [];
  const entry = entries.find((e) => session?.id && e.id === session.id) ?? null;
  const blocked = c.state === "held" || Boolean(c.transfer || c.joining);
  const staffInTalk = baseTalkStaff(c);
  let target = null;
  if (mode === "coach") {
    if (blocked) return { ok: false, reason: "not_allowed" };
    if (targetId != null) {
      if (!staffInTalk.includes(targetId)) return { ok: false, reason: "not_allowed" };
      target = targetId;
    } else if (staffInTalk.length === 1) {
      target = staffInTalk[0];
    } else {
      return { ok: false, reason: "not_allowed" };
    }
  } else if (mode === "join") {
    if (blocked) return { ok: false, reason: "not_allowed" };
    if (staffInTalk.length !== 1) return { ok: false, reason: "not_allowed" };
    if (targetId != null && targetId !== staffInTalk[0]) return { ok: false, reason: "not_allowed" };
    target = staffInTalk[0];
  }
  if (!entry || entry.state !== "active") return { ok: false, reason: "stale" };
  if (mode === "join") {
    const other = entries.some(
      (e) => e.id !== entry.id && e.state === "active" && e.mode === "join",
    );
    if (other) return { ok: false, reason: "already_joined" };
  }
  return { ok: true, targetId: target };
}

export function startListen(call, staff, options = {}) {
  const supervisorId =
    options.supervisorId ?? (typeof staff === "string" ? staff : staff?.id ?? staff?.agentId) ?? null;
  const name = options.name ?? (typeof staff === "object" ? staff?.name : null) ?? supervisorId;
  const now = options.now;
  const liveCalls = options.liveCalls ?? [call];
  const found = canListen(call, supervisorId, liveCalls, options.presence ?? {});
  if (!found.ok) {
    if (found.reason === "already") {
      const existing = (call?.supervision ?? []).find((e) => e.supervisor_id === supervisorId) ?? null;
      return fail("already", { session: existing });
    }
    return fail(found.reason);
  }
  const c = norm(call);
  const t = clock(now);
  const entry = {
    id: `sv_${supervisorId}_${t}`,
    supervisor_id: supervisorId,
    user_id: options.userId ?? supervisorId,
    role: options.role ?? null,
    name: name ?? supervisorId,
    mode: "listen",
    target_id: null,
    state: "starting",
    started_at: iso(t),
    socket: null,
    joined_at: null,
    connected_at: null,
  };
  c.supervision.push(entry);
  return done(c, {
    commands: [],
    notices: [],
    log: [startedRow(c.id, entry)],
    saveFirst: true,
    grant: { room: c.id, user: supervisorId },
  });
}

export function onSocketConnected(call, { supervisorId, sessionId, socket, at, now } = {}) {
  const c = norm(call);
  const t = clock(now);
  const entry = c.supervision.find((e) => e.id === sessionId && e.supervisor_id === supervisorId);
  if (!entry) return fail("stale");
  if (entry.state === "starting") {
    entry.state = "active";
    entry.socket = socket ?? null;
    entry.connected_at = iso(msOf(at) ?? t);
    return done(c, { commands: body() });
  }
  if (entry.state === "active") {
    if (socket != null && (entry.socket == null || Number(socket) > Number(entry.socket))) {
      entry.socket = socket;
    }
    return done(c);
  }
  return fail("stale");
}

export function setMode(call, { actorId, sessionId, mode, targetId, now } = {}) {
  const c = norm(call);
  const t = clock(now);
  const entry = c.supervision.find((e) => e.id === sessionId);
  if (!entry || entry.supervisor_id !== actorId) return fail("stale");
  const check = canSwitch(c, entry, { mode, targetId });
  if (!check.ok) return fail(check.reason);
  const resolvedTarget = mode === "listen" ? null : check.targetId ?? targetId ?? null;
  if (entry.mode === mode && (entry.target_id ?? null) === (resolvedTarget ?? null)) {
    return done(c);
  }
  const from = entry.mode;
  if (from === "join" && mode !== "join") {
    closeJoinedPart(c, entry, "left", t);
    entry.joined_at = null;
  }
  entry.mode = mode;
  entry.target_id = resolvedTarget;
  if (mode === "join") {
    if (from === "coach") addGate(c, entry.supervisor_id);
  } else {
    clearGate(c, entry.supervisor_id);
  }
  return done(c, {
    commands: body(),
    notices: [],
    log: [changedRow(c.id, entry, from, mode)],
    saveFirst: true,
  });
}

export function stopListen(call, { actorId, sessionId, socket, reason = "left", now } = {}) {
  const c = norm(call);
  const t = clock(now);
  const idx = c.supervision.findIndex((e) => e.id === sessionId);
  if (idx < 0) return fail("not_listening");
  const entry = c.supervision[idx];
  if (entry.supervisor_id !== actorId) return fail("stale");
  if (socket !== undefined && socket !== null) {
    if (entry.socket == null || Number(socket) !== Number(entry.socket)) return fail("stale");
  }
  c.supervision.splice(idx, 1);
  closeJoinedPart(c, entry, reason, t);
  clearGate(c, entry.supervisor_id);
  return done(c, {
    commands: body(),
    notices: [],
    log: [endedRow(c.id, entry, reason, t, secondsBetween(entry.started_at, t))],
    saveFirst: true,
  });
}

export function onSocketLost(call, { supervisorId, socket, at, now } = {}) {
  const c = norm(call);
  const t = clock(now);
  const entry = c.supervision.find((e) => e.supervisor_id === supervisorId);
  if (!entry) return done(c);
  if (socket == null || entry.socket == null || Number(socket) !== Number(entry.socket)) {
    return done(c);
  }
  const idx = c.supervision.findIndex((e) => e.id === entry.id);
  c.supervision.splice(idx, 1);
  closeJoinedPart(c, entry, "tab_closed", t);
  clearGate(c, entry.supervisor_id);
  return done(c, {
    commands: body(),
    notices: [{ to: entry.supervisor_id, text: "Connection lost. Listen again." }],
    log: [endedRow(c.id, entry, "tab_closed", t, secondsBetween(entry.started_at, t))],
    saveFirst: true,
  });
}

export function onCallChanged(call, { now } = {}) {
  const c = norm(call);
  const t = clock(now);
  if (!c.supervision.length) return done(c);
  const commands = [];
  const notices = [];
  const log = [];
  let changed = false;

  const endAll = (reason) => {
    for (const entry of c.supervision) {
      closeJoinedPart(c, entry, reason, t);
      clearGate(c, entry.supervisor_id);
      log.push(endedRow(c.id, entry, reason, t, secondsBetween(entry.started_at, t)));
      notices.push({ to: entry.supervisor_id, text: "Call ended" });
    }
    c.supervision = [];
    changed = true;
  };

  if (c.state === "ended") {
    endAll("call_ended");
    return done(c, { commands: body(), notices, log, saveFirst: true });
  }
  const owner = isStaff(c.agent_id) ? c.agent_id : null;
  const ownerLostAt = msOf(c.owner_lost_at);
  const ownerWindow = ownerLostAt != null && t - ownerLostAt <= OWNER_LOST_MS;
  if (!owner && !ownerWindow) {
    endAll("no_staff");
    return done(c, { commands: body(), notices, log, saveFirst: true });
  }
  const baseWanted = relayWanted({ ...c, supervision: [] });
  const staffInTalk = (baseWanted.talk ?? []).filter(isStaff);
  const talkSet = new Set(staffInTalk);
  const held = c.state === "held";
  const transferring = Boolean(c.transfer || c.joining);
  const kept = [];
  for (const entry of c.supervision) {
    if (entry.mode === "coach" && entry.state === "active") {
      if (talkSet.has(entry.target_id)) {
        kept.push(entry);
        continue;
      }
      const target = entry.target_id;
      const targetOpen = (c.parts ?? []).some((p) => p.agent_id === target && p.ended_at == null);
      const name = firstNameFor(c, target);
      entry.mode = "listen";
      entry.target_id = null;
      clearGate(c, entry.supervisor_id);
      log.push(changedRow(c.id, entry, "coach", "listen"));
      notices.push({
        to: entry.supervisor_id,
        text: targetOpen
          ? `${name} went into private talk. You are listening.`
          : `${name} left the call. You are listening.`,
      });
      changed = true;
      kept.push(entry);
      continue;
    }
    if (entry.mode === "join" && entry.state === "active") {
      const ownerMatches = Boolean(owner) && entry.target_id === owner;
      const keep = ownerMatches && !transferring &&
        (held ? true : staffInTalk.length === 1 && staffInTalk[0] === entry.target_id);
      if (keep) {
        kept.push(entry);
        continue;
      }
      closeJoinedPart(c, entry, "left", t);
      entry.mode = "listen";
      entry.target_id = null;
      entry.joined_at = null;
      clearGate(c, entry.supervisor_id);
      log.push(changedRow(c.id, entry, "join", "listen"));
      notices.push({ to: entry.supervisor_id, text: "You are listening." });
      changed = true;
      kept.push(entry);
      continue;
    }
    kept.push(entry);
  }
  if (changed) {
    c.supervision = kept;
    commands.push(...body());
  }
  return done(c, {
    commands,
    notices,
    log,
    saveFirst: changed,
  });
}

export function onConfirmTimeout(call, { supervisorId, v, now } = {}) {
  const c = norm(call);
  const t = clock(now);
  const entry = c.supervision.find(
    (e) => e.supervisor_id === supervisorId && e.state === "active" && e.mode === "join",
  );
  const gated = entry && Array.isArray(c.gate_staff) && c.gate_staff.includes(supervisorId);
  if (!entry || !gated) return fail("stale");
  closeJoinedPart(c, entry, "left", t);
  entry.mode = "listen";
  entry.target_id = null;
  entry.joined_at = null;
  clearGate(c, supervisorId);
  return done(c, {
    commands: body(),
    notices: [{ to: supervisorId, text: "Could not join. You are listening." }],
    log: [changedRow(c.id, entry, "join", "listen")],
    saveFirst: true,
  });
}

export function onUserLive(call, { supervisorId, v, now } = {}) {
  const c = norm(call);
  const t = clock(now);
  const entry = c.supervision.find((e) => e.supervisor_id === supervisorId);
  if (!entry) return fail("stale");
  if (entry.mode !== "join") return done(c);
  if (entry.joined_at == null) entry.joined_at = iso(t);
  clearGate(c, supervisorId);
  openJoinedPart(c, entry, t);
  return done(c);
}

function normalizeSockets(input) {
  if (input == null) return null;
  const pairs = [];
  if (Array.isArray(input)) {
    for (const item of input) {
      if (!item) continue;
      const user = item.user ?? item.user_id ?? item.supervisorId;
      const socket = item.socket;
      if (user != null && socket != null) pairs.push({ user, socket });
    }
    return pairs;
  }
  if (typeof input === "object" && typeof input.entries === "function") {
    for (const [user, value] of input.entries()) {
      const socket = value && typeof value === "object" ? value.socket ?? value.id : value;
      if (socket != null) pairs.push({ user, socket });
    }
    return pairs;
  }
  if (typeof input === "object") {
    for (const [user, value] of Object.entries(input)) {
      const socket = value && typeof value === "object" ? value.socket ?? value.id : value;
      if (socket != null) pairs.push({ user, socket });
    }
    return pairs;
  }
  return [];
}

export function reapSupervision(call, { now, connectedSockets } = {}) {
  const c = norm(call);
  const t = clock(now);
  const sockets = normalizeSockets(connectedSockets);
  const commands = [];
  const notices = [];
  const log = [];
  const kept = [];
  let changed = false;
  let activeRemoved = false;
  for (const entry of c.supervision) {
    if (entry.state === "starting") {
      const since = msOf(entry.started_at);
      if (since != null && t - since > START_TIMEOUT_MS) {
        log.push(endedRow(c.id, entry, "failed", t, null));
        notices.push({ to: entry.supervisor_id, text: "Could not listen. Try again." });
        changed = true;
        continue;
      }
      kept.push(entry);
      continue;
    }
    if (entry.state === "active" && sockets) {
      const present = sockets.some(
        (p) => p.user === entry.supervisor_id && Number(p.socket) === Number(entry.socket),
      );
      if (!present) {
        closeJoinedPart(c, entry, "relay_lost", t);
        clearGate(c, entry.supervisor_id);
        log.push(endedRow(c.id, entry, "relay_lost", t, secondsBetween(entry.started_at, t)));
        notices.push({ to: entry.supervisor_id, text: "Connection lost. Listen again." });
        changed = true;
        activeRemoved = true;
        continue;
      }
    }
    kept.push(entry);
  }
  if (changed) {
    c.supervision = kept;
    if (activeRemoved) commands.push(...body());
  }
  return done(c, { commands, notices, log, saveFirst: changed });
}

export function reconcileLog(calls, openRows, { now } = {}) {
  const rows = Array.isArray(openRows) ? openRows : [];
  const started = [];
  const endedSessions = new Set();
  for (const row of rows) {
    const a = auditOf(row);
    if (!a || typeof a.action !== "string") continue;
    const d = parseDetail(a.detail);
    if (!d.session) continue;
    if (a.action === "supervision.ended") endedSessions.add(d.session);
    else if (a.action === "supervision.started") started.push({ a, d });
  }
  const liveSessions = new Set();
  for (const call of Array.isArray(calls) ? calls : []) {
    for (const entry of call?.supervision ?? []) {
      if (entry?.id) liveSessions.add(entry.id);
    }
  }
  const log = [];
  const seen = new Set();
  for (const { a, d } of started) {
    const sid = d.session;
    if (!sid || endedSessions.has(sid) || liveSessions.has(sid) || seen.has(sid)) continue;
    seen.add(sid);
    log.push({
      action: "supervision.ended",
      userId: a.userId ?? a.user_id ?? null,
      role: a.role ?? null,
      resource: a.resource ?? a.callId ?? null,
      detail: `session=${sid}; mode=${d.mode ?? "listen"}; reason=ended; seconds=unknown`,
    });
  }
  return { ok: true, log };
}

export function staffHint(call, staffId) {
  const entries = (call?.supervision ?? []).filter((e) => e && e.state === "active");
  const relevant = entries.filter((e) => e.mode === "listen" || e.target_id === staffId);
  if (!relevant.length) return "";
  if (relevant.length === 1) {
    const e = relevant[0];
    const first = String(e.name ?? e.supervisor_id ?? "").trim().split(/\s+/)[0] || e.supervisor_id;
    if (e.mode === "listen") return `${first} is listening`;
    if (e.mode === "coach") return `${first} is coaching you`;
    return `${first} joined`;
  }
  const names = relevant.map((e) => e.name ?? e.supervisor_id);
  if (relevant.every((e) => e.mode === "listen")) {
    return `${names.join(" and ")} are listening`;
  }
  return relevant
    .map((e) => {
      const first = String(e.name ?? e.supervisor_id ?? "").trim().split(/\s+/)[0] || e.supervisor_id;
      if (e.mode === "listen") return `${first} is listening`;
      if (e.mode === "coach") return `${first} is coaching you`;
      return `${first} joined`;
    })
    .join(", ");
}

export function engagedIds(liveCalls) {
  const out = [];
  const seen = new Set();
  for (const call of Array.isArray(liveCalls) ? liveCalls : []) {
    for (const entry of call?.supervision ?? []) {
      const sid = entry?.supervisor_id;
      if (!sid || seen.has(sid)) continue;
      seen.add(sid);
      out.push(sid);
    }
  }
  return out;
}
