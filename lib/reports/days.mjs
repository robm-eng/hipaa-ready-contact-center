// Day and zone helpers for call reports. Pure: no storage, network or Center.
import { DEFAULT_BUSINESS_HOURS } from "../routing.mjs";

export const REPORT_ZONE = DEFAULT_BUSINESS_HOURS.timezone;
export const REPORT_GOAL_SECONDS = 30;
export const PERIODS = ["today", "7d", "30d"];

export function reportError(code, message) {
  return Object.assign(new Error(message), { status: 400, code });
}

export function msOf(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : null;
}

const formatters = new Map();

function partsOf(ms, zone) {
  let formatter = formatters.get(zone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: zone,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    formatters.set(zone, formatter);
  }
  const out = {};
  for (const part of formatter.formatToParts(new Date(ms))) {
    if (part.type !== "literal") out[part.type] = Number(part.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour,
    minute: out.minute,
    second: out.second,
  };
}

const dayCache = new Map();
const DAY_CACHE_LIMIT = 50000;

export function localDay(at, zone = REPORT_ZONE) {
  const ms = msOf(at);
  if (ms === null) return null;
  const key = `${zone}|${ms}`;
  const cached = dayCache.get(key);
  if (cached !== undefined) return cached;
  const p = partsOf(ms, zone);
  const year = String(p.year).padStart(4, "0");
  const month = String(p.month).padStart(2, "0");
  const date = String(p.day).padStart(2, "0");
  const day = `${year}-${month}-${date}`;
  if (dayCache.size >= DAY_CACHE_LIMIT) dayCache.clear();
  dayCache.set(key, day);
  return day;
}

function parseDay(day) {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? ""));
  if (!match) throw reportError("INVALID_DAY", "day must be YYYY-MM-DD");
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const check = new Date(Date.UTC(year, month - 1, date));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== date
  ) {
    throw reportError("INVALID_DAY", "day must be a real date");
  }
  return { year, month, date };
}

export function addDays(day, delta) {
  const { year, month, date } = parseDay(day);
  const next = new Date(Date.UTC(year, month - 1, date + Math.trunc(Number(delta) || 0)));
  const yearText = String(next.getUTCFullYear()).padStart(4, "0");
  const monthText = String(next.getUTCMonth() + 1).padStart(2, "0");
  const dateText = String(next.getUTCDate()).padStart(2, "0");
  return `${yearText}-${monthText}-${dateText}`;
}

function zonedTimeMs(year, month, date, hour, minute, second, zone) {
  const desired = Date.UTC(year, month - 1, date, hour, minute, second);
  let guess = desired;
  for (let index = 0; index < 4; index += 1) {
    const p = partsOf(guess, zone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    const diff = desired - shown;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

export function dayBoundsMs(day, zone = REPORT_ZONE) {
  const { year, month, date } = parseDay(day);
  const next = addDays(day, 1);
  const nextParts = parseDay(next);
  const startMs = zonedTimeMs(year, month, date, 0, 0, 0, zone);
  const endMs = zonedTimeMs(nextParts.year, nextParts.month, nextParts.date, 0, 0, 0, zone);
  return { day, zone, startMs, endMs };
}

export function periodRange(
  period,
  now = Date.now(),
  zone = REPORT_ZONE,
  goalSeconds = REPORT_GOAL_SECONDS,
) {
  if (!PERIODS.includes(period)) {
    throw reportError("INVALID_PERIOD", "period must be today, 7d or 30d");
  }
  const nowMs = msOf(now);
  if (nowMs === null) throw reportError("INVALID_TIME", "now must be a time");
  let today;
  try {
    today = localDay(nowMs, zone);
  } catch {
    throw reportError("INVALID_ZONE", "zone must be an IANA time zone");
  }
  const count = period === "today" ? 1 : period === "7d" ? 7 : 30;
  const from = addDays(today, -(count - 1));
  const days = Array.from({ length: count }, (_, index) => addDays(from, index));
  const bounds = days.map((day) => dayBoundsMs(day, zone));
  const goal = Number(goalSeconds);
  const resolvedGoal = Number.isFinite(goal) && goal > 0 ? Math.floor(goal) : REPORT_GOAL_SECONDS;
  return {
    period,
    from,
    to: today,
    days,
    bounds,
    zone,
    goalSeconds: resolvedGoal,
    nowMs,
    startMs: bounds[0].startMs,
    endMs: bounds[bounds.length - 1].endMs,
  };
}
