// Everything the supervisor screens show, worked out from /api/state and the
// supervision agreement without touching the browser.
import { formatPhoneDisplay } from "../../lib/phone.mjs";

const MODE_LABEL = Object.freeze({
  listen: "Listening",
  coach: "Coaching",
  join: "On the call",
});

export function supervisionModeLabel(mode) {
  return MODE_LABEL[mode] || "Listening";
}

const LIVE_STAFFED = new Set(["bridged", "held"]);
const MY_OPEN = new Set([
  "agent_ringing",
  "agent_answered",
  "bridged",
  "held",
  "transferring",
]);

export const supervisionOn = (state) => state?.supervisionEnabled === true;

function can(allowed, button) {
  if (typeof allowed === "function") return allowed(button) !== false;
  if (allowed && typeof allowed === "object") return allowed[button] !== false;
  return allowed === undefined ? true : Boolean(allowed);
}

export function viewerOf(state, viewer) {
  const v = viewer || state?.viewer || {};
  const staffId = v.agentId || v.staff_id || v.staffId || "";
  return {
    id: staffId,
    personId: v.id || "",
    name: v.name || v.display_name || v.displayName || "",
  };
}

function snapshotOf(state) {
  return state?.snapshot || state || {};
}

function staffName(snapshot, id) {
  const staff = snapshot?.agents || snapshot?.staff || [];
  return staff.find((a) => a.id === id)?.display_name || "";
}

function firstName(name) {
  const text = String(name || "").trim();
  return text ? text.split(/\s+/)[0] : "";
}

function lineName(snapshot, call) {
  const queues = snapshot?.queues || [];
  if (call?.queue_id) {
    const hit = queues.find((q) => q.id === call.queue_id);
    if (hit?.name) return hit.name;
  }
  const lines = snapshot?.lines || [];
  const id = call?.line_id || call?.queue_id;
  if (id) {
    const hit = lines.find((l) => l.id === id);
    if (hit?.name) return hit.name;
  }
  return "Direct call";
}

function callerName(call) {
  const label = String(call?.caller_label ?? "").trim();
  if (label) return formatPhoneDisplay(label);
  const number = String(call?.caller_number ?? "").trim();
  return number ? formatPhoneDisplay(number) : "Unknown caller";
}

export function clockText(start, end) {
  const from = Date.parse(start);
  const to = end == null ? Date.now() : typeof end === "number" ? end : Date.parse(end);
  if (!Number.isFinite(from) || !Number.isFinite(to)) return "00:00";
  const sec = Math.max(0, Math.floor((to - from) / 1000));
  return [Math.floor(sec / 60), sec % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

export function staffInTalk(snapshot, call) {
  const ids = [];
  const add = (id) => {
    if (id && !ids.includes(id)) ids.push(id);
  };
  for (const part of Array.isArray(call?.parts) ? call.parts : []) {
    if (part && part.agent_id && part.ended_at == null) add(part.agent_id);
  }
  if (call?.joining?.agentId && call.joining.state !== "ended") add(call.joining.agentId);
  if (!ids.length && call?.agent_id) add(call.agent_id);
  return ids.map((id) => ({ id, name: staffName(snapshot, id) || id }));
}

export function mySession(state, { viewer } = {}) {
  if (!supervisionOn(state)) return null;
  const me = viewerOf(state, viewer);
  if (!me.id) return null;
  const snapshot = snapshotOf(state);
  for (const call of snapshot.calls || []) {
    const list = Array.isArray(call.supervision) ? call.supervision : [];
    const session = list.find((s) => s && s.supervisor_id === me.id);
    if (!session) continue;
    const owner = staffName(snapshot, call.agent_id) || "the staff member";
    const target = session.target_id
      ? staffName(snapshot, session.target_id) || owner
      : owner;
    return {
      callId: call.id,
      sessionId: session.id,
      session,
      call,
      snapshot,
      viewer: me,
      mode: session.mode || "listen",
      state: session.state || "starting",
      startedAt: session.started_at || null,
      socket: session.socket ?? null,
      version: Number.isFinite(Number(state?.version)) ? Number(state.version) : null,
      targetId: session.target_id || call.agent_id || "",
      targetName: target,
      staffName: owner,
      caller: callerName(call),
      line: lineName(snapshot, call),
      held: call.state === "held",
    };
  }
  return null;
}

export function liveCallRows(state, { allowed, viewer, now } = {}) {
  const visible =
    supervisionOn(state) && can(allowed, "supervisorListen");
  if (!visible) return { visible: false, rows: [], count: 0 };
  const snapshot = snapshotOf(state);
  const me = viewerOf(state, viewer);
  const mine = mySession(state, { allowed, viewer });
  const myCall = (snapshot.calls || []).find(
    (c) => c && MY_OPEN.has(c.state) && (c.agent_id === me.id || c.offered_agent_id === me.id),
  );
  const at = now == null ? Date.now() : now;
  const rows = (snapshot.calls || [])
    .filter((c) => c && LIVE_STAFFED.has(c.state) && c.agent_id)
    .map((c) => {
      const list = Array.isArray(c.supervision) ? c.supervision : [];
      const own = list.find((s) => s && s.supervisor_id === me.id) || null;
      const staff = staffName(snapshot, c.agent_id) || "Unassigned";
      const mode = own?.mode || "";
      let disabled = false;
      let why = "";
      let buttonLabel = "Listen";
      if (own) {
        disabled = true;
        buttonLabel = MODE_LABEL[mode] || "Listening";
      } else if (mine && mine.callId !== c.id) {
        disabled = true;
        why = "You are already listening on another call.";
      } else if (myCall && myCall.id !== c.id) {
        disabled = true;
        why =
          myCall.state === "agent_ringing"
            ? "You have an incoming call."
            : "You are on a call.";
      }
      const start = c.connected_at || c.created_at;
      return {
        id: c.id,
        callId: c.id,
        caller: callerName(c),
        line: lineName(snapshot, c),
        staff,
        time: clockText(start, at),
        startedAt: start,
        buttonLabel,
        disabled,
        why,
        mine: Boolean(own),
        mode,
      };
    });
  return { visible: true, rows, count: rows.length };
}

export function barView(state, { allowed, viewer, now } = {}) {
  const mine = mySession(state, { allowed, viewer });
  if (!mine) return null;
  const mode = mine.mode;
  const starting = mine.state === "starting";
  const staffFirst = firstName(mine.targetName) || "the staff member";
  let label = MODE_LABEL[mode] || "Listening";
  let hint =
    mode === "coach"
      ? `Only ${staffFirst} hears you`
      : mode === "join"
        ? "Everyone hears you"
        : "Only you can hear this";
  if (starting) {
    label = "Starting";
    hint = "";
  }
  if (mine.held) hint = "Caller is on hold";
  const allowedListen = can(allowed, "supervisorListen");
  const allowedCoach = can(allowed, "supervisorCoach");
  const allowedJoin = can(allowed, "supervisorJoin");
  return {
    callId: mine.callId,
    sessionId: mine.sessionId,
    version: mine.version,
    mode,
    starting,
    state: mine.state,
    label,
    hint,
    baseHint:
      mode === "coach"
        ? `Only ${staffFirst} hears you`
        : mode === "join"
          ? "Everyone hears you"
          : "Only you can hear this",
    pressed: starting ? "" : mode,
    caller: mine.caller,
    line: mine.line,
    staffName: mine.staffName,
    targetName: mine.targetName,
    targetId: mine.targetId,
    call: mine.call,
    snapshot: mine.snapshot,
    targetFirst: staffFirst,
    staffFirst: firstName(mine.staffName) || staffFirst,
    callerOnHold: Boolean(mine.held),
    startedAt: mine.startedAt,
    seconds: now != null && mine.startedAt ? Math.max(0, Math.floor((now - Date.parse(mine.startedAt)) / 1000)) : null,
    showListen: allowedListen,
    showCoach: allowedCoach,
    showJoin: allowedJoin,
    showLeave: true,
    showMute: !starting && (mode === "coach" || mode === "join"),
    canCoach: allowedCoach,
    canJoin: allowedJoin,
  };
}

export function dropNotice(previous, current, call = null) {
  if (!previous || !current) return "";
  if (!previous.sessionId || previous.sessionId !== current.sessionId) return "";
  if (!["coach", "join"].includes(previous.mode)) return "";
  if (current.mode !== "listen") return "";
  const name =
    firstName(previous.targetName || previous.staffName || current.targetName || current.staffName) ||
    "The staff member";
  const callState = call || current.call || previous.call || null;
  if (callState?.state === "held") {
    return `${name} put the caller on hold. You are listening.`;
  }
  if (callState?.state === "ended") {
    return `${name} left the call. You are listening.`;
  }
  const targetId =
    previous.targetId || previous.target_id || current.targetId || current.target_id || "";
  const parts = Array.isArray(callState?.parts) ? callState.parts : null;
  if (targetId && parts && parts.length > 0) {
    const stillOpen = parts.some(
      (part) => part && part.agent_id === targetId && part.ended_at == null,
    );
    if (!stillOpen) return `${name} left the call. You are listening.`;
  }
  return `${name} went into private talk. You are listening.`;
}

export function refusalText(error) {
  const code = error?.code || error?.errorCode || "";
  const map = {
    ended: "The call has ended.",
    not_staffed: "A staff member is not on this call right now.",
    busy: "You are already on another call or listening somewhere else.",
    already_joined: "Another supervisor has already joined this call.",
    not_listening: "You are not listening on this call.",
    not_allowed: "You cannot do that on this call.",
    stale: "That changed. Look at the call again.",
    off: "Supervision is turned off.",
  };
  if (map[code]) return map[code];
  const text =
    (typeof error?.error === "string" && error.error) ||
    (typeof error?.detail === "string" && error.detail) ||
    (typeof error?.message === "string" && error.message) ||
    "";
  return text || "That could not be done. Try again.";
}

