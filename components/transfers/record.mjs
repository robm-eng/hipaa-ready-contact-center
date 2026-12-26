// Pure view record for the transfer screens. One call snapshot in, one plain
// object the screen renders. No storage, network, timers, or Date.now() here.
import {
  NOT_RECORDED,
  finalResult,
  msOf,
  pickable,
  wrapUpFor,
} from "../../lib/transfers.mjs";
import { formatPhoneDisplay } from "../../lib/phone.mjs";
import { LIVE_MESSAGE } from "../../lib/softphone-client/v4.mjs";
import { WRAP_DRAFT_HINT } from "../workspace/model.mjs";
import { describeTransfer } from "../workspace/bar.mjs";

export { WRAP_DRAFT_HINT, LIVE_MESSAGE };
export const LIVE_HINT = LIVE_MESSAGE;
export const VOICEMAIL_WARNING = "Voicemail may answer. Talk first if you need a person.";
export const outsideTalkFirstNote = (firstName) =>
  `Talk first lets you speak privately before ${firstName} hears them.`;
export const pickerHelp = (firstName) =>
  `Talk first puts ${firstName} on hold so you can speak first. Bring in lets all three of you talk. Send straight hands over when their sound connects.`;

const mmss = (diff) => {
  const sec = Math.max(0, Math.floor(diff / 1000));
  return `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
};

function pickStatus(row) {
  if (row.ok) return "Available";
  switch (row.reason) {
    case "not_available": return row.state || "Away";
    case "on_call": return "On a call";
    case "engaged": return "Ringing";
    case "wrap_up": return "Wrap-up";
    case "not_ready": return "Not ready";
    case "mic_not_granted": return "Mic blocked";
    case "stale_presence": return "Away";
    case "owner": return "On a call";
    default: return row.state || "Unavailable";
  }
}

function callerWrapDetail(call, part, staffName) {
  if (call.state === "ended") return "Caller, call ended";
  if (call.agent_id) return `Caller, with ${staffName(call.agent_id)}`;
  if (call.transfer?.target?.kind === "outside" || call.outside_live_at) {
    return `Caller, with ${call.transfer?.target?.label ?? "outside"}`;
  }
  if (typeof part?.preset === "string" && part.preset.startsWith("Passed to ")) {
    return `Caller, with ${part.preset.slice("Passed to ".length)}`;
  }
  return "Caller, call ended";
}

function buildPicker(staffList, call, presence, nowMs, caller, lines, viewerId) {
  const staffRows = pickable(staffList, call, presence, nowMs)
    .filter((r) => r.agentId !== viewerId)
    .map((r) => ({
      key: `agent:${r.agentId}`, kind: "agent", id: r.agentId, name: r.name,
      info: r.role ?? "", status: pickStatus(r), blocked: !r.ok, reason: r.reason ?? null,
    }));
  const lineRows = (Array.isArray(lines) ? lines : []).map((l) => ({
    key: `line:${l.id}`, kind: "line", id: l.id, name: l.name ?? l.id, info: "Line",
    status: l.open === false ? "Closed" : "Open", blocked: l.open === false,
    reason: l.open === false ? "closed" : null,
  }));
  const outsideRow = {
    key: "outside", kind: "outside", id: "outside", name: "Call an outside number",
    info: "Starts with Talk first", status: "", blocked: false, reason: null,
  };
  return {
    rows: [...staffRows, ...lineRows, outsideRow],
    help: pickerHelp(caller.firstName),
  };
}

function buildParticipants({ call, viewerId, viewer, caller, parts, view, staffName, staffRole, callStartMs, waited }) {
  const { screen, role, offer: offerInfo, wrap: wrapInfo } = view;
  const tr = call.transfer ?? null;
  const wp = wrapUpFor(call, viewerId);
  const openPart =
    [...parts].reverse().find(
      (p) => p.agent_id === viewerId && p.ended_at == null,
    ) ?? null;
  const isFrom = tr?.from === viewerId;
  const callClockAt = (value) => {
    const ms = msOf(value);
    return ms == null ? "--:--" : mmss(ms - callStartMs);
  };
  const otherPartDetail = (part) => {
    if (part.ended_at == null) {
      if (part.role === "owner") {
        if (call.agent_id === viewerId && part.agent_id !== viewerId) return "Handing over";
        return "Owner";
      }
      if (part.role === "brought_in") {
        return `${staffRole(part.agent_id) || "Colleague"}, joined ${callClockAt(part.started_at)}`;
      }
      return staffRole(part.agent_id) || "On the call";
    }
    if (typeof part.preset === "string" && part.preset.startsWith("Passed to ")) {
      return `Handed over at ${callClockAt(part.ended_at)}`;
    }
    if (part.end_reason === "left" || part.preset === "Joined to help") return "Left the call";
    if (part.outcome) return part.outcome;
    return NOT_RECORDED;
  };
  const latestOthers = () => {
    const byId = new Map();
    for (const p of parts) {
      if (p.agent_id === viewerId) continue;
      const prev = byId.get(p.agent_id);
      if (!prev || prev.ended_at != null || p.ended_at == null) byId.set(p.agent_id, p);
    }
    return [...byId.values()];
  };
  const viewerPart = wp
    ? parts.find((p) => p.id === wp.partId) ?? null
    : [...parts].reverse().find((p) => p.agent_id === viewerId && p.ended_at != null) ?? openPart;

  if (screen === "offer" && offerInfo) {
    return [
      { key: "caller", name: caller.name, detail: `Caller, waited ${waited}` },
      {
        key: `staff:${offerInfo.fromId}`, name: offerInfo.fromName,
        detail: `${tr.kind === "bring_in" ? "Asking" : "Sending"}, ${offerInfo.fromRole}`,
      },
      { key: `staff:${viewerId}`, name: viewer.name, detail: `You, ${viewer.job}` },
    ];
  }
  if (screen === "private-talk" && tr) {
    const ownerView = isFrom;
    const partnerName = ownerView
      ? tr.target?.kind === "outside"
        ? formatPhoneDisplay(tr.target.id)
        : staffName(tr.target.id)
      : staffName(tr.from);
    return [
      { key: "caller", name: caller.name, detail: "On hold" },
      { key: "partner", name: partnerName, detail: "Talking privately" },
      { key: `staff:${viewerId}`, name: viewer.name, detail: "You" },
    ];
  }
  if (screen === "wrap-up" || screen === "done") {
    return [
      { key: "caller", name: caller.name, detail: callerWrapDetail(call, viewerPart, staffName) },
      {
        key: `staff:${viewerId}`, name: viewer.name,
        detail: `You, part ended ${callClockAt(viewerPart?.ended_at)}`,
      },
      ...latestOthers().map((p) => ({
        key: `staff:${p.agent_id}`, name: p.name || staffName(p.agent_id),
        detail: otherPartDetail(p),
      })),
    ];
  }
  const others = latestOthers();
  let viewerDetail = "You";
  if (role === "owner" && (screen === "gate" || others.length > 0)) viewerDetail = "You, owner";
  if (role === "colleague" && openPart) {
    viewerDetail = `You, joined ${callClockAt(openPart.started_at)}`;
  }
  return [
    { key: "caller", name: caller.name, detail: "Caller" },
    { key: `staff:${viewerId}`, name: viewer.name, detail: viewerDetail },
    ...others.map((p) => ({
      key: `staff:${p.agent_id}`, name: p.name || staffName(p.agent_id),
      detail: otherPartDetail(p),
    })),
  ];
}

export function buildRecord({
  call, staff = [], lines = [], presence = {}, viewerId, now, gateV,
  gateMessage, screenMessage, phone = null, panel = null, allowed = null,
} = {}) {
  const view = describeTransfer({
    call, staff, lines, presence, viewerId, now, gateV,
    gateMessage, screenMessage, phone, panel, allowed,
  });
  const staffList = Array.isArray(staff) ? staff : [];
  const staffById = new Map(staffList.map((s) => [s.agentId, s]));
  const viewer = view.viewer;
  if (!call || !view.caller) {
    return {
      screen: view.screen, role: view.role, viewer, caller: null,
      reason: "", notes: "", notesSavedAt: null, notesReadOnly: view.notesReadOnly,
      bar: view.bar, big: [], gate: null, offer: null, privateTalk: null,
      outside: null, outsideForm: null, picker: { rows: [], help: "" },
      take: null, wait: null, wrap: null, done: null, participants: [],
      asideTitle: view.asideTitle, parts: [], finalOutcome: finalResult(call),
    };
  }
  const caller = view.caller;
  const staffName = (id) => staffById.get(id)?.name ?? id ?? "";
  const staffRole = (id) => staffById.get(id)?.role ?? "";
  const parts = Array.isArray(call.parts) ? call.parts : [];
  const picker = buildPicker(
    staffList, call, presence, msOf(now) ?? 0, caller, lines, viewerId,
  );
  const outsideForm = {
    note: outsideTalkFirstNote(caller.firstName),
    warning: VOICEMAIL_WARNING,
  };
  const participants = buildParticipants({
    call, viewerId, viewer, caller, parts, view,
    staffName, staffRole, callStartMs: view.callStartMs, waited: view.waited,
  });
  return {
    screen: view.screen, role: view.role, viewer, caller,
    reason: caller.reason, notes: caller.notes,
    notesSavedAt: call.notes_saved_at ?? null, notesReadOnly: view.notesReadOnly,
    bar: view.bar, big: view.facts,
    gate: view.gate, offer: view.offer, privateTalk: view.privateTalk,
    outside: view.outside, outsideForm, picker, take: view.take, wait: view.wait,
    wrap: view.wrap, done: view.done, participants, asideTitle: view.asideTitle,
    parts: parts.map((p) => ({
      id: p.id, agentId: p.agent_id, name: p.name, role: p.role,
      startedAt: p.started_at, endedAt: p.ended_at, endReason: p.end_reason,
      preset: p.preset, outcome: p.outcome, recordedAt: p.recorded_at,
    })),
    finalOutcome: finalResult(call),
  };
}
