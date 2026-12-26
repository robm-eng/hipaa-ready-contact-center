// Browser storage helpers for the softphone client.
export const PREF_MIC = "cc-softphone-mic";
export const PREF_SPEAKER = "cc-softphone-speaker";
// Remembers that this browser allowed the microphone before, so a reload can
// rejoin a live call without a click when the browser lets sound start.
export const PREF_MIC_GRANTED = "cc-softphone-mic-granted";
// Mute is remembered per tab and per call only. Rejoining the same call after
// a reload keeps mute; every new call starts unmuted.
export const CALL_MUTE_KEY = "cc-softphone-call-mute";

export function safeStorage(getter) {
  try {
    return getter();
  } catch {
    return null;
  }
}

export function readPref(storage, key) {
  try {
    return storage?.getItem?.(key) || "";
  } catch {
    return "";
  }
}

export function writePref(storage, key, value) {
  try {
    if (value) storage?.setItem?.(key, value);
    else storage?.removeItem?.(key);
  } catch {}
}

export function readCallMute(storage) {
  const raw = readPref(storage, CALL_MUTE_KEY);
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    if (!value || typeof value.callId !== "string" || !value.callId) return null;
    return { callId: value.callId, muted: value.muted === true };
  } catch {
    return null;
  }
}
