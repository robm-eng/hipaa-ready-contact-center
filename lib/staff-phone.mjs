// Guards that keep evaluation fixtures from being saved as a live staff phone.
// A staff endpoint must be a phone a person answers (or a staffed SIP desk
// phone). It must not point at the Telnyx AI test caller or the retired Test
// Desk credential connection. Pure helpers so the Setup screen and server can
// share the same rules; the live lookup is injected.

import { isSampleEndpoint, normalizePhoneInput } from "./phone.mjs";
import { isTestNumber } from "./test-mode.mjs";
import {
  AI_TEST_NUMBER_MESSAGE,
  SAMPLE_555_MESSAGE,
  STAFF_PHONE_AI_ASSISTANT_MESSAGE,
  STAFF_PHONE_INVALID_MESSAGE,
  STAFF_PHONE_LOOKUP_FAILED_MESSAGE,
} from "./refusal-messages.mjs";

export const STAFF_PHONE_MESSAGES = {
  STAFF_PHONE_AI_ASSISTANT: STAFF_PHONE_AI_ASSISTANT_MESSAGE,
  STAFF_PHONE_TEST_DESK: AI_TEST_NUMBER_MESSAGE,
  STAFF_PHONE_SAMPLE: SAMPLE_555_MESSAGE,
  STAFF_PHONE_LOOKUP_FAILED: STAFF_PHONE_LOOKUP_FAILED_MESSAGE,
};

export const KNOWN_FIXTURE_ENDPOINTS = {
  "+12028675302": { code: "STAFF_PHONE_AI_ASSISTANT", liveOnly: false },
  "+12028675303": { code: "STAFF_PHONE_TEST_DESK", liveOnly: true },
};

export function staffPhoneError(code, message = STAFF_PHONE_MESSAGES[code] || STAFF_PHONE_INVALID_MESSAGE) {
  const error = new Error(message);
  error.status = 400;
  error.code = code;
  return error;
}

export function isAiAssistantConnection(item) {
  const name = String(item?.connection_name ?? item?.connectionName ?? item?.name ?? "")
    .trim()
    .toLowerCase();
  return name.startsWith("ai-assistant-") || name.includes("ai-assistant-");
}

// Synchronous check against known fixtures and any already-fetched Telnyx
// number list. `blocked === true` means the endpoint is definitely not a staff
// phone. Never throws.
export function checkStaffPhoneKnown(endpoint, { mode = "demo", numbers = [], testNumbers = [] } = {}) {
  const value = normalizePhoneInput(endpoint);
  if (!value) return { ok: true, code: null, message: "" };
  if (value.toLowerCase().startsWith("sip:")) return { ok: true, code: null, message: "" };
  // An open AI test run may use its own exact numbers and nothing else.
  if (testNumbers.includes(value)) return { ok: true, code: null, message: "", testRun: true };
  const live = mode === "live";
  const fixture = KNOWN_FIXTURE_ENDPOINTS[value];
  if (fixture && (live || !fixture.liveOnly)) {
    return {
      ok: false,
      code: fixture.code,
      message: isTestNumber(value) ? AI_TEST_NUMBER_MESSAGE : STAFF_PHONE_MESSAGES[fixture.code],
    };
  }
  if (live && isSampleEndpoint(value)) {
    return { ok: false, code: "STAFF_PHONE_SAMPLE", message: STAFF_PHONE_MESSAGES.STAFF_PHONE_SAMPLE };
  }
  const match = (Array.isArray(numbers) ? numbers : []).find(
    (item) => normalizePhoneInput(item?.phone_number ?? item?.phoneNumber) === value,
  );
  if (match && isAiAssistantConnection(match)) {
    return {
      ok: false,
      code: "STAFF_PHONE_AI_ASSISTANT",
      message: STAFF_PHONE_MESSAGES.STAFF_PHONE_AI_ASSISTANT,
    };
  }
  return { ok: true, code: null, message: "" };
}

// Full guard. In live mode a PSTN number is looked up on the Telnyx account.
// Any lookup failure fails closed so an AI-assistant routing number cannot be
// saved while the account cannot be read.
export async function validateStaffPhone(
  endpoint,
  { mode = "demo", client = null, numbers = [], testNumbers = [] } = {},
) {
  const known = checkStaffPhoneKnown(endpoint, { mode, numbers, testNumbers });
  if (!known.ok || known.testRun) return known;
  const value = normalizePhoneInput(endpoint);
  if (mode !== "live" || !value || value.toLowerCase().startsWith("sip:")) return known;
  if (!client) {
    return {
      ok: false,
      code: "STAFF_PHONE_LOOKUP_FAILED",
      message: STAFF_PHONE_MESSAGES.STAFF_PHONE_LOOKUP_FAILED,
    };
  }
  const alreadyListed = (Array.isArray(numbers) ? numbers : []).some(
    (item) => normalizePhoneInput(item?.phone_number ?? item?.phoneNumber) === value,
  );
  if (alreadyListed) return known;
  try {
    const result = await client.findPhoneNumber(value);
    return checkStaffPhoneKnown(endpoint, { mode, numbers: result?.data ?? [] });
  } catch {
    return {
      ok: false,
      code: "STAFF_PHONE_LOOKUP_FAILED",
      message: STAFF_PHONE_MESSAGES.STAFF_PHONE_LOOKUP_FAILED,
    };
  }
}
