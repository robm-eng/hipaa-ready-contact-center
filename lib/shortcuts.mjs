// Keyboard shortcuts for the call bar. Plain keys only, never while typing.
export const SHORTCUTS = [
  { keys: "A", label: "Answer an incoming call" },
  { keys: "D", label: "Decline a call offered to you" },
  { keys: "M", label: "Mute or unmute a connected call" },
  { keys: "H", label: "Hold or resume a connected call" },
  { keys: "Esc", label: "Close the keypad or transfer panel" },
];

const EDITABLE_TAGS = new Set(["INPUT", "TEXTAREA", "SELECT"]);

export function isEditableTarget(target) {
  if (!target) return false;
  const tag = String(target.tagName || "").toUpperCase();
  if (EDITABLE_TAGS.has(tag)) return true;
  return Boolean(target.isContentEditable);
}

export function shortcutAction({
  key,
  ctrlKey = false,
  metaKey = false,
  altKey = false,
  target = null,
  hasOffer = false,
  offeredToMe = false,
  hasCall = false,
  connected = false,
  muted = false,
  held = false,
} = {}) {
  if (ctrlKey || metaKey || altKey) return null;
  if (isEditableTarget(target)) return null;
  const k = String(key || "").toLowerCase();
  if (hasOffer) {
    if (k === "a") return "answer";
    if (k === "d" && offeredToMe) return "decline";
  }
  if (hasCall && connected) {
    if (k === "m") return muted ? "unmute" : "mute";
    if (k === "h") return held ? "unhold" : "hold";
  }
  return null;
}
