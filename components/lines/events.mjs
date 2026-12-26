// The one small file between the lines screens and the owner of live state.
// Screens only build these events. The live-state owner connects each type to
// its Center turn:
//   callbacks:claim        -> claimCallback(state, { callbackId, agentId, now })
//   callbacks:decline      -> declineCallbackOffer(state, { callbackId, agentId, now })
//   callbacks:reopen       -> reopenFailed(state, { callbackId, now })
//   callbacks:retry        -> reopenFailed then claimCallback as one turn
//   callbacks:close        -> closeCallback(state, { callbackId, reason, now })
//   callbacks:create       -> requestCallback(state, { phone, name, reason, lineId, source: "staff", now })
//   lines:save_settings    -> update line fields below; used on the next call, never mid-call.
// The hidden preview applies the same events locally through lib/lines.mjs.
import { normalizePhoneInput } from "../../lib/phone.mjs";

export const LINE_EVENTS = Object.freeze({
  callbackClaim: "callbacks:claim",
  callbackDecline: "callbacks:decline",
  callbackReopen: "callbacks:reopen",
  callbackRetry: "callbacks:retry",
  callbackClose: "callbacks:close",
  callbackCreate: "callbacks:create",
  lineSave: "lines:save_settings",
});

export const WEEKDAY_DAYS = Object.freeze([1, 2, 3, 4, 5]);
export const EVERYDAY_DAYS = Object.freeze([0, 1, 2, 3, 4, 5, 6]);

export function callbackClaimEvent(callbackId, agentId) {
  return { type: LINE_EVENTS.callbackClaim, callbackId, agentId };
}

export function callbackDeclineEvent(callbackId, agentId) {
  return { type: LINE_EVENTS.callbackDecline, callbackId, agentId };
}

export function callbackReopenEvent(callbackId) {
  return { type: LINE_EVENTS.callbackReopen, callbackId };
}

export function callbackRetryEvent(callbackId, agentId) {
  return { type: LINE_EVENTS.callbackRetry, callbackId, agentId };
}

export function callbackCloseEvent(callbackId, reason = "closed") {
  return { type: LINE_EVENTS.callbackClose, callbackId, reason };
}

export function callbackCreateEvent({ phone, name, reason, lineId } = {}) {
  return {
    type: LINE_EVENTS.callbackCreate,
    phone: normalizePhoneInput(phone ?? ""),
    name: String(name ?? "").trim() || "Callback request",
    reason: String(reason ?? "").trim() || "Callback requested",
    lineId,
  };
}

// A Failed row reopens and claims as one event/turn; a pending row claims.
export function callbackCallBackEvents(callback, agentId) {
  if (callback?.status === "failed") {
    return [callbackRetryEvent(callback.id, agentId)];
  }
  return [callbackClaimEvent(callback?.id, agentId)];
}

function validClock(value) {
  return /^([01]\d|2[0-3]):[0-5]\d$/.test(String(value ?? "").trim());
}

function validTimezone(value) {
  const zone = String(value ?? "").trim();
  if (!zone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone }).format(0);
    return true;
  } catch {
    return false;
  }
}

function parseWholeNumber(value, { min = 1 } = {}) {
  const text = String(value ?? "").trim();
  if (!/^\d+$/.test(text)) return null;
  const number = Number(text);
  return Number.isSafeInteger(number) && number >= min ? number : null;
}

// Values are the form fields (text inputs and selects). Returns either
// { ok: true, event } or { ok: false, errors } keyed by form field.
export function lineLimitsEvent(state, lineId, values = {}) {
  const line = (state?.lines ?? []).find((item) => item.id === lineId);
  if (!line) return { ok: false, errors: { lineId: "Unknown line." } };
  const errors = {};

  const daysChoice = String(values.days ?? "").trim();
  const days = daysChoice === "weekdays" ? [...WEEKDAY_DAYS]
    : daysChoice === "everyday" ? [...EVERYDAY_DAYS] : null;
  if (!days) errors.days = "Choose the days this line is open.";

  const open = String(values.open ?? "").trim();
  if (!validClock(open)) errors.open = "Use a 24-hour time like 08:00.";
  const close = String(values.close ?? "").trim();
  if (!validClock(close)) errors.close = "Use a 24-hour time like 18:00.";

  const timezone = String(values.timezone ?? "").trim();
  if (!validTimezone(timezone)) errors.timezone = "Choose a valid time zone.";

  const afterHoursMessage = String(values.afterHoursMessage ?? "").trim();
  if (!afterHoursMessage) errors.afterHoursMessage = "Write what callers hear after hours.";

  const maxWaitMinutes = parseWholeNumber(values.maxWaitMinutes);
  if (maxWaitMinutes == null) errors.maxWaitMinutes = "Enter whole minutes, 1 or more.";

  const waitingText = String(values.maxWaiting ?? "").trim();
  const maxWaiting = waitingText === "" ? null : parseWholeNumber(waitingText);
  if (waitingText !== "" && maxWaiting == null) errors.maxWaiting = "Enter a whole number, 1 or more, or leave blank.";

  const after = String(values.after ?? "offer").trim();
  if (after !== "offer" && after !== "move") errors.after = "Choose what happens at the longest wait.";

  let overflowQueueId = null;
  if (after === "move") {
    const targetId = String(values.overflowQueueId ?? "").trim();
    const target = (state?.lines ?? []).find((item) => item.id === targetId);
    if (!targetId || !target || target.id === lineId) {
      errors.overflowQueueId = "Choose another line to move callers to.";
    } else {
      overflowQueueId = targetId;
    }
  }

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    event: {
      type: LINE_EVENTS.lineSave,
      lineId,
      settings: {
        business_hours: { days, open, close, timezone },
        after_hours_message: afterHoursMessage,
        max_wait_seconds: maxWaitMinutes * 60,
        max_waiting: maxWaiting,
        overflow_queue_id: overflowQueueId,
      },
    },
  };
}
