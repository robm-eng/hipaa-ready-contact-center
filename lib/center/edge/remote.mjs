// Site-copy client for the hosted Center: the same submit/ask/subscribe
// surface as openApp()'s app, over signed HTTP with a short time limit. The
// site keeps one records copy in memory, brings it up to date with
// /changes before every read, and answers view questions locally.
import crypto from "node:crypto";
import http from "node:http";
import https from "node:https";
import {
  featureSwitches,
  switchesPresent,
  switchDifferences,
  switchMismatchMessage,
  SWITCHES_MISSING_MESSAGE,
} from "../../access.mjs";
import { answerQuestion } from "../questions.mjs";
import { applyPressState } from "../press.mjs";
import { msNumber, msSince, nowMs, setPressTiming } from "../../timing.mjs";
import { defaultEnv } from "../../env-default.mjs";
import { SqliteHistoryStore } from "../../history/store.mjs";
import { hasSqlDatabaseBinding, hostedHistoryStore } from "./history.mjs";

const UNDER_NODE_TEST = Boolean(process.env.NODE_TEST_CONTEXT);
import { SAME_AS_RESULT } from "./wire.mjs";

// The same keep-alive pool for every site remote in this process. Sockets
// stay usable while idle (no client idle timer) so a press after a pause
// reuses its connection instead of paying a new handshake.
const KEEP_ALIVE_MS = 60_000;
const STALE_SOCKET_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ECONNABORTED",
  "ERR_SOCKET_CLOSED",
  "ERR_STREAM_DESTROYED",
]);
const httpAgent = new http.Agent({
  keepAlive: true,
  keepAliveMsecs: KEEP_ALIVE_MS,
  maxSockets: 64,
  maxFreeSockets: 16,
});
const httpsAgent = new https.Agent({
  keepAlive: true,
  keepAliveMsecs: KEEP_ALIVE_MS,
  maxSockets: 64,
  maxFreeSockets: 16,
});

function nodePost(targetUrl, headers, raw, timeoutMs) {
  const target = new URL(targetUrl);
  const secure = target.protocol === "https:";
  const transport = secure ? https : http;
  const agent = secure ? httpsAgent : httpAgent;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      fn(value);
    };
    let req;
    try {
      req = transport.request(
        target,
        {
          method: "POST",
          agent,
          headers: { ...headers, "content-length": Buffer.byteLength(raw) },
        },
        (res) => {
          const chunks = [];
          res.on("data", (chunk) => chunks.push(chunk));
          res.on("error", (error) => finish(reject, error));
          res.on("end", () => {
            const status = Number(res.statusCode ?? 0);
            finish(resolve, {
              ok: status >= 200 && status < 300,
              status,
              text: Buffer.concat(chunks).toString("utf8"),
              reused: req.reusedSocket === true ? 1 : 0,
            });
          });
        },
      );
    } catch (error) {
      finish(reject, error);
      return;
    }
    req.on("error", (error) => {
      if (
        req.reusedSocket === true &&
        STALE_SOCKET_CODES.has(String(error?.code ?? ""))
      ) {
        error.staleSocket = true;
      }
      finish(reject, error);
    });
    timer = setTimeout(() => {
      const error = new Error("Center request timed out");
      error.requestTimeout = true;
      req.destroy(error);
      finish(reject, error);
    }, timeoutMs);
    req.end(raw);
  });
}

function centerError(message, { code, status, cause } = {}) {
  return Object.assign(new Error(message), {
    code: code ?? "CENTER_REMOTE_ERROR",
    status: status ?? 502,
    ...(cause ? { cause } : {}),
  });
}

function sign(secret, rawBody, ts) {
  const sig = crypto.createHmac("sha256", secret).update(`${ts}.${rawBody}`).digest("hex");
  return { "x-cc-ts": String(ts), "x-cc-sig": sig };
}

export function createRemoteApp({
  url,
  secret,
  fetchImpl,
  timeoutMs = 5000,
  pollMs = 500,
  clock = () => Math.floor(Date.now() / 1000),
  switches = null,
  env = null,
} = {}) {
  if (!url || typeof url !== "string") throw new TypeError("createRemoteApp needs a center url");
  if (!secret || typeof secret !== "string") throw new TypeError("createRemoteApp needs a secret");
  if (fetchImpl !== undefined && typeof fetchImpl !== "function") {
    throw new TypeError("createRemoteApp needs fetch");
  }
  const base = url.replace(/\/+$/, "");
  // Only an explicitly passed fetchImpl is used as-is. The default path uses
  // Node's http/https keep-alive Agent, never globalThis.fetch, because the
  // runtime may replace the global fetch (Next.js does) after import.
  const keepAlive = fetchImpl === undefined;

  // One records copy for this site process. copyVersion/copyEpoch name the
  // Center version it matches; copyRecords is null until the first full sync.
  let copyRecords = null;
  let copyVersion = 0;
  let copyEpoch = null;
  let lastType = null;
  let knownCenterSwitches = null;
  let switchStatus = null;
  let centerConfigLive = null;

  let readTicket = 0;
  let lastAppliedTicket = 0;
  let pendingSync = null;
  let syncChain = Promise.resolve();

  let historyStoreCached = null;
  let historyBindingKey;
  let historyResolved = false;

  function envNow() {
    const base = env ?? defaultEnv();
    if (centerConfigLive === null || !base || typeof base !== "object") return base;
    const siteLive = Boolean(base.TELNYX_API_KEY?.trim());
    if (siteLive === centerConfigLive) return base;
    // The Center owns live/demo mode. Carry only its non-secret boolean, never
    // the key itself, so site view answers match the Center's mode.
    return { ...base, TELNYX_API_KEY: centerConfigLive ? "center-owned" : "" };
  }

  function noteCenterConfig(config) {
    if (!config || typeof config !== "object" || Array.isArray(config)) return;
    if (typeof config.live === "boolean") centerConfigLive = config.live;
  }

  function siteSwitches() {
    if (typeof switches === "function") return switches();
    if (switches && typeof switches === "object") return switches;
    return featureSwitches();
  }

  function compareSwitches(centerSwitches) {
    if (!switchesPresent(centerSwitches)) {
      return {
        agree: false,
        diffs: [],
        missing: true,
        message: SWITCHES_MISSING_MESSAGE,
        center: centerSwitches ?? null,
      };
    }
    const diffs = switchDifferences(siteSwitches(), centerSwitches);
    return {
      agree: diffs.length === 0,
      diffs,
      missing: false,
      ...(diffs.length ? { message: switchMismatchMessage(diffs) } : {}),
      center: centerSwitches,
    };
  }

  function noteSwitches(centerSwitches) {
    if (centerSwitches !== undefined) knownCenterSwitches = centerSwitches;
    switchStatus = compareSwitches(centerSwitches);
    return switchStatus;
  }

  function mismatchPayload(status) {
    return status.agree
      ? null
      : {
          diffs: status.diffs,
          missing: status.missing,
          message: status.message,
        };
  }

  function historyStoreNow() {
    const current = envNow();
    const binding = current?.DB ?? null;
    if (historyResolved && historyBindingKey === binding) return historyStoreCached;
    historyBindingKey = binding;
    historyResolved = true;
    historyStoreCached = hasSqlDatabaseBinding(current)
      ? hostedHistoryStore({ env: current, logger: null })
      : new SqliteHistoryStore();
    return historyStoreCached;
  }

  const siteCenter = {
    get version() {
      return copyVersion;
    },
    read() {
      return copyRecords ?? {};
    },
    records() {
      return copyRecords ?? {};
    },
    savedRecords() {
      return copyRecords ?? {};
    },
    submit(event) {
      return submit(event);
    },
    subscribe() {
      return () => {};
    },
  };

  const siteCtx = {
    center: siteCenter,
    get historyStore() {
      return historyStoreNow();
    },
    switches: () => knownCenterSwitches ?? siteSwitches(),
    clock: () => Date.now(),
    get env() {
      return envNow();
    },
    answerQuestion(inner, name, args) {
      const target =
        inner && typeof inner === "object" && inner.center ? inner : siteCtx;
      return answerQuestion(target, name, args);
    },
  };

  function applySync(sync) {
    if (!sync || typeof sync !== "object" || Array.isArray(sync)) return;
    noteCenterConfig(sync.config);
    const version = Number(sync.version);
    const hasVersion = Number.isFinite(version);
    const epoch = typeof sync.epoch === "string" ? sync.epoch : copyEpoch;
    // A reply from before the copy's version is stale in any epoch; never let
    // a held old answer replace or merge into a newer copy.
    if (copyRecords !== null && hasVersion && version < copyVersion) return;
    if (sync.full === true) {
      const next = {};
      const records = sync.records;
      if (records && typeof records === "object" && !Array.isArray(records)) {
        for (const key of Object.keys(records)) next[key] = records[key];
      }
      copyRecords = next;
      if (hasVersion) copyVersion = version;
      copyEpoch = epoch ?? null;
      if (sync.changed && sync.type !== undefined) lastType = sync.type ?? null;
      if (sync.switches !== undefined) noteSwitches(sync.switches);
      return;
    }
    if (copyRecords === null) {
      // Only a full answer can seed a missing copy. Drop any stale position
      // so the next sync asks for the full records instead of spinning on a
      // partial reply.
      copyVersion = 0;
      copyEpoch = null;
      return;
    }
    if (epoch !== copyEpoch) {
      // A partial answer from another epoch is stale (the Center answers any
      // unknown epoch with full records). Keep the newer copy intact.
      return;
    }
    if (hasVersion && version <= copyVersion) return;
    const records = sync.records;
    if (records && typeof records === "object" && !Array.isArray(records)) {
      for (const key of Object.keys(records)) copyRecords[key] = records[key];
    }
    if (Array.isArray(sync.removed)) {
      for (const key of sync.removed) delete copyRecords[key];
    }
    if (hasVersion && version > copyVersion) copyVersion = version;
    if (sync.changed && sync.type !== undefined) lastType = sync.type ?? null;
    if (sync.switches !== undefined) noteSwitches(sync.switches);
  }

  // Only a read or a post carrying its press/event id (Center dedupes it)
  // may be repeated when a kept-alive connection turns out to be closed.
  function repeatSafe(path, payload) {
    if (path === "/changes") return true;
    const object = payload && typeof payload === "object" ? payload : null;
    const event = object?.event && typeof object.event === "object" ? object.event : null;
    const id = event ? event.id : object?.id;
    return id !== undefined && id !== null && String(id) !== "";
  }

  async function sendOnce(target, headers, raw) {
    if (!keepAlive) {
      let response;
      try {
        response = await fetchImpl(target, {
          method: "POST",
          headers,
          body: raw,
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (error) {
        const timeout = error?.name === "TimeoutError" || error?.name === "AbortError";
        throw centerError(timeout ? "Center request timed out" : "Center is unreachable", {
          code: timeout ? "CENTER_TIMEOUT" : "CENTER_UNAVAILABLE",
          status: timeout ? 504 : 503,
          cause: error,
        });
      }
      const text = await response.text();
      return { ok: response.ok, status: response.status, text, reused: 0 };
    }
    let reply;
    try {
      reply = await nodePost(target, headers, raw, timeoutMs);
    } catch (error) {
      if (error?.requestTimeout === true) {
        throw centerError("Center request timed out", {
          code: "CENTER_TIMEOUT",
          status: 504,
          cause: error,
        });
      }
      const unavailable = centerError("Center is unreachable", {
        code: "CENTER_UNAVAILABLE",
        status: 503,
        cause: error,
      });
      if (error?.staleSocket === true) unavailable.staleSocket = true;
      throw unavailable;
    }
    return reply;
  }

  async function post(path, payload, { retry = false } = {}) {
    const raw = JSON.stringify(payload);
    const target = `${base}${path}`;
    const safe = repeatSafe(path, payload);
    const signedHeaders = () => ({
      "content-type": "application/json",
      ...sign(secret, raw, clock()),
    });
    const attempt = async () => {
      let reply;
      try {
        reply = await sendOnce(target, signedHeaders(), raw);
      } catch (error) {
        if (error?.staleSocket === true && safe) {
          reply = await sendOnce(target, signedHeaders(), raw);
        } else {
          throw error;
        }
      }
      const { ok, status, text } = reply;
      let body = null;
      if (text) {
        try {
          body = JSON.parse(text);
        } catch {
          body = null;
        }
      }
      if (!ok) {
        const retryable = status >= 500 || status === 429;
        const error = centerError(
          (body && typeof body === "object" && body.error) ||
            `Center returned HTTP ${status}`,
          {
            code: (body && typeof body === "object" && body.code) || `CENTER_HTTP_${status}`,
            status,
          },
        );
        error.retryable = retryable;
        throw error;
      }
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw centerError("Center returned a non-JSON reply", {
          code: "CENTER_BAD_RESPONSE",
          status: 502,
        });
      }
      if (body.ok === false) {
        throw centerError(body.error || "Center refused the request", {
          code: body.code || "CENTER_REMOTE_REFUSED",
          status: 502,
        });
      }
      return { body, reused: reply.reused === 1 ? 1 : 0 };
    };
    try {
      return await attempt();
    } catch (error) {
      const transport = error?.code === "CENTER_TIMEOUT" || error?.code === "CENTER_UNAVAILABLE";
      const badReply = error?.code === "CENTER_BAD_RESPONSE" && error?.status >= 500;
      const unsafeStale = error?.staleSocket === true && !safe;
      if (retry && !unsafeStale && (transport || badReply || error?.retryable === true)) {
        return attempt();
      }
      throw error;
    }
  }

  // Reads in the same tick share one /changes request. A read that starts
  // while a request is already running waits for a fresh request of its own,
  // so it never uses an answer asked for before it started.
  function scheduleSync(ticket) {
    return new Promise((resolve, reject) => {
      if (!pendingSync) {
        pendingSync = { waiters: [] };
        queueMicrotask(() => {
          const batch = pendingSync;
          pendingSync = null;
          launchSyncBatch(batch);
        });
      }
      pendingSync.waiters.push({ ticket, resolve, reject });
    });
  }

  function launchSyncBatch(batch) {
    let launchTicket = 0;
    for (const waiter of batch.waiters) {
      if (waiter.ticket > launchTicket) launchTicket = waiter.ticket;
    }
    const run = syncChain.then(async () => {
      const { body } = await post("/changes", { since: copyVersion, epoch: copyEpoch });
      const change = body.result ?? body;
      applySync(change);
      if (launchTicket > lastAppliedTicket) lastAppliedTicket = launchTicket;
      return change;
    });
    syncChain = run.catch(() => {});
    run.then(
      () => {
        for (const waiter of batch.waiters) waiter.resolve();
      },
      (error) => {
        for (const waiter of batch.waiters) waiter.reject(error);
      },
    );
  }

  async function syncForRead() {
    const ticket = (readTicket += 1);
    while (copyRecords === null || lastAppliedTicket < ticket) {
      await scheduleSync(ticket);
    }
  }

  async function submit(event) {
    if (!event || typeof event !== "object" || Array.isArray(event)) {
      throw new TypeError("submit needs an event object");
    }
    const copy = JSON.parse(JSON.stringify(event));
    if (copy.id === undefined || copy.id === null || String(copy.id) === "") {
      copy.id = `evt_${crypto.randomUUID()}`;
    } else {
      copy.id = String(copy.id);
    }
    const { body } = await post(
      "/submit",
      { event: copy, sync: { since: copyVersion, epoch: copyEpoch } },
      { retry: true },
    );
    const result = body.result;
    if (result && typeof result === "object" && !Array.isArray(result)) {
      if (result.sync) applySync(result.sync);
      if (Object.prototype.hasOwnProperty.call(result, "sync")) {
        const { sync: _sync, ...rest } = result;
        return rest;
      }
    }
    return result;
  }

  async function ask(name, args = {}) {
    if (!name || typeof name !== "string") throw new TypeError("ask needs a question name");
    await syncForRead();
    const result = await answerQuestion(siteCtx, name, args ?? {});
    if (name === "state" && result && typeof result === "object" && !Array.isArray(result)) {
      if (result.switches !== undefined) noteSwitches(result.switches);
      else if (!switchStatus) noteSwitches(knownCenterSwitches ?? siteSwitches());
      return { ...result, switchMismatch: mismatchPayload(switchStatus) };
    }
    return result;
  }

  async function press(args) {
    if (!args || typeof args !== "object" || Array.isArray(args)) {
      throw new TypeError("press needs an args object");
    }
    const copy = JSON.parse(JSON.stringify(args));
    const event = copy.event;
    if (event && typeof event === "object" && !Array.isArray(event)) {
      if (event.id === undefined || event.id === null || String(event.id) === "") {
        event.id = `evt_${crypto.randomUUID()}`;
      } else {
        event.id = String(event.id);
      }
    }
    if (!switchStatus) await syncForRead();
    if (!switchStatus?.agree) {
      throw centerError(switchStatus?.message || SWITCHES_MISSING_MESSAGE, {
        code: "CENTER_SWITCH_MISMATCH",
        status: 409,
      });
    }
    // A failed answer may still have saved the change. Read the saved version
    // first, then repeat once with the same event id (Center dedupes it) so a
    // saved press gets its saved answer instead of looking refused.
    const pressOnce = () => {
      copy.sync = { since: copyVersion, epoch: copyEpoch };
      return post("/press", copy);
    };
    const resyncAfterFailure = async () => {
      try {
        await syncForRead();
      } catch {
        /* the repeat may still reach Center; the next read will resync */
      }
    };
    let body = null;
    let reused = 0;
    const pressSafe = repeatSafe("/press", copy);
    const tripStartedAt = nowMs();
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const reply = await pressOnce();
        body = reply.body;
        reused = reply.reused;
        break;
      } catch (error) {
        const unsafeStale = error?.staleSocket === true && !pressSafe;
        const retryable =
          !unsafeStale &&
          (error?.retryable === true ||
            error?.code === "CENTER_TIMEOUT" ||
            error?.code === "CENTER_UNAVAILABLE" ||
            (error?.code === "CENTER_BAD_RESPONSE" && error?.status >= 500));
        if (!retryable) throw error;
        await resyncAfterFailure();
        if (attempt === 1) throw error;
      }
    }
    const centerTripMs = msSince(tripStartedAt);
    const answer = body.result;
    if (answer && typeof answer === "object" && !Array.isArray(answer)) {
      const pageStartedAt = nowMs();
      if (answer.sync) applySync(answer.sync);
      if (answer.decision && typeof answer.decision === "object") {
        const decision = { ...answer.decision, answer };
        if (decision.stateResult === SAME_AS_RESULT) decision.stateResult = answer.result;
        await applyPressState(siteCtx, decision);
        delete answer.decision;
      }
      delete answer.sync;
      const pageMs = msSince(pageStartedAt);
      const frontTiming =
        body.timing && typeof body.timing === "object" && !Array.isArray(body.timing)
          ? body.timing
          : {};
      setPressTiming(answer, {
        centerTrip: centerTripMs,
        front: msNumber(frontTiming.front),
        center: msNumber(frontTiming.center),
        method: msNumber(frontTiming.method),
        storageCalls: msNumber(frontTiming.storageCalls),
        storageMs: msNumber(frontTiming.storageMs),
        sqlCalls: msNumber(frontTiming.sqlCalls),
        sqlMs: msNumber(frontTiming.sqlMs),
        writes: msNumber(frontTiming.writes),
        writeMs: msNumber(frontTiming.writeMs),
        sound: msNumber(frontTiming.sound),
        page: pageMs,
        reused: reused ? 1 : 0,
      });
    }
    return answer;
  }

  async function changes(since = 0, epoch = null) {
    await syncForRead();
    const numericSince = Number(since);
    const changed = Number.isFinite(numericSince) ? copyVersion > numericSince : true;
    return {
      version: copyVersion,
      epoch: copyEpoch ?? epoch,
      changed,
      type: changed ? lastType : null,
      switches: knownCenterSwitches,
    };
  }

  function subscribe(listener) {
    if (typeof listener !== "function") {
      throw new TypeError("subscribe needs a listener function");
    }
    let stopped = false;
    let timer = null;
    let since = 0;
    async function poll() {
      if (stopped) return;
      try {
        const change = await changes(since);
        if (!stopped && change?.changed) {
          since = Number(change.version ?? since);
          try {
            listener({ version: change.version, type: change.type ?? null });
          } catch {
            /* a listener cannot break polling */
          }
        } else if (!stopped && change && Number.isFinite(Number(change.version))) {
          since = Math.max(since, Number(change.version));
        }
      } catch {
        /* keep polling after a restart or short outage */
      }
      if (!stopped) {
        timer = setTimeout(poll, pollMs);
        if (!UNDER_NODE_TEST && typeof timer.unref === "function") timer.unref();
      }
    }
    poll();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
      timer = null;
    };
  }

  return { submit, ask, press, changes, subscribe };
}
