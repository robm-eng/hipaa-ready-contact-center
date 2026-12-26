// One rule for naming a person in the middle of a sentence. A real name
// gives its first word; a placeholder, a bare phone number, or nothing is
// "the caller".
export const THE_CALLER = "the caller";

const PLACEHOLDERS = new Set([
  "inbound caller",
  "callback request",
  "caller",
  "unknown",
  "unknown caller",
]);

export function firstName(name) {
  const text = String(name ?? "").trim().replace(/\s+/g, " ");
  if (!text) return THE_CALLER;
  if (PLACEHOLDERS.has(text.toLowerCase())) return THE_CALLER;
  if (!/[A-Za-z]/.test(text)) return THE_CALLER;
  return text.split(" ")[0];
}

export function startsSentence(phrase) {
  const text = String(phrase ?? "");
  return text ? text[0].toUpperCase() + text.slice(1) : text;
}
