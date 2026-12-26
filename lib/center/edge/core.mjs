// Hosted Center core: opens the Center over ActorStore with the production
// plans and passes calls through. The TS actor class is a thin Edge wrapper.
import { openCenter } from "../center.mjs";
import { unsentCommands } from "../outbox.mjs";
import {
  callDeadlines,
  isCheckDeadlineKind,
  nextRunAt,
  pendingTickChecks,
  emptyTickChecks,
  nextRunAtFromDeadlines,
  tick,
  tickEarly,
  tickLate,
} from "../tick.mjs";
import { productionPlans } from "../plans.mjs";
import { pendingHistoryRows } from "../../history/read.mjs";
import { answerQuestion } from "../questions.mjs";
import { assertSmallAnswer, assertSmallQuestion } from "../small-questions.mjs";
import { decidePress } from "../press.mjs";
import { ActorStore } from "./storage.mjs";
import { soundRows } from "./fast-sound.mjs";
import { transferRecordPlans } from "./transfer-records.mjs";
import {
  changeoverPollDelay,
  hasChangeoverRequestBinding,
  processChangeoverRequests,
} from "../changeover-requests.mjs";
import { featureSwitches } from "../../access.mjs";
import { defaultEnv } from "../../env-default.mjs";
import { telnyxConfig } from "../../mode.mjs";
import { softphoneSetting } from "../../softphone.mjs";
import { assertCopyDatabase, assertCopyStart } from "../../copy-guard.mjs";
import { createSenderPort } from "./sender-wiring.mjs";
import { msNumber, msSince, nowMs } from "../../timing.mjs";

const RECENT_MS = 30 * 60 * 1000;
const SYMBOL_CHANGEOVER_TIMEOUT = Symbol("changeover-look-timeout");
const SYMBOL_SQL_LOOK_TIMEOUT = Symbol("center-sql-look-timeout");

// Every SQL look a Center turn can await (the changeover look and the stored
// history reads) is cut off at 2 s. After that the look is over for this turn
// and the next turn or poll looks again.
export const CENTER_SQL_LOOK_TIMEOUT_MS = 2000;
export const CHANGEOVER_LOOK_TIMEOUT_MS = CENTER_SQL_LOOK_TIMEOUT_MS;

function withSqlLookLimit(task, timeoutMs) {
  const ms = Math.max(0, Number(timeoutMs) || CENTER_SQL_LOOK_TIMEOUT_MS);
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(SYMBOL_SQL_LOOK_TIMEOUT), ms);
  });
  const source = Promise.resolve().then(() => (typeof task === "function" ? task() : task));
  return Promise.race([source, timeout]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
}

const HISTORY_LOOK_METHODS = new Set(["read", "readAll", "readFiltered", "readWindow"]);

function limitHistoryStore(store, timeoutMs, stats = null) {
  if (!store || typeof store !== "object") return store;
  return new Proxy(store, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (
        typeof prop !== "string" ||
        !HISTORY_LOOK_METHODS.has(prop) ||
        typeof value !== "function"
      ) {
        return value;
      }
      return async (...args) => {
        if (stats) stats.calls += 1;
        const startedAt = nowMs();
        try {
          const result = await withSqlLookLimit(() => value.apply(target, args), timeoutMs);
          if (result !== SYMBOL_SQL_LOOK_TIMEOUT) return result;
          try {
            console.warn("center_sql_look_timeout", { area: "history", op: prop });
          } catch {
            /* logging never blocks a Center turn */
          }
          return [];
        } finally {
          if (stats) stats.ms += nowMs() - startedAt;
        }
      };
    },
  });
}

export { productionPlans };

export function createCenterCore({
  storage,
  clock = Date.now,
  historyStore = null,
  plans = {},
  rules = {},
  onSenderWake = null,
  onChange = null,
  switches = null,
  watchClient = null,
  env = null,
  changeoverLookTimeoutMs = CHANGEOVER_LOOK_TIMEOUT_MS,
  sqlLookTimeoutMs = CENTER_SQL_LOOK_TIMEOUT_MS,
  backgroundInline = true,
} = {}) {
  const store = new ActorStore({ storage });
  const sqlStats = { calls: 0, ms: 0 };
  const turnHistoryStore = limitHistoryStore(historyStore, sqlLookTimeoutMs, sqlStats);
  let center = null;
  let lastChange = { version: 0, type: null };
  const opening = openCenter({
    store,
    clock,
    dedupeMs: RECENT_MS,
    plans: productionPlans({ ...transferRecordPlans(), ...plans }, rules),
    deriveSoftphone: () => softphoneSetting(env ?? defaultEnv()),
  }).then(async (opened) => {
    center = opened;
    const copyEnv = env ?? defaultEnv();
    assertCopyStart({ env: copyEnv, records: opened.read() });
    await assertCopyDatabase({
      env: copyEnv,
      query: historyStore?.query
        ? async (text, params) => {
            const result = await withSqlLookLimit(
              () => historyStore.query(text, params),
              sqlLookTimeoutMs,
            );
            if (result === SYMBOL_SQL_LOOK_TIMEOUT) {
              throw Object.assign(new Error("Center SQL look timed out"), {
                code: "CENTER_SQL_LOOK_TIMEOUT",
                status: 504,
              });
            }
            return result;
          }
        : null,
    });
    lastChange = { version: opened.version, type: null };
    opened.subscribe((change) => {
      const explicit = Array.isArray(change?.noticeStaff)
        ? change.noticeStaff.filter((id) => typeof id === "string" && id)
        : [];
      let staff = [...new Set(explicit)];
      if (change?.noticeAll === true || staff.length === 0) {
        try {
          staff = Object.keys(opened.records())
            .filter((key) => key.startsWith("agent:"))
            .map((key) => key.slice("agent:".length))
            .filter((id) => id);
        } catch {
          staff = [];
        }
      }
      const nextChange = {
        version: Number(change?.version ?? opened.version),
        type: change?.type ?? null,
        staff,
      };
      // Keep the internal supervision signal off the wire and out of deep
      // equality: only the actor wrapper reads it to tell the Sender.
      Object.defineProperty(nextChange, "supervisionChanged", {
        value: change?.supervisionChanged === true,
        enumerable: false,
      });
      lastChange = nextChange;
      try {
        onChange?.(lastChange);
      } catch {}
      try {
        onSenderWake?.(lastChange);
      } catch {}
    });
    return opened;
  });

  async function ready() {
    if (center) return center;
    await opening;
    return center;
  }

  function currentSwitches() {
    if (typeof switches === "function") return switches();
    if (switches && typeof switches === "object") return switches;
    return featureSwitches(env ?? undefined);
  }

  // Non-secret config the site copy needs to answer view questions the same
  // way the Center would. The API key itself never leaves the actor.
  function currentConfig() {
    const config = telnyxConfig(env ?? defaultEnv());
    return { live: config.live, mode: config.mode };
  }

  const questionContext = {
    get center() {
      return center;
    },
    historyStore: turnHistoryStore,
    switches: currentSwitches,
    clock: () => Number(clock()),
    env,
  };

  // Held in memory: at most one SQL look per poll interval. After an import
  // finishes and an hour passes with no new row, idle polling slows to 5 min.
  const changeoverPoll = {
    startedAt: Number(clock()),
    lastLookAt: null,
    nextLookAt: null,
    lastResult: null,
    importDoneAt: null,
    lastRowAt: null,
  };
  // Background work (relay/watch network checks, changeover SQL) never runs
  // inside a Center turn. The alarm turn only records what is due here; the
  // Sender asks for it with background() and returns results with
  // backgroundResult() in short separate turns.
  let checkHandout = null;
  let checkHandoutLoaded = false;
  let checkSequence = 0;
  let pendingChangeover = false;
  const ALARM_SLOW_MS = 50;
  // How long one handed-out check set may run before its result is presumed
  // lost and the checks are handed out again with a fresh id.
  const CHECK_IN_FLIGHT_MS = 15000;
  const CHECK_HANDOUT_KEY = "__center_check_handout";

  // The hand-out is kept in actor storage because an actor may be evicted
  // between the alarm, the Sender's background() and backgroundResult().
  async function loadCheckHandout() {
    if (checkHandoutLoaded) return;
    checkHandoutLoaded = true;
    if (typeof storage?.get !== "function") return;
    try {
      const raw = await storage.get(CHECK_HANDOUT_KEY);
      if (raw && typeof raw === "object" && !Array.isArray(raw) && raw.id) {
        checkHandout = {
          id: String(raw.id),
          at: Number(raw.at),
          deadline: Number(raw.deadline),
          taken: Boolean(raw.taken),
          now: Number.isFinite(Number(raw.now)) ? Number(raw.now) : Number(raw.at),
          dueKeys: Array.isArray(raw.dueKeys) ? raw.dueKeys : [],
          earlyResult:
            raw.earlyResult && typeof raw.earlyResult === "object" ? raw.earlyResult : {},
          pending:
            raw.pending && typeof raw.pending === "object"
              ? raw.pending
              : pendingTickChecks({}, [], Number(raw.at)),
        };
      }
    } catch {
      checkHandout = null;
    }
  }

  async function saveCheckHandout() {
    if (typeof storage?.put !== "function") return;
    try {
      if (checkHandout) {
        const pending = checkHandout.pending && typeof checkHandout.pending === "object"
          ? checkHandout.pending
          : {};
        const { dueKeys: _pendingDueKeys, ...pendingRest } = pending;
        await storage.put(CHECK_HANDOUT_KEY, {
          id: checkHandout.id,
          at: checkHandout.at,
          deadline: checkHandout.deadline,
          taken: checkHandout.taken,
          now: checkHandout.now,
          dueKeys: Array.isArray(checkHandout.dueKeys)
            ? [...checkHandout.dueKeys]
            : [],
          earlyResult: checkHandout.earlyResult ?? {},
          pending: pendingRest,
        });
      } else if (typeof storage?.delete === "function") {
        await storage.delete(CHECK_HANDOUT_KEY);
      }
    } catch {
      /* a lost hand-out is offered again after its deadline */
    }
  }

  function makeCheckHandout(at, pending, extra = {}) {
    return {
      id: extra.id ?? `checks-${at}-${++checkSequence}`,
      at,
      deadline: at + CHECK_IN_FLIGHT_MS,
      taken: false,
      now: Number.isFinite(Number(pending?.now)) ? Number(pending.now) : at,
      dueKeys: Array.isArray(pending?.dueKeys) ? pending.dueKeys : [],
      earlyResult:
        extra.earlyResult && typeof extra.earlyResult === "object" ? extra.earlyResult : {},
      pending,
    };
  }

  function handoutContext(handout) {
    return {
      now: handout.now ?? handout.at,
      due: [],
      dueKeys: new Set(Array.isArray(handout.dueKeys) ? handout.dueKeys : []),
      early: { commandIds: [] },
      earlyResult: handout.earlyResult ?? {},
      afterEarlyDeadlines: [],
      pending: handout.pending,
    };
  }

  function logSlowAlarm(startedAt, parts) {
    const total = msNumber(nowMs() - startedAt);
    if (!(total > ALARM_SLOW_MS)) return;
    const pairs = ["totalMs=" + total];
    for (const [key, value] of Object.entries(parts)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        pairs.push(key + "Ms=" + value);
      }
    }
    try {
      console.log("center_alarm_slow " + pairs.join(" "));
    } catch {
      /* logging never blocks an alarm */
    }
  }

  function changeoverLookDue(at) {
    if (!hasChangeoverRequestBinding(env)) return false;
    if (
      changeoverPoll.nextLookAt !== null &&
      at < changeoverPoll.nextLookAt &&
      changeoverPoll.lastResult
    ) {
      return false;
    }
    return true;
  }

  function scheduleChangeover(at) {
    if (!hasChangeoverRequestBinding(env)) return null;
    if (changeoverLookDue(at)) {
      pendingChangeover = true;
      changeoverPoll.lastLookAt = at;
      changeoverPoll.nextLookAt = at + pollDelay(at);
      return {
        ran: false,
        active: Boolean(changeoverPoll.lastResult?.active),
        pending: true,
        nextAt: changeoverPoll.nextLookAt,
      };
    }
    return {
      ran: false,
      active: Boolean(changeoverPoll.lastResult?.active),
      pending: pendingChangeover,
      nextAt: changeoverPoll.nextLookAt,
    };
  }

  function pollDelay(at) {
    return changeoverPollDelay({
      now: at,
      startedAt: changeoverPoll.startedAt,
      lastRowAt: changeoverPoll.lastRowAt,
      importDoneAt: changeoverPoll.importDoneAt,
    });
  }

  async function pollChangeover(at) {
    if (!hasChangeoverRequestBinding(env)) return null;
    if (
      changeoverPoll.nextLookAt !== null &&
      at < changeoverPoll.nextLookAt &&
      changeoverPoll.lastResult
    ) {
      return {
        ...changeoverPoll.lastResult,
        ran: false,
        active: Boolean(changeoverPoll.lastResult.active),
        nextAt: changeoverPoll.nextLookAt,
      };
    }
    let result;
    try {
      const source = Promise.resolve().then(() =>
        processChangeoverRequests({
          db: env.DB,
          center,
          now: at,
        }),
      );
      const limitMs = Math.max(0, Number(changeoverLookTimeoutMs) || CHANGEOVER_LOOK_TIMEOUT_MS);
      let timer = null;
      const timedOut = new Promise((resolve) => {
        timer = setTimeout(() => resolve(SYMBOL_CHANGEOVER_TIMEOUT), limitMs);
      });
      try {
        result = await Promise.race([source, timedOut]);
      } finally {
        if (timer !== null) clearTimeout(timer);
      }
    } catch {
      // A request database problem never blocks Center due work.
      return null;
    }
    if (result === SYMBOL_CHANGEOVER_TIMEOUT) {
      // The SQL look is over for this turn; keep the next look later and do
      // not restart the SQL call on an unrelated due turn before then.
      const nextAt = at + pollDelay(at);
      changeoverPoll.lastLookAt = at;
      changeoverPoll.nextLookAt = nextAt;
      changeoverPoll.lastResult = { ran: false, active: false, nextAt };
      return null;
    }
    if (!result) return null;
    if (result.ran && result.requestId) {
      changeoverPoll.lastRowAt = at;
      if (result.kind === "import" && result.state === "done") {
        changeoverPoll.importDoneAt = at;
      }
    }
    let nextLookAt = Number(result.nextAt);
    if (!result.ran && !Number.isFinite(nextLookAt)) {
      nextLookAt = at + pollDelay(at);
    } else if (!result.ran) {
      nextLookAt = at + pollDelay(at);
    }
    if (!Number.isFinite(nextLookAt)) nextLookAt = at + pollDelay(at);
    const stored = { ...result, nextAt: nextLookAt };
    changeoverPoll.lastLookAt = at;
    changeoverPoll.nextLookAt = nextLookAt;
    changeoverPoll.lastResult = stored;
    return stored;
  }

  // The one home for "when does Center wake". Earliest of the next deadline
  // (with stall backoff), the changeover request look when a DB binding is
  // present, and on a fresh start the first look for waiting commands or
  // history rows. No reason means no alarm: a future deadline keeps its exact
  // time and an empty center sleeps.
  function liveRecords() {
    if (!center) return {};
    return typeof center.records === "function" ? center.records() : center.read();
  }

  // Startup discovery for the hosted Sender: saved supervision sessions or
  // pending supervision audit rows mean the sweeper has work to pick up.
  function hasSupervisionWork() {
    const records = liveRecords();
    for (const [key, value] of Object.entries(records)) {
      if (
        key.startsWith("call:") &&
        value &&
        typeof value === "object" &&
        Array.isArray(value.supervision) &&
        value.supervision.length > 0
      ) {
        return true;
      }
    }
    for (const entry of pendingHistoryRows(records)) {
      if (String(entry?.audit?.action ?? "").startsWith("supervision.")) return true;
    }
    return false;
  }

  // One rule for check deadlines: a due check never wakes before its
  // hand-out deadline (or one second if none was handed out yet); a future
  // check keeps its own time. Non-check deadlines use the shared stall rule.
  function deadlineWakeAtFor(records, at) {
    let nextAt = null;
    const add = (candidate) => {
      if (candidate === null || candidate === undefined || candidate === "") return;
      const value = Number(candidate);
      if (!Number.isFinite(value)) return;
      if (nextAt === null || value < nextAt) nextAt = value;
    };
    const deadlines = callDeadlines(records, at);
    const dueChecks = [];
    const rest = [];
    for (const deadline of deadlines) {
      if (isCheckDeadlineKind(deadline.kind) && deadline.at <= at) {
        dueChecks.push(deadline);
      } else {
        rest.push(deadline);
      }
    }
    add(nextRunAtFromDeadlines(center, rest, at, records));
    if (dueChecks.length > 0) {
      let wake = nextRunAtFromDeadlines(center, dueChecks, at, records);
      if (!Number.isFinite(wake)) wake = at + 1000;
      if (checkHandout) wake = Math.max(wake, checkHandout.deadline);
      add(wake);
    } else if (checkHandout) {
      add(checkHandout.deadline);
    }
    return nextAt;
  }

  async function centerWakeAt(now = Number(clock()), { starting = false } = {}) {
    const at = Number(now);
    const records = liveRecords();
    let nextAt = null;
    const add = (candidate) => {
      if (candidate === null || candidate === undefined || candidate === "") return;
      const value = Number(candidate);
      if (!Number.isFinite(value)) return;
      if (nextAt === null || value < nextAt) nextAt = value;
    };
    add(deadlineWakeAtFor(records, at));
    if (hasChangeoverRequestBinding(env)) {
      const look = Number(changeoverPoll.nextLookAt);
      if (changeoverPoll.nextLookAt !== null && Number.isFinite(look)) add(look);
      else add(at + 1000);
    }
    if (starting) {
      let hasHistory = false;
      if (historyStore) {
        for (const key in records) {
          if (
            key.startsWith("history:") &&
            records[key] &&
            typeof records[key] === "object"
          ) {
            hasHistory = true;
            break;
          }
        }
      }
      const hasCommands = unsentCommands(records).length > 0;
      if (hasCommands || hasHistory) add(at + 1000);
    }
    return nextAt;
  }

  // If the remembered alarm is this far behind now, the platform lost it.
  const LOST_ALARM_MS = 5000;

  // Remember the last alarm written to storage so submit does not rewrite an
  // unchanged alarm (Answer submits while the alarm is already armed).
  let storedAt = null;
  let storedAtKnown = false;

  async function readStoredAt() {
    if (storedAtKnown) return storedAt;
    storedAtKnown = true;
    if (typeof storage?.getAlarm === "function") {
      try {
        const value = await storage.getAlarm();
        const numeric = value === null || value === undefined ? null : Number(value);
        storedAt = Number.isFinite(numeric) ? numeric : null;
      } catch {
        storedAt = null;
      }
    }
    return storedAt;
  }

  function noteStoredAlarm(at) {
    const value = at === null || at === undefined ? null : Number(at);
    storedAt = Number.isFinite(value) ? value : null;
    storedAtKnown = true;
  }

  // The platform alarm is the durable copy of the earliest stored deadline.
  async function storeAlarm(at) {
    const value = at === null || at === undefined ? null : Number(at);
    if (
      typeof storage?.setAlarm !== "function" ||
      typeof storage?.deleteAlarm !== "function"
    ) {
      noteStoredAlarm(value);
      return;
    }
    if (value === null) await storage.deleteAlarm();
    else await storage.setAlarm(value);
    noteStoredAlarm(value);
  }

  // After an unsaved Answer (or a failed save), keep a Center alarm as the
  // backstop so the pending change is saved even if the front stops and the
  // Sender never retries. Never moves an earlier alarm later.
  async function armPendingRetry(at = Number(clock()) + 1000) {
    if (typeof center?.hasPendingPress !== "function" || !center.hasPendingPress()) return;
    if (typeof storage?.getAlarm !== "function" || typeof storage?.setAlarm !== "function") {
      return;
    }
    try {
      const retryAt = Number(at);
      if (!Number.isFinite(retryAt)) return;
      const stored = await storage.getAlarm();
      if (stored === null || stored === undefined || Number(stored) > retryAt) {
        await storeAlarm(retryAt);
      }
    } catch {
      /* the Sender still owns the durable retry */
    }
  }

  async function runDue(now = Number(clock())) {
    const startedAt = nowMs();
    const parts = {};
    let mark = startedAt;
    const lap = (name) => {
      const t = nowMs();
      parts[name] = msNumber(t - mark);
      mark = t;
    };
    await ready();
    // The alarm is the Center's own safety net for an unsaved browser Answer:
    // save it first and retry through the alarm backoff if storage is down.
    if (typeof center?.flushPending === "function") await center.flushPending();
    lap("ready");
    await loadCheckHandout();
    const at = Number(now);
    if (backgroundInline) {
      const result = await tick(center, at, watchClient ? { watchClient } : undefined);
      lap("tick");
      // Legacy inline path for direct core tests: same work, still awaited.
      const changeover = await pollChangeover(at);
      lap("changeover");
      const nextAt = await centerWakeAt(at);
      lap("wakeAt");
      await storeAlarm(nextAt);
      lap("alarm");
      try {
        onSenderWake?.({ version: center.version, type: "alarm" });
      } catch {}
      lap("senderWake");
      logSlowAlarm(startedAt, parts);
      return {
        ran: Boolean(result.ran || changeover?.ran),
        version: center.version,
        nextAt,
        stalled: result.stalled ?? [],
        commandIds: result.commandIds ?? [],
        ...(changeover ? { changeover } : {}),
      };
    }
    // A hand-out whose in-flight deadline has passed is presumed lost; its
    // old id can no longer apply results.
    if (checkHandout && (checkHandout.deadline <= at || checkHandout.taken)) {
      // Expired, or taken before this alarm (the Sender turn that took it may
      // have died): offer the same checks again with a fresh id and deadline.
      checkHandout = makeCheckHandout(at, checkHandout.pending, {
        earlyResult: checkHandout.earlyResult,
      });
      await saveCheckHandout();
    }
    const context = await tickEarly(center, at, undefined);
    lap("tick");
    let result;
    if (context.notDue) {
      result = context.result;
    } else {
      result = {
        ran: true,
        due: context.due,
        stalled: [],
        result: context.earlyResult,
        commandIds: context.early.commandIds ?? [],
        version: context.early.version,
        nextAt: null,
      };
      if (context.pending.shouldLate && !checkHandout) {
        checkHandout = makeCheckHandout(at, context.pending, {
          earlyResult: context.earlyResult,
        });
        await saveCheckHandout();
      } else if (!context.pending.shouldLate) {
        // No network check to hand out: finish the late bookkeeping (stall
        // backoff for overdue deadlines) in this short turn.
        const lateOutcome = await tickLate(
          center,
          at,
          context,
          emptyTickChecks(context.pending),
          undefined,
        );
        result.nextAt = lateOutcome.nextAt;
        result.commandIds = lateOutcome.commandIds ?? result.commandIds;
      }
    }
    const changeover = scheduleChangeover(at);
    lap("changeover");
    const nextAt = await centerWakeAt(at);
    lap("wakeAt");
    await storeAlarm(nextAt);
    lap("alarm");
    try {
      onSenderWake?.({ version: center.version, type: "alarm" });
    } catch {}
    lap("senderWake");
    logSlowAlarm(startedAt, parts);
    return {
      ran: Boolean(result.ran || changeover?.ran),
      version: center.version,
      nextAt,
      stalled: result.stalled ?? [],
      commandIds: result.commandIds ?? [],
      ...(changeover ? { changeover } : {}),
    };
  }

  // Sender-only: take the background work the last alarm scheduled. Each
  // hand-out carries an id; a result is applied only for the current id.
  async function background(now = Number(clock())) {
    await ready();
    await loadCheckHandout();
    const input = Number(now);
    const at = Number.isFinite(input) ? input : Number(clock());
    if (checkHandout && checkHandout.deadline <= at) {
      // Lost or late hand-out: offer the same checks again with a new id.
      const previous = checkHandout;
      checkHandout = makeCheckHandout(at, previous.pending, {
        earlyResult: previous.earlyResult,
      });
    }
    if (!checkHandout) {
      // A restarted or freshly activated Center has no memory of the look the
      // alarm scheduled; rebuild the hand-out from stored records.
      const records = liveRecords();
      const deadlines = callDeadlines(records, at);
      const pending = pendingTickChecks(records, deadlines, at);
      if (pending.shouldLate) {
        checkHandout = makeCheckHandout(at, pending);
      }
    }
    let checks = null;
    if (checkHandout && !checkHandout.taken) {
      checkHandout.taken = true;
      checks = {
        id: checkHandout.id,
        now: checkHandout.pending?.now ?? checkHandout.now ?? at,
        pending: checkHandout.pending,
      };
    }
    let changeover = false;
    if (pendingChangeover && hasChangeoverRequestBinding(env)) {
      pendingChangeover = false;
      changeover = true;
    } else if (hasChangeoverRequestBinding(env) && changeoverLookDue(at)) {
      // A fresh or restarted Center has no memory of the look the alarm
      // scheduled; a look that is due is offered again here.
      changeover = true;
    }
    if (changeover) {
      changeoverPoll.lastLookAt = at;
      changeoverPoll.nextLookAt = at + pollDelay(at);
    }
    if (checks) await saveCheckHandout();
    if (!checks && !changeover) return null;
    return { now: at, checks, changeover };
  }

  async function backgroundResult(result, now = Number(clock())) {
    await ready();
    await loadCheckHandout();
    const input = Number(now);
    const at = Number.isFinite(input) ? input : Number(clock());
    const payload = result && typeof result === "object" ? result : {};
    let tickOutcome = null;
    let staleChecks = false;
    if (Object.hasOwn(payload, "checks")) {
      const part = payload.checks && typeof payload.checks === "object" ? payload.checks : null;
      const id = part?.id ?? null;
      if (checkHandout && id && id === checkHandout.id) {
        const current = checkHandout;
        checkHandout = null;
        await saveCheckHandout();
        if (part.results && typeof part.results === "object") {
          tickOutcome = await tickLate(
            center,
            current.now ?? current.at,
            handoutContext(current),
            part.results,
            undefined,
          );
        }
      } else {
        // Wrong or expired pairing: ignore the old answers; the current
        // hand-out is still offered by background().
        staleChecks = true;
      }
    }
    if (Object.hasOwn(payload, "changeover")) {
      const r = payload.changeover;
      changeoverPoll.lastLookAt = at;
      if (r && typeof r === "object") {
        if (r.ran && r.requestId) {
          changeoverPoll.lastRowAt = at;
          if (r.kind === "import" && r.state === "done") changeoverPoll.importDoneAt = at;
        }
        let nextLookAt = Number(r.nextAt);
        if (!Number.isFinite(nextLookAt)) nextLookAt = at + pollDelay(at);
        changeoverPoll.nextLookAt = nextLookAt;
        changeoverPoll.lastResult = { ...r, nextAt: nextLookAt };
      } else {
        const nextLookAt = at + pollDelay(at);
        changeoverPoll.nextLookAt = nextLookAt;
        changeoverPoll.lastResult = { ran: false, active: false, nextAt: nextLookAt };
      }
    }
    const wakeAt = await centerWakeAt(at);
    const stored = await readStoredAt();
    if (wakeAt === null) {
      if (stored !== null) await storeAlarm(null);
    } else if (stored !== wakeAt) {
      await storeAlarm(wakeAt);
    }
    return {
      ok: true,
      nextAt: wakeAt,
      ...(staleChecks ? { staleChecks: true } : {}),
      ...(tickOutcome
        ? { commandIds: tickOutcome.commandIds ?? [], ran: Boolean(tickOutcome.ran) }
        : {}),
    };
  }

  function read() {
    return center ? center.read() : {};
  }

  function syncFor(syncArg) {
    if (!syncArg || typeof syncArg !== "object" || Array.isArray(syncArg)) return null;
    return {
      ...center.changes(syncArg.since ?? 0, syncArg.epoch ?? null),
      switches: currentSwitches(),
      config: currentConfig(),
    };
  }

  return {
    ready,
    async submit(event, syncArg = null) {
      await ready();
      const now = Number(clock());
      const result = await center.submit(event);
      const wakeAt = await centerWakeAt(now);
      if (wakeAt !== null) {
        const stored = await readStoredAt();
        const lost = stored !== null && stored < now - LOST_ALARM_MS;
        // Submit only moves the alarm earlier, sets one when missing or lost,
        // and never moves it later or deletes it. An alarm that fires too
        // early finds nothing due; runDue arms the right moment.
        if (stored === null || lost || wakeAt < stored) {
          if (stored !== wakeAt) await storeAlarm(wakeAt);
        }
      }
      const out = {
        ...result,
        sound: soundRows(liveRecords(), result.commandIds ?? []),
      };
      const sync = syncFor(syncArg);
      if (sync) out.sync = sync;
      return out;
    },
    async runDue(now) {
      return runDue(now);
    },
    async background(now) {
      return background(now);
    },
    async backgroundResult(result, now) {
      return backgroundResult(result, now);
    },
    async ask(name, args) {
      const question = assertSmallQuestion(name);
      await ready();
      const answer = await answerQuestion(questionContext, question, args);
      return assertSmallAnswer(question, answer);
    },
    async press(args = {}) {
      const startedAt = nowMs();
      const storageBefore = store.stats();
      const sqlBefore = { ...sqlStats };
      await ready();
      const decision = await decidePress(
        {
          center,
          historyStore: turnHistoryStore,
          switches: currentSwitches,
          clock: () => Number(clock()),
          answerQuestion,
        },
        args,
      );
      if (!decision?.answer || typeof decision.answer !== "object") return decision?.answer;
      const answer = decision?.answer;
      if (!answer || typeof answer !== "object") return answer;
      const { commandIds = [], ...rest } = answer;
      const out = {
        ...rest,
        sound: soundRows(liveRecords(), commandIds),
      };
      const storageAfter = store.stats();
      out.timing = {
        method: msSince(startedAt),
        storageCalls: storageAfter.storageCalls - storageBefore.storageCalls,
        storageMs: msNumber(storageAfter.storageMs - storageBefore.storageMs),
        sqlCalls: sqlStats.calls - sqlBefore.calls,
        sqlMs: msNumber(sqlStats.ms - sqlBefore.ms),
        writes: storageAfter.writes - storageBefore.writes,
        writeMs: msNumber(storageAfter.writeMs - storageBefore.writeMs),
      };
      if (out.unsaved) await armPendingRetry(Number(clock()) + 1000);
      if (args && typeof args === "object" && args.sync) {
        const sync = syncFor(args.sync);
        if (sync) out.sync = sync;
        out.decision = {
          stateKind: decision.stateKind,
          viewer: decision.viewer,
          payload: decision.payload,
          stateResult: decision.stateResult,
        };
      }
      return out;
    },
    async savePress(args = {}) {
      await ready();
      if (typeof center.savePress !== "function") {
        return { ok: true, saved: false, ignored: true };
      }
      const reply = await center.savePress(args);
      if (reply?.retry === true || reply?.ok === false) {
        await armPendingRetry(Number(clock()) + 1000);
      }
      return reply;
    },
    async due(now) {
      await ready();
      return center.due(now);
    },
    read,
    hasSupervisionWork,
    async beginSend(id, now) {
      await ready();
      return center.beginSend(id, now);
    },
    async markResult(id, outcome, now) {
      await ready();
      return center.markResult(id, outcome, now);
    },
    async confirmSound(entries, syncArg = null) {
      await ready();
      const now = Number(clock());
      const list = Array.isArray(entries) ? entries : [];
      for (const entry of list) {
        const id = typeof entry === "string" ? entry : entry?.id;
        if (!id) continue;
        const callId = entry?.callId ?? null;
        const control =
          typeof entry?.control === "string" && entry.control ? entry.control : null;
        const version = entry?.v ?? null;
        const followUps =
          control && callId
            ? [{ type: "call.confirmControl", callId, control, ok: true }]
            : [];
        await center.markResult(
          id,
          { ok: true, result: { relay: true, version }, followUps },
          now,
        );
      }
      return { ok: true, sync: syncFor(syncArg) };
    },
    async resync() {
      await ready();
      return center.resync();
    },
    async changes(since = 0, epoch = null) {
      await ready();
      const result = center.changes(since, epoch);
      return {
        ...result,
        switches: currentSwitches(),
        config: currentConfig(),
      };
    },
    async alarm(now = Number(clock())) {
      return runDue(now);
    },
    async wakeAt(now = Number(clock()), options = {}) {
      await ready();
      return centerWakeAt(now, options);
    },
    noteStoredAlarm(at) {
      noteStoredAlarm(at);
    },
    async work(now = Number(clock())) {
      await ready();
      await loadCheckHandout();
      const records = liveRecords();
      const commands = unsentCommands(records);
      const nowMs = Number(now);
      let nextCommandAt = null;
      for (const row of commands) {
        if (
          row.expiresAt !== null &&
          row.expiresAt !== undefined &&
          nowMs >= Number(row.expiresAt)
        ) {
          continue;
        }
        let commandAt = null;
        if (row.phase === "due") {
          const nextAttemptAt = Number(row.nextAttemptAt);
          commandAt =
            Number.isFinite(nextAttemptAt) && nextAttemptAt > nowMs
              ? nextAttemptAt
              : nowMs;
        } else if (row.phase === "sending") {
          const leaseUntil = Number(row.leaseUntil);
          commandAt =
            Number.isFinite(leaseUntil) && leaseUntil > nowMs ? leaseUntil : nowMs;
        }
        if (commandAt === null) continue;
        if (nextCommandAt === null || commandAt < nextCommandAt) {
          nextCommandAt = commandAt;
        }
      }
      const deadlines = callDeadlines(records, nowMs);
      const deadlineWakeAt = deadlineWakeAtFor(records, nowMs);
      const nextAt = await centerWakeAt(nowMs);
      const deadlineAt = deadlines.length ? deadlines[0].at : null;
      let hasHistory = false;
      if (historyStore) {
        for (const key in records) {
          if (
            key.startsWith("history:") &&
            records[key] &&
            typeof records[key] === "object"
          ) {
            hasHistory = true;
            break;
          }
        }
      }
      const hasBackground = Boolean(checkHandout || pendingChangeover);
      return {
        hasWork: commands.length > 0 || nextAt !== null || hasHistory || hasBackground,
        hasCommands: commands.length > 0,
        nextCommandAt,
        hasHistory,
        hasBackground,
        nextAt,
        deadlineWakeAt,
        deadlineAt,
        now: nowMs,
      };
    },
  };
}

export function createSenderCore({
  center,
  execute,
  clock = Date.now,
  dueHooks = [],
  timeoutMs = 2500,
  logger = console,
  read = null,
  defer = null,
  arm = null,
} = {}) {
  // Built lazily so the sender actor and local proof share one implementation.
  let sender = null;
  async function senderFor() {
    if (sender) return sender;
    const { createSender } = await import("../sender.mjs");
    const port = createSenderPort(center, {
      read: () => {
        if (typeof read === "function") return read();
        if (typeof center.read === "function") return center.read();
        return {};
      },
    });
    sender = createSender({
      center: port,
      execute,
      clock,
      timeoutMs,
      dueHooks,
      logger,
      defer,
      arm,
    });
    return sender;
  }
  return {
    async runOnce(now = Number(clock())) {
      const built = await senderFor();
      return built.runOnce(now);
    },
    // Starts a run and returns its promise without waiting for a previous one:
    // createSender's active Set keeps two overlapping runs from sending the
    // same row twice.
    wake(now = Number(clock())) {
      return senderFor().then((built) => built.runOnce(now));
    },
  };
}
