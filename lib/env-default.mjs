// Browser-safe default settings lookup. Inside an actor turn the actor env
// context set by actor-env.mjs is returned, so lower helpers never read the
// process environment there. Outside actors (site/function/local CLI) it falls
// back to process.env as before.
export const ACTOR_ENV_CONTEXT = Symbol.for("aie.actorEnvContext");

export function defaultEnv() {
  const context = globalThis[ACTOR_ENV_CONTEXT];
  const store = context && typeof context.getStore === "function" ? context.getStore() : null;
  if (store) return store;
  return typeof process !== "undefined" && process.env ? process.env : {};
}
