// Shared cache for the relay's two Edge secrets and shared app URL.
// - readRelayConfig() reads the two secrets in parallel and takes the
//   site base URL from APP_PUBLIC_URL ([env_vars.shared]).
// - A complete, successful result is kept for 5 minutes and shared by every
//   caller (HTTP requests and actor rooms) for the lifetime of the module.
// - After 5 minutes the kept value is returned at once and one background
//   refresh replaces it when it succeeds.
// - Empty, failed, or timed-out reads are never kept, so a missing secret
//   still answers 500 not_configured and the next request tries again.
// - Each read gives up after 3 seconds and clears the in-flight slot; a
//   request that waited on a failed read tries one fresh read itself before
//   answering not_configured.
// - Concurrent callers share one in-flight read.
// - No secret value is ever logged or put into an error.

export const CONFIG_TTL_MS = 5 * 60 * 1000;
export const CONFIG_READ_TIMEOUT_MS = 3000;
const UNDER_NODE_TEST = Boolean(process.env.NODE_TEST_CONTEXT);

function emptyConfig() {
  return { secret: "", pub: "", appUrl: "" };
}

function normalize(raw) {
  if (!raw || typeof raw !== "object") return { config: emptyConfig(), ok: false };
  const secret = typeof raw.secret === "string" ? raw.secret : "";
  const pub = typeof raw.pub === "string" ? raw.pub : "";
  const appUrl = typeof raw.appUrl === "string" ? raw.appUrl : "";
  const ok =
    raw.ok !== false && Boolean(secret) && Boolean(pub) && Boolean(appUrl);
  return { config: { secret, pub, appUrl }, ok };
}

export async function readRelayConfig(env, processEnv = process.env) {
  const secrets = env?.SECRETS;
  const readOne = async (name) => {
    try {
      const v = await secrets.get(name);
      return typeof v === "string" ? { ok: true, value: v } : { ok: false, value: "" };
    } catch {
      return { ok: false, value: "" };
    }
  };
  const [secret, pub] = await Promise.all([
    readOne("SOFTPHONE_RELAY_SECRET"),
    readOne("TELNYX_PUBLIC_KEY"),
  ]);
  const rawAppUrl = env?.APP_PUBLIC_URL ?? processEnv?.APP_PUBLIC_URL;
  const appUrl = typeof rawAppUrl === "string" ? rawAppUrl.trim() : "";
  return {
    secret: secret.value,
    pub: pub.value,
    appUrl,
    ok: secret.ok && pub.ok && Boolean(appUrl),
  };
}

function withTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(null);
    }, ms);
    // Never hold the Node event loop open just for this limit.
    // Under `node --test`, keep the handle referenced so Node 22 does not
    // cancel the rest of the file while the hung read is still pending.
    if (!UNDER_NODE_TEST && timer && typeof timer.unref === "function") timer.unref();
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

export function createConfigCache({
  read,
  ttlMs = CONFIG_TTL_MS,
  readTimeoutMs = CONFIG_READ_TIMEOUT_MS,
  now = () => Date.now(),
} = {}) {
  if (typeof read !== "function") throw new TypeError("read must be a function");
  const timeoutMs =
    Number.isFinite(readTimeoutMs) && readTimeoutMs > 0
      ? readTimeoutMs
      : CONFIG_READ_TIMEOUT_MS;
  let kept = null; // { config, at }
  let inflight = null;

  function startRead(args) {
    const raw = Promise.resolve().then(() => read(...args));
    const result = withTimeout(raw, timeoutMs).then((value) => normalize(value));
    const tracked = result.finally(() => {
      if (inflight === tracked) inflight = null;
    });
    inflight = tracked;
    return tracked;
  }

  function sharedRead(args) {
    return inflight || startRead(args);
  }

  async function get(...args) {
    if (kept && now() - kept.at < ttlMs) return kept.config;
    if (kept) {
      // Expired: answer with the kept value while one background refresh runs.
      if (!inflight) {
        startRead(args).then(({ config, ok }) => {
          if (ok) kept = { config, at: now() };
        });
      }
      return kept.config;
    }
    let attempt = await sharedRead(args);
    if (attempt.ok) {
      if (!kept) kept = { config: attempt.config, at: now() };
      return attempt.config;
    }
    // The shared or own read failed or timed out. A waiting request tries one
    // fresh read itself before answering not_configured.
    attempt = await sharedRead(args);
    if (attempt.ok && !kept) kept = { config: attempt.config, at: now() };
    return attempt.config;
  }

  return { get };
}
