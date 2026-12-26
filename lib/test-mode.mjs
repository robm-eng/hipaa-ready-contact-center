// AI test mode. For a short, limited time it lets the app use two exact test
// numbers that are otherwise refused: the AI customer and the AI staff member.
// Every other blocked number stays blocked. The clock is checked on every use,
// so an expired run is closed even if no cleanup has run yet.

import { normalizePhoneInput } from "./phone.mjs";

export const TEST_NUMBERS = Object.freeze({
  customer: "+12028675302",
  staff: "+12028675303",
});
export const TEST_RUN_MAX_MINUTES = 120;
export const TEST_RUN_MAX_CALLS = 30;
// A declined or unanswered call can ring staff again. Stop a loop from dialing forever.
export const TEST_RUN_MAX_DIALS_PER_CALL = 8;

const KEY = Symbol.for("cc.testRun");

export function isTestNumber(value) {
  return Object.values(TEST_NUMBERS).includes(normalizePhoneInput(value));
}

export function setActiveTestRun(run) {
  globalThis[KEY] = run ?? null;
}

export function activeTestRun(now = Date.now()) {
  const run = globalThis[KEY] ?? null;
  if (!run || run.endedAt) return null;
  const expires = Date.parse(run.expiresAt);
  return Number.isFinite(expires) && now < expires ? run : null;
}

export function currentTestRunRecord() {
  return globalThis[KEY] ?? null;
}

// Numbers the guards may accept right now. Empty unless a run is open.
export function activeTestNumbers(now = Date.now()) {
  return activeTestRun(now) ? Object.values(TEST_NUMBERS) : [];
}

function limit(value, max, label) {
  if (value === undefined || value === null || value === "") return max;
  const number = Number(value);
  if (!Number.isInteger(number) || number < 1 || number > max) {
    throw Object.assign(new Error(`${label} must be a whole number from 1 to ${max}.`), { status: 400 });
  }
  return number;
}

export function testRunLimits({ minutes, maxCalls } = {}) {
  return {
    minutes: limit(minutes, TEST_RUN_MAX_MINUTES, "Minutes"),
    maxCalls: limit(maxCalls, TEST_RUN_MAX_CALLS, "Calls"),
  };
}

export function publicTestRun(now = Date.now()) {
  const run = activeTestRun(now);
  if (!run) return { active: false };
  return {
    active: true,
    id: run.id,
    startedAt: run.startedAt,
    expiresAt: run.expiresAt,
    maxCalls: run.maxCalls,
    callsUsed: Object.keys(run.calls).length,
    numbers: Object.values(TEST_NUMBERS),
  };
}
