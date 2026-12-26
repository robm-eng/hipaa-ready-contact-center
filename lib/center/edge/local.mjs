// Local stand-in for the actor runtime: file-backed key-value storage with
// honest serialized turns, atomic commit/flush, alarms that fire late, and an
// HTTP front over the same Center core the Edge actor wraps. No live Telnyx
// call or account operation.
import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { unrefIdleTimer } from "../../idle-timer.mjs";
import { createCenterCore, createSenderCore } from "./core.mjs";
import { createCenterBackgroundHook, createHistoryDueHook, createSenderArm, createSenderPort } from "./sender-wiring.mjs";
import { createAlarmBackoff, handleAlarmFailure } from "./alarm-retry.mjs";
import { withResyncOnFailure } from "./resync.mjs";
import { actorAnswer, wireArgs, wireSqlBinding, wireValue } from "./wire.mjs";
import { actorStub, hasActorBinding } from "./actor-calls.mjs";
import { tellChangedStaff } from "./changed-notice.mjs";
import { isRefusal, refusalResponseBody, refusalValue } from "./refusal.mjs";
import { assertWritableStorageKey, listStorageEntries } from "./storage-rules.mjs";
import { assertAddressableActorId } from "./actor-name.mjs";
import { ActorOutputGateError } from "./gate-errors.mjs";
import {
  beginSqlSavepoint,
  createActorSqlStorage,
  createSqlTransactionSync,
  enableSqlForeignKeys,
  releaseSqlSavepoint,
  rollbackSqlSavepoint,
} from "./sql-rules.mjs";
import { createActorStub, actorPrivateMethodError, actorUnknownMethodError } from "./stub-rules.mjs";
export { ActorOutputGateError };
import { answerSoundEvent, deliverSound, SOUND_WAIT_MS, tellSound } from "./fast-sound.mjs";
import { flushPendingPress, pendingPressNextAt, queuePendingPress } from "./pending-save.mjs";
import { actorTimingFields, msSince, nowMs } from "../../timing.mjs";
import { createHistoryWriter } from "../../history/writer.mjs";
import { createSupervisionSweeper, relaySocketProbe } from "../supervision.mjs";
import { createRecordingDueHook } from "../../recording/due-hook.mjs";
import { verifyControlHeaders } from "../../../relay/src/contract.mjs";
import {
  ACTOR_ENV_VARS,
  ACTOR_SECRETS,
  actorConfigMissing,
  actorEnvContext,
  buildActorSettings,
  withActorEnv,
} from "./actor-env.mjs";

// Platform actors cannot read secrets or arbitrary variables from process.env:
// secrets come through env.SECRETS.get and [env_vars] arrive as the actor's own
// environment. The stand-in keeps that contract strict in tests: any string
// process.env read or write while actor code runs throws, outside actor turns
// the probe passes through to the real process environment.
const ENV_GUARD = new AsyncLocalStorage();
const ENV_GUARD_FLAG = Symbol.for("aie.localActorEnvGuard");

function ensureProcessEnvGuard() {
  const current = process.env;
  if (!current || current[ENV_GUARD_FLAG]) return;
  const guarded = () => ENV_GUARD.getStore() === true;
  const deny = (prop) => {
    const name = typeof prop === "symbol" ? prop.toString() : String(prop);
    return Object.assign(
      new Error(
        `process.env.${name} is not available inside an actor; use the actor env settings instead`,
      ),
      { code: "ACTOR_PROCESS_ENV_FORBIDDEN" },
    );
  };
  process.env = new Proxy(current, {
    get(target, prop) {
      if (prop === ENV_GUARD_FLAG) return true;
      if (typeof prop === "string" && guarded()) throw deny(prop);
      return Reflect.get(target, prop, target);
    },
    has(target, prop) {
      if (typeof prop === "string" && guarded()) throw deny(prop);
      return Reflect.has(target, prop);
    },
    set(target, prop, value) {
      if (typeof prop === "string" && guarded()) throw deny(prop);
      return Reflect.set(target, prop, value, target);
    },
    deleteProperty(target, prop) {
      if (typeof prop === "string" && guarded()) throw deny(prop);
      return Reflect.deleteProperty(target, prop);
    },
    ownKeys(target) {
      if (guarded()) throw deny("*");
      return Reflect.ownKeys(target);
    },
    getOwnPropertyDescriptor(target, prop) {
      if (typeof prop === "string" && guarded()) throw deny(prop);
      return Reflect.getOwnPropertyDescriptor(target, prop);
    },
    defineProperty(target, prop, descriptor) {
      if (typeof prop === "string" && guarded()) throw deny(prop);
      return Reflect.defineProperty(target, prop, descriptor);
    },
  });
}

ensureProcessEnvGuard();

function loopbackApiBase(raw) {
  const value = typeof raw === "string" ? raw.trim() : "";
  if (!value) return "";
  try {
    const parsed = new URL(value);
    const loopback =
      parsed.hostname === "127.0.0.1" ||
      parsed.hostname === "localhost" ||
      parsed.hostname === "[::1]" ||
      parsed.hostname === "::1";
    return loopback ? value : "";
  } catch {
    return "";
  }
}

function actorBinding(actor) {
  const dispatch = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== "string") return undefined;
        if (prop === "then") return undefined;
        if (prop.startsWith("_")) {
          return () => Promise.reject(actorPrivateMethodError(prop));
        }
        if (typeof actor.hasMethod === "function" && !actor.hasMethod(prop)) {
          return undefined;
        }
        return (...args) => actor.call(prop, ...args);
      },
    },
  );
  return {
    idFromName(name) {
      assertAddressableActorId(String(name));
      return createActorStub(dispatch);
    },
  };
}

const PERSISTED_UNDEFINED = "__cc_persisted_undefined__";

function persistedReplacer(_key, value) {
  // The platform codec round-trips undefined (top level, object values, and
  // array items) instead of dropping it like JSON.stringify does.
  return value === undefined ? { [PERSISTED_UNDEFINED]: true } : value;
}

function decodePersisted(value) {
  if (Array.isArray(value)) return value.map((item) => decodePersisted(item));
  if (value && typeof value === "object") {
    if (
      Object.keys(value).length === 1 &&
      value[PERSISTED_UNDEFINED] === true
    ) {
      return undefined;
    }
    const out = {};
    for (const [key, item] of Object.entries(value)) out[key] = decodePersisted(item);
    return out;
  }
  return value;
}

function readRuntimeFile(file) {
  if (!existsSync(file)) return { actors: {} };
  try {
    const parsed = decodePersisted(JSON.parse(readFileSync(file, "utf8")));
    return parsed && parsed.actors ? parsed : { actors: {} };
  } catch {
    return { actors: {} };
  }
}

function saveRuntimeFile(file, root) {
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  writeFileSync(tmp, JSON.stringify(root, persistedReplacer));
  renameSync(tmp, file);
}

// Every stored value crosses the same real codec the Edge actor runtime uses.
function cloneData(value) {
  return wireValue(value);
}

// The actor border: answers leave through actorAnswer (press marker and no
// shared objects), then the runtime encodes and decodes them like the platform.
function actorBorder(methods) {
  const out = {};
  for (const [name, fn] of Object.entries(methods)) {
    out[name] = (...args) => {
      const result = fn.apply(methods, args);
      if (result && typeof result.then === "function") {
        return result.then((value) => actorAnswer(value));
      }
      return actorAnswer(result);
    };
  }
  return out;
}

function hasKey(object, key) {
  return Object.prototype.hasOwnProperty.call(object, key);
}

export function createFakeClock(start = 0) {
  let now = Number(start);
  let seq = 0;
  const timers = new Map();
  const clock = {
    now() {
      return now;
    },
    setTimeout(fn, delay = 0) {
      const id = ++seq;
      const wait = Math.max(0, Number(delay) || 0);
      timers.set(id, { id, at: now + wait, order: id, fn });
      return id;
    },
    clearTimeout(id) {
      timers.delete(id);
    },
    async advance(ms) {
      const target = now + Math.max(0, Number(ms) || 0);
      for (;;) {
        let next = null;
        for (const timer of timers.values()) {
          if (timer.at > target) continue;
          if (
            !next ||
            timer.at < next.at ||
            (timer.at === next.at && timer.order < next.order)
          ) {
            next = timer;
          }
        }
        if (!next) break;
        timers.delete(next.id);
        now = Math.max(now, next.at);
        const result = next.fn();
        if (result && typeof result.then === "function") await result;
      }
      now = target;
      // Let promise continuations queued by the last callback settle.
      await Promise.resolve();
    },
  };
  return clock;
}

function realTimerApi() {
  return {
    setTimeout(fn, delay) {
      return setTimeout(fn, delay);
    },
    clearTimeout(id) {
      clearTimeout(id);
    },
  };
}

export function createLocalRuntime({
  file,
  clock = Date.now,
  timers = null,
  alarmLatenessMs = 1000,
  autoAlarm = true,
  saveMs = 0,
  hopMs = 0,
  envFor = null,
} = {}) {
  if (!file) throw new TypeError("createLocalRuntime needs a storage file");
  const root = readRuntimeFile(file);
  if (!root.actors) root.actors = {};
  const timerApi = timers ?? realTimerApi();
  const turns = new AsyncLocalStorage();
  const actors = new Map();
  const sqlActors = new Map();
  const activeFrames = new Map();
  let frameSeq = 0;
  let cycleError = null;
  let cycleCheckRunning = false;
  const timersByActor = new Map();
  const flushFailures = new Map();
  const stats = { saves: 0, hops: 0 };
  const saveDelay = Math.max(0, Number(saveMs) || 0);
  const hopDelay = Math.max(0, Number(hopMs) || 0);
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let closed = false;

  async function persist() {
    stats.saves += 1;
    if (saveDelay > 0) await wait(saveDelay);
    saveRuntimeFile(file, root);
  }

  function now() {
    const value = Number(typeof clock === "function" ? clock() : clock?.now?.());
    return Number.isFinite(value) ? value : Date.now();
  }

  function actorRecord(name) {
    const key = String(name);
    root.actors[key] ||= { data: {}, alarm: null };
    const actor = root.actors[key];
    if (!actor.data || typeof actor.data !== "object") actor.data = {};
    if (actor.alarm === undefined) actor.alarm = null;
    return actor;
  }

  function clearActorTimer(name) {
    const timer = timersByActor.get(name);
    if (timer !== undefined) {
      timerApi.clearTimeout(timer);
      timersByActor.delete(name);
    }
  }

  function armActorTimer(name) {
    clearActorTimer(name);
    if (closed || !autoAlarm) return;
    const actor = actorRecord(name);
    if (actor.alarm === null || actor.alarm === undefined) return;
    const scheduled = Number(actor.alarm);
    if (!Number.isFinite(scheduled)) return;
    const fireAt = scheduled + Math.max(0, Number(alarmLatenessMs) || 0);
    const delay = Math.max(0, fireAt - now());
    const timer = timerApi.setTimeout(() => {
      timersByActor.delete(name);
      return Promise.resolve(fireAlarm(name, scheduled)).catch(() => {});
    }, delay);
    unrefIdleTimer(timer);
    timersByActor.set(name, timer);
  }

  function currentTurnFor(name) {
    const turn = turns.getStore();
    return turn && turn.actorName === name ? turn : null;
  }

  function sqlDatabaseFor(name) {
    const key = String(name);
    let state = sqlActors.get(key);
    if (!state) {
      const db = new DatabaseSync(":memory:");
      enableSqlForeignKeys(db);
      state = {
        db,
        sql: createActorSqlStorage(db),
        transactionSync: createSqlTransactionSync(db),
      };
      sqlActors.set(key, state);
    }
    return state;
  }

  function makeStorage(name) {
    const actorName = String(name);
    const getRow = () =>
      currentTurnFor(actorName)?.data ?? actorRecord(actorName).data;
    const sqlState = sqlDatabaseFor(actorName);

    const storage = {
      sql: sqlState.sql,
      transactionSync: sqlState.transactionSync,
      async get(key) {
        const data = getRow();
        return hasKey(data, key) ? cloneData(data[key]) : undefined;
      },
      async put(key, value) {
        assertWritableStorageKey(key);
        const turn = currentTurnFor(actorName);
        if (turn) {
          turn.data[key] = cloneData(value);
          turn.dirty = true;
          return;
        }
        const actor = actorRecord(actorName);
        actor.data[key] = cloneData(value);
        await persist();
      },
      async delete(key) {
        assertWritableStorageKey(key);
        const turn = currentTurnFor(actorName);
        if (turn) {
          if (!hasKey(turn.data, key)) return false;
          delete turn.data[key];
          turn.dirty = true;
          return true;
        }
        const actor = actorRecord(actorName);
        if (!hasKey(actor.data, key)) return false;
        delete actor.data[key];
        await persist();
        return true;
      },
      async deleteAll() {
        const turn = currentTurnFor(actorName);
        if (turn) {
          turn.data = {};
          turn.dirty = true;
          return;
        }
        const actor = actorRecord(actorName);
        actor.data = {};
        await persist();
      },
      async list(options = {}) {
        const data = getRow();
        const rows = listStorageEntries(
          Object.entries(data).map(([key, value]) => [key, value]),
          options,
        );
        return new Map(rows.map(([key, value]) => [key, cloneData(value)]));
      },
      async transaction(fn) {
        const turn = currentTurnFor(actorName);
        if (turn) {
          const snapshot = cloneData(turn.data);
          const txn = {
            get: async (key) =>
              hasKey(turn.data, key) ? cloneData(turn.data[key]) : undefined,
            put: async (key, value) => {
              assertWritableStorageKey(key);
              turn.data[key] = cloneData(value);
              turn.dirty = true;
            },
            delete: async (key) => {
              assertWritableStorageKey(key);
              if (!hasKey(turn.data, key)) return false;
              delete turn.data[key];
              turn.dirty = true;
              return true;
            },
            list: async (options = {}) => {
              const rows = listStorageEntries(
                Object.entries(turn.data).map(([key, value]) => [key, value]),
                options,
              );
              return new Map(rows.map(([key, value]) => [key, cloneData(value)]));
            },
          };
          try {
            const result = await fn(txn);
            if (JSON.stringify(snapshot) !== JSON.stringify(turn.data)) turn.dirty = true;
            return result;
          } catch (error) {
            turn.data = snapshot;
            if (!turn.poison) turn.poison = error;
            throw error;
          }
        }
        // Outside a method call, a transaction still commits atomically to the file.
        const actor = actorRecord(actorName);
        const working = cloneData(actor.data);
        const txn = {
          get: async (key) => (hasKey(working, key) ? cloneData(working[key]) : undefined),
          put: async (key, value) => {
            assertWritableStorageKey(key);
            working[key] = cloneData(value);
          },
          delete: async (key) => {
            assertWritableStorageKey(key);
            if (!hasKey(working, key)) return false;
            delete working[key];
            return true;
          },
          list: async (options = {}) => {
            const rows = listStorageEntries(
              Object.entries(working).map(([key, value]) => [key, value]),
              options,
            );
            return new Map(rows.map(([key, value]) => [key, cloneData(value)]));
          },
        };
        const result = await fn(txn);
        actor.data = working;
        await persist();
        return result;
      },
      async setAlarm(when) {
        const value = Number(when);
        const turn = currentTurnFor(actorName);
        if (turn) {
          turn.alarm = value;
          turn.alarmChanged = true;
          turn.dirty = true;
          return;
        }
        const actor = actorRecord(actorName);
        actor.alarm = value;
        await persist();
        armActorTimer(actorName);
      },
      async getAlarm() {
        const turn = currentTurnFor(actorName);
        if (turn) return turn.alarm ?? null;
        return actorRecord(actorName).alarm ?? null;
      },
      async deleteAlarm() {
        const turn = currentTurnFor(actorName);
        if (turn) {
          turn.alarm = null;
          turn.alarmChanged = true;
          turn.dirty = true;
          return;
        }
        const actor = actorRecord(actorName);
        actor.alarm = null;
        await persist();
        clearActorTimer(actorName);
      },
    };
    return storage;
  }

  function queueFor(name) {
    let rec = actors.get(name);
    if (!rec) {
      const bundle =
        typeof envFor === "function" ? envFor(name) ?? {} : {};
      rec = {
        name,
        methods: {},
        storage: makeStorage(name),
        activeFrame: null,
        pendingFrames: [],
        startScheduled: false,
        env: bundle.env ?? {},
        settings: bundle.settings ?? null,
      };
      actors.set(name, rec);
    }
    return rec;
  }

  function cycleLabels(cycle) {
    const kept = [];
    for (const frame of cycle) {
      const prev = kept[kept.length - 1];
      if (prev && prev.actorName === frame.actorName && frame.waiting) continue;
      kept.push(frame);
    }
    return kept.map((frame) => frame.label);
  }

  function findFrameCycle() {
    const frames = [];
    for (const rec of actors.values()) {
      if (rec.activeFrame) frames.push(rec.activeFrame);
      for (const frame of rec.pendingFrames) frames.push(frame);
    }
    frames.sort((a, b) => a.id - b.id);
    const visited = new Set();
    for (const start of frames) {
      if (visited.has(start) || start.done) continue;
      const path = [];
      const index = new Map();
      let cur = start;
      while (cur && !cur.done) {
        if (index.has(cur)) return path.slice(index.get(cur));
        if (visited.has(cur)) break;
        index.set(cur, path.length);
        path.push(cur);
        cur = cur.waiting || cur.blockedBy;
      }
      for (const frame of path) visited.add(frame);
    }
    return null;
  }

  function declareDeadlock(cycle) {
    const labels = cycleLabels(cycle);
    const error = new Error(`${labels.join(" waits for ")} (actor call wait cycle)`);
    error.code = "ACTOR_CALL_CYCLE";
    error.cycle = labels;
    cycleError = error;
    for (const rec of actors.values()) {
      const frames = [
        ...(rec.activeFrame ? [rec.activeFrame] : []),
        ...rec.pendingFrames,
      ];
      rec.activeFrame = null;
      rec.pendingFrames = [];
      for (const frame of frames) {
        if (frame.done) continue;
        frame.done = true;
        if (activeFrames.get(frame.actorName) === frame) {
          activeFrames.delete(frame.actorName);
        }
        frame.reject(error);
      }
    }
  }

  function scheduleCycleCheck() {
    if (cycleCheckRunning || cycleError) return;
    cycleCheckRunning = true;
    let hops = 40;
    const tick = () => {
      if (cycleError) {
        cycleCheckRunning = false;
        return;
      }
      const cycle = findFrameCycle();
      if (!cycle) {
        cycleCheckRunning = false;
        return;
      }
      if (hops-- > 0) {
        queueMicrotask(tick);
        return;
      }
      cycleCheckRunning = false;
      declareDeadlock(cycle);
    };
    queueMicrotask(tick);
  }

  function settleFrame(rec, frame, ok, value) {
    if (!frame.done) {
      frame.done = true;
      if (rec.activeFrame === frame) rec.activeFrame = null;
      if (activeFrames.get(frame.actorName) === frame) {
        activeFrames.delete(frame.actorName);
      }
      for (const other of actors.values()) {
        if (other.activeFrame && other.activeFrame.waiting === frame) {
          other.activeFrame.waiting = null;
        }
        for (const pending of other.pendingFrames) {
          if (pending.blockedBy === frame) pending.blockedBy = null;
          if (pending.waiting === frame) pending.waiting = null;
        }
      }
      if (ok) frame.resolve(value);
      else frame.reject(value);
    }
    if (rec.activeFrame === frame) rec.activeFrame = null;
    if (!cycleError) scheduleStart(rec);
  }

  function scheduleStart(rec) {
    if (rec.startScheduled) return;
    rec.startScheduled = true;
    Promise.resolve().then(() => {
      rec.startScheduled = false;
      startNext(rec);
    });
  }

  function startNext(rec) {
    if (closed || cycleError || rec.activeFrame) return;
    while (rec.pendingFrames.length > 0) {
      const frame = rec.pendingFrames.shift();
      if (frame.done) continue;
      rec.activeFrame = frame;
      frame.blockedBy = null;
      activeFrames.set(rec.name, frame);
      const method = rec.methods[frame.method];
      if (String(frame.method).startsWith("_")) {
        settleFrame(rec, frame, false, actorPrivateMethodError(frame.method));
        return;
      }
      if (typeof method !== "function") {
        settleFrame(
          rec,
          frame,
          false,
          actorUnknownMethodError(frame.method),
        );
        return;
      }
      frame.data = cloneData(actorRecord(rec.name).data) ?? {};
      frame.alarm = actorRecord(rec.name).alarm;
      frame.alarmChanged = false;
      frame.dirty = false;
      frame.poison = null;
      const sqlState = sqlDatabaseFor(rec.name);
      const sqlSavepoint = `cc_turn_${frame.id}`;
      beginSqlSavepoint(sqlState.db, sqlSavepoint);
      let sqlTurnDone = false;
      const finishSqlTurn = (commit) => {
        if (sqlTurnDone) return;
        sqlTurnDone = true;
        try {
          if (commit) releaseSqlSavepoint(sqlState.db, sqlSavepoint);
          else rollbackSqlSavepoint(sqlState.db, sqlSavepoint);
        } catch {
          // The turn outcome is already decided; keep its original error/result.
        }
      };
      const run = (async () => {
        let flushFailure = null;
        let result;
        try {
          await turns.run(frame, async () => {
            stats.hops += 1;
            if (hopDelay > 0) await wait(hopDelay);
            const invoke = () =>
              Promise.resolve().then(() => method.apply(rec.methods, frame.args));
            result = await ENV_GUARD.run(true, () =>
              rec.settings ? withActorEnv(rec.settings, invoke) : invoke(),
            );
            if (frame.dirty) {
              const failures = flushFailures.get(rec.name);
              if (failures && failures.length > 0) {
                flushFailure = failures.shift();
              } else {
                const actor = actorRecord(rec.name);
                actor.data = frame.data;
                if (frame.alarmChanged) actor.alarm = frame.alarm;
                await persist();
                if (frame.alarmChanged) armActorTimer(rec.name);
              }
            }
            // A returned method commits its SQL writes (even when a caught
            // storage.transaction poisoned the turn, matching KV writes made
            // after the catch). A failed flush keeps the savepoint for rollback.
            if (!flushFailure) finishSqlTurn(true);
            if (frame.poison) throw new ActorOutputGateError(frame.poison);
          });
          if (flushFailure) {
            // A failed center flush leaves the core's in-memory records ahead of
            // storage; reload from committed storage before any actor reads them.
            if (rec.name === "center" && typeof rec.methods.resync === "function") {
              try {
                await rec.methods.resync();
              } catch {}
            }
            throw new ActorOutputGateError(flushFailure);
          }
          // The platform encodes the answer after the turn's writes flush, so a
          // bad answer still leaves the saved change behind.
          return wireValue(result);
        } catch (error) {
          finishSqlTurn(false);
          throw error;
        }
      })();
      run.then(
        (value) => settleFrame(rec, frame, true, value),
        (error) => settleFrame(rec, frame, false, error),
      );
      return;
    }
  }

  function enqueue(rec, methodName, args) {
    if (closed) return Promise.reject(new Error("local runtime is closed"));
    if (cycleError) return Promise.reject(cycleError);
    let wiredArgs;
    try {
      wiredArgs = wireArgs(args);
    } catch (error) {
      return Promise.reject(error);
    }
    const caller = turns.getStore() ?? null;
    const frame = {
      id: ++frameSeq,
      actorName: rec.name,
      method: methodName,
      args: wiredArgs,
      label: `${rec.name}.${methodName}`,
      waiting: null,
      blockedBy:
        rec.pendingFrames.length > 0
          ? rec.pendingFrames[rec.pendingFrames.length - 1]
          : rec.activeFrame ?? null,
      done: false,
    };
    const promise = new Promise((resolve, reject) => {
      frame.resolve = resolve;
      frame.reject = reject;
    });
    if (caller && !caller.done && activeFrames.get(caller.actorName) === caller) {
      caller.waiting = frame;
      scheduleCycleCheck();
    }
    rec.pendingFrames.push(frame);
    scheduleStart(rec);
    return promise;
  }

  async function fireAlarm(name, scheduled) {
    if (closed) return;
    const rec = actors.get(name);
    if (!rec) return;
    const actor = actorRecord(name);
    if (actor.alarm === null || Number(actor.alarm) !== Number(scheduled)) return;
    // The platform consumes the alarm as it delivers it, before the handler runs.
    actor.alarm = null;
    await persist();
    if (typeof rec.methods.alarm !== "function") return;
    try {
      await enqueue(rec, "alarm", [{ retryCount: 0, isRetry: false }]);
    } catch {
      // An alarm handler error never breaks the clock or other actors.
    }
  }

  function define(name, factory) {
    if (typeof name !== "string" || !name) throw new TypeError("define needs an actor name");
    if (typeof factory !== "function") throw new TypeError("define needs an actor factory");
    const key = String(name);
    assertAddressableActorId(key);
    const rec = queueFor(key);
    // The local runtime has no WebSocket transport, so the platform socket
    // context surface exists but reports no live sockets and sends nothing.
    const construct = () =>
      factory({
        name: key,
        storage: rec.storage,
        env: rec.env,
        count: () => 0,
        broadcast: () => 0,
      });
    const methods = ENV_GUARD.run(true, () =>
      rec.settings ? withActorEnv(rec.settings, construct) : construct(),
    );
    rec.methods = methods && typeof methods === "object" ? methods : {};
    return {
      name: key,
      storage: rec.storage,
      env: rec.env,
      settings: rec.settings,
      hasMethod(methodName) {
        return typeof rec.methods[methodName] === "function";
      },
      call(methodName, ...args) {
        if (closed) return Promise.reject(new Error("local runtime is closed"));
        return enqueue(rec, methodName, args);
      },
    };
  }

  return {
    define,
    stats,
    get cycleError() {
      return cycleError;
    },
    failNextFlush(name, cause) {
      const key = String(name);
      const queue = flushFailures.get(key) ?? [];
      queue.push(cause);
      flushFailures.set(key, queue);
    },
    close() {
      closed = true;
      for (const name of [...timersByActor.keys()]) clearActorTimer(name);
    },
  };
}

function json(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });
}

function withoutSound(result) {
  if (!result || typeof result !== "object" || Array.isArray(result)) return result;
  const { sound, timing, ...rest } = result;
  return rest;
}

export function createLocalCenter({
  file,
  secret,
  execute = null,
  historyStore = null,
  plans = {},
  dueHooks = [],
  rules = {},
  clock = Date.now,
  timers = null,
  alarmLatenessMs = 1000,
  autoAlarm = false,
  autoSender = false,
  rooms = null,
  soundWaitMs = SOUND_WAIT_MS,
  saveMs = 0,
  hopMs = 0,
  logs = null,
  switches = null,
  db = null,
  changeoverLookTimeoutMs = undefined,
  sqlLookTimeoutMs = undefined,
} = {}) {
  if (!file) throw new TypeError("createLocalCenter needs a storage file");
  if (!String(secret ?? "").trim()) {
    throw new TypeError("createLocalCenter needs a private secret");
  }
  // Snapshot real env once at creation, like the platform builds an actor's
  // environment on start. A test can set process.env before creating the
  // stand-in; later process.env changes never leak into running actors.
  const snapshot = { ...process.env };
  const apiBase = loopbackApiBase(snapshot.TELNYX_API_BASE_URL);
  const secrets = {};
  for (const name of ACTOR_SECRETS) {
    secrets[name] = typeof snapshot[name] === "string" ? snapshot[name] : "";
  }
  const bundles = new Map();
  function bundleFor(name) {
    if (bundles.has(name)) return bundles.get(name);
    const env = {};
    for (const envName of ACTOR_ENV_VARS) {
      if (typeof snapshot[envName] === "string") env[envName] = snapshot[envName];
    }
    if (apiBase) env.TELNYX_API_BASE_URL = apiBase;
    env.SECRETS = {
      async get(secretName) {
        const value = secrets[secretName];
        return typeof value === "string" && value ? value : null;
      },
    };
    env.DB = wireSqlBinding(db ?? null);
    const settings = buildActorSettings({
      secrets,
      processEnv: env,
      DB: env.DB,
    });
    if (apiBase) settings.TELNYX_API_BASE_URL = apiBase;
    const bundle = { env, settings };
    bundles.set(name, bundle);
    return bundle;
  }
  const runtime = createLocalRuntime({
    file,
    clock,
    timers,
    alarmLatenessMs,
    autoAlarm,
    saveMs,
    hopMs,
    envFor: bundleFor,
  });
  const roomCalls = [];
  function wireRooms(binding) {
    if (!binding || !hasActorBinding(binding)) return binding;
    return {
      idFromName(room) {
        assertAddressableActorId(String(room));
        const target = actorStub(binding, room);
        if (!target || typeof target !== "object") return target;
        return new Proxy(target, {
          get(object, prop) {
            const value = Reflect.get(object, prop, object);
            if (typeof prop !== "string" || typeof value !== "function") return value;
            return (...args) => {
              const wired = wireArgs(args);
              return Promise.resolve(value.apply(object, wired)).then((answer) => wireValue(answer));
            };
          },
        });
      },
    };
  }
  const defaultSoundRooms = (room) => ({
    applyControl(body) {
      roomCalls.push({ room: String(room), body });
      return { status: 200, body: { ok: true, v: body?.v ?? null } };
    },
  });
  const soundRooms = wireRooms(rooms ?? defaultSoundRooms);
  let core = null;
  let senderCore = null;
  let recordingDueHook = null;
  let historyDueHook = null;
  let senderActor = null;
  let senderTimer = null;
  const senderRuns = new Set();
  const centerAlarmBackoff = createAlarmBackoff();
  const senderAlarmBackoff = createAlarmBackoff();

  // Every core method runs with the center actor's settings, including test
  // helpers that call local.core directly outside an actor turn.
  function withSettings(settings, target) {
    const methods = new Map();
    return new Proxy(target, {
      get(object, prop) {
        const value = Reflect.get(object, prop, object);
        if (typeof value !== "function") return value;
        if (!methods.has(prop)) {
          methods.set(prop, (...args) => withActorEnv(settings, () => value.apply(object, args)));
        }
        return methods.get(prop);
      },
    });
  }

  // Site-side helpers (history store adapters) can read their own process
  // configuration even when called from inside a Center actor turn.
  function outsideActorEnv(fn) {
    const run = () => ENV_GUARD.run(false, fn);
    return actorEnvContext().exit(run);
  }

  // Logging from inside an actor turn must not read process.env through
  // console's color checks; run every log call outside the actor guard.
  const logTarget = logs ?? console;
  function actorLogger(target) {
    const call = (level, args) => {
      const fn = target && typeof target[level] === "function" ? target[level] : null;
      if (!fn) return;
      outsideActorEnv(() => fn.apply(target, args));
    };
    return {
      warn: (...args) => call("warn", args),
      info: (...args) => call("info", args),
      error: (...args) => call("error", args),
    };
  }
  const alarmLogger = actorLogger(logTarget);

  const scopedHistoryStore = historyStore
    ? new Proxy(historyStore, {
        get(object, prop) {
          const value = Reflect.get(object, prop, object);
          if (typeof value !== "function") return value;
          return (...args) => outsideActorEnv(() => value.apply(object, args));
        },
      })
    : null;

  let senderClosed = false;
  let deferredKickTimer = null;
  const KICK_DELAY_MS = 10;
  function kickSender() {
    try {
      Promise.resolve(senderActor.call("kick")).catch(() => {});
    } catch {
      /* sender wake never blocks a turn */
    }
  }
  // The HTTP door wakes the sender after the reply has reached the caller, so
  // the answer never waits on (or races) the sender's own Center saves.
  function deferKick() {
    if (senderClosed || deferredKickTimer) return;
    deferredKickTimer = setTimeout(() => {
      deferredKickTimer = null;
      if (senderClosed) return;
      kickSender();
    }, KICK_DELAY_MS);
    unrefIdleTimer(deferredKickTimer);
  }

  // Same one-way rule as the hosted Center actor: only waiting rows tell the
  // Sender to make sure it has an alarm. Center never waits for the Sender.
  function wakeSenderForWaitingRows(work) {
    if (!work?.hasCommands && !work?.hasHistory && !work?.hasBackground) return;
    if (!senderActor || typeof senderActor.call !== "function") return;
    try {
      Promise.resolve(senderActor.call("ensureAlarm")).catch(() => {});
    } catch {
      /* sender wake never blocks a turn */
    }
  }

  const centerActor = runtime.define("center", ({ storage }) => actorBorder({
    submit(event, sync) {
      if (event?.type === "records.clear") {
        throw Object.assign(
          new Error("Record clear is internal to the Center and cannot be sent through a door."),
          { status: 403, code: "RECORDS_CLEAR_INTERNAL_ONLY" },
        );
      }
      return refusalValue(() => core.submit(event, sync ?? null));
    },
    ask(name, args) {
      return refusalValue(() => core.ask(name, args));
    },
    press(args) {
      if (args?.event?.type === "records.clear" || args?.type === "records.clear") {
        throw Object.assign(
          new Error("Record clear is internal to the Center and cannot be sent through a door."),
          { status: 403, code: "RECORDS_CLEAR_INTERNAL_ONLY" },
        );
      }
      return refusalValue(() => core.press(args));
    },
    savePress(args) {
      return refusalValue(() => core.savePress(args ?? {}));
    },
    changes(since, epoch) {
      return core.changes(since, epoch);
    },
    due(now) {
      return core.due(now);
    },
    runDue(now) {
      return core.runDue(now === undefined ? Number(clock()) : now);
    },
    beginSend(id, now) {
      return core.beginSend(id, now);
    },
    markResult(id, outcome, now) {
      return core.markResult(id, outcome, now);
    },
    confirmSound(entries, sync) {
      return core.confirmSound(entries, sync ?? null);
    },
    async alarm(_info = null) {
      const at = Number(clock());
      try {
        const result = await core.alarm(at);
        if (result.nextAt === null) {
          await storage.deleteAlarm();
        } else {
          await storage.setAlarm(Number(result.nextAt));
        }
        const work = await core.work(at);
        wakeSenderForWaitingRows(work);
        centerAlarmBackoff.reset();
        return result;
      } catch (error) {
        await handleAlarmFailure({
          actor: "center",
          error,
          backoff: centerAlarmBackoff,
          setAlarm: async (value) => {
            await storage.setAlarm(value);
            core.noteStoredAlarm(value);
          },
          now: () => Number(clock()),
          logger: alarmLogger,
        });
      }
    },
    work(now) {
      return core.work(now);
    },
    background(now) {
      return refusalValue(() => core.background(now));
    },
    backgroundResult(result, now) {
      return refusalValue(() => core.backgroundResult(result ?? {}, now));
    },
    resync() {
      return core.resync();
    },
    health() {
      const missing = actorConfigMissing(bundleFor("center").settings);
      return { ok: missing.length === 0, missing };
    },
  }));
  const centerStorage = centerActor.storage;

  const centerPort = createSenderPort(
    {
      due: (now) => centerActor.call("due", now),
      runDue: (now) => centerActor.call("runDue", now),
      work: (now) => centerActor.call("work", now),
      beginSend: (id, now) => centerActor.call("beginSend", id, now),
      markResult: (id, outcome, now) => centerActor.call("markResult", id, outcome, now),
      submit: (event) => centerActor.call("submit", event),
      ask: (name, args) => centerActor.call("ask", name, args),
      background: (now) => centerActor.call("background", now),
      backgroundResult: (result, now) => centerActor.call("backgroundResult", result, now),
    },
    { read: () => core?.read?.() ?? {} },
  );

  const historyWriter = scopedHistoryStore
    ? createHistoryWriter({
        center: {
          submit: (event) => centerPort.submit(event),
          ask: (name, args) => centerPort.ask(name, args),
        },
        store: scopedHistoryStore,
        clock,
        logger: alarmLogger,
      })
    : null;

  function senderCoreFor() {
    if (senderCore) return senderCore;
    historyDueHook = historyWriter ? createHistoryDueHook(historyWriter) : null;
    const supervisionSweeper = createSupervisionSweeper({
      center: {
        submit: (event) => centerPort.submit(event),
        ask: (name, args) => centerPort.ask(name, args),
      },
      readRecords: () => core?.read?.() ?? {},
      historyStore: scopedHistoryStore,
      probeSockets: relaySocketProbe({ env: bundleFor("sender").settings, rooms: soundRooms }),
      clock,
      logger: logs ?? console,
    });
    const supervisionDueHook = (now) => supervisionSweeper.due(now);
    supervisionDueHook.hasWork = (now) => supervisionSweeper.hasWork(now);
    supervisionDueHook.nextAt = (now) => supervisionSweeper.nextAt(now);
    const rawHooks = [...dueHooks];
    if (historyDueHook) rawHooks.push(historyDueHook);
    rawHooks.push(supervisionDueHook);
    // Due hooks are site-side drains (history rows, audit rows), not actor
    // methods. Run them outside the actor env guard so a local database store
    // can still read its own configuration while the sender turn is active.
    const hooks = rawHooks.map((hook) => {
      const wrapped = (now) => outsideActorEnv(() => hook(now));
      if (typeof hook?.hasWork === "function") wrapped.hasWork = hook.hasWork;
      if (typeof hook?.nextAt === "function") wrapped.nextAt = hook.nextAt;
      return wrapped;
    });
    const senderSettings = bundleFor("sender").settings;
    if (senderSettings?.DB && !recordingDueHook) {
      recordingDueHook = createRecordingDueHook({
        submit: (event) => centerPort.submit(event),
        read: () => centerPort.read(),
        env: () => senderSettings,
        clock,
      });
      hooks.push(recordingDueHook);
    }
    const centerBackgroundHook = senderSettings
      ? createCenterBackgroundHook({ center: centerPort, env: senderSettings })
      : null;
    if (centerBackgroundHook) hooks.push(centerBackgroundHook);
    const arm = createSenderArm({
      getCenter: () => centerPort,
      storage: senderStorage,
      clock,
      getHistoryHook: () => historyDueHook,
      getRecordingHook: () => recordingDueHook,
      getSupervisionHook: () => supervisionDueHook,
    });
    senderCore = createSenderCore({
      center: centerPort,
      execute:
        execute ??
        (async (row) => ({
          simulated: true,
          command: row?.command ?? row?.kind ?? null,
        })),
      clock,
      dueHooks: hooks,
      logger: alarmLogger,
      arm,
    });
    return senderCore;
  }

  async function armStoredAlarm(actor) {
    const alarm = await actor.storage.getAlarm();
    if (alarm !== null && alarm !== undefined) {
      await actor.storage.setAlarm(alarm);
    }
  }

  async function armCenterFromState() {
    const now = Number(clock());
    const nextAt = await core.wakeAt(now, { starting: true });
    if (nextAt === null) {
      await centerStorage.deleteAlarm();
    } else {
      await centerStorage.setAlarm(Number(nextAt));
    }
    core.noteStoredAlarm(nextAt);
  }

  async function notifyPendingDropped(item) {
    const agentId = String(item?.agentId ?? item?.event?.agentId ?? "");
    if (!agentId) return;
    const callId = item?.callId ?? item?.event?.callId ?? null;
    try {
      await centerActor.call("submit", {
        type: "call.answerNotSaved",
        agentId,
        callId,
        internal: true,
      });
    } catch {
      /* the page also corrects from saved state */
    }
  }

  function logPendingDropped(line) {
    try {
      console.warn(line);
    } catch {
      /* logging never blocks the Sender */
    }
  }

  async function runSenderAndArm(storage) {
    const at = Number(clock());
    let pendingAt = null;
    let droppedPending = false;
    try {
      const flushed = await flushPendingPress({
        storage,
        savePress: (payload) => centerActor.call("savePress", payload ?? {}),
        notify: notifyPendingDropped,
        log: logPendingDropped,
        now: at,
      });
      pendingAt = flushed?.at ?? null;
      droppedPending = flushed?.dropped === true;
    } catch {
      pendingAt = at + 1000;
    }
    // While the browser Answer press is still unsaved, no call command may
    // go out; only the save retry runs until the press is saved. After a
    // dropped press, commit the drop and resume commands on the next alarm.
    const result =
      pendingAt === null && !droppedPending ? await senderCoreFor().runOnce(at) : null;
    if (pendingAt !== null) {
      const existing = await storage.getAlarm();
      if (existing === null || existing === undefined || Number(existing) > pendingAt) {
        await storage.setAlarm(pendingAt);
      }
    } else if (droppedPending) {
      await storage.setAlarm(at);
    }
    return result;
  }

  function triggerSavePress(result, event = null) {
    if (!result?.unsaved || !result?.pressId) return;
    const payload = result.press ?? { pressId: result.pressId, event };
    try {
      // The Sender keeps the press durably and starts the save right away;
      // one save path avoids racing two writes of the same Answer.
      Promise.resolve(senderActor.call("queueSavePress", payload)).catch(() => {});
    } catch {
      /* the Sender retry never blocks the answer */
    }
  }

  // Starts a run without holding the sender actor turn: a later kick can
  // overlap a busy run for newly saved rows; createSender's active Set keeps
  // two runs from sending the same row twice.
  function startSenderRun(storage) {
    const run = runSenderAndArm(storage)
      .catch(() => {})
      .finally(() => senderRuns.delete(run));
    senderRuns.add(run);
    return run;
  }

  senderActor = runtime.define("sender", ({ storage }) => actorBorder({
    async runOnce(now) {
      return senderCoreFor().runOnce(now === undefined ? Number(clock()) : now);
    },
    async kick() {
      // Set the backstop alarm first so a stop right after kick still sends;
      // leave an alarm that is already earlier alone.
      const now = Number(clock());
      const at = now + 1000;
      const existing = await storage.getAlarm();
      if (existing === null || existing === undefined || Number(existing) > at) {
        await storage.setAlarm(at);
      }
      startSenderRun(storage);
      return { started: true };
    },
    async queueSavePress(payload) {
      const now = Number(clock());
      await queuePendingPress(storage, payload ?? {}, now);
      startSenderRun(storage);
      return { ok: true };
    },
    async alarm() {
      try {
        const result = await runSenderAndArm(storage);
        senderAlarmBackoff.reset();
        return result;
      } catch (error) {
        await handleAlarmFailure({
          actor: "sender",
          error,
          backoff: senderAlarmBackoff,
          setAlarm: (value) => storage.setAlarm(value),
          now: () => Number(clock()),
          logger: alarmLogger,
        });
      }
    },
    async ensureAlarm() {
      const existing = await storage.getAlarm();
      if (existing === null || existing === undefined) {
        await storage.setAlarm(Number(clock()) + 1000);
      }
    },
    async hasAlarm() {
      const at = await storage.getAlarm();
      return at !== null && at !== undefined;
    },
    health() {
      const missing = actorConfigMissing(bundleFor("sender").settings);
      return { ok: missing.length === 0, missing };
    },
  }));
  const senderStorage = senderActor.storage;
  if (autoAlarm) armStoredAlarm(senderActor).catch(() => {});

  const centerBundle = bundleFor("center");
  const senderBundle = bundleFor("sender");
  for (const bundle of [centerBundle, senderBundle]) {
    bundle.env.CENTER = actorBinding(centerActor);
    bundle.env.SENDER = actorBinding(senderActor);
    bundle.env.ROOMS = soundRooms;
  }

  const rawCore = withActorEnv(centerBundle.settings, () =>
    createCenterCore({
      backgroundInline: false,
      storage: centerStorage,
      historyStore: scopedHistoryStore,
      plans,
      rules,
      clock,
      switches,
      changeoverLookTimeoutMs,
      ...(sqlLookTimeoutMs !== undefined ? { sqlLookTimeoutMs } : {}),
      env: centerBundle.settings,
      onChange: (change) => {
        try {
          tellChangedStaff(soundRooms, change);
        } catch {
          /* notice is best effort; polling stays the safety net */
        }
      },
      onSenderWake: () => {
        if (autoSender) scheduleSender(10);
      },
    }),
  );
  core = withSettings(centerBundle.settings, rawCore);

  async function senderOnce(now = Number(clock())) {
    return senderActor.call("runOnce", now);
  }

  async function senderIdle() {
    while (deferredKickTimer || senderRuns.size > 0) {
      if (deferredKickTimer) {
        clearTimeout(deferredKickTimer);
        deferredKickTimer = null;
        await senderActor.call("kick").catch(() => {});
      }
      if (senderRuns.size > 0) {
        await Promise.allSettled([...senderRuns]);
      }
    }
  }

  function scheduleSender(delayMs = 1000) {
    if (senderTimer) clearTimeout(senderTimer);
    senderTimer = setTimeout(() => {
      senderTimer = null;
      kickSender();
    }, delayMs);
    unrefIdleTimer(senderTimer);
  }

  async function centerAlarm() {
    const result = await centerActor.call("alarm", { retryCount: 0, isRetry: false });
    return result;
  }

  if (autoAlarm) {
    // Actor alarms are stored in the file; a fresh runtime arms them after define.
    // Center uses the same starting wake rule as the hosted actor.
    armCenterFromState().catch(() => {});
    armStoredAlarm(senderActor).catch(() => {});
  }

  async function deliverFrontSound(centerCall, sound, syncArg, event = null) {
    const startedAt = nowMs();
    if (answerSoundEvent(event) || sound.some((item) => item?.control)) {
      tellSound(soundRooms, sound);
      return { sync: null, soundMs: msSince(startedAt), delivery: null };
    }
    const delivery = await deliverSound(soundRooms, sound, soundWaitMs);
    const controls = (delivery.acceptedItems ?? []).filter(
      (item) => item?.id && item?.control,
    );
    let sync = null;
    if (controls.length > 0) {
      try {
        const confirmed = await centerCall("confirmSound", controls, syncArg ?? null);
        if (confirmed?.sync) sync = confirmed.sync;
      } catch {
        /* the sender still owns the saved row */
      }
    }
    return { sync, soundMs: msSince(startedAt), delivery };
  }

  const server = {
    async fetch(req, options = {}) {
      const wakeSender = options?.deferKick === true ? deferKick : kickSender;
      const url = new URL(req.url);
      if (req.method === "GET" && url.pathname === "/health") {
        return json({ ok: true, name: "cc-center-local" });
      }
      const raw = req.method === "POST" ? await req.text() : "";
      const check = verifyControlHeaders(
        secret,
        req.headers.get("x-cc-ts"),
        req.headers.get("x-cc-sig"),
        raw,
        Math.floor(Number(clock()) / 1000),
      );
      if (!check.ok) return json({ ok: false, error: check.reason }, 401);
      let body = {};
      if (raw) {
        try {
          body = JSON.parse(raw);
        } catch {
          return json({ ok: false, error: "bad_json" }, 400);
        }
      }
      try {
        if (url.pathname === "/submit") {
          const frontStartedAt = nowMs();
          const centerStartedAt = nowMs();
          // The platform flush can fail after the actor method returned.
          // Read storage again before any next turn uses Center's memory.
          const result = await withResyncOnFailure(
            () => centerActor.call("submit", body.event, body?.sync ?? null),
            () => centerActor.call("resync"),
          );
          const centerMs = msSince(centerStartedAt);
          if (isRefusal(result)) {
            return json(refusalResponseBody(result), Number(result.status) || 500);
          }
          const sound = Array.isArray(result?.sound) ? result.sound : [];
          const { sync, soundMs } = await deliverFrontSound(
            (method, ...args) => centerActor.call(method, ...args),
            sound,
            body?.sync ?? null,
            body?.event ?? null,
          );
          wakeSender();
          const out = withoutSound(result);
          if (sync && out && typeof out === "object" && !Array.isArray(out)) out.sync = sync;
          return json({
            ok: true,
            result: out,
            timing: {
              front: msSince(frontStartedAt),
              center: centerMs,
              ...actorTimingFields(result?.timing),
              sound: soundMs,
            },
          });
        }
        if (url.pathname === "/ask") {
          const result = await centerActor.call("ask", body?.name, body?.args ?? {});
          if (isRefusal(result)) {
            return json(refusalResponseBody(result), Number(result.status) || 500);
          }
          return json({ ok: true, result });
        }
        if (url.pathname === "/press") {
          const frontStartedAt = nowMs();
          const centerStartedAt = nowMs();
          const result = await withResyncOnFailure(
            () => centerActor.call("press", body ?? {}),
            () => centerActor.call("resync"),
          );
          const centerMs = msSince(centerStartedAt);
          if (isRefusal(result)) {
            return json(refusalResponseBody(result), Number(result.status) || 500);
          }
          triggerSavePress(result, body?.event ?? null);
          const sound = Array.isArray(result?.sound) ? result.sound : [];
          const { sync, soundMs } = await deliverFrontSound(
            (method, ...args) => centerActor.call(method, ...args),
            sound,
            body?.sync ?? null,
            body?.event ?? null,
          );
          wakeSender();
          const out = withoutSound(result);
          if (sync && out && typeof out === "object" && !Array.isArray(out)) out.sync = sync;
          return json({
            ok: true,
            result: out,
            timing: {
              front: msSince(frontStartedAt),
              center: centerMs,
              ...actorTimingFields(result?.timing),
              sound: soundMs,
            },
          });
        }
        if (url.pathname === "/changes") {
          const since = body?.since ?? 0;
          return json({
            ok: true,
            result: await centerActor.call("changes", since, body?.epoch ?? null),
          });
        }
        return json({ ok: false, error: "not_found" }, 404);
      } catch (error) {
        return json(
          { ok: false, error: String(error?.message || "error"), code: error?.code ?? null },
          Number(error?.status) || 500,
        );
      }
    },
  };

  return {
    runtime,
    core,
    server,
    centerActor,
    senderActor,
    centerStorage,
    senderStorage,
    roomCalls,
    stats: runtime.stats,
    historyWriter,
    centerAlarm,
    senderOnce,
    senderIdle,
    kickSender,
    async close() {
      senderClosed = true;
      if (senderTimer) clearTimeout(senderTimer);
      senderTimer = null;
      if (deferredKickTimer) clearTimeout(deferredKickTimer);
      deferredKickTimer = null;
      runtime.close();
    },
  };
}

export async function listenLocalCenter(options = {}) {
  const { createServer } = await import("node:http");
  const local = createLocalCenter(options);
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const raw = Buffer.concat(chunks).toString("utf8");
    const headers = {};
    for (const [key, value] of Object.entries(req.headers)) {
      headers[key] = Array.isArray(value) ? value.join(",") : value;
    }
    const request = new Request(`http://127.0.0.1${req.url}`, {
      method: req.method,
      headers,
      ...(req.method === "GET" || req.method === "HEAD" ? {} : { body: raw }),
    });
    const response = await local.server.fetch(request, { deferKick: true });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(await response.text());
  });
  // Keep idle site connections open like the hosted front (60 s or more).
  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 70_000;
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  const address = server.address();
  return {
    ...local,
    url: `http://127.0.0.1:${address.port}`,
    async stop() {
      await new Promise((resolve) => server.close(resolve));
      await local.close();
    },
  };
}
