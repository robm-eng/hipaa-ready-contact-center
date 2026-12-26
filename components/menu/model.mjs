// Pure helpers for the phone menu screen. No core validation rules live here:
// lib/menus.mjs owns what a menu says and whether it can be published.

import { formatPhoneDisplay } from "../../lib/phone.mjs";

export const MAX_KEYS = 8;
export const PAUSE_LINE = "4 second pause";
export const KEEP_NOTE = "Callers already in the menu keep the old one.";
// Keypad order, not numeric order, so Add key picks 5 after keys 1 to 4.
export const DIGITS = ["1", "2", "3", "4", "5", "6", "7", "8", "9", "0"];

export const WHEN_OPTIONS = [
  { value: "first", label: "Right away, after the greeting" },
  { value: "later", label: "After the 4 second pause" },
  { value: "silent", label: "Works, but isn't read out" },
];

export const ENDING_OPTIONS = [
  { value: "line", label: "Go to a line" },
  { value: "callback", label: "Ask for a callback" },
  { value: "message", label: "Say a message and hang up" },
];

const WHEN_LABELS = Object.fromEntries(WHEN_OPTIONS.map((item) => [item.value, item.label]));

function canonicalEnding(ending = {}) {
  const kind = ending?.kind ?? "line";
  if (kind === "message") return { kind, text: String(ending?.text ?? "") };
  return { kind: kind === "callback" ? "callback" : "line", lineId: String(ending?.lineId ?? "") };
}

export function cloneContent(content) {
  const source = content && typeof content === "object" ? content : {};
  const copy = {
    greeting: String(source.greeting ?? ""),
    keys: Array.isArray(source.keys)
      ? source.keys.map((key) => ({
          digit: String(key?.digit ?? ""),
          words: String(key?.words ?? ""),
          when: String(key?.when ?? "later"),
          ending: { ...(key?.ending ?? { kind: "line", lineId: "" }) },
        }))
      : [],
    silence: { lineId: String(source.silence?.lineId ?? "") },
  };
  if (source.exactWords != null) copy.exactWords = String(source.exactWords);
  return copy;
}

// The draft in hand: a saved draft wins over the live menu. `exactWords` is
// left out because only a starting menu may carry it and a draft never does.
export function workingContent(number) {
  const source = number?.draft?.content ?? number?.live?.content ?? null;
  if (!source) return { greeting: "", keys: [], silence: { lineId: "" } };
  const copy = cloneContent(source);
  delete copy.exactWords;
  return copy;
}

export function savedContent(number) {
  return number?.draft?.content ?? number?.live?.content ?? null;
}

export function normalizedEndingKey(ending) {
  return JSON.stringify(canonicalEnding(ending));
}

// Fingerprint decides whether the working copy differs from what is saved.
// `exactWords` is not compared: opening an old typed prompt and saving it
// rebuilds the same menu from its typed keys.
export function contentFingerprint(content) {
  const c = content && typeof content === "object" ? content : {};
  return JSON.stringify({
    greeting: String(c.greeting ?? ""),
    keys: (Array.isArray(c.keys) ? c.keys : []).map((key) => ({
      digit: String(key?.digit ?? ""),
      words: String(key?.words ?? ""),
      when: String(key?.when ?? ""),
      ending: canonicalEnding(key?.ending),
    })),
    silence: { lineId: String(c.silence?.lineId ?? "") },
  });
}

export function sameContent(a, b) {
  return contentFingerprint(a) === contentFingerprint(b);
}

export function freeDigits(keys = []) {
  const used = new Set((Array.isArray(keys) ? keys : []).map((key) => String(key?.digit ?? "")));
  return DIGITS.filter((digit) => !used.has(digit));
}

// The current digit stays selectable even if it is duplicated or invalid, so
// the person can open the key and fix it. Every other option is a free digit.
export function digitOptions(content, index) {
  const keys = Array.isArray(content?.keys) ? content.keys : [];
  const current = String(keys[index]?.digit ?? "");
  const usedElsewhere = new Set(
    keys.filter((_, i) => i !== index).map((key) => String(key?.digit ?? "")),
  );
  return DIGITS.filter((digit) => digit === current || !usedElsewhere.has(digit));
}

export function setGreeting(content, greeting) {
  const next = cloneContent(content);
  next.greeting = String(greeting ?? "");
  return next;
}

export function setSilence(content, lineId) {
  const next = cloneContent(content);
  next.silence = { ...next.silence, lineId: String(lineId ?? "") };
  return next;
}

export function updateKey(content, index, patch = {}) {
  const next = cloneContent(content);
  if (!next.keys[index]) return next;
  const current = next.keys[index];
  next.keys[index] = {
    ...current,
    ...patch,
    ending: patch.ending ? { ...patch.ending } : current.ending,
  };
  return next;
}

export function endingForKind(previous, kind, lines = []) {
  if (kind === "message") {
    return {
      kind: "message",
      text: previous?.kind === "message" ? String(previous.text ?? "") : "",
    };
  }
  const lineId = previous?.lineId || lines?.[0]?.id || "";
  return { kind: kind === "callback" ? "callback" : "line", lineId: String(lineId) };
}

export function setKeyEndingKind(content, index, kind, lines = []) {
  const key = content?.keys?.[index];
  if (!key) return cloneContent(content);
  return updateKey(content, index, { ending: endingForKind(key.ending, kind, lines) });
}

export function setKeyLine(content, index, lineId) {
  const key = content?.keys?.[index];
  if (!key) return cloneContent(content);
  return updateKey(content, index, { ending: { ...key.ending, lineId: String(lineId ?? "") } });
}

export function setKeyMessage(content, index, text) {
  const key = content?.keys?.[index];
  if (!key) return cloneContent(content);
  return updateKey(content, index, { ending: { kind: "message", text: String(text ?? "") } });
}

export function addKey(content, lines = []) {
  const next = cloneContent(content);
  if (next.keys.length >= MAX_KEYS) return next;
  const digit = freeDigits(next.keys)[0];
  if (!digit) return next;
  const lineId = String(next.silence?.lineId || lines?.[0]?.id || "");
  next.keys.push({
    digit,
    words: "",
    when: "later",
    ending: { kind: "line", lineId },
  });
  return next;
}

export function removeKey(content, index) {
  const next = cloneContent(content);
  if (index < 0 || index >= next.keys.length) return next;
  next.keys.splice(index, 1);
  return next;
}

export function moveKey(content, index, delta) {
  const next = cloneContent(content);
  const target = index + delta;
  if (index < 0 || index >= next.keys.length) return next;
  if (target < 0 || target >= next.keys.length) return next;
  const [key] = next.keys.splice(index, 1);
  next.keys.splice(target, 0, key);
  return next;
}

export function lineName(lines, lineId) {
  const id = String(lineId ?? "");
  if (!id) return "no line yet";
  const found = (Array.isArray(lines) ? lines : []).find((line) => line?.id === id);
  if (found?.name) return found.name;
  return "a line that is no longer there";
}

export function lineChoices(lines, currentId = "") {
  const list = (Array.isArray(lines) ? lines : []).map((line) => ({
    id: line.id,
    name: line.name || line.id,
  }));
  const id = String(currentId ?? "");
  if (id && !list.some((line) => line.id === id)) {
    list.push({ id, name: "Line no longer exists" });
  }
  return list;
}

export function endingSentence(ending, lines = []) {
  const kind = ending?.kind ?? "line";
  if (kind === "callback") return `asks for a callback on ${lineName(lines, ending?.lineId)}`;
  if (kind === "message") {
    const text = String(ending?.text ?? "").trim();
    return text ? `says “${text}” and hangs up` : "says a message and hangs up";
  }
  return `goes to ${lineName(lines, ending?.lineId)}`;
}

export function endingSummary(ending, lines = []) {
  const phrase = endingSentence(ending, lines);
  return phrase.charAt(0).toUpperCase() + phrase.slice(1);
}

export function whenLabel(when) {
  return WHEN_LABELS[when] ?? WHEN_LABELS.later;
}

export function whenChangePhrase(when) {
  if (when === "first") return "is now read right after the greeting";
  if (when === "silent") return "now works without being read out";
  return "is now read after the 4 second pause";
}

function quotedSentence(prefix, text) {
  const trimmed = String(text ?? "").trim();
  return `${prefix} “${trimmed}”${/[.!?]$/.test(trimmed) ? "" : "."}`;
}

// What callers will notice between two menus, one sentence per change.
export function changeSentences(before, after, lines = []) {
  const old = cloneContent(before);
  const next = cloneContent(after);
  const changes = [];
  if (old.greeting !== next.greeting) {
    changes.push(
      next.greeting.trim()
        ? quotedSentence("Greeting now says", next.greeting)
        : "Greeting is now empty.",
    );
  }
  if ((old.exactWords ?? null) !== (next.exactWords ?? null)) {
    changes.push(
      next.exactWords
        ? "The menu now uses the typed prompt from the old setup."
        : "The menu no longer uses the typed prompt from the old setup.",
    );
  }
  const oldByDigit = new Map();
  for (const key of old.keys) if (!oldByDigit.has(key.digit)) oldByDigit.set(key.digit, key);
  const nextByDigit = new Map();
  for (const key of next.keys) if (!nextByDigit.has(key.digit)) nextByDigit.set(key.digit, key);

  for (const key of next.keys) {
    const prior = oldByDigit.get(key.digit);
    if (!prior) {
      changes.push(`Key ${key.digit} is added and ${endingSentence(key.ending, lines)}.`);
      continue;
    }
    if (normalizedEndingKey(prior.ending) !== normalizedEndingKey(key.ending)) {
      changes.push(`Key ${key.digit} now ${endingSentence(key.ending, lines)}.`);
    }
    if (prior.words !== key.words) {
      const words = key.words.trim();
      changes.push(
        words
          ? quotedSentence(`Key ${key.digit} now says`, words)
          : `Key ${key.digit} no longer has words to read out.`,
      );
    }
    if (prior.when !== key.when) {
      changes.push(`Key ${key.digit} ${whenChangePhrase(key.when)}.`);
    }
  }
  for (const key of old.keys) {
    if (!nextByDigit.has(key.digit)) changes.push(`Key ${key.digit} is removed.`);
  }
  const oldShared = old.keys.map((key) => key.digit).filter((digit) => nextByDigit.has(digit));
  const newShared = next.keys.map((key) => key.digit).filter((digit) => oldByDigit.has(digit));
  if (oldShared.join(",") !== newShared.join(",")) {
    changes.push(`Keys are now read in this order: ${next.keys.map((key) => key.digit).join(", ")}.`);
  }
  if ((old.silence?.lineId ?? "") !== (next.silence?.lineId ?? "")) {
    changes.push(`Callers who press no key now go to ${lineName(lines, next.silence?.lineId)}.`);
  }
  return changes;
}

export function nextVersion(number) {
  if (!number?.live || number.live.version == null) return 2;
  const versions = Array.isArray(number.versions) ? number.versions : [];
  const highest = versions.reduce(
    (max, item) => Math.max(max, Number(item?.version) || 0),
    Number(number.live.version) || 0,
  );
  return highest + 1;
}

export function versionMeta(version) {
  const parts = [version?.by ? `Published by ${version.by}` : "Menu before the builder"];
  if (version?.from != null) parts.push(`Put back from version ${version.from}`);
  return parts.join(" · ");
}

export function formatDateTime(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
    }).format(date);
  } catch {
    return "";
  }
}

export function formatDay(iso) {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  try {
    return new Intl.DateTimeFormat("en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
    }).format(date);
  } catch {
    return "";
  }
}

export function publishStateLabel(number, dirty) {
  if (dirty) return "Unsaved changes";
  if (number?.draft) {
    const day = formatDay(number.live?.at);
    return day ? `Draft · last published ${day}` : "Draft · not published yet";
  }
  if (number?.live?.version != null) return `Live version ${number.live.version}`;
  return "Starting menu · nothing published yet";
}

export function phoneNumberLabel(number) {
  const formatted = formatPhoneDisplay(number?.number ?? "");
  const label = String(number?.label ?? "").trim();
  return label ? `${label}, ${formatted}` : formatted;
}

export function wordsStartWithPress(words) {
  return /^press\b/i.test(String(words ?? "").trim());
}

export function versionsNewestFirst(number) {
  const list = Array.isArray(number?.versions) ? [...number.versions] : [];
  return list.sort((a, b) => (Number(b.version) || 0) - (Number(a.version) || 0));
}

export function callerStepLabel(text) {
  if (text == null) return "Said nothing";
  const value = String(text).trim();
  if (!value || /^(silence|no key|nothing)$/i.test(value)) return "Said nothing";
  if (/^[0-9]$/.test(value)) return `Pressed ${value}`;
  return value;
}

export function feedbackForKey(list, key) {
  const wanted = String(key ?? "");
  return (Array.isArray(list) ? list : []).filter(
    (item) => item?.key != null && String(item.key) === wanted,
  );
}

// Problems whose key names no field on screen stay visible at the top rather
// than disappearing beside a field that does not exist.
export function unplacedFeedback(list, keys) {
  const digits = new Set(
    (Array.isArray(keys) ? keys : []).map((key) => String(key?.digit ?? "")),
  );
  return (Array.isArray(list) ? list : []).filter((item) => {
    if (item?.key == null) return true;
    const key = String(item.key);
    if (key === "greeting" || key === "silence") return false;
    return !digits.has(key);
  });
}
