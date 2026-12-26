import { checkStaffPhoneKnown, staffPhoneError } from "../staff-phone.mjs";
import { destinationError, normalizeDestination } from "../routing.mjs";
import { isFictional555Number } from "../number-inventory.mjs";
import { logger } from "../logger.mjs";
import { SAMPLE_555_MESSAGE } from "../refusal-messages.mjs";
import { defaultEnv } from "../env-default.mjs";
import { copyAllowedNumbers, copyOfLive } from "../copy-guard.mjs";

// Dial pacing per account, from Telnyx's dials-per-second page:
// https://developers.telnyx.com/docs/voice/programmable-voice/dials-per-second-limit
// 30 dials per second, in fixed 5 s windows (150 dials per window per region).
export const DIALS_PER_SECOND = 30;
export const DIAL_WINDOW_MS = 5000;
export const DIALS_PER_WINDOW = 150;

// Dial pacing is per Telnyx account. The Center settings record is the source;
// the env var is only a local fallback.
export function dialAccountId(records, env = defaultEnv()) {
  return (
    records?.settings?.accountId ??
    records?.settings?.telnyxAccountId ??
    env?.TELNYX_ACCOUNT_ID ??
    "default"
  );
}

export function createDialPacer({
  perSecond = DIALS_PER_SECOND,
  windowMs = DIAL_WINDOW_MS,
  perWindow = DIALS_PER_WINDOW,
} = {}) {
  const accounts = new Map();
  function take(accountId, now) {
    const at = Number(now);
    const key = accountId ?? "default";
    let state = accounts.get(key);
    if (!state) {
      state = { times: [], windowStart: null, windowCount: 0 };
      accounts.set(key, state);
    }
    const windowStart = Math.floor(at / windowMs) * windowMs;
    if (state.windowStart !== windowStart) {
      state.windowStart = windowStart;
      state.windowCount = 0;
    }
    state.times = state.times.filter((time) => time + 1000 > at);
    if (state.windowCount >= perWindow) {
      return { allowed: false, waitMs: Math.max(1, windowStart + windowMs - at) };
    }
    if (state.times.length >= perSecond) {
      return { allowed: false, waitMs: Math.max(1, state.times[0] + 1000 - at) };
    }
    state.windowCount += 1;
    state.times.push(at);
    return { allowed: true, waitMs: 0 };
  }
  return { take };
}

// All checks before a live dial: test numbers, staff phone, allowed numbers.
export async function checkDialDestination(
  command,
  { client, mode, call, knownNumbers, admitTestDestination },
) {
  const destination = normalizeDestination(command.to);
  // D11: refuse blocked evaluation fixtures and AI-assistant endpoints on the
  // dial path, not only when saving settings. Check the staff-phone guard
  // first so a stored fixture gets the clearer staff-phone error code.
  const admitted = await admitTestDestination(destination, call);
  const copyEnv = defaultEnv();
  const copyTarget =
    copyOfLive(copyEnv) && copyAllowedNumbers(copyEnv).includes(normalizeDestination(destination));
  const testNumbers = copyTarget
    ? Array.from(new Set([...(admitted ?? []), normalizeDestination(destination)]))
    : admitted;
  const testNumber = testNumbers.length > 0;
  const known = checkStaffPhoneKnown(destination, {
    mode,
    numbers: knownNumbers,
    testNumbers,
  });
  if (!known.ok) throw staffPhoneError(known.code, known.message);
  // D15: server-side destination validation on every dial (including test/eval).
  destinationError(destination, { mode, testNumbers });
  if (mode === "live" && !testNumber && !destination.toLowerCase().startsWith("sip:")) {
    try {
      const found = await client.findPhoneNumber(destination);
      const remote = checkStaffPhoneKnown(destination, { mode, numbers: found?.data ?? [] });
      if (!remote.ok) throw staffPhoneError(remote.code, remote.message);
    } catch (error) {
      if (error?.code && String(error.code).startsWith("STAFF_PHONE")) throw error;
      if (error?.status === 400) throw error;
      logger.warn("staff_phone_dial_lookup_failed", { status: error?.status ?? 0 });
      throw staffPhoneError("STAFF_PHONE_LOOKUP_FAILED");
    }
  }
  if (isFictional555Number(command.to) || isFictional555Number(destination)) {
    if (mode === "live") {
      throw staffPhoneError("DESTINATION_SAMPLE", SAMPLE_555_MESSAGE);
    }
  }
  return destination;
}
