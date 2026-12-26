import { pendingHistoryRows } from "../history/read.mjs";
import { SqliteHistoryStore } from "../history/store.mjs";
import { createHistoryWriter } from "../history/writer.mjs";
import { openCenter } from "./center.mjs";
import { createClient } from "./client.mjs";
import { executeSavedCommand } from "./execute.mjs";
import {
  clearCenterDemoTimers,
  clearCenterDemoTimersForSession,
  scheduleCenterDemo,
} from "./demo.mjs";
import { createRemoteApp } from "./edge/remote.mjs";
import { defaultEnv } from "../env-default.mjs";
import { softphoneSetting } from "../softphone.mjs";
import { applySiteStateConfig } from "../state-config.mjs";
import { assertCopyDatabase, assertCopyStart } from "../copy-guard.mjs";
import { importLegacy } from "./import-legacy.mjs";
import { productionPlans } from "./plans.mjs";
import { answerQuestion } from "./questions.mjs";
import { press } from "./press.mjs";
import { sendDeps } from "./send-deps.mjs";
import { createSender } from "./sender.mjs";
import { createRecordingDueHook } from "../recording/due-hook.mjs";
import { SqliteStore } from "./store.mjs";
import { createTicker } from "./tick.mjs";
import { createSupervisionSweeper, relaySocketProbe } from "./supervision.mjs";
import { publish } from "../events.mjs";

export { appPlans, productionPlans } from "./plans.mjs";

const APP_KEY = Symbol.for("cc.center.app");
const APP_RESOLVED_KEY = Symbol.for("cc.center.app.resolved");
const REMOTE_KEY = Symbol.for("cc.center.app.remote");
const RECENT_MS = 30 * 60 * 1000;
const facades = new WeakMap();

function appFacade(app) {
  let facade = facades.get(app);
  if (!facade) {
    facade = {
      submit: (event) => app.submit(event),
      ask: async (name, args) => {
        const answer = await app.ask(name, args);
        return name === "state" ? applySiteStateConfig(answer) : answer;
      },
      press: async (args) => {
        const result = await app.press(args);
        if (
          result &&
          typeof result === "object" &&
          result.state &&
          typeof result.state === "object" &&
          !Array.isArray(result.state)
        ) {
          return { ...result, state: applySiteStateConfig(result.state) };
        }
        return result;
      },
      subscribe: (listener) => app.subscribe(listener),
    };
    facades.set(app, facade);
  }
  return facade;
}

function readOnlyRecords(center) {
  return typeof center?.records === "function" ? center.records() : center.read();
}

function saveDeps(center, row) {
  return {
    ...sendDeps(readOnlyRecords(center), { callId: row.callId }),
    admitTestDestination: (destination, targetCall) =>
      import("../test-runs.mjs").then((module) =>
        module.admitTestDestination(destination, targetCall),
      ),
  };
}

async function buildApp(options) {
  const { store = new SqliteStore(), clock = Date.now, plans = {}, rules = {}, execute, start = true } = options;
  const copyEnv = options.env ?? defaultEnv();
  const center = await openCenter({
    store,
    clock,
    dedupeMs: RECENT_MS,
    plans: productionPlans(plans, rules),
    deriveSoftphone: () => softphoneSetting(copyEnv),
  });
  const historyStore = new SqliteHistoryStore();
  // A test copy refuses to start on live addresses or a database that holds
  // live-site rows. Runs before any bootstrap or background work.
  assertCopyStart({
    env: copyEnv,
    siteUrl: options.siteUrl,
    records: readOnlyRecords(center),
  });
  await assertCopyDatabase({
    env: copyEnv,
    query: (text, params) => historyStore.query(text, params),
  });
  if (Object.keys(readOnlyRecords(center)).length === 0) {
    const records = await importLegacy(Number(clock()), { env: copyEnv });
    await center.submit({ type: "app.bootstrap", internal: true, records });
  }
  // Local Center: every saved change tells open pages to re-read /api/state.
  // The notice carries no data and never waits for a browser connection.
  const unsubscribeCenter = center.subscribe(() => {
    try {
      publish({ type: "state", reason: "changed" });
    } catch {}
  });
  const client = createClient({ center, clock });
  const historyWriter = createHistoryWriter({
    center: {
      submit: (event) => center.submit(event),
      ask: (name, args) => answerQuestion({ center, historyStore, clock }, name, args),
    },
    store: historyStore,
    clock,
    initiallyPending: pendingHistoryRows(readOnlyRecords(center)).length > 0,
  });
  const historyDueHook = (now) => historyWriter.due(now);
  historyDueHook.hasWork = () => historyWriter.hasPending();
  const supervisionSweeper = createSupervisionSweeper({
    center: {
      submit: (event) => center.submit(event),
      ask: (name, args) => answerQuestion({ center, historyStore, clock }, name, args),
    },
    readRecords: () => readOnlyRecords(center),
    historyStore,
    probeSockets: relaySocketProbe({ env: copyEnv }),
    clock,
  });
  const supervisionDueHook = (now) => supervisionSweeper.due(now);
  supervisionDueHook.hasWork = (now) => supervisionSweeper.hasWork(now);
  supervisionDueHook.nextAt = (now) => supervisionSweeper.nextAt(now);
  const recordingDueHook = createRecordingDueHook({
    submit: (event) => center.submit(event),
    read: () => center.read(),
    clock,
  });
  let app = null;
  const baseExecute =
    execute ??
    ((row, now) =>
      executeSavedCommand(row, { ...saveDeps(center, row), now: now ?? Number(clock()) }));
  const sender = createSender({
    center,
    clock,
    dueHooks: [historyDueHook, supervisionDueHook, recordingDueHook],
    execute: async (row, now) => {
      if (row?.kind === "command" && row.params?.type === "hangup") {
        clearCenterDemoTimersForSession(app, row.params?.sessionId ?? row.callId);
      }
      const outcome = await baseExecute(row, now);
      if (outcome?.simulated === true) await scheduleCenterDemo(app, row, outcome);
      return outcome;
    },
  });
  const ticker = createTicker({ center, clock, sender });
  if (start) {
    ticker.start();
    sender.start();
  }
  app = {
    center,
    store,
    client,
    sender,
    ticker,
    historyStore,
    historyWriter,
    submit(event) {
      return center.submit(event);
    },
    ask(name, args) {
      return answerQuestion({ center, historyStore, clock }, name, args);
    },
    async press(args) {
      const result = await press({ center, historyStore, answerQuestion, clock }, args);
      if (result?.unsaved && result?.pressId && typeof center.savePress === "function") {
        const payload = result.press ?? { pressId: result.pressId, event: args?.event ?? null };
        const save = (attempt) => {
          Promise.resolve()
            .then(() => center.savePress(payload))
            .then((reply) => {
              if (reply?.retry === true && attempt < 1) return save(attempt + 1);
            })
            .catch(() => {
              if (attempt < 1) save(attempt + 1);
            });
        };
        save(0);
      }
      return result;
    },
    callRecord(callId) {
      const records = center.read();
      return records[`call:${callId}`] ?? records[`history:${callId}`]?.call ?? null;
    },
    agentRecord(agentId) {
      return center.read()[`agent:${agentId}`] ?? null;
    },
    callbackRecord(callbackId) {
      return center.read()[`callback:${callbackId}`] ?? null;
    },
    read(viewer, options) {
      return client.read(viewer, options);
    },
    subscribe(listener) {
      return center.subscribe(listener);
    },
    demoTimers: new Map(),
    async close() {
      if (typeof unsubscribeCenter === "function") unsubscribeCenter();
      sender.stop();
      ticker.stop();
      clearCenterDemoTimers(app);
      if (typeof app.stopStartup === "function") app.stopStartup();
      await Promise.allSettled([sender.idle(), ticker.idle()]);
    },
    get version() {
      return center.version;
    },
  };
  if (start) {
    app.ready = import("../startup.mjs")
      .then(({ runStartup }) => runStartup(app))
      .catch((error) => {
        console.warn("startup_failed", error?.message);
        return app;
      });
  }
  return app;
}

export async function openApp(options = {}) {
  if (globalThis[APP_KEY]) return globalThis[APP_KEY];
  const opening = buildApp(options);
  globalThis[APP_KEY] = opening;
  try {
    const app = await opening;
    globalThis[APP_RESOLVED_KEY] = app;
    return app;
  } catch (error) {
    if (globalThis[APP_KEY] === opening) delete globalThis[APP_KEY];
    throw error;
  }
}

export async function ensureApp(options = {}) {
  const env = defaultEnv();
  const url = env.CENTER_URL;
  const secret = env.CENTER_SECRET;
  if (url && secret) {
    const cached = globalThis[REMOTE_KEY];
    const fetchImpl = options?.fetchImpl;
    if (
      cached &&
      cached.url === url &&
      cached.secret === secret &&
      (fetchImpl === undefined || cached.fetchImpl === fetchImpl)
    ) {
      return cached.app;
    }
    const app = appFacade(
      createRemoteApp({
        url,
        secret,
        ...(fetchImpl !== undefined ? { fetchImpl } : {}),
      }),
    );
    globalThis[REMOTE_KEY] = { url, secret, fetchImpl, app };
    return app;
  }
  return appFacade(await openApp(options));
}

// Waits for local startup housekeeping without exposing internals on the facade.
export async function readyApp(options = {}) {
  const app = await ensureApp(options);
  const env = defaultEnv();
  if (!(env.CENTER_URL && env.CENTER_SECRET)) {
    const pending = globalThis[APP_KEY];
    const full =
      globalThis[APP_RESOLVED_KEY] ??
      (pending ? await pending.catch(() => null) : null);
    if (full?.ready) await full.ready;
  }
  return app;
}

export async function closeApp() {
  if (globalThis[REMOTE_KEY]) {
    delete globalThis[REMOTE_KEY];
  }
  const pending = globalThis[APP_KEY];
  if (!pending) return;
  const app = await pending.catch(() => null);
  // Keep the key visible while startup finishes so its ensureApp calls reuse
  // this app; then stop its timers before anything can open another one.
  if (app?.ready) await app.ready.catch(() => {});
  if (globalThis[APP_KEY] === pending) delete globalThis[APP_KEY];
  if (globalThis[APP_RESOLVED_KEY] === app) delete globalThis[APP_RESOLVED_KEY];
  await app?.close?.();
}
