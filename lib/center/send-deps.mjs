// Shared sender execution context for the in-process app and the hosted
// Center actor. Keeping liveReady and knownNumbers here means the dial guard
// cannot drift or be switched off in one runtime.
import { telnyxConfig } from "../mode.mjs";
import { defaultEnv } from "../env-default.mjs";
import { copyUsageFromRecords } from "../copy-guard.mjs";

function knownNumbersOf(records, settings) {
  for (const list of [
    settings?.knownNumbers,
    settings?.known_numbers,
    settings?.phoneNumbers,
    records?.knownNumbers,
    records?.["known-numbers"],
  ]) {
    if (Array.isArray(list)) return list;
  }
  const numbered = [];
  for (const [key, value] of Object.entries(records ?? {})) {
    if (key.startsWith("number:") && value && typeof value === "object") numbered.push(value);
  }
  return numbered;
}

export function sendDeps(records = {}, { callId = "", env = defaultEnv(), knownNumbers, now } = {}) {
  const safeRecords = records && typeof records === "object" ? records : {};
  const id = String(callId ?? "");
  const call = safeRecords[`call:${id}`] ?? null;
  const legs = [];
  for (const [key, value] of Object.entries(safeRecords)) {
    if (!key.startsWith("leg:") || !value || typeof value !== "object") continue;
    if (value.work_item_id === id && value.id) legs.push(value);
  }
  const settings = safeRecords.settings ?? {};
  const config = telnyxConfig(env);
  return {
    call,
    legs,
    settings,
    liveReady: Boolean(config.live && settings.connectionId && settings.fromNumber),
    knownNumbers: Array.isArray(knownNumbers)
      ? knownNumbers
      : knownNumbersOf(safeRecords, settings),
    copyUsage: copyUsageFromRecords(safeRecords, { env, now }),
  };
}
