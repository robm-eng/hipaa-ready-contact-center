import { lineRule } from "./lines.mjs";
import { escapeSsml, menuWords, speakSsml, startingMenu } from "./menus.mjs";

export { escapeSsml };

export const IVR_MENU =
  "Thank you for calling Contact Center. Press 1 to speak with someone.";
export const IVR_MENU_REST =
  "Press 2 for billing, 3 for tier 2 triage, or 4 to request a callback. Or stay on the line.";
export const IVR_MENU_TIMEOUT_MS = 8000;
export const IVR_MENU_BREAK_MS = 4000;

export const IVR_INVALID_PREFIX = "That was not a valid choice. ";

// One re-offer after a wrong key, then fall back to intake so a caller is
// never stuck in the menu.
export const IVR_MAX_ATTEMPTS = 2;
// Once the single menu message and its gather window should have finished, a
// silent caller is moved to the default queue after this grace period.
export const IVR_STUCK_GRACE_MS = 15000;

// One spoken menu: first message, 4 s pause, then the rest (if any).
export function ivrMenuSsml(first, second = "") {
  return speakSsml(first, second);
}

// Spoken prompts run at roughly 2.5 words per second; the gather command then
// waits timeoutMillis for a digit. SSML breaks add their paused time.
export function ivrPromptWindowMs(payload = IVR_MENU, timeoutMillis = IVR_MENU_TIMEOUT_MS) {
  const raw = String(payload ?? "").trim() || IVR_MENU;
  const breakMs = [...raw.matchAll(/<break\s+time="([\d.]+)s"\s*\/>/gi)].reduce(
    (sum, match) => sum + Number(match[1]) * 1000, 0);
  const text = raw.replace(/<break[^>]*\/>/gi, " ").replace(/<[^>]+>/g, " ").trim();
  const words = text.split(/\s+/).filter(Boolean).length;
  return Math.ceil((words / 2.5) * 1000) + breakMs + timeoutMillis + IVR_STUCK_GRACE_MS;
}

// Old call sites read today's settings through {first, second, choices}; the
// words live in menus.mjs.
export function ivrMenuFor({ greeting, queueMap, queues, organizationName, menuPrompt } = {}) {
  const content = startingMenu({
    route: {
      greeting: greeting ?? null,
      menu_prompt: menuPrompt ?? null,
      queue_map: queueMap,
    },
    queues,
    organizationName,
    brandGreeting: null,
  });
  const { first, rest, choices } = menuWords(content);
  return { first, second: rest, choices };
}

export function ivrGatherCommand({
  sessionId,
  callControlId,
  attempt = 0,
  payload = null,
  validDigits = lineRule("validDigits"),
  timeoutMillis = IVR_MENU_TIMEOUT_MS,
} = {}) {
  return {
    type: "gather",
    sessionId,
    callControlId,
    payload: payload || ivrMenuSsml(IVR_MENU),
    payload_type: "ssml",
    voice: "female",
    language: "en-US",
    valid_digits: validDigits,
    timeout_millis: timeoutMillis,
    maximum_tries: 1,
    minimum_digits: 1,
    maximum_digits: 1,
    inter_digit_timeout_millis: 1500,
    attempt,
  };
}
