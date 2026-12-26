// Actor settings built from the actor's own bindings once at startup, then
// refreshed through createActorSettingsCache when required values are
// missing or the kept complete result is five minutes old.
// Edge actors do not get secrets as environment variables; secrets are read
// through env.SECRETS.get("<binding handle>"). [env_vars] reach an actor as
// process.env values (only the declared shared/actor-scoped names).
// Anything missing is left empty and named in `missing`; nothing is guessed.
import { AsyncLocalStorage } from "node:async_hooks";
import { ACTOR_ENV_CONTEXT } from "../../env-default.mjs";
import { unrefIdleTimer } from "../../idle-timer.mjs";

if (!globalThis[ACTOR_ENV_CONTEXT]) {
  globalThis[ACTOR_ENV_CONTEXT] = new AsyncLocalStorage();
}

export function actorEnvContext() {
  return globalThis[ACTOR_ENV_CONTEXT];
}

export function withActorEnv(env, fn) {
  return actorEnvContext().run(env, fn);
}

export function currentActorEnv() {
  return actorEnvContext().getStore() ?? null;
}

export const ACTOR_SECRETS = Object.freeze([
  "TELNYX_API_KEY",
  "SOFTPHONE_RELAY_SECRET",
]);

export const ACTOR_ENV_VARS = Object.freeze([
  "APP_PUBLIC_URL",
  "CENTER_RELAY_URL",
  "SOFTPHONE_RELAY_URL",
  "CC_PERSON_LOGIN",
  "CC_TRANSFERS",
  "CC_BUSY_LINES",
  "CC_SUPERVISION",
  "CC_CALLBACKS",
  "CC_RECORDING_BUCKET",
  "CC_RECORDING_REGION",
  "CC_RECORDING_ENDPOINT",
  "SOFTPHONE",
  "COPY_OF_LIVE",
  "COPY_ALLOWED_NUMBERS",
  "COPY_MAX_CALLS",
  "COPY_MAX_DOLLARS",
  "COPY_MAX_CONCURRENT",
  "COPY_MAX_CALL_MINUTES",
  "COPY_VERSION",
  "COPY_RECORDING_BUCKET",
]);

// Names an actor must have before hosted sending and webhook setup work.
// Feature switches are optional (off by default) and are therefore not here.
export const ACTOR_REQUIRED = Object.freeze([
  "TELNYX_API_KEY",
  "SOFTPHONE_RELAY_SECRET",
  "APP_PUBLIC_URL",
  "SOFTPHONE_RELAY_URL",
]);

// URL settings must be usable addresses. A blank value, an obvious placeholder,
// or a non-http(s) string counts as missing so /health and senders refuse it.
const URL_SETTINGS = new Set(["APP_PUBLIC_URL", "CENTER_RELAY_URL", "SOFTPHONE_RELAY_URL"]);

export function usablePublicUrl(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return "";
  if (/[<>]/.test(value)) return "";
  if (/(?:^|[^a-z])(placeholder|replace[-_ ]?me|changeme|todo)(?:[^a-z]|$)/i.test(value)) {
    return "";
  }
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return "";
    return value;
  } catch {
    return "";
  }
}

function missingError(missing, workload = "actor") {
  const names = Array.isArray(missing) ? missing : [];
  return Object.assign(
    new Error(`${workload} not configured: ${names.join(", ") || "unknown setting"}`),
    {
      status: 503,
      code: "CENTER_NOT_CONFIGURED",
      missing: names,
    },
  );
}

// Shared plain-settings builder for the platform actor path and the local
// stand-in. Only declared names enter the object; a missing name is reported,
// never replaced with a guess or a default.
export function buildActorSettings({ secrets = {}, processEnv = {}, DB = null } = {}) {
  const settings = {};
  const missing = [];
  for (const name of ACTOR_SECRETS) {
    const raw = secrets?.[name];
    const value = typeof raw === "string" ? raw : "";
    settings[name] = value;
    if (!value.trim()) missing.push(name);
  }
  for (const name of ACTOR_ENV_VARS) {
    const raw = processEnv?.[name];
    const stringValue = typeof raw === "string" ? raw : "";
    const value = URL_SETTINGS.has(name) ? usablePublicUrl(stringValue) : stringValue;
    settings[name] = value;
    if (!stringValue.trim() || (URL_SETTINGS.has(name) && !value)) missing.push(name);
  }
  // The relay URL already resolves CENTER_RELAY_URL first (see
  // copy-guard.mjs), so a usable copy relay counts for the required
  // SOFTPHONE_RELAY_URL name too. Without it both names stay missing.
  if (usablePublicUrl(processEnv?.CENTER_RELAY_URL)) {
    const index = missing.indexOf("SOFTPHONE_RELAY_URL");
    if (index >= 0) missing.splice(index, 1);
  }
  // The platform's SQL database binding handle (SqlDatabase), when attached.
  settings.DB = DB ?? null;
  settings.missing = [...new Set(missing)].sort();
  settings.require = (name) => requireActorSetting(settings, name);
  return settings;
}

export const ACTOR_SECRET_READ_TIMEOUT_MS = 1000;
export const ACTOR_SECRET_READ_TRIES = 3;
export const ACTOR_SECRET_RETRY_WAIT_MS = 100;

function safeFailureCode(error) {
  const raw = error && typeof error === "object" ? error.code ?? error.name : "";
  const text = typeof raw === "string" ? raw.trim().slice(0, 80) : "";
  return text || "error";
}

function waitShort(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    unrefIdleTimer(timer);
  });
}

async function readSecretOnce(store, name) {
  const started = Date.now();
  if (!store || typeof store.get !== "function") {
    return { ok: false, value: "", reason: "empty", ms: 0 };
  }
  let pending;
  try {
    pending = Promise.resolve(store.get(name));
  } catch (error) {
    return { ok: false, value: "", reason: `refused: ${safeFailureCode(error)}`, ms: Date.now() - started };
  }
  const outcome = await new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => finish({ kind: "hung" }), ACTOR_SECRET_READ_TIMEOUT_MS);
    unrefIdleTimer(timer);
    pending.then(
      (value) => finish({ kind: "value", value }),
      (error) => finish({ kind: "error", error }),
    );
  });
  const ms = Date.now() - started;
  if (outcome.kind === "hung") return { ok: false, value: "", reason: "hung", ms };
  if (outcome.kind === "error") {
    return { ok: false, value: "", reason: `refused: ${safeFailureCode(outcome.error)}`, ms };
  }
  const value = typeof outcome.value === "string" ? outcome.value.trim() : "";
  if (!value) return { ok: false, value: "", reason: "empty", ms };
  return { ok: true, value, reason: "", ms };
}

function logSecretFailure(name, result) {
  // One line per failure: name, elapsed ms and a reason; never the secret value.
  try {
    console.warn(`[actor-env] secret read failed name=${name} ms=${result.ms} ${result.reason}`);
  } catch {
    /* logging must never break a read */
  }
}

function noteSecretFailure(stats) {
  try {
    if (stats && typeof stats.recordFailure === "function") stats.recordFailure();
  } catch {
    /* diagnostics never break a read */
  }
}

function noteSecretDuration(stats, started) {
  try {
    if (stats && typeof stats.recordDuration === "function") {
      stats.recordDuration(Date.now() - started);
    }
  } catch {
    /* diagnostics never break a read */
  }
}

async function readSecret(store, name, stats) {
  let last = { ok: false, value: "", reason: "empty", ms: 0 };
  for (let attempt = 0; attempt < ACTOR_SECRET_READ_TRIES; attempt += 1) {
    if (attempt > 0) await waitShort(ACTOR_SECRET_RETRY_WAIT_MS);
    last = await readSecretOnce(store, name);
    if (last.ok) return last.value;
    noteSecretFailure(stats);
    logSecretFailure(name, last);
  }
  return "";
}

function declaredProcessEnv(explicit = null) {
  if (explicit && typeof explicit === "object") return explicit;
  const source = {};
  try {
    const raw = process.env;
    for (const name of ACTOR_ENV_VARS) {
      if (typeof raw?.[name] === "string") source[name] = raw[name];
    }
    return source;
  } catch {
    const current = currentActorEnv();
    for (const name of ACTOR_ENV_VARS) {
      if (typeof current?.[name] === "string") source[name] = current[name];
    }
    return source;
  }
}

// Synchronous base settings for a turn that must answer before any secret
// read finishes: [env_vars] are already available, secrets start empty and
// are filled in place when the background read completes.
export function actorBaseSettings(env, processEnv = null) {
  return buildActorSettings({
    secrets: {},
    processEnv: declaredProcessEnv(processEnv),
    DB: env?.DB ?? null,
  });
}

export async function actorEnv(env, processEnv = null, stats = null) {
  const started = Date.now();
  const store = env?.SECRETS;
  const values = await Promise.all(ACTOR_SECRETS.map((name) => readSecret(store, name, stats)));
  noteSecretDuration(stats, started);
  const secrets = {};
  ACTOR_SECRETS.forEach((name, index) => {
    secrets[name] = values[index] || "";
  });
  return buildActorSettings({
    secrets,
    processEnv: declaredProcessEnv(processEnv),
    DB: env?.DB ?? null,
  });
}

export function requireActorSetting(settings, name) {
  let value = typeof settings?.[name] === "string" ? settings[name].trim() : "";
  if (!value && name === "SOFTPHONE_RELAY_URL") {
    value = usablePublicUrl(settings?.CENTER_RELAY_URL).trim();
  }
  if (!value) throw missingError([name]);
  return value;
}

export function actorConfigMissing(settings) {
  const missing = Array.isArray(settings?.missing) ? settings.missing : [];
  const required = new Set(ACTOR_REQUIRED);
  const centerRelay = usablePublicUrl(settings?.CENTER_RELAY_URL);
  return missing
    .filter((name) => required.has(name) && !(name === "SOFTPHONE_RELAY_URL" && centerRelay))
    .sort();
}

export const ACTOR_SETTINGS_TTL_MS = 5 * 60 * 1000;
export const ACTOR_SETTINGS_RETRY_MS = 5 * 1000;
export const ACTOR_SETTINGS_READ_TIMEOUT_MS = 4000;

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, ms);
    unrefIdleTimer(timer);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(null);
      },
    );
  });
}

// Keep one stable settings object per actor and update it in place, so a core,
// history store or sender closure that captured it sees refreshed values too.
function applyActorSettings(target, source) {
  for (const key of Object.keys(target)) {
    if (key !== "require") delete target[key];
  }
  for (const [key, value] of Object.entries(source)) {
    if (key === "require") continue;
    target[key] = value;
  }
  if (typeof target.require !== "function") {
    target.require = (name) => requireActorSetting(target, name);
  }
}

// Numeric-only diagnostics: last secret-read duration (ms) and failed secret
// read attempts. No names, values, errors or other secret text are kept here.
export function createSecretReadStats() {
  let ms = 0;
  let failures = 0;
  return {
    recordFailure() {
      failures += 1;
    },
    recordDuration(value) {
      const number = Number(value);
      if (Number.isFinite(number) && number >= 0) ms = Math.round(number);
    },
    snapshot() {
      return { ms, failures };
    },
  };
}

// Actor settings cache, like relay/src/config-cache.mjs:
// - A complete result (no required names missing) is kept for five minutes.
// - After five minutes the kept result answers at once while one background
//   refresh replaces it when it succeeds; a partial refresh never wipes a
//   complete kept result.
// - An incomplete result is read again on a later turn, at most once every
//   five seconds, and the read is awaited so that turn can use the recovered
//   value.
// - Concurrent reads share one in-flight read, and each read gives up after
//   three seconds. Missing names stay empty and are named in `missing`.
export function createActorSettingsCache({
  read,
  initial = null,
  ttlMs = ACTOR_SETTINGS_TTL_MS,
  retryMs = ACTOR_SETTINGS_RETRY_MS,
  readTimeoutMs = ACTOR_SETTINGS_READ_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  if (typeof read !== "function") throw new TypeError("read must be a function");
  let current = null;
  let completeAt = null;
  let lastAttemptAt = -Infinity;
  let inflight = null;
  const secretStats = createSecretReadStats();

  function ensureCurrent() {
    if (!current) {
      current = {};
      applyActorSettings(current, buildActorSettings());
    }
    return current;
  }

  if (initial && typeof initial === "object") {
    current = {};
    applyActorSettings(current, initial);
  }

  function completeOf(settings) {
    return actorConfigMissing(settings).length === 0;
  }

  function apply(next) {
    if (!next || typeof next !== "object") return { complete: false };
    const complete = completeOf(next);
    if (current && completeAt !== null && !complete) {
      return { complete: false, kept: true };
    }
    ensureCurrent();
    applyActorSettings(current, next);
    if (complete) completeAt = now();
    return { complete };
  }

  function startRead() {
    if (inflight) return inflight;
    const started = Date.now();
    const raw = Promise.resolve().then(() => read(secretStats));
    const tracked = withTimeout(raw, readTimeoutMs)
      .then((value) => {
        secretStats.recordDuration(Date.now() - started);
        lastAttemptAt = now();
        if (value === null || value === undefined) {
          ensureCurrent();
          return { complete: false };
        }
        return apply(value);
      })
      .catch(() => {
        secretStats.recordDuration(Date.now() - started);
        lastAttemptAt = now();
        return { complete: false };
      })
      .finally(() => {
        if (inflight === tracked) inflight = null;
      });
    inflight = tracked;
    return tracked;
  }

  // Starts a refresh only when the cache is due for one, and returns the
  // stable settings object right away; callers on a request path never wait.
  function warm() {
    const at = now();
    if (!current) {
      if (!inflight) startRead().catch(() => {});
      return ensureCurrent();
    }
    if (completeAt !== null) {
      if (at - completeAt >= ttlMs && !inflight && at - lastAttemptAt >= retryMs) {
        startRead().catch(() => {});
      }
      return current;
    }
    if (!inflight && at - lastAttemptAt >= retryMs) {
      startRead().catch(() => {});
    }
    return current;
  }

  function currentSettings() {
    return ensureCurrent();
  }

  async function get() {
    const at = now();
    if (current && completeAt !== null) {
      if (at - completeAt < ttlMs) return current;
      if (!inflight && at - lastAttemptAt >= retryMs) {
        startRead().catch(() => {});
      }
      return current;
    }
    if (!current) {
      await startRead();
      return ensureCurrent();
    }
    if (at - lastAttemptAt >= retryMs) {
      await startRead();
    }
    return current;
  }

  // Like get(), but never waits longer than waitMs for a secret read that is
  // still running: a hung read leaves the current settings in place and the
  // caller moves on; the read keeps going in the background.
  async function refresh(waitMs = 100) {
    const at = now();
    const due =
      !current ||
      (completeAt !== null
        ? at - completeAt >= ttlMs
        : at - lastAttemptAt >= retryMs);
    if (!inflight && due) startRead().catch(() => {});
    if (inflight) {
      let timer = null;
      const limit = new Promise((resolve) => {
        timer = setTimeout(resolve, Math.max(0, Number(waitMs) || 0));
        unrefIdleTimer(timer);
      });
      try {
        await Promise.race([inflight.catch(() => {}), limit]);
      } finally {
        clearTimeout(timer);
      }
    }
    return ensureCurrent();
  }

  function stats() {
    return secretStats.snapshot();
  }

  return { get, warm, refresh, current: currentSettings, stats };
}
