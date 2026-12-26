// Decisions and prompts shared by both menu paths in the call engine: the
// lines-routed path and the legacy live path. Pure except for the call record
// it updates; callers own time, speech marking and sending commands.
import { menuWords, pressKey, startingMenu } from "./menus.mjs";
import {
  IVR_INVALID_PREFIX,
  IVR_MAX_ATTEMPTS,
  IVR_MENU_TIMEOUT_MS,
  ivrGatherCommand,
  ivrMenuSsml,
  ivrPromptWindowMs,
} from "./ivr.mjs";

export function menuForCall(call, { route, queues, settings } = {}) {
  if (call?.menu && typeof call.menu === "object") return call.menu;
  return startingMenu({
    route: route?.enabled === false ? null : route,
    queues,
    organizationName: settings?.organizationName,
    brandGreeting: settings?.brandGreeting,
  });
}

export function menuValidDigits(menu) {
  const keys = Array.isArray(menu?.keys) ? menu.keys : [];
  return keys.map((key) => String(key?.digit ?? "")).join("");
}

export function clearCallMenu(call) {
  if (call) delete call.menu;
}

// One key decision for a gather result or DTMF digit: stale guard, wrong-key
// repeat or go, and the ending pressKey chooses from the call's menu.
export function chooseMenuStep(call, { menu, digits, options = {} } = {}) {
  const raw = String(digits ?? "").trim();
  const eventAttempt = Number.isInteger(options.attempt) ? options.attempt : null;
  const keys = Array.isArray(menu?.keys) ? menu.keys : [];
  const validKey = Boolean(raw) && keys.some((key) => String(key?.digit ?? "") === raw);
  if (!validKey) {
    if (eventAttempt !== null && eventAttempt !== (call.ivr_attempt ?? 0)) {
      return { ignored: true, staleAttempt: true, menu, raw, validKey: false };
    }
    const timedOut = !raw || options.reason === "timeout";
    const reason = timedOut ? "timeout" : "invalid";
    const attempts = (call.ivr_attempts ?? 0) + 1;
    call.ivr_attempts = attempts;
    call.ivr_choice = raw || reason;
    if (!timedOut && attempts < IVR_MAX_ATTEMPTS && !options.skipRetry) {
      const nextAttempt = (call.ivr_attempt ?? 0) + 1;
      call.ivr_attempt = nextAttempt;
      call.ivr_stage = "reoffer";
      return { ignored: false, retry: true, reason, attempt: nextAttempt, menu, raw, validKey: false };
    }
    const wrongBefore = attempts >= IVR_MAX_ATTEMPTS || options.skipRetry === true;
    const step = pressKey(menu, { digit: raw || null, wrongBefore });
    return {
      ignored: false,
      retry: false,
      reason,
      menu,
      raw,
      validKey: false,
      ending: step.ending,
      by: step.by,
    };
  }
  const step = pressKey(menu, { digit: raw, wrongBefore: false });
  return {
    ignored: false,
    retry: false,
    menu,
    raw,
    validKey: true,
    ending: step.ending,
    by: step.by,
  };
}

export function buildRepeatGather(call, { menu, callControlId = null, markSpeech = null, nowMs = Date.now() } = {}) {
  const words = menuWords(menu);
  const payload = ivrMenuSsml(`${IVR_INVALID_PREFIX}${words.choices || words.first}`);
  const gather = ivrGatherCommand({
    sessionId: call.id,
    callControlId,
    attempt: call.ivr_attempt,
    payload,
    timeoutMillis: IVR_MENU_TIMEOUT_MS,
    validDigits: menuValidDigits(menu),
  });
  call.ivr_stuck_at = new Date(
    nowMs + ivrPromptWindowMs(payload, IVR_MENU_TIMEOUT_MS),
  ).toISOString();
  if (markSpeech) {
    gather.speechId = markSpeech(call, "gather", `${call.id}:gather:${gather.attempt}`);
  }
  return gather;
}

// A message ending stays in the menu state until the caller has heard it.
export function speakMenuMessage(call, customer, text, { callerSpeakCommand, nowMs = Date.now() } = {}) {
  call.ivr_stage = "message";
  call.close_after_clips = true;
  call.disposition = "Heard a message";
  call.ivr_stuck_at = new Date(nowMs + ivrPromptWindowMs(text, 0)).toISOString();
  if (!customer?.call_control_id) return null;
  return callerSpeakCommand(call, customer, String(text ?? ""));
}
