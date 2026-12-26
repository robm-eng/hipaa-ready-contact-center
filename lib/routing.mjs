// Shared routing, destination validation and business-hours helpers.
// No PHI, no secrets. Demo data is fictional.

import { activeTestNumbers, isTestNumber } from "./test-mode.mjs";
import { copyAllowedNumbers, copyOfLive } from "./copy-guard.mjs";
import {
  AI_TEST_NUMBER_MESSAGE,
  DESTINATION_REQUIRED_MESSAGE,
  NOT_ALLOWLISTED_MESSAGE,
  OTHER_APP_NUMBER_MESSAGE,
  PHONE_NUMBER_INVALID_MESSAGE,
  PREMIUM_NUMBER_MESSAGE,
  SAMPLE_555_MESSAGE,
  SIP_ADDRESS_INVALID_MESSAGE,
} from "./refusal-messages.mjs";

export const DEFAULT_DISPOSITIONS = [
  "Resolved",
  "Callback scheduled",
  "Transferred",
  "Follow-up needed",
  "No answer",
];

export const DEFAULT_NUMBER_ROUTES = [
  {
    phone_number: "+12028675300",
    label: "Contact center main line",
    greeting: null,
    menu_prompt: null,
    queue_map: { "1": "q_intake", "2": "q_referral", "3": "q_triage" },
    default_queue: "q_intake",
    priority: 0,
    enabled: true,
  },
];

export const DEFAULT_BUSINESS_HOURS = {
  days: [1, 2, 3, 4, 5],
  open: "08:00",
  close: "18:00",
  timezone: "America/New_York",
};

const BLOCKED_LIVE_DESTINATIONS = new Set([
  "+12028675302", // fictional AI test caller
  "+12028675303", // retired Test Desk line
  "+12028675304", // belongs to another application; never touch
]);

export function normalizeDestination(value) {
  const raw = String(value ?? "").trim();
  if (!raw) return "";
  if (/^sip:/i.test(raw)) return raw.replace(/^sip:/i, "sip:");
  if (/^tel:/i.test(raw)) return raw.slice(4).trim();
  return raw;
}

export function isE164(value) {
  return /^\+[1-9]\d{7,14}$/.test(String(value ?? "").trim());
}

export function isSipUri(value) {
  return /^sip:[^\s@]+@[^\s;]+(?:;[^\s]*)?$/i.test(String(value ?? "").trim());
}

function isSample555(value) {
  const digits = String(value ?? "").replace(/\D/g, "");
  if (digits.length !== 11 && digits.length !== 10) return false;
  const national = digits.length === 11 ? digits.slice(1) : digits;
  return national.slice(3, 6) === "555";
}

import { defaultEnv } from "./env-default.mjs";
import { isNormalUsDigits } from "./phone.mjs";

export function destinationCheck(to, { mode = "demo", testNumbers, env = defaultEnv() } = {}) {
  const value = normalizeDestination(to);
  const allowedTestNumbers = testNumbers === undefined ? activeTestNumbers() : testNumbers;
  if (!value) return { ok: false, code: "DESTINATION_REQUIRED", message: DESTINATION_REQUIRED_MESSAGE };
  if (value.toLowerCase().startsWith("sip:")) {
    if (!isSipUri(value)) {
      return { ok: false, code: "DESTINATION_INVALID", message: SIP_ADDRESS_INVALID_MESSAGE };
    }
    return { ok: true, normalized: value };
  }
  if (!isE164(value)) {
    return { ok: false, code: "DESTINATION_INVALID", message: PHONE_NUMBER_INVALID_MESSAGE };
  }
  if (/^\+1(900|976)/.test(value)) {
    return { ok: false, code: "DESTINATION_PREMIUM", message: PREMIUM_NUMBER_MESSAGE };
  }
  if (value.startsWith("+1") && !isNormalUsDigits(value.slice(2))) {
    return { ok: false, code: "DESTINATION_INVALID", message: PHONE_NUMBER_INVALID_MESSAGE };
  }
  const copyTarget = copyOfLive(env) && copyAllowedNumbers(env).includes(value);
  if (mode === "live") {
    if (BLOCKED_LIVE_DESTINATIONS.has(value) && !allowedTestNumbers.includes(value) && !copyTarget) {
      return {
        ok: false,
        code: "DESTINATION_BLOCKED",
        message: isTestNumber(value) ? AI_TEST_NUMBER_MESSAGE : OTHER_APP_NUMBER_MESSAGE,
      };
    }
    if (isSample555(value)) {
      return {
        ok: false,
        code: "DESTINATION_SAMPLE",
        message: SAMPLE_555_MESSAGE,
      };
    }
    const allow = String(env?.TELNYX_ALLOWED_DESTINATIONS ?? "")
      .split(",")
      .map((item) => item.trim())
      .filter(Boolean);
    if (allow.length > 0 && !allow.includes(value)) {
      return {
        ok: false,
        code: "DESTINATION_NOT_ALLOWLISTED",
        message: NOT_ALLOWLISTED_MESSAGE,
      };
    }
  }
  return { ok: true, normalized: value };
}

export function destinationError(to, options = {}) {
  const check = destinationCheck(to, options);
  if (check.ok) return null;
  throw Object.assign(new Error(check.message), { status: 400, code: check.code });
}

function timeParts(now, timezone) {
  const date = now instanceof Date ? now : new Date(now);
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone || DEFAULT_BUSINESS_HOURS.timezone,
      hour12: false,
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
    });
    const parts = Object.fromEntries(formatter.formatToParts(date).map((part) => [part.type, part.value]));
    const days = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    return {
      day: days[parts.weekday] ?? date.getUTCDay(),
      minutes: Number(parts.hour === "24" ? 0 : parts.hour) * 60 + Number(parts.minute),
    };
  } catch {
    return { day: date.getUTCDay(), minutes: date.getUTCHours() * 60 + date.getUTCMinutes() };
  }
}

function parseClock(value, fallback) {
  const match = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? "").trim());
  if (!match) return fallback;
  return Number(match[1]) * 60 + Number(match[2]);
}

export function withinBusinessHours(hours, now = Date.now()) {
  if (!hours) return true;
  const config = { ...DEFAULT_BUSINESS_HOURS, ...hours };
  const { day, minutes } = timeParts(now, config.timezone);
  if (!Array.isArray(config.days) || !config.days.includes(day)) return false;
  const open = parseClock(config.open, 8 * 60);
  const close = parseClock(config.close, 18 * 60);
  if (close <= open) return minutes >= open || minutes < close;
  return minutes >= open && minutes < close;
}

function zonedDateParts(now, timezone) {
  const date = now instanceof Date ? now : new Date(now);
  try {
    const formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: timezone || DEFAULT_BUSINESS_HOURS.timezone,
      hour12: false,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    const parts = Object.fromEntries(
      formatter.formatToParts(date).map((part) => [part.type, part.value]),
    );
    const hour = Number(parts.hour === "24" ? 0 : parts.hour);
    return {
      year: Number(parts.year),
      month: Number(parts.month),
      day: Number(parts.day),
      hour,
      minute: Number(parts.minute),
    };
  } catch {
    return {
      year: date.getUTCFullYear(),
      month: date.getUTCMonth() + 1,
      day: date.getUTCDate(),
      hour: date.getUTCHours(),
      minute: date.getUTCMinutes(),
    };
  }
}

function localClockToUtc(year, month, day, hour, minute, timezone) {
  const desired = Date.UTC(year, month - 1, day, hour, minute);
  let candidate = desired;
  for (let i = 0; i < 2; i += 1) {
    const shown = zonedDateParts(candidate, timezone);
    const shownUtc = Date.UTC(shown.year, shown.month - 1, shown.day, shown.hour, shown.minute);
    const diff = shownUtc - desired;
    if (diff === 0) break;
    candidate -= diff;
  }
  return candidate;
}

// Next moment in the next 14 days when the line opens, or null when it has no
// opening in that window. An open line returns now.
export function nextOpeningTime(hours, now = Date.now()) {
  const nowMs = now instanceof Date ? now.getTime() : Number(now);
  if (!Number.isFinite(nowMs)) return null;
  if (!hours) return nowMs;
  const config = { ...DEFAULT_BUSINESS_HOURS, ...hours };
  const days = Array.isArray(config.days) ? config.days.map(Number) : [];
  if (days.length === 0) return null;
  if (withinBusinessHours(config, nowMs)) return nowMs;
  const open = parseClock(config.open, 8 * 60);
  const start = zonedDateParts(nowMs, config.timezone);
  const base = Date.UTC(start.year, start.month - 1, start.day);
  for (let offset = 0; offset <= 14; offset += 1) {
    const dayDate = new Date(base + offset * 86400000);
    if (!days.includes(dayDate.getUTCDay())) continue;
    const candidate = localClockToUtc(
      dayDate.getUTCFullYear(),
      dayDate.getUTCMonth() + 1,
      dayDate.getUTCDate(),
      Math.floor(open / 60),
      open % 60,
      config.timezone,
    );
    if (candidate > nowMs) return candidate;
  }
  return null;
}

export function isSampleNumber(value) {
  return isSample555(value);
}
