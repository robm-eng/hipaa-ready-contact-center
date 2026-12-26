// @ts-ignore plain ESM shared with local Node proof
import { throwIfRefusal } from "./refusal.mjs";

// The one home for calls between hosted parts (site/function, relay front
// door, Sender, Center, AudioRelay room). It knows the fixed order:
//
//   function/site -> Sender -> Center
//   function/site -> Sender -> Room
//
// A higher part may wait for a lower one, never the other way around. Center
// and Room wait for nobody (the 2 s SQL look in core.mjs is the one limit).
// Waited calls that go upward or sideways throw in tests and are logged and
// skipped live. Everything else is a "tell": started, never awaited, errors
// caught. Stubs are made only here (no idFromName anywhere else in app code).

export const ACTOR_ORDER = Object.freeze({
  front: 2,
  sender: 1,
  center: 0,
  room: 0,
});

const ALIASES = Object.freeze({
  site: "front",
  function: "front",
  relay: "front",
  http: "front",
});

function roleOf(role) {
  const key = String(role ?? "").toLowerCase();
  const normalized = ALIASES[key] ?? key;
  return Object.prototype.hasOwnProperty.call(ACTOR_ORDER, normalized) ? normalized : null;
}

export function actorRank(role) {
  const key = roleOf(role);
  return key === null ? null : ACTOR_ORDER[key];
}

export function canWaitActor(from, to) {
  const caller = actorRank(from);
  const callee = actorRank(to);
  if (caller === null || callee === null) return false;
  return callee < caller;
}

export class ActorWaitOrderError extends Error {
  constructor(from, to, method) {
    super(
      `${from} must not wait for ${to}.${method}: waited calls go downward only ` +
        "(front -> sender -> center/room)",
    );
    this.name = "ActorWaitOrderError";
    this.code = "ACTOR_WAIT_UPWARD";
    this.from = from;
    this.to = to;
    this.method = method;
  }
}

export class ActorCallUnavailableError extends Error {
  constructor(to, method) {
    super(`actor ${to} has no callable ${method}`);
    this.name = "ActorCallUnavailableError";
    this.code = "ACTOR_CALL_UNAVAILABLE";
    this.to = to;
    this.method = method;
  }
}

export class ActorCallTimeoutError extends Error {
  constructor(to, method, timeoutMs) {
    super(`${to}.${method} timed out after ${timeoutMs} ms`);
    this.name = "ActorCallTimeoutError";
    this.code = "ACTOR_CALL_TIMEOUT";
    this.to = to;
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

// Captured at load: actor code in the local stand-in runs behind a process.env
// guard, so this must never be read inside an actor turn.
const STRICT_AT_LOAD = (() => {
  const mode = String(process.env.CC_ACTOR_CALLS ?? "").toLowerCase();
  if (mode === "live") return false;
  if (mode === "strict") return true;
  if (process.env.NODE_TEST_CONTEXT !== undefined) return true;
  return process.env.NODE_ENV === "test";
})();

let strictMode = STRICT_AT_LOAD;

export function actorCallsStrict() {
  return strictMode;
}

// Test hook: run one block with strict (throw) or live (log and skip) mode.
export function setActorCallsStrict(value) {
  const previous = strictMode;
  strictMode = Boolean(value);
  return previous;
}

function logSkipped(error) {
  try {
    console.warn("actor_call_upward_skipped", {
      from: error.from,
      to: error.to,
      method: error.method,
      code: error.code,
    });
  } catch {
    /* logging never blocks an actor turn */
  }
}

export function hasActorBinding(binding) {
  if (!binding) return false;
  if (typeof binding === "function") return true;
  return (
    typeof binding.idFromName === "function" || typeof binding.get === "function"
  );
}

// The only place a binding's idFromName/get is used in app code.
export function actorStub(binding, name) {
  if (!hasActorBinding(binding)) return null;
  if (typeof binding === "function") {
    try {
      return binding(name);
    } catch {
      return null;
    }
  }
  if (typeof binding.idFromName === "function") return binding.idFromName(name);
  if (typeof binding.get === "function") return binding.get(name);
  return null;
}

// Awaited call from a higher part to a lower one. Upward/sideways waits throw
// in tests and are logged and skipped live (returns undefined).
export async function waitActor({
  from,
  to,
  binding = null,
  stub = null,
  name = null,
  method,
  args = [],
  timeoutMs = null,
} = {}) {
  if (typeof method !== "string" || !method) {
    throw new TypeError("waitActor needs a method name");
  }
  if (!canWaitActor(from, to)) {
    const error = new ActorWaitOrderError(from, to, method);
    if (strictMode) throw error;
    logSkipped(error);
    return undefined;
  }
  const target = stub ?? actorStub(binding, name);
  if (!target || typeof target[method] !== "function") {
    throw new ActorCallUnavailableError(to, method);
  }
  let raw;
  try {
    raw = target[method](...args);
  } catch (error) {
    throw error;
  }
  if (!Number.isFinite(Number(timeoutMs)) || Number(timeoutMs) <= 0) {
    return await raw;
  }
  const limit = Number(timeoutMs);
  let timer = null;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ActorCallTimeoutError(to, method, limit)), limit);
  });
  try {
    return await Promise.race([Promise.resolve(raw), timeout]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

// Fire-and-forget call: never awaited, sync and async errors both caught.
export function tellActor({
  from,
  to,
  binding = null,
  stub = null,
  name = null,
  method,
  args = [],
} = {}) {
  if (typeof method !== "string" || !method) return false;
  if (!canWaitActor(from, to)) {
    // Tells are allowed upward (Center tells Sender ensureAlarm); still keep
    // the order named for logs when a tell is set up in the wrong shape.
  }
  let target;
  try {
    target = stub ?? actorStub(binding, name);
  } catch {
    return false;
  }
  if (!target || typeof target[method] !== "function") return false;
  try {
    Promise.resolve(target[method](...args)).catch(() => {});
    return true;
  } catch {
    return false;
  }
}

// A proxy client whose every method is a waited call checked against the
// order. Use it where a port object shape is expected (Sender -> Center).
// A refusal returned as a value across the stub boundary becomes the same
// status/code error here, so callers keep their normal error handling.
export function actorClient({ from, to, binding, name }) {
  const methods = new Map();
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string" || prop === "then") return undefined;
        if (!methods.has(prop)) {
          const method = prop;
          methods.set(method, (...args) =>
            waitActor({ from, to, binding, name, method, args }).then(throwIfRefusal),
          );
        }
        return methods.get(prop);
      },
    },
  );
}

export default {
  ACTOR_ORDER,
  actorRank,
  canWaitActor,
  actorStub,
  hasActorBinding,
  waitActor,
  tellActor,
  actorClient,
  actorCallsStrict,
  setActorCallsStrict,
  ActorWaitOrderError,
  ActorCallUnavailableError,
  ActorCallTimeoutError,
};
