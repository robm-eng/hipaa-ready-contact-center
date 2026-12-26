// Stateful Actors names and ids. Naming an actor uses the name as the
// actor id verbatim, and ids must be addressable: [A-Za-z0-9._-] spans plus
// :hex: escape brackets, not "." or "..", and at most 225 characters once
// URL-escaped. Anything else activates and accepts writes on the platform but
// cannot be reached again after eviction, so our code validates up front.
export const MAX_ESCAPED_ACTOR_ID_LENGTH = 225;
const SAFE_ID_CHARACTER = /[A-Za-z0-9._-]/;
const ADDRESSABLE_ID = /^(?:[A-Za-z0-9._-]+|:[0-9a-f]+:)+$/;
const HEX = "0123456789abcdef";

function hasUnpairedSurrogate(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0xd800 || code > 0xdfff) continue;
    const isHigh = code <= 0xdbff;
    const next = isHigh ? text.charCodeAt(i + 1) : Number.NaN;
    if (isHigh && next >= 0xdc00 && next <= 0xdfff) {
      i += 1;
      continue;
    }
    return true;
  }
  return false;
}

function toHex(text) {
  const bytes = new TextEncoder().encode(text);
  let out = "";
  for (const byte of bytes) out += HEX[byte >> 4] + HEX[byte & 15];
  return out;
}

export function escapedActorIdLength(id) {
  return encodeURIComponent(String(id)).length;
}

export function isAddressableActorId(id) {
  if (typeof id !== "string" || !id) return false;
  if (id === "." || id === "..") return false;
  if (!ADDRESSABLE_ID.test(id)) return false;
  if (hasUnpairedSurrogate(id)) return false;
  try {
    return escapedActorIdLength(id) <= MAX_ESCAPED_ACTOR_ID_LENGTH;
  } catch {
    return false;
  }
}

export function assertAddressableActorId(id) {
  if (typeof id !== "string") {
    throw new TypeError(`actor id must be a string, got ${typeof id}`);
  }
  if (!id) throw new TypeError("actor id must not be empty");
  if (id === "." || id === "..") {
    throw new TypeError(`actor id ${JSON.stringify(id)} is a relative path segment and is not addressable`);
  }
  if (!ADDRESSABLE_ID.test(id) || hasUnpairedSurrogate(id)) {
    throw new TypeError(
      `actor id ${JSON.stringify(id)} is not addressable: use [A-Za-z0-9._-] or :hex: escapes`,
    );
  }
  const escaped = escapedActorIdLength(id);
  if (escaped > MAX_ESCAPED_ACTOR_ID_LENGTH) {
    throw new TypeError(
      `actor id uses ${escaped} escaped characters, over the ${MAX_ESCAPED_ACTOR_ID_LENGTH}-character limit`,
    );
  }
  return id;
}

// Same mapping as the SDK's mountAgents encodeAgentName(): safe spans pass
// through, everything else becomes one :hex: run, and ids over the escaped
// length limit are refused before an actor is addressed.
export function encodeAgentName(name) {
  if (typeof name !== "string") {
    throw new TypeError(`agent name must be a string, got ${typeof name}`);
  }
  if (name === "") {
    throw new TypeError("agent name must not be empty — an empty actor id addresses no instance");
  }
  if (name.length > MAX_ESCAPED_ACTOR_ID_LENGTH) {
    throw new TypeError(
      `agent name is ${name.length} characters and has no actor id within the ${MAX_ESCAPED_ACTOR_ID_LENGTH}-character limit`,
    );
  }
  if (hasUnpairedSurrogate(name)) {
    throw new TypeError("agent name contains an unpaired surrogate and has no actor id");
  }
  if (name === "." || name === "..") {
    return `:${toHex(name)}:`;
  }
  let out = "";
  let index = 0;
  while (index < name.length) {
    let end = index;
    while (end < name.length && SAFE_ID_CHARACTER.test(name[end])) end += 1;
    if (end > index) {
      out += name.slice(index, end);
      index = end;
      continue;
    }
    while (end < name.length && !SAFE_ID_CHARACTER.test(name[end])) end += 1;
    out += `:${toHex(name.slice(index, end))}:`;
    index = end;
  }
  const escaped = escapedActorIdLength(out);
  if (escaped > MAX_ESCAPED_ACTOR_ID_LENGTH) {
    throw new TypeError(
      `agent name encodes to an actor id of ${escaped} escaped characters, over the ${MAX_ESCAPED_ACTOR_ID_LENGTH}-character limit`,
    );
  }
  return out;
}
