// Read-only views for the lines screens. They read exactly the fields
// lib/lines.mjs keeps and never hold their own copy of call or callback state.
import {
  DEFAULT_MAX_WAIT_S,
  MAX_ATTEMPTS,
  CALLBACK_ANSWER_MS,
  callbackNextMoment,
  nextLineOpen,
  rankEntries,
  withOfferPresence,
  freeStaffForLine,
} from "../../lib/lines.mjs";
import { THE_CALLER, firstName } from "../../lib/names.mjs";
import { visibleText, when } from "../workspace/model.mjs";
import { EVERYDAY_DAYS } from "./events.mjs";

const TIME_ZONES = [
  "America/New_York",
  "America/Chicago",
  "America/Denver",
  "America/Los_Angeles",
  "America/Phoenix",
  "America/Anchorage",
  "Pacific/Honolulu",
  "UTC",
];

function toMs(value) {
  const ms = typeof value === "number" ? value
    : value instanceof Date ? value.getTime()
    : typeof value === "string" && value ? Date.parse(value) : NaN;
  return Number.isFinite(ms) ? ms : null;
}

function nowMsOf(now) {
  const ms = toMs(now);
  if (ms == null) throw new Error("lines view: now is required");
  return ms;
}

export function formatClock(totalSeconds) {
  const sec = Math.max(0, Math.floor(Number(totalSeconds) || 0));
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}

export function secondsSince(value, now) {
  const start = toMs(value);
  const end = nowMsOf(now);
  if (start == null) return 0;
  return Math.max(0, Math.floor((end - start) / 1000));
}

// The same local time helper Recent calls uses, so a callback time and a
// call time never disagree. `now` is the reference day for the date rule.
export function formatLocalTime(value, now = new Date()) {
  const ms = toMs(value);
  if (ms == null) return "—";
  return when(ms, now);
}

export function countText(count) {
  const n = Number(count) || 0;
  return n === 1 ? "once" : `${n} times`;
}

function digitsOnly(value) {
  return String(value ?? "").replace(/\D/g, "");
}

function phoneKey(value) {
  const digits = digitsOnly(value);
  return digits.length >= 7 ? digits.slice(-10) : "";
}

function callbackLineId(callback) {
  return callback?.queue_id ?? callback?.line_id ?? null;
}

function findLine(state, lineId) {
  return lineId
    ? (state?.lines ?? state?.queues ?? []).find((line) => line.id === lineId) ?? null
    : null;
}

function lineNameOf(state, lineId) {
  return findLine(state, lineId)?.name ?? "Unknown line";
}

// A callback's heading: its name when it has a real one, else its phone number.
function callbackHeading(name, phone, record = null) {
  const label = visibleText(name ?? "", { record, mode: "caller" }).trim();
  if (firstName(label) !== THE_CALLER) return label;
  if (!String(phone ?? "").trim()) return "Callback request";
  return visibleText(phone, { record, mode: "caller" });
}

// Viewer state carries the live records under `snapshot`. The lines screens
// read them at the top level, like lib/lines.mjs does.
export function linesStateFrom(state) {
  const snap = state?.snapshot ?? {};
  const queues = snap.queues ?? snap.lines ?? state?.queues ?? state?.lines ?? [];
  return {
    ...state,
    lines: queues,
    queues,
    calls: snap.calls ?? state?.calls ?? [],
    callbacks: snap.callbacks ?? state?.callbacks ?? [],
    agents: withOfferPresence(
      snap.agents ?? state?.agents ?? [],
      state?.softphone?.enabled === true,
    ),
  };
}

// The callback offer card on a staff tab. Only a pending callback whose live
// offer names this person shows.
export function callbackOfferView(state, agentId, now) {
  const nowMs = nowMsOf(now);
  const callback = (state?.callbacks ?? []).find((cb) =>
    cb.status === "pending" &&
    cb.offered_agent_id === agentId &&
    (cb.offer_expires_at == null || (toMs(cb.offer_expires_at) ?? 0) > nowMs));
  if (!callback) return null;
  const line = findLine(state, callbackLineId(callback));
  const lineName = line?.name ?? "Unknown line";
  const name = visibleText(callback.name ?? "Callback request", {
    record: callback,
    mode: "caller",
  });
  const phoneText = visibleText(callback.phone ?? "", { record: callback });
  const offeredAt = toMs(callback.updated_at) ??
    ((toMs(callback.offer_expires_at) ?? nowMs + CALLBACK_ANSWER_MS) - CALLBACK_ANSWER_MS);
  const elapsedSeconds = Math.max(0, Math.floor((nowMs - offeredAt) / 1000));
  const askedCount = Math.max(1, Number(callback.asked_count) || 1);
  return {
    callbackId: callback.id,
    agentId,
    name,
    heading: callbackHeading(name, callback.phone, callback),
    phone: phoneText,
    phoneText,
    lineId: line?.id ?? callbackLineId(callback),
    lineName,
    askedCount,
    askedText: countText(askedCount),
    waitingSince: callback.waiting_since ?? callback.created_at ?? null,
    waitingSinceText: formatLocalTime(callback.waiting_since ?? callback.created_at, nowMs),
    reason: visibleText(callback.reason ?? "Callback requested", { record: callback }),
    offeredAt: offeredAt == null ? null : new Date(offeredAt).toISOString(),
    offerExpiresAt: callback.offer_expires_at ?? null,
    elapsedSeconds,
    timeText: formatClock(elapsedSeconds),
    hint: `Not dialed yet. Press Call to ring ${firstName(name)}.`,
  };
}

function callbackSortMs(callback) {
  return toMs(callback.waiting_since ?? callback.created_at ?? callback.order_since) ??
    Number.MAX_SAFE_INTEGER;
}

// The Callbacks list. Open rows stay visible until acted on: pending, calling
// and failed. Completed and canceled rows fold under Closed.
export function callbacksView(state, { now } = {}) {
  const nowMs = nowMsOf(now);
  const callbacks = state?.callbacks ?? [];
  const open = callbacks
    .filter((cb) => ["pending", "calling", "failed"].includes(cb.status))
    .slice()
    .sort((a, b) => callbackSortMs(a) - callbackSortMs(b) ||
      String(a.id).localeCompare(String(b.id)));
  const rows = open.map((cb) => {
    const line = findLine(state, callbackLineId(cb));
    const name = visibleText(cb.name ?? "Callback request", {
      record: cb,
      mode: "caller",
    });
    const lineName = line?.name ?? "Unknown line";
    const heading = callbackHeading(cb.name ?? "Callback request", cb.phone, cb);
    const phoneText = visibleText(cb.phone ?? "", { record: cb, mode: "callback" });
    const hint = phoneText !== visibleText(cb.phone ?? "", { record: cb })
      ? phoneText
      : null;
    const reasonText = visibleText(cb.reason ?? "Callback requested", { record: cb });
    const failed = cb.status === "failed";
    const waitSince = cb.waiting_since ?? cb.created_at ?? cb.order_since;
    const waitText = formatClock(secondsSince(waitSince, nowMs));
    let meta;
    if (failed) {
      const plain = typeof cb.last_error === "string" ? cb.last_error.trim() : "";
      meta = plain && /\s/.test(plain) ? plain : `No answer after ${MAX_ATTEMPTS} tries`;
    } else {
      const parts = [lineName, `asked ${countText(cb.asked_count ?? 1)}`, `waited ${waitText}`];
      if (cb.source === "caller_typed") parts.push("number typed by caller");
      else if (waitSince != null) parts.push(`asked ${formatLocalTime(waitSince, nowMs)}`);
      meta = parts.join(", ");
    }
    const canAct = cb.status === "pending" || failed;
    const nextTry = toMs(cb.next_try_at);
    const scheduled = toMs(cb.scheduled_at);
    const retryAtMs = Math.max(
      nextTry != null && nextTry > nowMs ? nextTry : -Infinity,
      scheduled != null && scheduled > nowMs ? scheduled : -Infinity,
    );
    // With busy lines off there is no callback ordering or line-hours gate:
    // a pending request is always due and callable.
    const ordering = state?.busyLinesEnabled !== false;
    const notDue = cb.status === "pending" &&
      ((ordering && toMs(cb.order_since) == null) || Number.isFinite(retryAtMs));
    const retryAt = Number.isFinite(retryAtMs)
      ? new Date(retryAtMs).toISOString()
      : null;
    const lineClosed = cb.status === "pending" &&
      ordering && toMs(cb.order_since) == null &&
      nextLineOpen(line, nowMs) === null;
    const openingAt = callbackNextMoment(cb, line, nowMs);
    const retryText = lineClosed
      ? "Waiting for the line to open"
      : notDue
        ? (retryAt
            ? `Try again at ${formatLocalTime(retryAt, nowMs)}`
            : openingAt != null && openingAt > nowMs && toMs(cb.next_try_at) == null &&
                toMs(cb.scheduled_at) == null
              ? `Line opens ${formatLocalTime(openingAt, nowMs)}`
              : "Not due yet")
        : null;
    const prefix = heading === phoneText || phoneText === reasonText
      ? ""
      : `${phoneText}, `;
    return {
      id: cb.id,
      callback: cb,
      name: heading,
      phone: phoneText,
      summary: hint ? reasonText : `${prefix}${reasonText}`,
      hint,
      status: cb.status,
      isFailed: failed,
      calling: cb.status === "calling",
      sourceTyped: cb.source === "caller_typed",
      meta,
      waitText,
      notDue,
      retryAt,
      retryText,
      canCallBack: canAct && !notDue,
      canClose: canAct,
      closeLabel: failed ? "Close" : "Cancel",
      closeReason: failed ? "closed" : "cancelled",
    };
  });
  const closed = callbacks
    .filter((cb) => ["completed", "cancelled"].includes(cb.status))
    .slice()
    .sort((a, b) => (toMs(b.ended_at) ?? 0) - (toMs(a.ended_at) ?? 0) ||
      String(a.id).localeCompare(String(b.id)))
    .map((cb) => {
      const statusLabel = cb.status === "cancelled" ? "canceled" : cb.status;
      const heading = callbackHeading(cb.name, cb.phone, cb);
      return {
        id: cb.id,
        name: heading,
        status: cb.status,
        label: `${heading}, ${statusLabel}`,
      };
    });
  return {
    rows,
    closed,
    closedCount: closed.length,
    lines: (state?.lines ?? []).map((line) => ({ id: line.id, name: line.name })),
  };
}

// The notice on a live call when that number already waits for a callback.
export function callbackNoticeForCall(state, call) {
  if (!call || call.state === "ended") return null;
  const callKey = phoneKey(call.caller_number);
  const destinationKey = phoneKey(call.destination_number);
  const matches = (state?.callbacks ?? [])
    .filter((cb) => cb.status === "pending")
    .filter((cb) => {
      if (cb.source_call_id && cb.source_call_id === call.id) return true;
      const key = phoneKey(cb.phone);
      return Boolean(key) && (key === callKey || key === destinationKey);
    })
    .sort((a, b) => callbackSortMs(a) - callbackSortMs(b));
  const callback = matches[0];
  if (!callback) return null;
  return {
    callbackId: callback.id,
    name: visibleText(callback.name ?? "Callback request", {
      record: callback,
      mode: "caller",
    }),
    phone: visibleText(callback.phone ?? "", { record: callback }),
    text: "This number is waiting for a call back.",
    actionLabel: "Close callback",
  };
}

function recordName(entry, record) {
  if (entry.kind === "callback") return callbackHeading(record?.name, record?.phone, record);
  return visibleText(
    record?.caller_label ?? record?.caller_name ?? record?.name ?? "Caller",
    { record, mode: "caller" },
  );
}

// One waiting order for callers and due callbacks: overdue first, then line
// priority, then longest wait.
export function waitingOrderView(state, now) {
  const nowMs = nowMsOf(now);
  const entries = rankEntries(state, nowMs);
  const rows = entries.map((entry, index) => {
    const line = findLine(state, entry.lineId);
    const lineName = line?.name ?? "Unknown line";
    const record = entry.kind === "callback"
      ? (state.callbacks ?? []).find((cb) => cb.id === entry.id)
      : (state.calls ?? []).find((call) => call.id === entry.id);
    const name = recordName(entry, record);
    const timeText = formatClock(secondsSince(entry.clock, nowMs));
    return {
      number: index + 1,
      kind: entry.kind,
      id: entry.id,
      lineId: entry.lineId,
      lineName,
      name,
      timeText,
      description: entry.kind === "callback"
        ? `${lineName}, call back due, waited ${timeText}`
        : `${lineName}, waiting ${timeText}`,
      overdue: Boolean(entry.overdue),
      note: entry.overdue ? "Overdue: goes ahead of every line" : null,
    };
  });
  return { count: rows.length, rows, entries };
}

function longestWaitText(seconds) {
  const value = Number(seconds ?? DEFAULT_MAX_WAIT_S);
  const mins = (Number.isFinite(value) ? value : DEFAULT_MAX_WAIT_S) / 60;
  return Number.isInteger(mins) ? `${mins} min` : `${Math.round(mins * 10) / 10} min`;
}

export function linesSummaryView(state, now) {
  const nowMs = nowMsOf(now);
  const entries = rankEntries(state, nowMs);
  const rows = (state?.lines ?? []).map((line) => {
    const own = entries.filter((entry) => entry.lineId === line.id);
    const waiting = own.length;
    const clocks = own
      .map((entry) => toMs(entry.clock))
      .filter((ms) => ms != null);
    const oldestClock = clocks.length ? Math.min(...clocks) : null;
    const oldestSeconds = oldestClock == null
      ? null
      : Math.max(0, Math.floor((nowMs - oldestClock) / 1000));
    const oldestText = oldestSeconds == null
      ? "—"
      : formatClock(oldestSeconds);
    const maxWait = Number(line.max_wait_seconds);
    const freeStaff = freeStaffForLine(state, line, nowMs);
    return {
      id: line.id,
      name: line.name,
      waiting,
      oldestText,
      oldestSeconds,
      oldestSince: oldestClock == null ? null : new Date(oldestClock).toISOString(),
      maxWaitSeconds: Number.isFinite(maxWait) && maxWait > 0 ? maxWait : null,
      longestWaitText: longestWaitText(line.max_wait_seconds),
      freeStaff,
      // A line is hot only when more than one caller waits and free skilled
      // people are fewer than the callers waiting.
      hot: waiting >= 2 && waiting > freeStaff,
    };
  });
  return { rows };
}

// Form values for one line's Setup card. Days are read back as one of the two
// choices the form offers: Monday to Friday or Every day.
export function lineLimitsView(state, lineId) {
  const line = findLine(state, lineId);
  if (!line) return null;
  const hours = line.business_hours ?? null;
  const days = Array.isArray(hours?.days) &&
    EVERYDAY_DAYS.every((day) => hours.days.map(Number).includes(day))
    ? "everyday"
    : "weekdays";
  const timezone = hours?.timezone || "America/New_York";
  return {
    lineId: line.id,
    lineName: line.name,
    title: `${line.name}: hours and waiting`,
    values: {
      days,
      open: hours?.open || "08:00",
      close: hours?.close || "18:00",
      timezone,
      afterHoursMessage: line.after_hours_message ?? "",
      maxWaitMinutes: String(Math.round(
        Number(line.max_wait_seconds ?? DEFAULT_MAX_WAIT_S) / 60,
      )),
      maxWaiting: line.max_waiting == null ? "" : String(line.max_waiting),
      after: line.overflow_queue_id ? "move" : "offer",
      overflowQueueId: line.overflow_queue_id ?? "",
    },
    otherLines: (state?.lines ?? [])
      .filter((item) => item.id !== line.id)
      .map((item) => ({ id: item.id, name: item.name })),
    timezones: TIME_ZONES.includes(timezone) ? TIME_ZONES : [...TIME_ZONES, timezone],
  };
}
