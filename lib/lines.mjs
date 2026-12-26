// Busy lines and callbacks: plain functions only.
// No storage, network, timers or Date.now(). Callers pass `now` (epoch ms).
// Every transition returns { state, changed, changes, commands, events }.

import { withinBusinessHours, nextOpeningTime, isE164 } from "./routing.mjs";
import { busyLinesEnabled, callbacksEnabled } from "./access.mjs";
import { engagedIds } from "./supervision.mjs";
import { isNormalUsDigits } from "./phone.mjs";

export { isNormalUsDigits };

// Caller clip ids and the exact words each clip speaks: one list for the menu,
// busy lines and callbacks. Words follow .build/design/lines/screens.html.
// Real voices are recorded once before release; scripts/make-clips.mjs makes
// local Mac say stand-ins only.
export const CLIPS = Object.freeze({
  position_1: "You are number 1 in line.",
  position_2: "You are number 2 in line.",
  position_3: "You are number 3 in line.",
  position_4: "You are number 4 in line.",
  position_5: "You are number 5 in line.",
  position_6: "You are number 6 in line.",
  position_7: "You are number 7 in line.",
  position_8: "You are number 8 in line.",
  position_9: "You are number 9 in line.",
  position_10: "You are number 10 in line.",
  position_11: "You are number 11 in line.",
  position_12: "You are number 12 in line.",
  position_13: "You are number 13 in line.",
  position_14: "You are number 14 in line.",
  position_15: "You are number 15 in line.",
  position_16: "You are number 16 in line.",
  position_17: "You are number 17 in line.",
  position_18: "You are number 18 in line.",
  position_19: "You are number 19 in line.",
  position_20: "You are number 20 in line.",

  callback_offer: "To ask for a call back, press 1.",
  type_number_offer: "Press 1 to type a number for a call back.",
  callback_already: "We already have a call back for this number.",
  callback_hangup_ask: "Please hang up now to receive your call back.",
  callback_confirm: "We will call you back at the number you are calling from.",
  callback_confirm_prompt: "Press 1 to accept. Press 2 to try again.",
  type_number_prompt: "Enter the number you would like us to call, then press pound.",
  number_not_ok: "That number is not valid. Please try again.",
  closing: "Thank you for calling. Goodbye.",
  after_hours: "Our office is currently closed.",
  line_full: "Our line is full right now.",
  no_staff: "No one is signed in to take your call right now.",
  no_staff_offer:
    "No one is signed in to take your call right now. To ask for a call back, press 1.",
  no_staff_type_offer:
    "No one is signed in to take your call right now. Press 1 to type a number for a call back.",
  overflow_notice:
    "Your wait is longer than expected. We are moving you to another line.",
  apology: "We are sorry for the wait.",

  "0": "Zero",
  "1": "One",
  "2": "Two",
  "3": "Three",
  "4": "Four",
  "5": "Five",
  "6": "Six",
  "7": "Seven",
  "8": "Eight",
  "9": "Nine",
});

export const CLIP_IDS = Object.freeze(Object.keys(CLIPS));

export function clipWords(id) {
  return CLIPS[id] ?? null;
}

// One table for CC_BUSY_LINES. Off keeps the rules live f3679c9 already had
// (key 4 callback, "1234" valid digits, closed-hours greeting, max_wait_seconds
// overflow with the overflow line). On adds the new busy-lines rules: per-line
// limits (closed/full lines), the call back offer while waiting, typed
// numbers, callback retries and line management screens.
export const DEFAULT_MAX_WAIT_S = 600;

export const LINE_RULES = Object.freeze({
  menuCallbackKey: { off: true, on: true },
  validDigits: { off: "1234", on: "1234" },
  afterHoursGreeting: { off: true, on: true },
  afterHoursDefault: {
    off:
      "Our office is currently closed. Press 4 to request a callback, or stay on the line for the next available team member.",
    on: CLIPS.after_hours,
  },
  engineRoutesLines: { off: true, on: false },
  maxWaitOverflow: { off: "live", on: "busy" },
  overflowDefaultMaxWait: { off: null, on: DEFAULT_MAX_WAIT_S },
  lineLimits: { off: false, on: true },
  waitingCallbackKey: { off: false, on: true },
  typedNumber: { off: false, on: true },
  callbackRetries: { off: false, on: true },
  callbackOrdering: { off: false, on: true },
  waitingClips: { off: false, on: true },
  lineManagement: { off: false, on: true },
});

const CALLBACK_RULES = new Set([
  "waitingCallbackKey",
  "typedNumber",
  "callbackRetries",
  "callbackOrdering",
]);

export function lineRule(name, env) {
  const row = LINE_RULES[name];
  if (!row) throw new Error(`Unknown line rule ${name}`);
  if (!busyLinesEnabled(env)) return row.off;
  if (CALLBACK_RULES.has(name) && !callbacksEnabled(env)) return row.off;
  return row.on;
}

export const FIRST_CLIP_DELAY_MS = 10000;
export const REPEAT_POSITION_MS = 15000;
export const OFFER_EVERY_MS = 60000;
export const SKIP_AFTER_DECLINE_MS = 120000;
export const CALLBACK_RETRY_MS = 300000;
export const CALLBACK_ANSWER_MS = 25000;
export const MAX_ATTEMPTS = 3;
export const TYPE_SILENCE_MS = 8000;
export const TYPE_TRIES_MAX = 2;

const clone = (value) => structuredClone(value);
const iso = (ms) => new Date(ms).toISOString();

function toMs(value) {
  const ms = typeof value === "number" ? value
    : value instanceof Date ? value.getTime()
    : typeof value === "string" && value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}
function requireNow(value) {
  const ms = toMs(value);
  if (ms == null) throw new Error("lines: a clock time (now) is required");
  return ms;
}

const ok = (state, changes = [], commands = [], events = [], extra = {}) => ({
  state, changed: true, changes, commands, events, ...extra,
});
const unchanged = (state, extra = {}) => ({
  state, changed: false, changes: [], commands: [], events: [], ...extra,
});
const one = (state, kind, id, commands = [], events = [], extra = {}) =>
  ok(state, [{ kind, id }], commands, events, extra);

function newChanges() {
  const list = [];
  const seen = new Set();
  return {
    list,
    add(kind, id) {
      const key = `${kind}:${id}`;
      if (!seen.has(key)) { seen.add(key); list.push({ kind, id }); }
    },
  };
}

const findLine = (state, lineId) =>
  lineId ? (state.lines ?? state.queues ?? []).find((line) => line.id === lineId) ?? null : null;
const callById = (state, callId) => (state.calls ?? []).find((call) => call.id === callId) ?? null;
const callbackById = (state, callbackId) =>
  (state.callbacks ?? []).find((callback) => callback.id === callbackId) ?? null;
const agentById = (state, agentId) => (state.agents ?? []).find((agent) => agent.id === agentId) ?? null;

const digitsOnly = (value) => String(value ?? "").replace(/\D/g, "");
const phoneKey = (phone) => digitsOnly(phone).slice(-10);
const callbackKey = (phone, lineId) => `${phoneKey(phone)}|${lineId ?? ""}`;
const recordLineId = (record) => record?.queue_id ?? record?.line_id ?? null;
const waitingSinceOf = (call) =>
  call?.waiting_since ?? call?.queue_entered_at ?? call?.created_at ?? call?.wait_entered_at ?? null;
function scheduleBlocked(record, nowMs) {
  const scheduled = toMs(record?.scheduled_at);
  const nextTry = toMs(record?.next_try_at);
  return (scheduled != null && scheduled > nowMs) || (nextTry != null && nextTry > nowMs);
}
const lineOpen = (line, nowMs) =>
  !lineRule("lineLimits") || !line || withinBusinessHours(line.business_hours ?? null, nowMs);
const lineMaxWaitMs = (line) => {
  const fallback = lineRule("overflowDefaultMaxWait");
  const seconds = line?.max_wait_seconds ?? fallback;
  return seconds == null ? Infinity : Number(seconds) * 1000;
};

// The next moment a line is open: now when open, else the next opening inside
// 14 days, or null when the line has no opening in that window.
export function nextLineOpen(line, nowMs) {
  if (!line) return nowMs;
  return nextOpeningTime(line.business_hours ?? null, nowMs);
}

// A pending callback's next moment: the later of its due time and the line's
// next opening. Null when the line has no opening in the next 14 days.
export function callbackNextMoment(callback, line, nowMs) {
  const nextTry = toMs(callback?.next_try_at);
  const scheduled = toMs(callback?.scheduled_at);
  let due = Math.max(nextTry ?? -Infinity, scheduled ?? -Infinity);
  if (!Number.isFinite(due)) {
    due = toMs(callback?.waiting_since ?? callback?.created_at) ?? nowMs;
  }
  if (!line || !line.business_hours) return due;
  const opening = nextLineOpen(line, nowMs);
  if (opening == null) return null;
  return Math.max(due, opening);
}

function presenceFor(state, agentId) {
  const source = state.presence ?? state.presences ?? null;
  if (!source) return null;
  if (source instanceof Map) return source.get(agentId) ?? null;
  if (Array.isArray(source)) {
    return source.find((entry) =>
      entry && (entry.agentId ?? entry.agent_id ?? entry.staff_id ?? entry.id) === agentId) ?? null;
  }
  return source[agentId] ?? null;
}

export function isAgentSignedIn(state, agent) {
  if (!agent || agent.active === false || agent.status === "Offline") return false;
  return typeof agent.signed_in === "boolean" ? agent.signed_in : true;
}

// External-phone product state has no browser softphone, so every eligible
// staff member counts as present. The Center lines adapter and the read-only
// screen views both use this one normalization.
export function withOfferPresence(agents, softphone = false) {
  return (agents ?? []).map((agent) => {
    if (!agent || softphone || agent.browser_present !== undefined) return agent;
    return { ...agent, browser_present: true };
  });
}

export function isBrowserPresent(state, agent, now) {
  if (!agent || agent.browser_present === false) return false;
  if (agent.browser_present === true || agent.present === true || agent.online === true) return true;
  const entry = presenceFor(state, agent.id);
  if (!entry) return false;
  if (!(entry.present === true || entry.online === true || entry.ready === true)) return false;
  if (entry.ready === true && entry.mic != null && entry.mic !== "granted") return false;
  const seen = toMs(entry.last_seen_ms ?? entry.last_seen_at ?? entry.seen_at);
  const nowMs = toMs(now);
  return !(seen != null && nowMs != null && Math.abs(nowMs - seen) > 60000);
}

const agentSkills = (agent) =>
  Array.isArray(agent?.skills)
    ? agent.skills.map((entry) => typeof entry === "string" ? { skill: entry, proficiency: 0 } : entry)
    : [];
export function agentHasSkill(agent, skill) {
  return Boolean(agent && skill) && agentSkills(agent).some((entry) => entry?.skill === skill);
}
const proficiency = (agent, skill) =>
  agentSkills(agent).find((entry) => entry?.skill === skill)?.proficiency ?? 0;
const agentIsReady = (state, agent, nowMs) =>
  Boolean(agent) && isAgentSignedIn(state, agent) && agent.status === "Available" &&
  isBrowserPresent(state, agent, nowMs);
const isLiveCall = (call) => Boolean(call) && call.state !== "ended";

function agentHasActiveCall(state, agentId) {
  return (state.calls ?? []).some((call) =>
    call.agent_id === agentId && !["queued", "transferred", "ended"].includes(call.state));
}
function agentHasPendingWrap(state, agentId) {
  return (state.calls ?? []).some((call) =>
    call.agent_id === agentId && (call.state === "ended" || call.state === "transferred") &&
    !call.disposition && (call.state === "transferred" || Boolean(call.connected_at)));
}

function offerLive(record, nowMs) {
  if (!record?.offered_agent_id) return false;
  const until = toMs(record.offer_expires_at);
  return until == null || until > nowMs;
}
const callOfferIsLive = (call, nowMs) =>
  Boolean(call) && !["ended", "transferred"].includes(call.state) && offerLive(call, nowMs);

function agentHasLiveOffer(state, agentId, nowMs, exceptCallbackId = null) {
  return (state.calls ?? []).some((call) =>
    call.offered_agent_id === agentId && callOfferIsLive(call, nowMs)) ||
    (state.callbacks ?? []).some((callback) =>
      callback.id !== exceptCallbackId && callback.offered_agent_id === agentId &&
      offerLive(callback, nowMs));
}

// The one readiness rule the Center uses to offer calls and the screens use to
// count free staff: signed in, Available, present, no live call, no wrap-up and
// no live offer.
function agentIsFree(state, agent, nowMs, exceptCallbackId = null) {
  const engaged = new Set(engagedIds(state.calls ?? []));
  return agentIsReady(state, agent, nowMs) && !engaged.has(agent.id) &&
    !agentHasActiveCall(state, agent.id) &&
    !agentHasPendingWrap(state, agent.id) &&
    !agentHasLiveOffer(state, agent.id, nowMs, exceptCallbackId);
}

export function offerReadyAgents(state, now) {
  const nowMs = requireNow(now);
  return (state.agents ?? []).filter((agent) => agentIsFree(state, agent, nowMs));
}

export function freeStaffForLine(state, line, now) {
  const skill = line?.skill ?? null;
  if (!skill) return 0;
  return offerReadyAgents(state, now).filter((agent) => agentHasSkill(agent, skill)).length;
}

function skipSet(base, extra, until, nowMs) {
  const skip = new Set(base ?? []);
  const untilMs = toMs(until);
  if (untilMs == null || untilMs > nowMs) for (const id of extra ?? []) skip.add(id);
  return skip;
}
const callSkipAgents = (call, nowMs) =>
  skipSet(call?.declined_agent_ids, call?.avoid_agent_ids, call?.avoid_until, nowMs);
const callbackSkipAgents = (callback, nowMs) =>
  skipSet([], callback?.skipped_agent_ids, callback?.skipped_until, nowMs);

// Staff phones whose agent leg already ended for this call are not offered
// again for the same call.
function agentFailedEndpoint(call, agent) {
  const failed = call?.failed_endpoints;
  if (!Array.isArray(failed) || failed.length === 0) return false;
  const value = String(agent?.endpoint_value ?? "").trim();
  return Boolean(value) &&
    failed.some((endpoint) => String(endpoint ?? "").trim() === value);
}

function liveCallForPhone(state, phone) {
  const key = phoneKey(phone);
  if (!key) return null;
  return (state.calls ?? []).find((call) =>
    isLiveCall(call) && ((call.caller_number && phoneKey(call.caller_number) === key) ||
      (call.destination_number && phoneKey(call.destination_number) === key))) ?? null;
}
function callbackPhoneBlocked(state, callback) {
  if (callback.source_call_id) {
    const source = callById(state, callback.source_call_id);
    if (source && isLiveCall(source)) return true;
  }
  return Boolean(liveCallForPhone(state, callback.phone));
}

const activeCallbacks = (state) =>
  (state.callbacks ?? []).filter((callback) =>
    callback.status === "pending" || callback.status === "calling");
function findDuplicateCallback(state, phone, lineId, callId = null) {
  const key = phone ? callbackKey(phone, lineId) : null;
  return activeCallbacks(state).find((callback) =>
    (callId && callback.source_call_id === callId) ||
    (key != null && callbackKey(callback.phone, recordLineId(callback)) === key)) ?? null;
}
const duplicateForCall = (state, call) =>
  findDuplicateCallback(state, isE164(call?.caller_number) ? call.caller_number : null,
    recordLineId(call), call?.id ?? null);

function waitEntry(kind, record, lineId, line, clockMs, askedMs, nowMs) {
  return {
    kind, id: record.id, lineId, skill: record.skill ?? line?.skill ?? null,
    priority: Number(record.priority ?? line?.priority ?? 0),
    clockMs, askedMs, overdue: nowMs - clockMs >= lineMaxWaitMs(line), record,
  };
}
function compareMarked(a, b) {
  if (a.overdue !== b.overdue) return a.overdue ? -1 : 1;
  if (!a.overdue && a.priority !== b.priority) return b.priority - a.priority;
  return a.clockMs - b.clockMs || a.askedMs - b.askedMs ||
    String(a.id).localeCompare(String(b.id));
}

function sortedMarked(state, nowMs) {
  const marked = [];
  for (const call of state.calls ?? []) {
    if (call.state !== "queued" || !call.queue_id || call.offered_agent_id || call.agent_id) continue;
    const lineId = call.queue_id;
    const clockMs = toMs(waitingSinceOf(call)) ?? nowMs;
    marked.push(waitEntry("call", call, lineId, findLine(state, lineId), clockMs, clockMs, nowMs));
  }
  if (lineRule("callbackOrdering")) {
    for (const callback of state.callbacks ?? []) {
      if (callback.status !== "pending") continue;
      const orderMs = toMs(callback.order_since);
      if (orderMs == null || scheduleBlocked(callback, nowMs)) continue;
      const lineId = recordLineId(callback);
      const line = findLine(state, lineId);
      if (!lineOpen(line, nowMs) || offerLive(callback, nowMs)) continue;
      if (callbackPhoneBlocked(state, callback)) continue;
      const askedMs = toMs(callback.waiting_since ?? callback.created_at) ?? orderMs;
      marked.push(waitEntry("callback", callback, lineId, line, orderMs, askedMs, nowMs));
    }
  }
  return marked.sort(compareMarked);
}

const publicEntry = (entry) => ({
  kind: entry.kind, id: entry.id, lineId: entry.lineId, skill: entry.skill,
  priority: entry.priority, clock: iso(entry.clockMs), askedAt: iso(entry.askedMs),
  overdue: entry.overdue,
});
export function rankEntries(state, now) {
  return sortedMarked(state, requireNow(now)).map(publicEntry);
}

function sharesSkillPool(state, lineA, lineB) {
  if (!lineA || !lineB) return false;
  if (lineA.id && lineA.id === lineB.id) return true;
  if (!lineA.skill || !lineB.skill) return false;
  return (state.agents ?? []).some((agent) =>
    isAgentSignedIn(state, agent) && agentHasSkill(agent, lineA.skill) &&
    agentHasSkill(agent, lineB.skill));
}

export function positionOf(state, call, now) {
  const nowMs = requireNow(now);
  const lineId = recordLineId(call);
  const line = findLine(state, lineId);
  const clockMs = toMs(waitingSinceOf(call)) ?? nowMs;
  const own = waitEntry("call", call, lineId, line, clockMs, clockMs, nowMs);
  let ahead = 0;
  for (const entry of sortedMarked(state, nowMs)) {
    if (entry.kind === "call" && entry.id === call.id) continue;
    if (compareMarked(entry, own) >= 0) continue;
    if (sharesSkillPool(state, findLine(state, entry.lineId), line)) ahead += 1;
  }
  return 1 + ahead;
}

export function chooseOffers(state, now) {
  const nowMs = requireNow(now);
  const ready = offerReadyAgents(state, nowMs);
  const selected = new Set();
  const offers = [];
  for (const entry of sortedMarked(state, nowMs)) {
    if (entry.kind === "call" && entry.record.recording_notice_pending) continue;
    const skill = entry.skill ?? findLine(state, entry.lineId)?.skill ?? null;
    if (!skill) continue;
    const skip = entry.kind === "call"
      ? callSkipAgents(entry.record, nowMs) : callbackSkipAgents(entry.record, nowMs);
    const candidates = ready.filter((agent) =>
      !selected.has(agent.id) && agentHasSkill(agent, skill) && !skip.has(agent.id) &&
      !(entry.kind === "call" && agentFailedEndpoint(entry.record, agent)));
    if (candidates.length === 0) continue;
    candidates.sort((a, b) =>
      proficiency(b, skill) - proficiency(a, skill) ||
      (toMs(a.ready_since) ?? nowMs) - (toMs(b.ready_since) ?? nowMs) ||
      String(a.id).localeCompare(String(b.id)));
    const agent = candidates[0];
    selected.add(agent.id);
    offers.push({ kind: entry.kind, id: entry.id, lineId: entry.lineId, agentId: agent.id });
  }
  return offers;
}

export function setReady(state, agentId, now) {
  const nowMs = requireNow(now);
  if (!agentById(state, agentId)) return unchanged(state);
  const draft = clone(state);
  agentById(draft, agentId).ready_since = iso(nowMs);
  return one(draft, "agent", agentId);
}

export function offerVariant(state, call) {
  if (duplicateForCall(state, call)) return "callback_already";
  if (!isE164(call?.caller_number)) return "type_number_offer";
  return "callback_offer";
}

function newCallbackId(state, callId, nowMs) {
  const base = `cb_${callId ?? "staff"}_${nowMs}`;
  const ids = new Set((state.callbacks ?? []).map((callback) => callback.id));
  let id = base;
  for (let n = 2; ids.has(id); n++) id = `${base}_${n}`;
  return id;
}

export { callbackKey };

function addCallbackDraft(
  draft,
  phone,
  { name, reason, lineId, source, callId, scheduledAt, matchCallId = null },
  nowMs,
) {
  const existing = findDuplicateCallback(draft, phone, lineId, matchCallId);
  if (existing) {
    bumpDuplicate(existing, nowMs);
    return { duplicate: true, callback: existing };
  }
  const line = findLine(draft, lineId);
  const scheduledMs = toMs(scheduledAt);
  const dueNow = scheduledMs == null || scheduledMs <= nowMs;
  const stamp = iso(nowMs);
  const callback = {
    id: newCallbackId(draft, callId, nowMs), phone,
    name: String(name ?? "Callback request").trim() || "Callback request",
    reason: String(reason ?? "Callback requested").trim() || "Callback requested",
    queue_id: line.id, skill: line.skill ?? null,
    source: source ?? "staff", source_call_id: callId ?? null,
    scheduled_at: scheduledAt == null ? null : iso(scheduledMs),
    status: "pending", call_id: null, agent_id: null, disposition: null, last_error: null,
    waiting_since: stamp,
    order_since: lineOpen(line, nowMs) && dueNow ? stamp : null,
    next_try_at: null, attempts: 0, asked_count: 1, claimed_at: null,
    offered_agent_id: null, offer_expires_at: null,
    skipped_agent_ids: [], skipped_until: null,
    created_at: stamp, updated_at: stamp, started_at: null, ended_at: null,
  };
  (draft.callbacks ??= []).push(callback);
  return { duplicate: false, callback };
}

export function requestCallback(state, { phone, name, reason, lineId, source, callId, scheduledAt, now }) {
  const nowMs = requireNow(now);
  const cleanPhone = String(phone ?? "").trim();
  if (!isE164(cleanPhone)) return unchanged(state, { refused: "no_number" });
  if (cleanPhone.startsWith("+1") && !isNormalUsDigits(cleanPhone.slice(2))) {
    return unchanged(state, { refused: "not_normal_us" });
  }
  if (!findLine(state, lineId)) throw new Error(`Unknown line ${lineId}`);
  const draft = clone(state);
  const added = addCallbackDraft(
    draft, cleanPhone, { name, reason, lineId, source, callId, scheduledAt }, nowMs,
  );
  const changes = newChanges();
  changes.add("callback", added.callback.id);
  const commands = [];
  const events = [];
  if (!added.duplicate && callId) {
    const call = callById(draft, callId);
    if (call && call.state !== "ended") {
      clearTyped(call);
      Object.assign(call, {
        offered_agent_id: null, offer_expires_at: null, queue_id: null,
        callback_id: added.callback.id, disposition: "Callback requested",
        say_active: true, close_after_clips: true, updated_at: iso(nowMs),
      });
      changes.add("call", call.id);
      commands.push(sayCommand(call.id, ["callback_confirm"]));
      events.push({
        type: "callback_created", callId: call.id, callbackId: added.callback.id,
        source: added.callback.source ?? null,
      });
    }
  }
  return ok(draft, changes.list, commands, events, {
    ...(added.duplicate ? { duplicate: true } : {}),
    callback: clone(added.callback),
  });
}

// ---------------------------------------------------------------------------
// Shared helpers

const sayCommand = (callId, clips) => ({ type: "say", callId, clips: [...clips] });
const hangupCommand = (callId, reason) => ({ type: "hangup", callId, reason });
const streamCommands = (callId) => [{ type: "openStream", callId }, { type: "hold", callId }];

function bumpDuplicate(callback, nowMs) {
  callback.asked_count = (Number(callback.asked_count) || 0) + 1;
  callback.updated_at = iso(nowMs);
}

function clearTyped(call) {
  call.typed_mode = null;
  call.typed_digits = "";
  call.typed_tries = 0;
  call.typed_deadline = null;
  call.typed_closing = false;
  call.typed_menu = false;
}

function queueCall(call, line, nowMs) {
  const stamp = iso(nowMs);
  Object.assign(call, {
    queue_id: line.id, line_id: line.id,
    skill: line.skill ?? call.skill ?? null,
    priority: line.priority ?? call.priority ?? 0,
    state: "queued",
    waiting_since: call.waiting_since ?? stamp,
    wait_entered_at: stamp,
    last_offer_clip_at: null, last_clip_at: null,
    last_position: call.last_position ?? null,
    overflow_count: Number(call.overflow_count) || 0,
    offered_agent_id: null, agent_id: null,
    say_active: false, close_after_clips: false, answer_deadline: null,
  });
  clearTyped(call);
}

function clearExpiredRecordingNotice(call, nowMs) {
  const pending = call?.recording_notice_pending;
  const untilMs = toMs(pending?.until);
  if (!pending || untilMs == null || untilMs > nowMs) return false;
  call.recording_notice_pending = null;
  return true;
}
const pendingRecordingClip = (call) => call?.recording_notice_pending?.clip ?? null;
const hasSignedInStaffForSkill = (state, skill) =>
  Boolean(skill) && (state.agents ?? []).some((agent) =>
    isAgentSignedIn(state, agent) && agentHasSkill(agent, skill));

export function waitingFor(state, lineId, { excludeCallId = null } = {}) {
  return (state.calls ?? []).filter((call) =>
    call.state === "queued" && call.queue_id === lineId && call.id !== excludeCallId).length;
}
function callIsOverdue(state, call, nowMs) {
  const line = findLine(state, recordLineId(call));
  if (lineRule("maxWaitOverflow") === "live") {
    if (!line || !line.max_wait_seconds || !line.overflow_queue_id) return false;
    const clockMs = toMs(call.queue_entered_at ?? call.created_at ?? waitingSinceOf(call));
    if (clockMs == null) return false;
    const waitSeconds = Math.max(0, Math.floor((nowMs - clockMs) / 1000));
    return waitSeconds >= Number(line.max_wait_seconds);
  }
  const clockMs = toMs(waitingSinceOf(call));
  return clockMs != null && nowMs - clockMs >= lineMaxWaitMs(line);
}
const callIsOffered = (call) => Boolean(call.offered_agent_id || call.agent_id);
function lineRoomFor(state, line, excludeCallId) {
  if (!line) return false;
  if (!lineRule("lineLimits")) return true;
  if (line.max_waiting == null) return true;
  return waitingFor(state, line.id, { excludeCallId }) < Number(line.max_waiting);
}

const callbackDetailsFromCall = (call) => ({
  name: call.caller_label ?? call.caller_name ?? call.name ?? "Callback request",
  reason: call.reason ?? "Callback requested while waiting",
});

function releaseAgentDraft(draft, agentId, nowMs, changes) {
  const agent = agentById(draft, agentId);
  if (!agent) return false;
  const ready = iso(nowMs);
  let did = false;
  if (agent.status === "Busy") {
    const pending = agent.pending_status;
    agent.status = ["Available", "Away", "Break", "Offline"].includes(pending) ? pending : "Available";
    agent.pending_status = null;
    did = true;
  }
  if (agent.ready_since !== ready) {
    agent.ready_since = ready;
    did = true;
  }
  if (!did) return false;
  agent.updated_at = ready;
  changes.add("agent", agent.id);
  return true;
}

const agentReadyForClaim = (state, agent, nowMs, callbackId) =>
  agentIsFree(state, agent, nowMs, callbackId);

function endTypingDraft(call, nowMs) {
  const wasClosing = Boolean(call.typed_closing);
  clearTyped(call);
  if (wasClosing) {
    call.close_after_clips = call.say_active = true;
    return ["closing"];
  }
  call.close_after_clips = call.say_active = false;
  call.last_offer_clip_at = iso(nowMs);
  return null;
}
function typingPrompt(call, nowMs, tries, clips) {
  Object.assign(call, {
    typed_tries: tries, typed_mode: "entry", typed_digits: "",
    typed_deadline: iso(nowMs + TYPE_SILENCE_MS), say_active: true,
  });
  return sayCommand(call.id, clips);
}
function typingNotOk(call, nowMs) {
  const closing = endTypingDraft(call, nowMs);
  call.say_active = true;
  return sayCommand(call.id, ["number_not_ok", ...(closing ?? [])]);
}
function typingRetryOrClose(call, nowMs, clips) {
  const tries = Number(call.typed_tries) || 1;
  if (tries < TYPE_TRIES_MAX) return [typingPrompt(call, nowMs, tries + 1, clips)];
  const closing = endTypingDraft(call, nowMs);
  return closing ? [sayCommand(call.id, closing)] : [];
}
const duplicateClips = (closing) =>
  closing ? ["callback_already", "closing"] : ["callback_already"];

function findCallbackForCall(state, call) {
  if (call?.callback_id) {
    const callback = callbackById(state, call.callback_id);
    if (callback) return callback;
  }
  return (state.callbacks ?? []).find((item) =>
    item.call_id === call?.id && item.status === "calling") ?? null;
}
const callIsConnected = (call) =>
  Boolean(call) &&
  (Boolean(call.connected_at) || ["bridged", "held", "agent_answered"].includes(call.state));
const callIsUnconnectedLive = (call) =>
  Boolean(call) && call.state !== "ended" && !call.connected_at &&
  !["bridged", "held"].includes(call.state);

function skipAgent(callback, agentId, nowMs) {
  const skipped = new Set(callback.skipped_agent_ids ?? []);
  skipped.add(agentId);
  callback.skipped_agent_ids = [...skipped];
  callback.skipped_until = iso(nowMs + SKIP_AFTER_DECLINE_MS);
}

const keyOf = (digit) => {
  const raw = String(digit ?? "").toLowerCase();
  return raw === "pound" || raw === "hash" ? "#" : raw === "star" ? "*" : raw;
};

function applyAttemptDraft(draft, callback, result, nowMs, { callId = null, changes, commands, events }) {
  const res = String(result ?? "no_answer");
  const call = (callId ? callById(draft, callId) : null) ??
    (callback.call_id ? callById(draft, callback.call_id) : null) ??
    (draft.calls ?? []).find((item) =>
      item.callback_id === callback.id && item.state !== "ended") ?? null;
  const agentId = callback.agent_id;
  if (call) {
    if (call.answer_deadline != null) {
      call.answer_deadline = null;
      changes.add("call", call.id);
    }
    if (callIsUnconnectedLive(call)) {
      commands.push(hangupCommand(call.id, res));
      changes.add("call", call.id);
    }
  }
  const nowIso = iso(nowMs);
  const retryAt = iso(nowMs + CALLBACK_RETRY_MS);
  if (res === "left_message") {
    Object.assign(callback, {
      status: "completed",
      disposition: callback.disposition ?? "Left a message",
      last_error: null, ended_at: nowIso, next_try_at: null,
      offered_agent_id: null, offer_expires_at: null, updated_at: nowIso,
    });
  } else {
    const limit = res === "limit_refused";
    const retry = lineRule("callbackRetries");
    const failed = !limit && (!retry || (Number(callback.attempts) || 0) >= MAX_ATTEMPTS);
    Object.assign(callback, {
      status: failed ? "failed" : "pending",
      last_error: res,
      ended_at: failed ? nowIso : callback.ended_at,
      next_try_at: failed ? null : retryAt,
      order_since: failed ? callback.order_since : null,
      ...(limit ? { attempts: Math.max(0, (Number(callback.attempts) || 0) - 1) } : {}),
      agent_id: null, claimed_at: null, call_id: null,
      offered_agent_id: null, offer_expires_at: null, updated_at: nowIso,
    });
  }
  changes.add("callback", callback.id);
  if (agentId) releaseAgentDraft(draft, agentId, nowMs, changes);
  events.push({
    type: "callback_attempt", callbackId: callback.id, result: res,
    status: callback.status, attempts: callback.attempts ?? 0,
    agentId: agentId ?? null, callId: call?.id ?? callId ?? null,
  });
}

// ---------------------------------------------------------------------------
// Routing, keys, typing

function closedEntry(state, callId, lineId, nowMs, kind, { announce = true } = {}) {
  const draft = clone(state);
  const call = callById(draft, callId);
  if (!call) throw new Error(`Unknown call ${callId}`);
  const line = findLine(draft, lineId);
  if (!line) throw new Error(`Unknown line ${lineId}`);
  const changes = newChanges();
  const commands = streamCommands(call.id);
  const events = [];
  call.line_id = line.id;
  const after = kind === "after_hours";
  call.line_result = after ? "line_closed" : "line_full";
  call.queue_id = null;
  clearTyped(call);
  call.close_after_clips = call.say_active = true;
  call.offered_agent_id = call.agent_id = null;
  call.last_offer_clip_at = call.last_clip_at = null;
  call.overflow_count = Number(call.overflow_count) || 0;
  clearExpiredRecordingNotice(call, nowMs);
  const notice = pendingRecordingClip(call);
  const callbacks = lineRule("callbackOrdering");
  const clips = [
    ...(notice ? [notice] : []),
    ...(after && call.after_hours !== true ? ["after_hours"] : []),
    ...(!after ? ["line_full"] : []),
    ...(callbacks ? [offerVariant(draft, call)] : []),
    "closing",
  ];
  if (announce) {
    commands.push(sayCommand(call.id, clips));
    events.push({ type: "clip_played", callId: call.id, clips });
  }
  changes.add("call", call.id);
  events.push({ type: after ? "line_closed" : "line_full", callId: call.id, lineId: call.line_id });
  return ok(draft, changes.list, commands, events);
}

export function onRouteToLine(state, { callId, lineId, now, announce = true } = {}) {
  const nowMs = requireNow(now);
  const call = callById(state, callId);
  if (!call) throw new Error(`Unknown call ${callId}`);
  const line = findLine(state, lineId);
  if (!line) throw new Error(`Unknown line ${lineId}`);
  const closed = !lineOpen(line, nowMs);
  if (closed || !lineRoomFor(state, line, call.id)) {
    return closedEntry(
      state, callId, lineId, nowMs, closed ? "after_hours" : "line_full", { announce },
    );
  }
  const draft = clone(state);
  const edit = callById(draft, callId);
  const changes = newChanges();
  const commands = streamCommands(edit.id);
  const events = [];
  edit.line_id = line.id;
  if (clearExpiredRecordingNotice(edit, nowMs)) changes.add("call", edit.id);
  const noStaff = !hasSignedInStaffForSkill(draft, line.skill);
  queueCall(edit, line, nowMs);
  edit.told_duplicate = Boolean(edit.told_duplicate);
  changes.add("call", edit.id);
  events.push({ type: "entered_line", callId: edit.id, lineId: line.id, skill: edit.skill });
  if (noStaff && announce) {
    const notice = pendingRecordingClip(edit);
    const callbacks = lineRule("callbackOrdering");
    const clips = [...(notice ? [notice] : []),
      callbacks
        ? (isE164(edit.caller_number) ? "no_staff_offer" : "no_staff_type_offer")
        : "no_staff"];
    edit.say_active = true;
    commands.push(sayCommand(edit.id, clips));
    events.push({ type: "clip_played", callId: edit.id, clips });
  }
  return ok(draft, changes.list, commands, events);
}

// Whether pressing the menu callback key will produce its own caller speech.
// A +1 number that is not a normal US number is ignored by onCallerKey, so the
// route's own closed/full/no-staff announcement must still play for it.
export function menuCallbackKeySpeaks(call) {
  if (!call) return false;
  if (!isE164(call.caller_number)) return true;
  const phone = call.caller_number;
  return !phone.startsWith("+1") || Boolean(isNormalUsDigits(phone.slice(2)));
}

export function onCallerKey(state, { callId, digit, now, source = null } = {}) {
  const nowMs = requireNow(now);
  const key = keyOf(digit);
  const call = callById(state, callId);
  if (!call) return unchanged(state);
  const menuSource = source === "menu";
  if (call.typed_mode) {
    return lineRule("typedNumber") || call.typed_menu
      ? onTypedDigit(state, { callId, digit: key, now: nowMs })
      : unchanged(state);
  }
  if (call.state === "ended") return unchanged(state);
  if (!lineRule("waitingCallbackKey") && !menuSource) return unchanged(state);
  const menuKey = key === "4" || key === "1";
  if (!menuKey) return unchanged(state);
  if (!isE164(call.caller_number)) {
    if (!lineRule("typedNumber") && !menuSource) return unchanged(state);
    const draft = clone(state);
    const edited = callById(draft, callId);
    edited.typed_closing = !edited.queue_id;
    edited.typed_menu = menuSource;
    edited.close_after_clips = false;
    return one(draft, "call", edited.id, [typingPrompt(edited, nowMs, 1, ["type_number_prompt"])]);
  }
  const lineId = recordLineId(call);
  if (!lineId || !findLine(state, lineId)) return unchanged(state);
  const phone = call.caller_number;
  if (phone.startsWith("+1") && !isNormalUsDigits(phone.slice(2))) return unchanged(state);
  const existing = findDuplicateCallback(state, phone, lineId, call.id);
  if (existing) {
    const draft = clone(state);
    const call = callById(draft, callId);
    const callback = callbackById(draft, existing.id);
    bumpDuplicate(callback, nowMs);
    const changes = newChanges();
    changes.add("callback", callback.id);
    changes.add("call", call.id);
    const events = [{ type: "callback_duplicate", callId: call.id, callbackId: callback.id }];
    let clips;
    if (call.queue_id) {
      clips = call.told_duplicate ? ["callback_hangup_ask"] : ["callback_already"];
      call.told_duplicate = true;
      call.close_after_clips = false;
    } else {
      clips = ["callback_already", "closing"];
      call.close_after_clips = true;
    }
    call.say_active = true;
    return ok(draft, changes.list, [sayCommand(call.id, clips)], events);
  }
  return requestCallback(state, {
    phone, ...callbackDetailsFromCall(call), lineId,
    source: "caller_id", callId: call.id, now: nowMs,
  });
}

export function onTypedDigit(state, { callId, digit, now } = {}) {
  const nowMs = requireNow(now);
  const key = keyOf(digit);
  const source = callById(state, callId);
  if (!source || !source.typed_mode || source.state === "ended") return unchanged(state);
  const mode = source.typed_mode;
  const digits = String(source.typed_digits ?? "");
  const acts = mode === "entry"
    ? key === "#" || (/^\d$/.test(key) && digits.length < 11)
    : mode === "confirm" && (key === "1" || key === "2");
  if (!acts) return unchanged(state);
  const draft = clone(state);
  const call = callById(draft, callId);
  const lineId = recordLineId(call);
  const changes = newChanges();
  const commands = [];
  const events = [];
  const done = () => ok(draft, changes.list, commands, events);
  const finishDuplicate = (callbackId, closing) => {
    clearTyped(call);
    call.close_after_clips = closing;
    call.say_active = true;
    events.push({ type: "callback_duplicate", callId: call.id, callbackId });
    commands.push(sayCommand(call.id, duplicateClips(closing)));
    changes.add("callback", callbackId);
    changes.add("call", call.id);
    return done();
  };

  if (mode === "entry") {
    if (/^\d$/.test(key)) {
      call.typed_digits = digits + key;
      call.typed_deadline = iso(nowMs + TYPE_SILENCE_MS);
      changes.add("call", call.id);
      return done();
    }
    const valid = isNormalUsDigits(call.typed_digits);
    if (!valid) {
      const tries = Number(call.typed_tries) || 1;
      commands.push(tries < TYPE_TRIES_MAX
        ? typingPrompt(call, nowMs, tries + 1, ["number_not_ok", "type_number_prompt"])
        : typingNotOk(call, nowMs));
      changes.add("call", call.id);
      return done();
    }
    const duplicate = findDuplicateCallback(draft, valid, lineId, call.id);
    if (duplicate) {
      bumpDuplicate(duplicate, nowMs);
      return finishDuplicate(duplicate.id, Boolean(call.typed_closing));
    }
    const national = valid.slice(2);
    Object.assign(call, {
      typed_digits: national, typed_mode: "confirm",
      typed_deadline: iso(nowMs + TYPE_SILENCE_MS), say_active: true,
    });
    commands.push(sayCommand(call.id, [...national.split(""), "callback_confirm_prompt"]));
    changes.add("call", call.id);
    return done();
  }

  if (key === "1") {
    const valid = isNormalUsDigits(call.typed_digits);
    if (!lineId || !findLine(draft, lineId)) return unchanged(state);
    const duplicate = findDuplicateCallback(draft, valid, lineId, call.id);
    if (duplicate) {
      bumpDuplicate(duplicate, nowMs);
      return finishDuplicate(duplicate.id, Boolean(call.typed_closing));
    }
    return requestCallback(state, {
      phone: valid, ...callbackDetailsFromCall(call), lineId,
      source: "caller_typed", callId: call.id, now: nowMs,
    });
  }

  commands.push(...typingRetryOrClose(call, nowMs, ["type_number_prompt"]));
  changes.add("call", call.id);
  return done();
}

// ---------------------------------------------------------------------------
// Callbacks

export function offerCallback(state, callbackId, agentId, now) {
  const nowMs = requireNow(now);
  const source = callbackById(state, callbackId);
  if (!source || source.status !== "pending" || offerLive(source, nowMs)) {
    return unchanged(state);
  }
  const draft = clone(state);
  Object.assign(callbackById(draft, callbackId), {
    offered_agent_id: agentId,
    offer_expires_at: iso(nowMs + CALLBACK_ANSWER_MS),
    updated_at: iso(nowMs),
  });
  return one(draft, "callback", callbackId, [], [{ type: "callback_offered", callbackId, agentId }]);
}

export function declineCallbackOffer(state, { callbackId, agentId, now, reason, timeout } = {}) {
  const nowMs = requireNow(now);
  const source = callbackById(state, callbackId);
  if (!source || source.status !== "pending" || source.offered_agent_id !== agentId) {
    return unchanged(state);
  }
  const draft = clone(state);
  const callback = callbackById(draft, callbackId);
  missCallbackOffer(callback, agentId, nowMs);
  const missed = timeout === true || reason === "timeout";
  return one(draft, "callback", callbackId, [], missed
    ? [{ type: "callback_offer_missed", callbackId, agentId }] : []);
}

function missCallbackOffer(callback, agentId, nowMs) {
  callback.offered_agent_id = callback.offer_expires_at = null;
  if (callback.status === "pending") skipAgent(callback, agentId, nowMs);
  callback.updated_at = iso(nowMs);
}

export function claimCallback(state, { callbackId, agentId, now } = {}) {
  const nowMs = requireNow(now);
  const source = callbackById(state, callbackId);
  const refuse = (error, status = 409) =>
    unchanged(state, { ok: false, status, error, refused: error });
  if (!source) return refuse("Unknown callback", 404);
  if (source.status === "calling") return refuse("already calling");
  if (source.status !== "pending") return refuse("not due");
  if (source.offered_agent_id && source.offered_agent_id !== agentId && offerLive(source, nowMs)) {
    return refuse("offered to another person");
  }
  const agent = agentById(state, agentId);
  if (!agentReadyForClaim(state, agent, nowMs, callbackId)) return refuse("not ready");
  const line = findLine(state, recordLineId(source));
  if (!lineOpen(line, nowMs)) return refuse("line closed");
  if (callbackPhoneBlocked(state, source)) return refuse("number on a call");
  const skill = source.skill ?? line?.skill ?? null;
  if (!agentHasSkill(agent, skill)) return refuse("no skill");
  if (
    (lineRule("callbackOrdering") && toMs(source.order_since) == null) ||
    scheduleBlocked(source, nowMs)
  ) {
    return refuse("not due");
  }
  const draft = clone(state);
  const callback = callbackById(draft, callbackId);
  const changes = newChanges();
  const stamp = iso(nowMs);
  Object.assign(callback, {
    status: "calling", agent_id: agent.id, claimed_at: stamp,
    attempts: (Number(callback.attempts) || 0) + 1,
    offered_agent_id: null, offer_expires_at: null, last_error: null,
    started_at: callback.started_at ?? stamp, updated_at: stamp,
  });
  changes.add("callback", callback.id);
  const draftAgent = agentById(draft, agent.id);
  draftAgent.status = "Busy";
  draftAgent.updated_at = stamp;
  changes.add("agent", draftAgent.id);
  return ok(draft, changes.list, [{ type: "dialCallback", callbackId, agentId }], [
    { type: "callback_claimed", callbackId, agentId, attempts: callback.attempts },
  ], { ok: true });
}

export function onAttempt(state, { callbackId, result, now, callId = null } = {}) {
  const nowMs = requireNow(now);
  const source = callbackById(state, callbackId);
  if (!source || source.status !== "calling") return unchanged(state);
  const draft = clone(state);
  const changes = newChanges();
  const commands = [];
  const events = [];
  applyAttemptDraft(draft, callbackById(draft, callbackId), result, nowMs, {
    callId, changes, commands, events,
  });
  return ok(draft, changes.list, commands, events);
}

export function onAnsweredOutcome(state, { callbackId, disposition, now } = {}) {
  const nowMs = requireNow(now);
  const source = callbackById(state, callbackId);
  if (!source || source.status !== "calling") return unchanged(state);
  const draft = clone(state);
  const callback = callbackById(draft, callbackId);
  const changes = newChanges();
  const stamp = iso(nowMs);
  Object.assign(callback, {
    status: "completed",
    disposition: disposition ?? callback.disposition ?? "Completed",
    last_error: null, ended_at: stamp, next_try_at: null,
    offered_agent_id: null, offer_expires_at: null, updated_at: stamp,
  });
  changes.add("callback", callback.id);
  const call = (callback.call_id ? callById(draft, callback.call_id) : null) ??
    (draft.calls ?? []).find((item) => item.callback_id === callback.id) ?? null;
  if (call && call.answer_deadline != null) {
    call.answer_deadline = null;
    changes.add("call", call.id);
  }
  if (callback.agent_id) releaseAgentDraft(draft, callback.agent_id, nowMs, changes);
  return ok(draft, changes.list, [], [
    { type: "callback_completed", callbackId, disposition: callback.disposition },
  ]);
}

export function reopenFailed(state, { callbackId, now } = {}) {
  const nowMs = requireNow(now);
  const source = callbackById(state, callbackId);
  if (!source || source.status !== "failed") return unchanged(state);
  const draft = clone(state);
  const callback = callbackById(draft, callbackId);
  const line = findLine(draft, recordLineId(callback));
  Object.assign(callback, {
    status: "pending", attempts: 0, next_try_at: null,
    order_since: lineOpen(line, nowMs) ? iso(nowMs) : null,
    last_error: null, ended_at: null, agent_id: null, claimed_at: null, call_id: null,
    offered_agent_id: null, offer_expires_at: null, updated_at: iso(nowMs),
  });
  return one(draft, "callback", callback.id, [], [{ type: "callback_reopened", callbackId }]);
}

export function closeCallback(state, { callbackId, reason, now } = {}) {
  const nowMs = requireNow(now);
  const source = callbackById(state, callbackId);
  if (!source) return unchanged(state, { ok: false, status: 404, error: "Unknown callback" });
  if (source.status === "calling") {
    const error = "end the call first";
    return unchanged(state, { ok: false, status: 409, error, refused: error });
  }
  if (!["pending", "failed"].includes(source.status)) {
    return unchanged(state, { ok: false, status: 409, error: "not open" });
  }
  const draft = clone(state);
  const callback = callbackById(draft, callbackId);
  const lastError = String(reason ?? "cancelled").slice(0, 120);
  const stamp = iso(nowMs);
  Object.assign(callback, {
    status: "cancelled", last_error: lastError, ended_at: stamp,
    offered_agent_id: null, offer_expires_at: null, updated_at: stamp,
  });
  return one(draft, "callback", callback.id, [], [
    { type: "callback_closed", callbackId, reason: lastError },
  ], { ok: true });
}

// ---------------------------------------------------------------------------
// Call lifecycle, transfers, after hours

export function onCallAnswered(state, { callId, now } = {}) {
  const nowMs = requireNow(now);
  if (!callById(state, callId)) return unchanged(state);
  const draft = clone(state);
  const call = callById(draft, callId);
  clearTyped(call);
  call.close_after_clips = call.say_active = false;
  call.answer_deadline = null;
  call.updated_at = iso(nowMs);
  return one(draft, "call", call.id, [], [{ type: "call_answered", callId: call.id }]);
}

export function onCallEnded(state, { callId, agentId, now, result } = {}) {
  const nowMs = requireNow(now);
  if (!callById(state, callId)) return unchanged(state);
  const draft = clone(state);
  const call = callById(draft, callId);
  const changes = newChanges();
  const commands = [];
  const events = [];
  const callback = findCallbackForCall(draft, call);
  const callbackResult = callback && callback.status === "calling" && !callIsConnected(call)
    ? result ?? "caller_hung_up" : null;
  clearTyped(call);
  call.say_active = false;
  call.close_after_clips = false;
  call.state = "ended";
  call.ended_at = call.ended_at ?? iso(nowMs);
  call.offered_agent_id = null;
  call.answer_deadline = null;
  changes.add("call", call.id);
  events.push({
    type: "call_ended",
    callId: call.id,
    agentId: agentId ?? call.agent_id ?? null,
  });
  if (callbackResult) {
    applyAttemptDraft(draft, callback, callbackResult, nowMs, {
      callId: call.id, changes, commands, events,
    });
  }
  const releaseIds = new Set([agentId, call.agent_id, callback?.agent_id].filter(Boolean));
  for (const id of releaseIds) releaseAgentDraft(draft, id, nowMs, changes);
  return ok(draft, changes.list, commands, events, {
    offers: chooseOffers(draft, nowMs),
  });
}

export function onSayDone(state, { callId, reason, sayId, clips, missing, now } = {}) {
  const nowMs = requireNow(now);
  const source = callById(state, callId);
  if (!source) return unchanged(state);
  const fallback = reason === "missing" || reason === "failed";
  const voicedKey = fallback
    ? sayId != null && sayId !== ""
      ? String(sayId)
      : `seq:${Number(source.say_seq) || 0}`
    : null;
  if (fallback && (source.say_voiced ?? []).includes(voicedKey)) return unchanged(state);
  const draft = clone(state);
  const call = callById(draft, callId);
  let did = false;
  if (call.say_active) { call.say_active = false; did = true; }
  if (call.recording_notice_pending) { call.recording_notice_pending = null; did = true; }
  if (call.typed_mode) {
    const next = nowMs + TYPE_SILENCE_MS;
    const current = toMs(call.typed_deadline);
    if (current == null || current < next) { call.typed_deadline = iso(next); did = true; }
  }
  const commands = [];
  if (fallback) {
    const ids =
      Array.isArray(missing) && missing.length > 0
        ? missing
        : Array.isArray(clips)
          ? clips
          : [];
    const words = ids.map((id) => clipWords(id)).filter(Boolean).join(" ");
    if (words) {
      call.say_voiced = [...(source.say_voiced ?? []), voicedKey];
      call.say_active = true;
      did = true;
      commands.push({ type: "speak_line", callId: call.id, text: words });
    } else if (call.close_after_clips) {
      commands.push(hangupCommand(call.id, "clips_done"));
      call.close_after_clips = false;
      did = true;
    }
  } else if (call.close_after_clips && reason === "ended") {
    commands.push(hangupCommand(call.id, "clips_done"));
    call.close_after_clips = false;
    did = true;
  }
  if (!did) return unchanged(state);
  return one(draft, "call", call.id, commands, [
    { type: "say_done", callId: call.id, reason: reason ?? null },
  ]);
}

// The Telnyx spoken stand-in for missing or failed clips finished.
export function onSpokenDone(state, { callId, now } = {}) {
  const nowMs = requireNow(now);
  const source = callById(state, callId);
  if (!source) return unchanged(state);
  if (!source.say_active && !source.close_after_clips) return unchanged(state);
  const draft = clone(state);
  const call = callById(draft, callId);
  let did = false;
  if (call.say_active) { call.say_active = false; did = true; }
  if (call.typed_mode) {
    const next = nowMs + TYPE_SILENCE_MS;
    const current = toMs(call.typed_deadline);
    if (current == null || current < next) { call.typed_deadline = iso(next); did = true; }
  }
  const commands = [];
  if (call.close_after_clips) {
    commands.push(hangupCommand(call.id, "clips_done"));
    call.close_after_clips = false;
    did = true;
  }
  if (!did) return unchanged(state);
  return one(draft, "call", call.id, commands, [
    { type: "say_spoken", callId: call.id, reason: "ended" },
  ]);
}

export function returnToLine(state, { callId, now } = {}) {
  const nowMs = requireNow(now);
  const source = callById(state, callId);
  if (!source) return unchanged(state);
  const sourceCallback = findCallbackForCall(state, source);
  if (sourceCallback && !callIsConnected(source)) {
    return unchanged(state, { ok: false, reason: "unconnected_callback" });
  }
  const lineId = recordLineId(source) ?? recordLineId(sourceCallback);
  const line = findLine(state, lineId);
  const draft = clone(state);
  const call = callById(draft, callId);
  const priorSkill = call.skill;
  queueCall(call, line ?? { id: lineId, skill: priorSkill, priority: call.priority }, nowMs);
  if (priorSkill != null) call.skill = priorSkill;
  call.updated_at = iso(nowMs);
  return one(draft, "call", call.id, [], [
    { type: "returned_to_line", callId: call.id, lineId: call.queue_id ?? null },
  ]);
}

export function enqueueTransferred(state, { callId, lineId, now } = {}) {
  const nowMs = requireNow(now);
  const source = callById(state, callId);
  if (!source) return unchanged(state);
  const line = findLine(state, lineId);
  const refuse = (reason) => unchanged(state, { ok: false, reason });
  if (!line) return refuse("closed");
  if (lineRule("lineLimits")) {
    if (!lineOpen(line, nowMs)) return refuse("closed");
    if (!lineRoomFor(state, line, source.id)) return refuse("full");
  }
  if (!hasSignedInStaffForSkill(state, line.skill)) return refuse("no_staff");
  const draft = clone(state);
  const call = callById(draft, callId);
  queueCall(call, line, nowMs);
  call.updated_at = iso(nowMs);
  return one(draft, "call", call.id, [], [
    { type: "entered_line", callId: call.id, lineId: line.id, via: "transfer" },
  ], { ok: true, waiting_since: call.waiting_since });
}

export function afterHours(state, { callId, lineId, now } = {}) {
  const nowMs = requireNow(now);
  if (!lineRule("lineLimits")) return unchanged(state);
  return closedEntry(state, callId, lineId, nowMs, "after_hours");
}

// ---------------------------------------------------------------------------
// Tick

export function tick(state, now) {
  const nowMs = requireNow(now);
  let work = state;
  const changes = newChanges();
  const commands = [];
  const events = [];
  const ensure = () => (work === state ? (work = clone(state)) : work);
  const editCall = (id) => callById(ensure(), id);
  const editCallback = (id) => callbackById(ensure(), id);
  const callIds = (state.calls ?? []).map((call) => call.id);
  const callbackIds = (state.callbacks ?? []).map((callback) => callback.id);
  const play = (call, clips, atMs) => {
    call.say_active = true;
    call.last_clip_at = call.last_offer_clip_at = iso(atMs);
    commands.push(sayCommand(call.id, clips));
    events.push({ type: "clip_played", callId: call.id, clips });
    changes.add("call", call.id);
  };
  const timedOut = (value) => {
    const ms = toMs(value);
    return ms != null && ms <= nowMs;
  };

  // Expired recording notices release line clips and offers.
  for (const id of callIds) {
    const call = callById(work, id);
    if (!call || call.state === "ended" || !call.recording_notice_pending) continue;
    if (!timedOut(call.recording_notice_pending.until)) continue;
    const edited = editCall(id);
    clearExpiredRecordingNotice(edited, nowMs);
    changes.add("call", edited.id);
  }

  const callbacks = lineRule("callbackOrdering");

  // (0) Pending callbacks whose line is open become ordered once their next
  // moment (due time and line opening) has arrived.
  if (callbacks) {
    for (const id of callbackIds) {
      const cb = callbackById(work, id);
      if (!cb || cb.status !== "pending" || cb.order_since != null) continue;
      const line = findLine(work, recordLineId(cb));
      if (!lineOpen(line, nowMs)) continue;
      const moment = callbackNextMoment(cb, line, nowMs);
      if (moment == null || moment > nowMs) continue;
      if (scheduleBlocked(cb, nowMs)) continue;
      const edited = editCallback(id);
      edited.order_since = iso(nowMs);
      edited.updated_at = iso(nowMs);
      changes.add("callback", edited.id);
    }
  }

  // (0b) Callback calls past their answer deadline become no-answers.
  const handled = new Set();
  if (callbacks) {
    for (const id of callIds) {
      const call = callById(work, id);
      if (!call || call.state === "ended" || callIsConnected(call)) continue;
      if (!timedOut(call.answer_deadline)) continue;
      const source = findCallbackForCall(work, call);
      if (!source || source.status !== "calling" || handled.has(source.id)) continue;
      handled.add(source.id);
      const draft = ensure();
      const edited = callById(draft, id);
      const callback = callbackById(draft, source.id);
      edited.answer_deadline = null;
      changes.add("call", edited.id);
      applyAttemptDraft(draft, callback, "no_answer", nowMs, {
        callId: edited.id, changes, commands, events,
      });
    }
  }

  // (0c) Typed-number silence deadlines.
  for (const id of callIds) {
    const call = callById(work, id);
    if (!call || call.state === "ended" || !call.typed_mode || call.say_active || !timedOut(call.typed_deadline)) continue;
    const edited = editCall(id);
    commands.push(...typingRetryOrClose(edited, nowMs, ["type_number_prompt"]));
    changes.add("call", edited.id);
  }

  // (a)-(d) Waiting calls: first clip, position drop, overflow, offer cadence.
  const elapsedFrom = (value) => {
    const ms = toMs(value);
    return ms == null ? null : nowMs - ms;
  };
  for (const id of callIds) {
    const call = callById(work, id);
    if (!call || call.state !== "queued" || !call.queue_id) continue;
    if (lineRule("maxWaitOverflow") === "live") {
      const line = findLine(work, recordLineId(call));
      if (!line || !line.max_wait_seconds || !line.overflow_queue_id) continue;
      const entered = toMs(call.queue_entered_at ?? call.created_at ?? waitingSinceOf(call));
      if (entered == null) continue;
      const waitSeconds = Math.max(0, Math.floor((nowMs - entered) / 1000));
      if (waitSeconds < Number(line.max_wait_seconds)) continue;
      const target = findLine(work, line.overflow_queue_id);
      if (!target || target.id === call.queue_id) continue;
      const edited = editCall(id);
      edited.queue_id = target.id;
      if (edited.line_id != null) edited.line_id = target.id;
      edited.skill = target.skill ?? edited.skill ?? null;
      edited.priority = target.priority ?? edited.priority ?? 0;
      edited.queue_entered_at = iso(nowMs);
      edited.offered_agent_id = null;
      edited.transfer_note = `Overflowed from ${line.name} after ${waitSeconds}s`;
      edited.updated_at = iso(nowMs);
      const message = line.overflow_message || target.hold_message ||
        `Please hold while we connect you with ${target.name}.`;
      commands.push({ type: "speak_line", callId: edited.id, text: message });
      events.push({
        type: "overflowed", callId: edited.id, fromLineId: line.id, toLineId: target.id,
      });
      changes.add("call", edited.id);
      continue;
    }
    if (callIsOffered(call) || call.typed_mode || call.say_active || call.recording_notice_pending) continue;
    const line = findLine(work, recordLineId(call));
    const waitEnteredMs = toMs(call.wait_entered_at ?? call.waiting_since ?? call.created_at) ?? nowMs;
    let acted = false;
    if (call.last_offer_clip_at == null && nowMs >= waitEnteredMs + FIRST_CLIP_DELAY_MS) {
      const position = positionOf(work, call, nowMs);
      const lastPos = call.last_position == null ? null : Number(call.last_position);
      const announce = lastPos == null || position <= lastPos;
      const clips = announce ? [`position_${position}`] : [];
      if (callbacks) clips.push(offerVariant(work, call));
      const edited = editCall(id);
      if (announce) edited.last_position = position;
      if (clips.length) play(edited, clips, nowMs);
      else {
        edited.last_clip_at = edited.last_offer_clip_at = iso(nowMs);
        changes.add("call", edited.id);
      }
      acted = true;
    }
    if (!acted && call.last_position != null) {
      const age = elapsedFrom(call.last_clip_at);
      const position = positionOf(work, call, nowMs);
      if (age != null && age >= REPEAT_POSITION_MS && position < Number(call.last_position)) {
        const edited = editCall(id);
        edited.last_position = position;
        const clips = [`position_${position}`];
        if (callbacks) clips.push(offerVariant(work, call));
        play(edited, clips, nowMs);
        acted = true;
      }
    }
    if (!acted && callIsOverdue(work, call, nowMs)) {
      const targetId = call.overflow_queue_id ?? line?.overflow_queue_id ?? null;
      const target = targetId ? findLine(work, targetId) : null;
      const currentLineId = recordLineId(call);
      if (target && target.id !== currentLineId && !(Number(call.overflow_count) >= 1) &&
          lineOpen(target, nowMs) && lineRoomFor(work, target, call.id) &&
          hasSignedInStaffForSkill(work, target.skill)) {
        const edited = editCall(id);
        edited.waiting_since ??= waitingSinceOf(call);
        edited.queue_id = edited.line_id = target.id;
        edited.skill = target.skill ?? edited.skill ?? null;
        edited.priority = target.priority ?? edited.priority ?? 0;
        edited.overflow_count = 1;
        edited.wait_entered_at = iso(nowMs);
        edited.offered_agent_id = edited.agent_id = null;
        events.push({
          type: "overflowed", callId: edited.id, fromLineId: currentLineId, toLineId: target.id,
        });
        const clips = ["overflow_notice"];
        if (callbacks) clips.push(offerVariant(work, edited));
        play(edited, clips, nowMs);
        acted = true;
      }
    }
    if (!acted && callbacks) {
      const age = elapsedFrom(call.last_offer_clip_at);
      if (age != null && age >= OFFER_EVERY_MS) {
        const variant = offerVariant(work, call);
        const clips = callIsOverdue(work, call, nowMs) ? ["apology", variant] : [variant];
        play(editCall(id), clips, nowMs);
      }
    }
  }

  // (e) Callback offer expiries become misses.
  if (callbacks) {
    for (const id of callbackIds) {
      const cb = callbackById(work, id);
      if (!cb || !cb.offered_agent_id || !timedOut(cb.offer_expires_at)) continue;
      const agentId = cb.offered_agent_id;
      const edited = editCallback(id);
      missCallbackOffer(edited, agentId, nowMs);
      changes.add("callback", edited.id);
      events.push({ type: "callback_offer_missed", callbackId: edited.id, agentId });
    }
  }

  return {
    state: work,
    changed: changes.list.length > 0,
    changes: changes.list,
    commands,
    events,
    offers: chooseOffers(work, nowMs),
  };
}

