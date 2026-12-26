import { formatPhoneDisplay, readDialInput } from "../../lib/phone.mjs";
import {
  HANGUP_MAYBE_CONNECTED_MESSAGE,
  HANGUP_RETRYING_MESSAGE,
} from "../../lib/refusal-messages.mjs";
import {
  OPEN_CALL_STATES,
  callStateLabel,
  finished,
  needsWrap,
} from "../../lib/ui-state.mjs";
export { needsWrap };
export const BROWSER_RING_SENTENCE = "Calls ring here in your browser.";
export const active = (c) => OPEN_CALL_STATES.includes(c.state);
// Calls whose hang-up Telnyx refused or never answered: staff see plain words
// and a Hang up button until Telnyx confirms the leg ended.
export function possiblyOpenCalls(s, agentId) {
  const raw = s?.calls;
  const list = Array.isArray(raw) ? raw : raw ? [raw] : [];
  return list.filter((call) => {
    if (!call || call.hangup_possibly_open !== true) return false;
    if (!agentId) return true;
    const owner = call.agent_id ?? call.offered_agent_id ?? null;
    return !owner || owner === agentId;
  });
}
// Plain words for a hang-up Telnyx refused or never answered. The first round
// stays quiet; a fresh round says it is trying again, and a failed round says
// the caller may still be connected.
export function hangupNotice(call) {
  if (!call || call.hangup_possibly_open !== true) return null;
  if (call.hangup_retrying === true) {
    return { status: "retrying", message: HANGUP_RETRYING_MESSAGE, retry: true };
  }
  return { status: "failed", message: HANGUP_MAYBE_CONNECTED_MESSAGE, retry: true };
}
export const oldest = (a, b) =>
  Date.parse(a.created_at) - Date.parse(b.created_at);
// Calls that finished today for one person, shared by Today bars and the
// idle header counts so both read the same records.
export function todayTalk(calls, agentId, now = new Date()) {
  const day = new Date(now).toDateString();
  const list = (Array.isArray(calls) ? calls : [])
    .filter(
      (c) =>
        c.agent_id === agentId &&
        c.connected_at &&
        c.ended_at &&
        new Date(c.created_at).toDateString() === day,
    )
    .sort(oldest);
  const span = (c) =>
    Math.max(0, Date.parse(c.ended_at) - Date.parse(c.connected_at));
  const totalMs = list.reduce((sum, c) => sum + span(c), 0);
  return {
    calls: list,
    totalMs,
    minutes: totalMs > 0 ? Math.max(1, Math.round(totalMs / 60000)) : 0,
    span,
  };
}
export const AGENT_STORAGE_KEY = "cc-agent";
export const OUTCOMES = [
  "Resolved",
  "Follow-up needed",
  "Callback scheduled",
  "Transferred",
  "Unwanted call",
  "No answer",
];
export const WRAP_DRAFT_HINT =
  "Saved as you type. Leave out sensitive details.";
export function savedAgentId(storage, staff) {
  try {
    const raw = storage?.getItem?.(AGENT_STORAGE_KEY) || "";
    return raw && (staff ?? []).some((a) => a.id === raw) ? raw : "";
  } catch {
    return "";
  }
}
// One wording for a call in Recent calls and History: the words and their
// color. A callback asker, someone who left while waiting, and a caller who
// met a closed or full line are plain outcomes, not failures.
export function callWords(c) {
  if (c.disposition === "Callback requested") {
    return { text: "Asked for a call back", tone: "" };
  }
  if (
    c.state === "ended" &&
    c.direction === "inbound" &&
    !c.connected_at &&
    !c.disposition &&
    !c.callback_id
  ) {
    if (c.queue_id) return { text: "Left while waiting", tone: "" };
    if (c.line_id) {
      return {
        text: c.line_result === "line_full" ? "Line full" : "Line closed",
        tone: "",
      };
    }
  }
  return {
    text: c.failure_reason
      ? "Failed"
      : c.control_state?.hold === "pending"
        ? c.state === "held"
          ? "Resuming..."
          : "Placing on hold..."
        : c.disposition
          ? c.disposition
          : c.state === "ivr"
            ? "In menu"
            : c.state === "agent_answered"
              ? "Waiting for bridge"
              : callStateLabel(c),
    tone: c.failure_reason
      ? "alert"
      : c.state === "bridged"
        ? "live"
        : ["held", "queued"].includes(c.state)
          ? "held"
          : active(c)
            ? "ringing"
            : "",
  };
}
export const label = (c) => callWords(c).text;
export const tone = (c) => callWords(c).tone;
// What the call bar says at the top of the call. In softphone mode an answered
// inbound call is still connecting until its sound stream comes up, and an
// outgoing call is still calling until the customer picks up.
export function callBarState(c, { offered = false, wrap = false, softphone = false } = {}) {
  if (wrap) return "Wrap-up";
  if (offered) return "Incoming call";
  if (softphone && c) {
    if (c.state === "agent_answered") return "Connecting";
    if (
      c.direction === "outbound" &&
      ["initiating", "customer_dialing"].includes(c.state)
    )
      return "Calling";
  }
  return label(c);
}
export const queueName = (s, c) =>
  s.queues.find((q) => q.id === c?.queue_id)?.name || "Direct call";
// The sidebar Waiting list shows the first few rows and points to the full order.
export function waitingPreview(waiting, limit = 5) {
  const rows = waiting.slice(0, limit);
  return { rows, more: Math.max(0, waiting.length - rows.length) };
}
export const failedEndpoints = (s, callId) =>
  new Set(
    (s.legs ?? [])
      .filter(
        (l) =>
          l.work_item_id === callId &&
          l.leg_role === "agent" &&
          l.state === "ended",
      )
      .map((l) => String(l.endpoint_value ?? "").trim())
      .filter(Boolean),
  );
export const phoneFailedFor = (s, c, agent) =>
  Boolean(agent?.endpoint_value) &&
  !c?.connected_at &&
  failedEndpoints(s, c.id).has(String(agent.endpoint_value).trim());
export const number = (c) =>
  c?.direction === "outbound" ? c.destination_number : c?.caller_number;

const REDACTED = "[redacted]";
const HIDDEN_WORD = "Number hidden";
const REMOVED_WORD = "Number removed";
const CALLBACK_HIDDEN = "Number shows once you call back";

function retentionRemoved(record) {
  if (!record || typeof record !== "object") return false;
  if (Object.hasOwn(record, "destination_number")) {
    return record.destination_number === REDACTED;
  }
  if (Object.hasOwn(record, "phone") && Object.hasOwn(record, "status")) {
    return record.reason === REDACTED ||
      ["completed", "cancelled"].includes(record.status);
  }
  return false;
}

// One place that turns the server's [redacted] marker into plain words for
// staff. Privacy-hidden numbers stay hidden; retention-erased ones are removed.
export function visibleText(value, options = {}) {
  const { record = null, mode = "number", removed = false, empty = "" } = options;
  const raw = String(value ?? "").trim();
  if (!raw) return empty;
  if (raw.includes(REDACTED)) {
    const word = removed || retentionRemoved(record)
      ? REMOVED_WORD
      : mode === "callback"
        ? CALLBACK_HIDDEN
        : mode === "caller"
          ? "Caller"
          : HIDDEN_WORD;
    return raw.split(REDACTED).join(word);
  }
  return formatPhoneDisplay(raw);
}
export function valid(raw, live, phoneOnly = false) {
  const read = readDialInput(raw, { live, phoneOnly });
  if (read.kind !== "ready") return "";
  return read.number;
}
// Why the browser phone blocks taking or making a call right now. The phone
// shows "ready" only after the site has confirmed it, so a slow site shows
// "Starting phone" instead of a Call that quietly does nothing.
export function phoneReason(phone) {
  if (!phone) return "";
  const status = phone.status || "";
  if (status === "ready" && phone.ready === false) return "Starting phone";
  if (status === "starting") return "Starting phone";
  if (status === "idle") return "Start phone";
  if (status === "mic-blocked") return "Microphone blocked";
  if (status === "no-mic") return "No microphone";
  if (status === "other-tab") return "Phone in another tab";
  if (status === "reconnecting") return "Phone reconnecting";
  if (status === "return") return "Return to call";
  return "";
}

// One plain sentence staff can act on for a blocked reason.
export function reasonText(reason) {
  return (
    {
      "Starting phone": "The phone is starting. Try again in a moment.",
      "Start phone": "Start your phone to make calls.",
      "Microphone blocked":
        "Allow the microphone in your browser, then start the phone again.",
      "No microphone":
        "Connect a microphone or headset, then start the phone again.",
      "Phone in another tab":
        "Your phone is open in another tab. Choose Use it here.",
      "Phone reconnecting": "The phone is reconnecting. Try again in a moment.",
      "Return to call":
        "Your call is still open. Choose Return to call in the header.",
    }[reason] || ""
  );
}
// The short Availability warning when the person is Available but this tab's
// browser phone has not been started.
export function showPhoneOffNotice(agent, phone, softphoneOn) {
  return Boolean(
    softphoneOn &&
      agent?.status === "Available" &&
      phoneReason(phone) === "Start phone",
  );
}

export function desk(state, id, phone, options = {}) {
  const s = state.snapshot;
  const staff = s.agents.filter((a) => a.kind !== "clinician");
  const agent =
    staff.find((a) => a.id === id) ||
    (options.noFallback
      ? null
      : staff.find((a) => s.calls.some((c) => c.agent_id === a.id && active(c))) ||
        staff.find((a) =>
          s.calls.some((c) => c.agent_id === a.id && needsWrap(c)),
        ) ||
        staff[0]);
  const softphone = Boolean(state.softphone?.enabled);
  const matches = (c) => agent?.skills?.some((k) => k.skill === c.skill);
  const answerable = (c) =>
    matches(c) && (softphone || !phoneFailedFor(s, c, agent));
  // In softphone mode an incoming offer is already assigned to the person and
  // rings as agent_ringing with a browser staff leg. It is the offer, not
  // their active call. The old staff-phone path is unchanged.
  const browserOffer = (c) =>
    softphone && c.state === "agent_ringing" && c.agent_id === agent?.id;
  const ringingOffer = s.calls.find((c) => browserOffer(c) && answerable(c));
  const mine = s.calls.filter(
    (c) => c.agent_id === agent?.id && !browserOffer(c),
  );
  const call = mine.find(active),
    wrap = mine.find(needsWrap);
  const waiting = s.calls.filter((c) => c.state === "queued").sort(oldest);
  const skippedByMe = (c) =>
    (c.declined_agent_ids ?? []).includes(agent?.id) ||
    (c.avoid_agent_ids ?? []).includes(agent?.id);
  const offer =
    ringingOffer ||
    waiting.find(
      (c) =>
        c.offered_agent_id === agent?.id &&
        !skippedByMe(c) &&
        answerable(c),
    ) ||
    (softphone
      ? undefined
      : waiting.find(
          (c) => !c.offered_agent_id && !skippedByMe(c) && answerable(c),
        ));
  const live = state.mode === "live";
  const shared = s.calls.some(
    (c) =>
      active(c) &&
      staff.some(
        (a) =>
          a.id === c.agent_id && a.endpoint_value === agent?.endpoint_value,
      ),
  );
  const phoneBlock = softphone ? phoneReason(phone) : "";
  const reason = !agent
    ? "No agent assigned"
    : call
      ? "Call in progress"
      : wrap
        ? "Finish wrap-up"
        : ringingOffer
          ? softphone && live && !state.liveReady
            ? "Check setup"
            : phoneBlock
          : agent.status !== "Available"
            ? agent.status
            : softphone
              ? live && !state.liveReady
                ? "Check setup"
                : phoneBlock
              : !valid(agent.endpoint_value, live)
                ? "Set up phone"
                : shared
                  ? "Phone in use"
                  : live && !state.liveReady
                    ? "Check setup"
                    : "";
  return {
    s,
    agent,
    staff,
    call,
    wrap,
    waiting,
    offer,
    live,
    softphone,
    reason,
    stage: call || wrap || offer,
  };
}
// The workspace phone joins a live call when its target changes or after a
// fresh takeover, but not right after the phone itself heard that call end.
export function shouldJoinPhoneCall({
  status,
  callId,
  target,
  previousTarget,
  lastClose,
}) {
  if (!target) return false;
  if (status !== "ready" || callId === target) return false;
  return !(previousTarget === target && lastClose);
}
export function elapsed(start, end) {
  const sec =
    Math.max(0, Math.floor(((end || Date.now()) - Date.parse(start)) / 1000)) ||
    0;
  return [Math.floor(sec / 60), sec % 60]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}
// A number shared by several contacts must never be shown as one person.
export function person(s, c) {
  const phone = number(c);
  const hidden = String(phone ?? "").includes(REDACTED);
  const same = hidden ? [] : s.contacts.filter((k) => k.number === phone);
  const ambiguous =
    same.length > 1 ||
    (!!c.contact_id && !same.some((k) => k.id === c.contact_id));
  return {
    phone,
    ambiguous,
    name: ambiguous
      ? "Multiple matches"
      : visibleText(c.caller_label ?? "", { record: c, mode: "caller", empty: "Unknown caller" }),
    prior:
      ambiguous || !c.contact_id
        ? []
        : s.calls.filter(
            (x) =>
              x.id !== c.id && x.contact_id === c.contact_id && x.disposition,
          ),
    callbacks:
      ambiguous || !phone || hidden
        ? []
        : s.callbacks.filter(
            (x) =>
              x.phone === phone && ["pending", "calling"].includes(x.status),
          ),
  };
}
// Local time in the browser's zone, as Recent calls shows it. A time on
// another day carries the short date. `now` lets previews and tests keep the
// one-day check stable.
export function when(value, now = new Date()) {
  const date = new Date(value);
  const ref = now instanceof Date ? now : new Date(now);
  if (!Number.isFinite(date.getTime())) return "—";
  const time = date.toLocaleTimeString([], {
    hour: "numeric",
    minute: "2-digit",
  });
  return Number.isFinite(ref.getTime()) &&
    date.toDateString() === ref.toDateString()
    ? time
    : date.toLocaleDateString([], { month: "short", day: "numeric" }) +
        ", " +
        time;
}

