// One plain description of the call bar for any call. Live, idle and transfer
// screens all say what the bar shows here; CallBar.jsx only draws it.
import { formatPhoneDisplay as fmt, formatStaffPhoneDisplay } from "../../lib/phone.mjs";
import { LIVE_MESSAGE } from "../../lib/softphone-client/v4.mjs";
import { BROWSER_RING_SENTENCE, OUTCOMES, WRAP_DRAFT_HINT, callBarState, elapsed, person, queueName, reasonText, todayTalk, visibleText } from "./model.mjs";
import { handoverPending, liveParts, msOf, relayWanted, transferInvolved, wrapUpFor } from "../../lib/transfers.mjs";
import { THE_CALLER, firstName, startsSentence } from "../../lib/names.mjs";

export const BAR_BUTTONS = [
  { name: "answer", icon: "phone", label: "Answer", pressed: null, event: "answer", className: "answer" },
  { name: "decline", icon: null, label: "Decline", pressed: null, event: "decline" },
  { name: "mute", icon: "mute", label: (b) => (b.pressed ? "Unmute" : "Mute"), pressed: true, event: "toggle_mute" },
  { name: "hold", icon: "hold", label: (b) => (b.pressed ? "Resume" : "Hold"), pressed: true, event: "toggle_hold" },
  { name: "keypad", icon: "dial", label: "Keypad", pressed: null, event: "toggle_keys" },
  { name: "transfer", icon: "transfer", label: "Transfer", pressed: null, event: "toggle_transfer" },
  { name: "hangup", icon: "phone", label: "Hang up", pressed: null, event: "hang_up", className: "hangup" },
  { name: "bring_everyone_in", icon: null, label: "Bring everyone in", pressed: null, event: "bring_everyone_in", className: "answer" },
  { name: "send", icon: null, label: "Send", pressed: null, event: "send", className: "answer" },
  { name: "go_back", icon: null, label: "Go back", pressed: null, event: "go_back" },
  { name: "leave", icon: null, label: "Leave", pressed: null, event: "leave" },
  { name: "cancel", icon: null, label: "Cancel", pressed: null, event: "cancel" },
  { name: "take", icon: null, label: "Take the caller", pressed: null, event: "take", className: "answer" },
  { name: "back", icon: null, label: "Back", pressed: null, event: "back", className: "answer" },
];
const BUTTONS = new Map(BAR_BUTTONS.map((row) => [row.name, row]));

function barButton(name, extra = {}) {
  const spec = BUTTONS.get(name);
  if (!spec) throw new Error(`bar: unknown button ${name}`);
  const pressed = spec.pressed ? Boolean(extra.pressed) : null;
  const raw = extra.label ?? spec.label;
  const button = { name, icon: spec.icon ?? null, label: typeof raw === "function" ? raw({ ...extra, pressed }) : raw, pressed, event: spec.event };
  const className = extra.className ?? spec.className;
  if (className) button.className = className;
  if (extra.shortcut) button.shortcut = extra.shortcut;
  if (extra.disabled !== undefined) button.disabled = Boolean(extra.disabled);
  if (extra.expanded !== undefined) button.expanded = Boolean(extra.expanded);
  if (extra.busy !== undefined) button.busy = Boolean(extra.busy);
  return button;
}

export function buttonLabel(button, pressed = button.pressed) {
  const label = BUTTONS.get(button.name)?.label;
  return typeof label === "function" ? label({ ...button, pressed }) : button.label ?? label ?? "";
}

function makeBar(f) {
  const buttons = f.buttons ?? [];
  const who = f.who ?? { name: "", sub: "" };
  return {
    kind: f.kind, tone: f.tone, state: f.state, hint: f.hint ?? "", hero: Boolean(f.hero), big: Boolean(f.big),
    timeStart: f.timeStart ?? null, timeEnd: f.timeEnd ?? null, who, actions: buttons.map((button) => button.name), buttons,
    facts: f.facts ?? [], timer: f.timer ?? null, today: f.today ?? [],
    showWho: f.showWho ?? Boolean(who.name), link: f.link ?? null, error: f.error ?? "", muted: Boolean(f.muted),
    reason: f.reason ?? "", track: f.track ?? null,
  };
}

function describeIdleBar({ d, page }) {
  const hero = page === "work";
  const { reason, live, agent, softphoneOn } = d;
  const { calls, minutes } = todayTalk(d.s?.calls, agent?.id);
  const today = agent
    ? [
        { label: "Calls today", value: String(calls.length) },
        { label: "Talk time", value: minutes + " min" },
      ]
    : [];
  const text =
    {
      "": live
        ? softphoneOn
          ? BROWSER_RING_SENTENCE
          : "Calls ring " + (formatStaffPhoneDisplay(agent?.endpoint_value) || "your saved phone")
        : "Practice calls are made up. No phone will ring.",
      "Set up phone": "No phone saved yet. Tell the person who installed this system.",
      "Phone in use": "Another agent is on a call with this phone",
      "Check setup": "The phone system isn't ready. Tell the person who installed this system.",
      "No agent assigned": "Ask an administrator to add you",
    }[reason] ?? (reasonText(reason) || "New callers go to other staff");
  return {
    ...makeBar({
      kind: "idle", tone: "idle", state: reason || "Ready", hint: "", hero, big: false, who: { name: "", sub: "" },
      facts: [], buttons: [], timer: null, today, showWho: false,
      link: ["Set up phone", "Check setup"].includes(reason) ? { href: "#setup", label: "Open Setup" } : null,
    }),
    stateTone: reason ? "held" : "live",
    text,
  };
}

function describeLiveBar({ d, page, held = false, holdBusy = false, tool = "" }) {
  const { stage: c, call, wrap, agent, s, reason, disabled, live, phone, softphoneOn } = d;
  const offered = !call && !wrap;
  const ringing = ["initiating", "agent_ringing"].includes(c.state);
  const connected = ["held", "bridged"].includes(c.state);
  const who = person(s, c);
  const tone = wrap ? "wrap" : offered ? "ringing" : c.state === "held" ? "held" : c.state === "bridged" ? "live" : "dialing";
  let hint;
  if (wrap) {
    hint = c.failure_reason ? "Call failed. Review the outcome." : c.state === "transferred" ? "Transferred. Choose an outcome to finish." : "Call ended. Choose an outcome to finish.";
  } else if (offered) hint = reasonText(reason) || reason || (ringing && softphoneOn ? "Answer in your browser" : "");
  else if (ringing) hint = live ? "Answer on your phone" : "Your sample phone answers automatically";
  else if (c.state === "transferring") hint = "Waiting for the destination to pick up";
  else hint = connected ? (softphoneOn ? phone?.gateMessage || "" : "") : softphoneOn ? "" : "Connecting";
  const shownState = callBarState(c, { offered, wrap: Boolean(wrap), softphone: softphoneOn });
  // In softphone mode mute lives on the browser phone (capture worklet and
  // relay); the server call record keeps its old field for the phone path.
  const muted = Boolean(call) && Boolean(softphoneOn ? phone?.muted : call.muted);
  const timer = { start: c.connected_at || c.queue_entered_at || c.created_at, end: wrap ? c.ended_at || c.updated_at : undefined, label: offered ? "Wait time " : "Call time " };
  const nowMs = Date.now();
  const enteredMs = msOf(c.queue_entered_at ?? c.created_at);
  const connectedMs = msOf(c.connected_at);
  const stoppedMs = wrap ? msOf(c.ended_at ?? c.updated_at) : msOf(c.ended_at);
  const waitedMs = enteredMs == null ? 0 : Math.max(0, (connectedMs ?? nowMs) - enteredMs);
  const talkingMs = connectedMs == null ? 0 : Math.max(0, (stoppedMs ?? nowMs) - connectedMs);
  const track = {
    waited: mmss(waitedMs), talking: mmss(talkingMs), waitedMs, talkingMs, baseMs: nowMs,
    waitingLive: enteredMs != null && connectedMs == null, talkingLive: connectedMs != null && stoppedMs == null,
  };
  const facts =
    page === "work"
      ? [
          ["Phone", visibleText(who.phone, { record: c, empty: "Withheld" })],
          ["Line", queueName(s, c)],
          ["Direction", c.direction === "inbound" ? "Inbound" : "Outbound"],
          c.direction === "inbound" && c.connected_at && ["Waited", elapsed(c.queue_entered_at || c.created_at, Date.parse(c.connected_at))],
          ["Previous calls", String(who.prior.length)],
        ].filter(Boolean).map(([label, value]) => ({ label, value }))
      : [];
  const transfersOn =
    d.state?.transfersEnabled !== false && d.state?.switches?.transfers !== false;
  const buttons = [];
  if (offered) {
    buttons.push(barButton("answer", { disabled: disabled || !!reason, shortcut: "A" }));
    if (c.offered_agent_id === agent.id) buttons.push(barButton("decline", { disabled, shortcut: "D" }));
  }
  if (call && connected) {
    buttons.push(
      barButton("mute", { disabled: disabled || (softphoneOn && !phone), pressed: Boolean(muted), shortcut: "M" }),
      barButton("hold", { disabled: disabled || holdBusy, pressed: Boolean(held), busy: Boolean(holdBusy), shortcut: "H" }),
      barButton("keypad", { expanded: tool === "keys" }),
    );
    if (transfersOn && d.allowed?.("callTransfer") !== false) {
      buttons.push(barButton("transfer", { expanded: tool === "transfer" }));
    }
  }
  if (call && ringing && c.direction === "inbound") buttons.push(barButton("decline", { disabled }));
  if (call) buttons.push(barButton("hangup", { disabled }));
  return makeBar({
    kind: "live", tone, state: shownState, hint, hero: page === "work", big: page === "work",
    timeStart: timer.start, timeEnd: timer.end ?? null, who: { name: who.name, sub: queueName(s, c) }, facts, buttons, timer,
    showWho: page !== "work",
    link: page !== "work" ? { href: "#work", label: wrap ? "Finish wrap-up" : "Open call" } : null,
    error: offered && d.error ? d.error : "", muted,
    reason: page === "work" && !who.ambiguous ? c.reason || "" : "",
    track,
  });
}

const isoOf = (value) => { const n = msOf(value); return n == null ? null : new Date(n).toISOString(); };
const mmss = (diff) => { const sec = Math.max(0, Math.floor(diff / 1000)); return `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`; };

function outcomeSub(part) {
  if (!part) return "Call ended";
  if (typeof part.preset === "string" && part.preset.startsWith("Passed to ")) return `Handed to ${part.preset.slice("Passed to ".length)}`;
  if (part.end_reason === "left" || part.preset === "Joined to help") return "Left the call";
  return "Call ended";
}

function transferIdleBar() {
  return makeBar({ kind: "transfer", tone: "idle", state: "No call", hint: "", hero: true, big: false, who: { name: "", sub: "" }, facts: [], buttons: [], timer: null, showWho: false });
}

// One screen per kind: the first matching row in SCREENS draws that screen.
function gateScreen(x) {
  return {
    screen: "gate", role: "owner", tone: "live", state: "Connected", hint: x.gateMessage || `Connecting you to ${x.callerFirstName}`,
    actions: ["mute", "hold", "keypad", ...(x.canTransfer ? ["transfer"] : []), "hangup"], timeStart: isoOf(x.openPart?.started_at ?? x.call.connected_at),
    gate: { v: x.gateV ?? x.phoneGateV ?? 1, userId: x.viewerId, transferId: x.tr?.id ?? null }, notesReadOnly: false,
  };
}
function takeScreen(x) {
  const { tr, callerFirstName, staffName } = x;
  return {
    screen: "take", role: "target", tone: "ringing", state: "Take the caller", hint: "", actions: ["take"], timeStart: isoOf(x.call.owner_lost_at),
    take: { button: "Take the caller", copy: `${staffName(tr.from)}’s screen dropped. ${startsSentence(callerFirstName)} is on hold. Take the caller to keep them with you.` },
  };
}
function offerScreen(x) {
  const { tr, fromName, offerInfo } = x;
  return {
    screen: "offer", role: "target", tone: "ringing", state: `${tr.kind === "bring_in" ? "Bring in" : "Transfer"} from ${fromName}`,
    hint: "", actions: ["answer", "decline"], timeStart: isoOf(tr.offered_at), asideTitle: "Before you answer", offer: offerInfo,
  };
}
function ownerLostScreen(x) {
  return { screen: "owner-lost", role: "sender", tone: "held", state: "Reconnecting", hint: "Waiting for your screen to come back", actions: ["back"], timeStart: isoOf(x.call.owner_lost_at) };
}
function handoverWaitScreen(x) {
  const state = `Handing over to ${x.tr.target.label}`;
  return { screen: "waiting", role: "sender", tone: "held", state, hint: `${startsSentence(x.callerFirstName)} hears them after they confirm`, actions: [], timeStart: isoOf(x.tr.answered_at), wait: { kind: "handover", state } };
}
function privateTalkScreen(x) {
  const { tr, isFrom, callerFirstName, staffName, offerInfo, canBringIn } = x;
  const ownerView = isFrom;
  const partnerLabel = ownerView ? (tr.target?.kind === "outside" ? fmt(tr.target.id) : staffName(tr.target.id)) : staffName(tr.from);
  const outside = tr.target?.kind === "outside" ? { phase: "consult", number: fmt(tr.target.id), legId: tr.outside_leg_id, transferId: tr.id } : null;
  const canBringEveryone = ownerView && tr.target?.kind === "agent" && canBringIn && tr.kind === "talk_first";
  return {
    screen: "private-talk", role: ownerView ? "owner" : "target", tone: "held", state: `Private talk with ${partnerLabel}`,
    hint: `${startsSentence(callerFirstName)} can’t hear you`,
    actions: ownerView ? ["mute", ...(canBringEveryone ? ["bring_everyone_in"] : []), "send", "go_back"] : ["mute", "leave"],
    timeStart: isoOf(tr.answered_at ?? tr.offered_at), notesReadOnly: !ownerView, offer: offerInfo, ...(outside ? { outside } : {}),
    privateTalk: {
      isOwner: ownerView,
      bringEveryoneLabel: canBringEveryone ? `Bring ${callerFirstName} in` : null,
      sendLabel: ownerView ? (tr.target?.kind === "outside" ? "Send to outside" : `Send to ${firstName(staffName(tr.target.id))}`) : null,
      goBackLabel: ownerView ? `Go back to ${callerFirstName}` : null,
    },
  };
}
function lineDialingScreen(x) {
  const { tr, openPart, call } = x;
  return { screen: "line-dialing", role: "owner", tone: "live", state: "Connected", hint: `Sending to ${tr.target.label}`, actions: ["mute", "hold", "cancel"], timeStart: isoOf(openPart?.started_at ?? call.connected_at), notesReadOnly: false };
}
function outsideDialingScreen(x) {
  const { tr, callerFirstName, openPart } = x;
  const display = fmt(tr.target.id);
  const answered = Boolean(tr.outside_answered);
  return {
    screen: answered ? "outside-waiting" : "outside-dialing", role: "owner", tone: "held",
    state: answered ? `Waiting for ${display}` : `Calling ${display}`,
    hint: answered ? "Listening for a voice or voicemail" : `${startsSentence(callerFirstName)} is on hold`, actions: ["cancel"],
    timeStart: isoOf(tr.answered_at ?? openPart?.started_at), notesReadOnly: false,
    outside: { phase: answered ? "answered" : "dialing", number: display, legId: tr.outside_leg_id, transferId: tr.id },
  };
}
function outsideWaitScreen(x) {
  return { screen: "waiting", role: "sender", tone: "held", state: "Sending to outside", hint: `${startsSentence(x.callerFirstName)} is being connected`, actions: [], timeStart: isoOf(x.call.outside_live_at), wait: { kind: "outside", state: "Sending to outside" } };
}
function agentWaitScreen(x) {
  const { tr, callerFirstName, staffName } = x;
  const label = tr.target.label ?? staffName(tr.target.id);
  let state, hint;
  if (tr.kind === "bring_in") {
    state = tr.state === "offering" ? `Bringing in ${label}` : `Waiting for ${label} to join`;
    hint = `${startsSentence(callerFirstName)} is still with you`;
  } else if (tr.kind === "send_straight") {
    state = `Ringing ${label}`;
    hint = `${startsSentence(callerFirstName)} is on hold`;
  } else {
    state = tr.state === "offering" ? `Asking ${label}` : `Waiting for ${label}`;
    hint = `${startsSentence(callerFirstName)} is on hold`;
  }
  return { screen: "waiting", role: "sender", tone: "held", state, hint, actions: ["cancel"], timeStart: isoOf(tr.offered_at), wait: { kind: tr.kind === "bring_in" ? "bring-in" : "offer", state } };
}
function joiningScreen(x) {
  return { screen: "joining", role: x.call.agent_id === x.viewerId ? "owner" : "colleague", tone: "dialing", state: "Connecting", hint: `Joining ${x.callerFirstName}`, actions: ["leave"], timeStart: isoOf(x.tr?.answered_at) };
}
function liveScreen(x) {
  const { call, openPart, viewerId, callStartMs } = x;
  const othersLive = liveParts(call).some((p) => p.agent_id !== viewerId);
  const partStart = msOf(openPart?.started_at);
  const reportedLive = x.gateMessage || (x.screenMessage === LIVE_MESSAGE ? LIVE_MESSAGE : "");
  return {
    screen: othersLive ? "three-way" : "live", role: "owner", tone: "live", state: "Connected",
    hint: reportedLive || (partStart != null && partStart > callStartMs ? LIVE_MESSAGE : ""),
    actions: othersLive ? ["mute", "hold", "leave", "hangup"] : ["mute", "hold", "keypad", ...(x.canTransfer ? ["transfer"] : []), "hangup"],
    timeStart: isoOf(openPart?.started_at ?? call.connected_at), notesReadOnly: false,
  };
}
function colleagueScreen(x) {
  return { screen: "three-way", role: "colleague", tone: "live", state: "Connected", hint: "", actions: ["mute", "leave"], timeStart: isoOf(x.openPart.started_at), notesReadOnly: true };
}
function wrapUpScreen(x) {
  const { wp, parts } = x;
  const part = parts.find((p) => p.id === wp.partId) ?? null;
  const preset = wp.preset ?? null;
  const hint = preset ? `${preset} · ready to save` : "Not recorded · choose an outcome";
  return {
    screen: "wrap-up", role: "owner", tone: "wrap", state: "Wrap-up", hint, actions: [], whoSub: outcomeSub(part),
    timeStart: isoOf(wp.endedAt), timeEnd: null, notesReadOnly: false,
    wrap: {
      partId: wp.partId, preset, selected: preset, hint,
      options: preset ? [preset, ...OUTCOMES.filter((o) => o !== preset)] : [...OUTCOMES],
      draftHint: WRAP_DRAFT_HINT, startedAt: wp.startedAt, endedAt: wp.endedAt,
    },
  };
}
function savedOrObserverScreen(x) {
  const { parts, viewerId, isInvolved, call, staffName } = x;
  const saved =
    [...parts]
      .filter((p) => p.agent_id === viewerId && p.ended_at != null && p.outcome != null)
      .sort((a, b) => (msOf(b.ended_at) ?? 0) - (msOf(a.ended_at) ?? 0) || (b.seq || 0) - (a.seq || 0))[0] ?? null;
  if (saved) {
    return {
      screen: "done", role: "owner", tone: "wrap", state: "Outcome saved", hint: "", actions: [], whoSub: outcomeSub(saved),
      timeStart: isoOf(saved.ended_at), timeEnd: isoOf(saved.recorded_at),
      done: { partId: saved.id, outcome: saved.outcome, recordedAt: saved.recorded_at ?? null, message: `Outcome saved: ${saved.outcome}. You’re free for the next call.` },
    };
  }
  if (!isInvolved) return { screen: "observer", role: "observer", tone: "idle", state: "On a call", hint: call.agent_id ? `With ${staffName(call.agent_id)}` : "", actions: [] };
  return { screen: "observer", role: "observer", tone: "idle", state: "On a call", actions: [] };
}

const SCREENS = [
  [(x) => x.isGate, gateScreen],
  [(x) => x.tr && x.tr.target?.kind === "agent" && x.isTarget && x.tr.state === "owner_lost", takeScreen],
  [(x) => x.tr && x.tr.target?.kind === "agent" && x.isTarget && x.tr.state === "offering", offerScreen],
  [(x) => x.call.owner_lost_at != null && (x.isFrom || x.inLost) && !(x.tr && x.tr.state === "owner_lost" && x.isTarget), ownerLostScreen],
  [(x) => x.tr && x.pendingHandover && x.isFrom, handoverWaitScreen],
  [(x) => x.tr && x.tr.state === "consulting" && (x.isFrom || x.isTarget), privateTalkScreen],
  [(x) => x.tr && x.tr.target?.kind === "line" && x.tr.state === "dialing" && x.isFrom, lineDialingScreen],
  [(x) => x.tr && x.tr.target?.kind === "outside" && x.tr.state === "dialing" && x.isFrom, outsideDialingScreen],
  [(x) => x.tr && x.tr.target?.kind === "outside" && x.tr.state === "outside_live" && !x.tr.handed_off_at && x.isFrom, outsideWaitScreen],
  [(x) => x.tr && x.tr.target?.kind === "agent" && x.isFrom && ["offering", "accepting"].includes(x.tr.state) && !x.pendingHandover, agentWaitScreen],
  [(x) => (x.call.joining && x.call.joining.agentId === x.viewerId) || (x.tr && x.tr.target?.kind === "agent" && x.isTarget && x.tr.state === "accepting" && !x.pendingHandover) || (x.tr && x.pendingHandover && x.isTarget && !x.isGate), joiningScreen],
  [(x) => x.call.state !== "ended" && x.call.agent_id === x.viewerId, liveScreen],
  [(x) => x.call.state !== "ended" && x.openPart && x.openPart.role !== "owner", colleagueScreen],
  [(x) => x.wp && !(x.call.state !== "ended" && x.call.agent_id === x.viewerId), wrapUpScreen],
];

function describeTransfer({ call, staff = [], lines = [], presence = {}, viewerId, now, gateV, gateMessage, screenMessage, phone = null, panel = null, allowed = null } = {}) {
  const reportedGate = gateMessage ?? phone?.gateMessage ?? "";
  const reportedScreen = screenMessage ?? phone?.screenMessage ?? "";
  const staffList = Array.isArray(staff) ? staff : [];
  const staffById = new Map(staffList.map((s) => [s.agentId, s]));
  const viewerRow = staffById.get(viewerId);
  const viewer = { id: viewerId, name: viewerRow?.name ?? viewerId ?? "", job: viewerRow?.role ?? "" };
  if (!call) {
    return {
      bar: transferIdleBar(), screen: "idle", role: "none", viewer, caller: null, waited: "", callStartMs: 0,
      notesReadOnly: true, asideTitle: "", gate: null, offer: null, privateTalk: null, outside: null, take: null,
      wait: null, wrap: null, done: null, facts: [],
    };
  }
  const staffName = (id) => staffById.get(id)?.name ?? id ?? "";
  const staffRole = (id) => staffById.get(id)?.role ?? "";
  const lineName = (id) => (Array.isArray(lines) ? lines : []).find((l) => l.id === id)?.name ?? "";
  const parts = Array.isArray(call.parts) ? call.parts : [];
  const tr = call.transfer ?? null;
  const rel = relayWanted(call);
  const nowMs = msOf(now) ?? 0;
  const callerLabel = visibleText(call.caller_label ?? "", { record: call, mode: "caller" });
  const callerName = callerLabel ||
    visibleText(call.caller_number ?? "", { record: call, mode: "caller" }) ||
    "Caller";
  const callerFirstName = firstName(callerName);
  const dirRaw = String(call.direction ?? "").toLowerCase();
  const direction = dirRaw === "inbound" ? "Inbound" : dirRaw === "outbound" ? "Outbound" : "";
  const queue = lineName(call.queue_id) || call.queue_id || "";
  const caller = {
    name: callerName, firstName: callerFirstName, phone: visibleText(call.caller_number ?? "", { record: call }), queueName: queue, direction,
    previousCalls: call.previous_calls ?? 0, reason: visibleText(call.reason ?? "", { record: call }), notes: call.notes ?? "",
    waitingSince: call.queue_entered_at ?? null, startedAt: call.connected_at ?? call.created_at ?? null,
  };
  const callStartRaw = call.connected_at ?? call.created_at ?? parts[0]?.started_at ?? now;
  const callStartMs = msOf(callStartRaw) ?? nowMs;
  const waitedMs = msOf(call.queue_entered_at) == null ? 0 : Math.max(0, nowMs - msOf(call.queue_entered_at));
  const waited = mmss(waitedMs);
  const facts = [
    { label: "Phone", value: caller.phone }, { label: "Line", value: caller.queueName },
    { label: "Direction", value: caller.direction }, { label: "Previous calls", value: String(caller.previousCalls) },
  ];
  const openPart = [...parts].reverse().find((p) => p.agent_id === viewerId && p.ended_at == null) ?? null;
  const wp = wrapUpFor(call, viewerId);
  const targetAgentId = tr && tr.target?.kind === "agent" ? tr.target.id : null;
  const isTarget = targetAgentId === viewerId;
  const isFrom = tr?.from === viewerId;
  const lostCandidates = Array.isArray(call.owner_lost_candidates) ? call.owner_lost_candidates : [];
  const inLost = lostCandidates.some((c) => (c.agentId ?? c.id) === viewerId);
  const isGate =
    Array.isArray(call.gate_staff) && call.gate_staff.includes(viewerId) && rel.talk.includes(viewerId) &&
    (call.agent_id === viewerId || Boolean(openPart));
  const pendingHandover = handoverPending(call);
  const isInvolved = transferInvolved(call, viewerId);
  const fromId = tr?.from ?? null;
  const fromName = fromId ? staffName(fromId) : "";
  const offerInfo = tr
    ? {
        fromId, fromName, fromRole: staffRole(fromId),
        title: tr.kind === "bring_in" ? `Why ${firstName(fromName)} is bringing you in` : `Why ${firstName(fromName)} is sending ${callerFirstName === THE_CALLER ? "this caller" : callerFirstName}`,
        notesLabel: "Notes so far",
      }
    : null;
  const x = { call, parts, tr, viewerId, gateV, gateMessage: reportedGate, screenMessage: reportedScreen, phoneGateV: phone?.gateV ?? null, callerFirstName, openPart, wp, isFrom, isTarget, isGate, inLost, pendingHandover, isInvolved, callStartMs, fromName, offerInfo, staffName, canTransfer: allowed?.("callTransfer") !== false, canBringIn: allowed?.("callBringIn") !== false };
  const base = {
    screen: "observer", role: "observer", tone: "idle", state: "On a call", hint: "", actions: [], timeStart: null,
    timeEnd: null, whoSub: queue, notesReadOnly: true, asideTitle: "On this call", gate: null, offer: null,
    privateTalk: null, outside: null, take: null, wait: null, wrap: null, done: null,
  };
  const hit = SCREENS.find(([when]) => when(x));
  const view = { ...base, ...(hit ? hit[1](x) : savedOrObserverScreen(x)) };
  const { screen, role, tone, state, hint, actions, timeStart, timeEnd, whoSub, notesReadOnly, asideTitle, gate, offer, privateTalk, outside, take, wait, wrap, done } = view;
  const panelOpen = ["transfer", "outside", "keys"].includes(panel);
  const hero = (screen === "live" || screen === "gate") && panelOpen ? false : true;
  const bigFlag = ["wrap-up", "done", "observer", "idle"].includes(screen) ? false : !((screen === "live" || screen === "gate") && panelOpen);
  const buttonFor = (name) => {
    if (name === "bring_everyone_in") return barButton("bring_everyone_in", { label: privateTalk?.bringEveryoneLabel ?? "Bring everyone in" });
    if (name === "send") return barButton("send", { label: privateTalk?.sendLabel ?? "Send" });
    if (name === "go_back") return barButton("go_back", { label: privateTalk?.goBackLabel ?? "Go back" });
    if (name === "take") return barButton("take", { label: take?.button ?? "Take the caller" });
    if (name === "mute") return barButton("mute", { shortcut: "M" });
    return barButton(name);
  };
  const buttons = actions.map(buttonFor);
  const who = { name: caller.name, sub: whoSub };
  const bar = makeBar({
    kind: "transfer", tone, state, hint, hero, big: bigFlag, timeStart, timeEnd, who, facts, buttons,
    timer: timeStart ? { start: timeStart, end: timeEnd, label: null } : null,
    showWho: Boolean(caller.name), link: null, error: "", muted: false,
  });
  return { bar, screen, role, viewer, caller, waited, callStartMs, notesReadOnly, asideTitle, gate, offer, privateTalk, outside, take, wait, wrap, done, facts };
}

export function describeBar(input = {}) {
  if (input.kind === "live") return describeLiveBar(input);
  if (input.kind === "idle") return describeIdleBar(input);
  if (input.kind === "transfer") return describeTransfer(input).bar;
  throw new Error(`describeBar: unknown kind ${input.kind}`);
}

export { describeTransfer };
