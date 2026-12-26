import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync } from "node:sqlite";
import { CenterActor, SenderActor } from "../../lib/center/edge/center-actor.ts";
import {
  beginSqlSavepoint,
  createActorSqlStorage,
  createSqlTransactionSync,
  enableSqlForeignKeys,
  releaseSqlSavepoint,
  rollbackSqlSavepoint,
} from "../../lib/center/edge/sql-rules.mjs";
import {
  wireArgs,
  wireSqlBinding,
  wireValue,
} from "../../lib/center/edge/wire.mjs";
import {
  assertWritableStorageKey,
  listStorageEntries,
} from "../../lib/center/edge/storage-rules.mjs";
import {
  ActorOutputGateError,
  BLOCK_CONCURRENCY_TIMEOUT_MS,
  BlockConcurrencyTimeoutError,
} from "../../lib/center/edge/gate-errors.mjs";
import { assertAddressableActorId } from "../../lib/center/edge/actor-name.mjs";
import {
  WS_CLOSE_ABNORMAL,
  WS_CLOSE_HANDLER_ERROR,
  WS_CLOSE_NO_CODE,
  WS_CLOSE_OVERFLOW,
  WS_CLOSE_TOO_BIG,
  WS_CONNECTION_MAX_MS,
  WS_MAX_FRAME_BYTES,
  WS_MAX_QUEUE_BYTES,
  WS_MAX_QUEUE_EVENTS,
  WS_MESSAGE_BUDGET_MS,
  WS_NO_HANDLER_REASON,
  checkWebSocketHandshake,
  isSocketActorName,
  serverCloseToPeer,
  socketRequestHeaders,
} from "../../lib/center/edge/websocket-rules.mjs";
import {
  ALARM_WALL_CLOCK_MS,
  METHOD_WALL_CLOCK_DEFAULT_MS,
  METHOD_WALL_CLOCK_MAX_MS,
  actorMethodTimeoutError,
  createActorStub,
  actorPrivateMethodError,
  actorUnknownMethodError,
} from "../../lib/center/edge/stub-rules.mjs";

function hash32(text) {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function defaultAlarmEarly(name, value) {
  return hash32(`${name}:${value}`) % 401;
}

// A small deterministic actor platform for the real hosted actor classes.
// It models the Telnyx Stateful Actors runtime guarantees used by the hosting
// docs: one stored alarm per actor, alarms may fire up to 400 ms early, a
// method has a 30 s wall-clock budget (alarm 15 min), a throwing alarm handler
// is retried 3 times about a second apart and then deleted, writes commit
// atomically at the end of a successful turn (and hold the answer until they
// are flushed), and a turn that throws commits nothing.
export function createActorPlatform({
  start = 1_700_000_000_000,
  alarmEarlyMs = null,
  alarmEarlyCapMs = 400,
  alarmRetryCount = 3,
  alarmRetryMs = 1000,
} = {}) {
  let now = start;
  let seq = 0;
  const timers = new Map();
  const storages = new Map();
  const actors = new Map();
  let armedCalls = [];
  let alarmDeliveries = [];
  let alarmErrors = [];
  let skipped = false;
  let turnResolver = null;
  let alarmInvoker = null;
  const ABORTED_TURN = Object.freeze({ aborted: true });
  const socketSets = new Map();
  const socketQueues = new Map();
  const contexts = new Map();

  function scheduleTimer(at, fn) {
    const id = ++seq;
    timers.set(id, { id, at, order: id, fn });
    return id;
  }

  function cancelTimer(id) {
    timers.delete(id);
  }

  function earlyFor(name, value) {
    if (typeof alarmEarlyMs === "function") return Number(alarmEarlyMs(name, value)) || 0;
    if (typeof alarmEarlyMs === "number") return alarmEarlyMs;
    return defaultAlarmEarly(name, value);
  }

  function storageFor(name) {
    if (storages.has(name)) return storages.get(name);
    const data = new Map();
    const sqlDb = new DatabaseSync(":memory:");
    enableSqlForeignKeys(sqlDb);
    const sql = createActorSqlStorage(sqlDb);
    const transactionSync = createSqlTransactionSync(sqlDb);
    let turnSeq = 0;
    let alarm = null;
    let timer = null;
    let earlyDeliveredFor = null;
    const store = {
      data,
      sql,
      transactionSync,
      get alarm() {
        return alarm;
      },
      newTurn() {
        const sqlSavepoint = `cc_turn_${(turnSeq += 1)}`;
        beginSqlSavepoint(sqlDb, sqlSavepoint);
        return {
          working: new Map(data),
          alarm,
          alarmChanged: false,
          dirty: false,
          sqlSavepoint,
        };
      },
      commitTurn(turn) {
        if (!turn) return;
        if (turn.dirty) {
          data.clear();
          for (const [key, value] of turn.working) data.set(key, value);
          if (turn.alarmChanged) {
            alarm = turn.alarm;
            if (alarm === null || alarm === undefined) earlyDeliveredFor = null;
            armAlarmTimer();
          }
        }
        if (turn.sqlSavepoint) {
          const name = turn.sqlSavepoint;
          turn.sqlSavepoint = null;
          releaseSqlSavepoint(sqlDb, name);
        }
      },
      abortTurn(turn) {
        // Writes are discarded with the turn's working copy, and SQL writes
        // roll back with the failed turn.
        if (turn && turn.sqlSavepoint) {
          const name = turn.sqlSavepoint;
          turn.sqlSavepoint = null;
          try {
            rollbackSqlSavepoint(sqlDb, name);
          } catch {
            /* the actor is aborting; keep the original failure */
          }
        }
      },
      clearAlarm() {
        alarm = null;
        earlyDeliveredFor = null;
        clearAlarmTimer();
      },
      async get(key) {
        const view = currentView();
        return view.has(key) ? view.get(key) : undefined;
      },
      async put(key, value) {
        assertWritableStorageKey(key);
        const wired = wireValue(value);
        const turn = currentTurn();
        if (turn) {
          turn.working.set(key, wired);
          turn.dirty = true;
          return;
        }
        data.set(key, wired);
      },
      async delete(key) {
        assertWritableStorageKey(key);
        const turn = currentTurn();
        if (turn) {
          if (!turn.working.has(key)) return false;
          turn.working.delete(key);
          turn.dirty = true;
          return true;
        }
        return data.delete(key);
      },
      async deleteAll() {
        const turn = currentTurn();
        if (turn) {
          if (turn.working.size > 0) turn.dirty = true;
          turn.working.clear();
          return;
        }
        data.clear();
      },
      async list(options = {}) {
        const view = currentView();
        return new Map(
          listStorageEntries(
            [...view.entries()].map(([key, value]) => [key, value]),
            options,
          ),
        );
      },
      async transaction(fn) {
        const turn = currentTurn();
        if (turn) {
          const snapshot = new Map(turn.working);
          const txn = {
            get: async (key) => (turn.working.has(key) ? turn.working.get(key) : undefined),
            put: async (key, value) => {
              assertWritableStorageKey(key);
              turn.working.set(key, wireValue(value));
              turn.dirty = true;
            },
            delete: async (key) => {
              assertWritableStorageKey(key);
              const had = turn.working.delete(key);
              if (had) turn.dirty = true;
              return had;
            },
            list: async (options = {}) =>
              new Map(
                listStorageEntries(
                  [...turn.working.entries()].map(([key, value]) => [key, value]),
                  options,
                ),
              ),
          };
          try {
            return await fn(txn);
          } catch (error) {
            turn.working.clear();
            for (const [key, value] of snapshot) turn.working.set(key, value);
            if (!turn.poison) turn.poison = error;
            throw error;
          }
        }
        const snapshot = new Map(data);
        const txn = {
          get: async (key) => (data.has(key) ? data.get(key) : undefined),
          put: async (key, value) => {
            assertWritableStorageKey(key);
            data.set(key, wireValue(value));
          },
          delete: async (key) => {
            assertWritableStorageKey(key);
            return data.delete(key);
          },
          list: async (options = {}) =>
            new Map(
              listStorageEntries(
                [...data.entries()].map(([key, value]) => [key, value]),
                options,
              ),
            ),
        };
        try {
          return await fn(txn);
        } catch (error) {
          data.clear();
          for (const [key, value] of snapshot) data.set(key, value);
          throw error;
        }
      },
      async getAlarm() {
        const turn = currentTurn();
        if (turn) return turn.alarm ?? null;
        return alarm;
      },
      async setAlarm(at) {
        const value = Number(at);
        armedCalls.push({ actor: name, at: value, now });
        const turn = currentTurn();
        if (turn) {
          turn.alarm = value;
          turn.alarmChanged = true;
          turn.dirty = true;
          return;
        }
        alarm = value;
        armAlarmTimer();
      },
      async deleteAlarm() {
        const turn = currentTurn();
        if (turn) {
          turn.alarm = null;
          turn.alarmChanged = true;
          turn.dirty = true;
          return;
        }
        alarm = null;
        earlyDeliveredFor = null;
        clearAlarmTimer();
      },
    };

    function currentTurn() {
      if (turnResolver) {
        const resolved = turnResolver(name);
        if (resolved === ABORTED_TURN) {
          throw Object.assign(new Error("actor turn already ended"), {
            name: "ActorOutputGateError",
            code: "ACTOR_TURN_ENDED",
          });
        }
        return resolved ?? null;
      }
      return null;
    }

    function currentView() {
      const turn = currentTurn();
      return turn ? turn.working : data;
    }

    function clearAlarmTimer() {
      if (timer !== null) {
        cancelTimer(timer);
        timer = null;
      }
    }

    function armAlarmTimer() {
      clearAlarmTimer();
      if (skipped || alarm === null || alarm === undefined) return;
      const scheduled = Number(alarm);
      if (!Number.isFinite(scheduled)) return;
      let early = Math.min(
        Math.max(0, Number(alarmEarlyCapMs) || 0),
        Math.max(0, Math.round(earlyFor(name, scheduled))),
      );
      // Once an alarm has been delivered early for this scheduled moment, a
      // re-arm for the same moment fires at the requested time instead of
      // looping at the same fake instant (the handler saw nothing due yet).
      if (earlyDeliveredFor === scheduled) {
        early = 0;
      } else if (earlyDeliveredFor !== null && earlyDeliveredFor !== scheduled) {
        earlyDeliveredFor = null;
      }
      const fireAt = Math.max(now, scheduled - early);
      timer = scheduleTimer(fireAt, () => {
        timer = null;
        if (skipped) return;
        if (alarm !== scheduled) return;
        // The platform consumes the stored alarm before the handler runs.
        alarm = null;
        if (early > 0 && scheduled > now) earlyDeliveredFor = scheduled;
        else if (now >= scheduled) earlyDeliveredFor = null;
        deliverAlarm(name, scheduled, 0);
      });
    }

    store.setAlarm = store.setAlarm.bind(store);
    storages.set(name, store);
    return store;
  }

  function deliverAlarm(name, scheduled, retryCount) {
    if (skipped) return;
    const actor = actors.get(name);
    if (!actor || typeof actor.alarm !== "function") return;
    alarmDeliveries.push({
      actor: name,
      at: scheduled,
      now,
      earlyMs: scheduled - now,
      retryCount,
    });
    // An alarm is a normal call on the actor's queue: it waits for the active
    // turn, runs as one turn (writes commit only on success), activates the
    // actor if it was evicted, and obeys the alarm time budget.
    const invoke =
      alarmInvoker ??
      ((actorName, method, fn) => {
        const current = actors.get(actorName);
        return current ? Promise.resolve().then(() => fn(current)) : Promise.resolve();
      });
    const result = invoke(name, "alarm", (current) => {
      const actor = current ?? actors.get(name);
      return actor.alarm({ retryCount, isRetry: retryCount > 0 });
    });
    result.catch((error) => {
      if (skipped) return;
      alarmErrors.push({ actor: name, error, retryCount });
      if (retryCount < alarmRetryCount) {
        const retryAt = now + alarmRetryMs;
        scheduleTimer(retryAt, () => {
          deliverAlarm(name, scheduled, retryCount + 1);
        });
        return;
      }
      const store = storages.get(name);
      if (store && typeof store.clearAlarm === "function") store.clearAlarm();
    });
  }

  function liveSockets(name) {
    let set = socketSets.get(name);
    if (!set) {
      set = new Set();
      socketSets.set(name, set);
    }
    return set;
  }

  function normalizeOutboundFrame(data) {
    if (typeof data === "string") return { data, binary: false };
    if (data instanceof ArrayBuffer) {
      return { data: Buffer.from(data), binary: true };
    }
    if (ArrayBuffer.isView(data)) {
      return {
        data: Buffer.from(data.buffer, data.byteOffset, data.byteLength),
        binary: true,
      };
    }
    throw new TypeError(
      "WebSocket frames must be a string, ArrayBuffer, or ArrayBufferView",
    );
  }

  // ctx.broadcast sends one frame to every open socket on this actor id and
  // returns how many received it. Immediate, never held for durability, and
  // a broadcast never crosses actor ids.
  function broadcastToSockets(name, data) {
    const frame = normalizeOutboundFrame(data);
    let sent = 0;
    for (const rec of liveSockets(name)) {
      if (rec.closed) continue;
      rec.deliver(frame);
      sent += 1;
    }
    return sent;
  }

  function enqueueSocketTurn(actorName, fn) {
    let queue = socketQueues.get(actorName);
    if (!queue) {
      queue = { running: false, pending: [] };
      socketQueues.set(actorName, queue);
    }
    let resolveJob;
    let rejectJob;
    const promise = new Promise((resolve, reject) => {
      resolveJob = resolve;
      rejectJob = reject;
    });
    queue.pending.push({ fn, resolve: resolveJob, reject: rejectJob });
    pumpSocketQueue(actorName);
    return promise;
  }

  function pumpSocketQueue(actorName) {
    const queue = socketQueues.get(actorName);
    if (!queue || queue.running) return;
    const job = queue.pending.shift();
    if (!job) return;
    queue.running = true;
    Promise.resolve()
      .then(job.fn)
      .then(job.resolve, job.reject)
      .finally(() => {
        queue.running = false;
        pumpSocketQueue(actorName);
      });
  }

  // One inbound WebSocket frame or close event under the 30 s method budget.
  // A throw or timeout closes the socket with 1011.
  async function runSocketTurn(rec, fn) {
    if (rec.closed) return { ok: false, closed: true };
    let timerId = null;
    let timedOut = false;
    const timeout = new Promise((resolve) => {
      timerId = scheduleTimer(now + WS_MESSAGE_BUDGET_MS, () => {
        timerId = null;
        timedOut = true;
        closeSocket(rec, {
          code: WS_CLOSE_HANDLER_ERROR,
          reason: "",
          hadCloseFrame: true,
        });
        resolve({ ok: false, timedOut: true });
      });
    });
    let result;
    try {
      result = await Promise.race([
        Promise.resolve()
          .then(fn)
          .then((value) => ({ ok: true, value })),
        timeout,
      ]);
    } catch (error) {
      if (timerId !== null) {
        cancelTimer(timerId);
        timerId = null;
      }
      if (!rec.closed && !timedOut) {
        closeSocket(rec, {
          code: WS_CLOSE_HANDLER_ERROR,
          reason: "",
          hadCloseFrame: true,
        });
      }
      return { ok: false, error };
    }
    if (timerId !== null) {
      cancelTimer(timerId);
      timerId = null;
    }
    return result;
  }

  function closeSocket(rec, { code, reason = "", hadCloseFrame = true }) {
    if (rec.closed) return;
    rec.closed = true;
    rec.closeInfo = { code, reason, hadCloseFrame };
    // Runtime removes the socket from count()/broadcast() on its own before
    // close listeners run.
    liveSockets(rec.actorName).delete(rec);
    if (rec.connectionTimer !== null) {
      cancelTimer(rec.connectionTimer);
      rec.connectionTimer = null;
    }
    rec.pendingFrames.length = 0;
    rec.pendingBytes = 0;
    rec.resolveClosed(rec.closeInfo);
    const closeListeners = rec.listeners.get("close") || [];
    if (closeListeners.length > 0) {
      enqueueSocketTurn(rec.actorName, async () => {
        for (const listener of closeListeners) {
          try {
            await listener(code, reason);
          } catch {
            /* close listener errors do not reopen the socket */
          }
        }
      });
    }
  }

  function scheduleNextMessage(rec) {
    if (rec.closed || !rec.webSocketReturned || rec.handlingMessage) return;
    if (rec.pendingFrames.length === 0) return;
    rec.handlingMessage = true;
    enqueueSocketTurn(rec.actorName, async () => {
      try {
        if (rec.closed) return;
        const frame = rec.pendingFrames.shift();
        if (!frame) return;
        rec.pendingBytes -= frame.bytes;
        const messageListeners = rec.listeners.get("message") || [];
        await runSocketTurn(rec, async () => {
          for (const listener of messageListeners) {
            await listener(frame.data, frame.isBinary);
          }
        });
      } finally {
        rec.handlingMessage = false;
        if (!rec.closed) scheduleNextMessage(rec);
      }
    });
  }

  function receiveClientFrame(rec, data, isBinary = false) {
    if (rec.closed) return false;
    let buffer;
    if (typeof data === "string") {
      buffer = Buffer.from(data, "utf8");
    } else if (data instanceof ArrayBuffer) {
      buffer = Buffer.from(data);
    } else if (ArrayBuffer.isView(data)) {
      buffer = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    } else {
      buffer = Buffer.from(String(data), "utf8");
    }
    const bytes = buffer.length;
    if (bytes > WS_MAX_FRAME_BYTES) {
      closeSocket(rec, {
        code: WS_CLOSE_TOO_BIG,
        reason: "",
        hadCloseFrame: true,
      });
      return false;
    }
    // Frames that arrived while a handler runs (or before webSocket()
    // returned) queue up to 256 events / 1 MiB; overflow closes 1013.
    if (
      rec.pendingFrames.length >= WS_MAX_QUEUE_EVENTS ||
      rec.pendingBytes + bytes > WS_MAX_QUEUE_BYTES
    ) {
      closeSocket(rec, {
        code: WS_CLOSE_OVERFLOW,
        reason: "",
        hadCloseFrame: true,
      });
      return false;
    }
    rec.pendingFrames.push({
      data: buffer,
      isBinary: Boolean(isBinary),
      bytes,
    });
    rec.pendingBytes += bytes;
    scheduleNextMessage(rec);
    return true;
  }

  // Opens one client WebSocket to an actor id, enforcing the platform
  // handshake rules (GET upgrade, printable ASCII name/headers, first offered
  // subprotocol echoed, no compression), buffering frames until webSocket()
  // returns, serializing frame/close turns per actor id, and modeling the
  // frame, queue, handler-budget, close-code, and one-hour connection limits.
  function connectSocket(actorName, { request } = {}) {
    if (!isSocketActorName(actorName)) {
      return { ok: false, status: 400, error: "malformed_name" };
    }
    if (!(request instanceof Request)) {
      throw new TypeError("connectSocket needs a handshake Request");
    }
    const handshake = checkWebSocketHandshake(request);
    if (!handshake.ok) {
      return { ok: false, status: handshake.status, error: handshake.error };
    }
    const actor = actors.get(actorName);
    const listeners = new Map();
    let resolveClosed;
    const closedPromise = new Promise((resolve) => {
      resolveClosed = resolve;
    });
    const rec = {
      actorName,
      closed: false,
      closeInfo: null,
      resolveClosed,
      listeners,
      pendingFrames: [],
      pendingBytes: 0,
      handlingMessage: false,
      webSocketReturned: false,
      client: null,
      connectionTimer: null,
      deliver(frame) {
        rec.client.sent.push({
          data: frame.binary ? Buffer.from(frame.data) : frame.data,
          binary: frame.binary,
        });
      },
    };

    const client = {
      protocol: handshake.protocol ?? "",
      extensions: "",
      sent: [],
      ready: null,
      get closed() {
        return rec.closeInfo;
      },
      get state() {
        return rec.closed ? "closed" : "open";
      },
      waitClosed() {
        return closedPromise;
      },
      send(data, isBinary = false) {
        return receiveClientFrame(rec, data, isBinary);
      },
      close(code, reason) {
        if (rec.closed) return;
        closeSocket(rec, {
          code: code === undefined || code === null ? WS_CLOSE_NO_CODE : Number(code),
          reason: reason === undefined ? "" : String(reason),
          hadCloseFrame: true,
        });
      },
    };
    rec.client = client;

    const handler =
      actor && typeof actor.webSocket === "function"
        ? actor.webSocket.bind(actor)
        : null;
    if (!handler) {
      rec.closed = true;
      rec.closeInfo = {
        code: WS_CLOSE_HANDLER_ERROR,
        reason: WS_NO_HANDLER_REASON,
        hadCloseFrame: true,
      };
      rec.resolveClosed(rec.closeInfo);
      client.ready = Promise.resolve(client);
      return { ok: true, client };
    }

    const ws = {
      readyState: 1,
      bufferedAmount: 0,
      protocol: handshake.protocol ?? "",
      on(event, fn) {
        if (typeof fn !== "function") return ws;
        const list = listeners.get(event) || [];
        list.push(fn);
        listeners.set(event, list);
        return ws;
      },
      send(data) {
        if (rec.closed || ws.readyState !== 1) return false;
        const frame = normalizeOutboundFrame(data);
        rec.deliver(frame);
        return true;
      },
      close(code, reason) {
        if (rec.closed || ws.readyState !== 1) return;
        const peer = serverCloseToPeer(code, reason);
        ws.readyState = 3;
        closeSocket(rec, { ...peer, hadCloseFrame: true });
      },
    };

    liveSockets(actorName).add(rec);
    rec.connectionTimer = scheduleTimer(now + WS_CONNECTION_MAX_MS, () => {
      rec.connectionTimer = null;
      if (rec.closed) return;
      closeSocket(rec, {
        code: WS_CLOSE_ABNORMAL,
        reason: "",
        hadCloseFrame: false,
      });
    });

    const actorCtx = contexts.get(actorName) ?? ctxFor(actorName);
    client.ready = enqueueSocketTurn(actorName, async () => {
      if (rec.closed) return client;
      await actorCtx.blocked();
      if (rec.closed) return client;
      const actorRequest = new Request(request.url, {
        method: "GET",
        headers: socketRequestHeaders(request.headers),
      });
      await runSocketTurn(rec, () => handler(ws, actorRequest));
      if (!rec.closed) {
        rec.webSocketReturned = true;
        scheduleNextMessage(rec);
      }
      return client;
    });
    return { ok: true, client };
  }

  function ctxFor(name, storageOverride) {
    let blocked = Promise.resolve();
    const ctx = {
      id: name,
      storage: storageOverride ?? storageFor(name),
      setAlarm(when) {
        return ctx.storage.setAlarm(when);
      },
      count() {
        return liveSockets(name).size;
      },
      broadcast(data) {
        return broadcastToSockets(name, data);
      },
      blockConcurrencyWhile(fn) {
        const startedAt = now;
        let timeoutId = null;
        const run = Promise.resolve().then(fn);
        const timeout = new Promise((_, reject) => {
          timeoutId = scheduleTimer(
            startedAt + BLOCK_CONCURRENCY_TIMEOUT_MS,
            () => {
              reject(new BlockConcurrencyTimeoutError(BLOCK_CONCURRENCY_TIMEOUT_MS));
            },
          );
        });
        const guarded = Promise.race([run, timeout]);
        const clear = () => {
          if (timeoutId !== null) cancelTimer(timeoutId);
          timeoutId = null;
        };
        guarded.then(clear, clear);
        blocked = guarded;
        return guarded;
      },
      blocked: () => blocked,
    };
    contexts.set(name, ctx);
    return ctx;
  }

  function register(name, actor) {
    actors.set(name, actor);
    return { actor, ctx: ctxFor(name) };
  }

  // Simulated work time: resolves once the fake clock reaches now + ms.
  function after(ms) {
    return new Promise((resolve) => {
      scheduleTimer(now + Math.max(0, Number(ms) || 0), resolve);
    });
  }

  async function settle() {
    // Drain every pending microtask like one real event-loop turn; a fixed
    // promise count is too short once eviction rebuilds add async steps.
    await new Promise((resolve) => setImmediate(resolve));
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  }

  async function runFor(ms, { maxEvents = 500000 } = {}) {
    const end = now + ms;
    let events = 0;
    for (;;) {
      await settle();
      let next = null;
      for (const timer of timers.values()) {
        if (timer.at > end) continue;
        if (!next || timer.at < next.at || (timer.at === next.at && timer.order < next.order)) {
          next = timer;
        }
      }
      if (!next) break;
      const batchAt = next.at;
      now = Math.max(now, batchAt);
      // Deliver every timer due at the same moment before letting actor
      // promises run on: two actors' alarms due together both start, just as
      // the platform delivers them to separate actor threads.
      for (;;) {
        let due = null;
        for (const timer of timers.values()) {
          if (timer.at > batchAt) continue;
          if (!due || timer.at < due.at || (timer.at === due.at && timer.order < due.order)) {
            due = timer;
          }
        }
        if (!due) break;
        events += 1;
        if (events > maxEvents) throw new Error(`actor platform event cap ${maxEvents} reached`);
        timers.delete(due.id);
        due.fn();
      }
      await settle();
    }
    now = Math.max(now, end);
    await settle();
  }

  async function runUntil(end, options) {
    return runFor(Math.max(0, end - now), options);
  }

  function stopTimers() {
    skipped = true;
    timers.clear();
  }

  return {
    get now() {
      return now;
    },
    set now(value) {
      now = Number(value);
    },
    advance(ms) {
      const delta = Number(ms);
      if (Number.isFinite(delta) && delta > 0) now += delta;
    },
    setTimer(at, fn) {
      return scheduleTimer(at, fn);
    },
    clearTimer(id) {
      cancelTimer(id);
    },
    setTurnResolver(fn) {
      turnResolver = typeof fn === "function" ? fn : null;
    },
    setAlarmInvoker(fn) {
      alarmInvoker = typeof fn === "function" ? fn : null;
    },
    ABORTED_TURN,
    after,
    storageFor,
    ctxFor,
    register,
    connectSocket,
    runFor,
    runUntil,
    settle,
    stopTimers,
    get armedCalls() {
      return armedCalls;
    },
    set armedCalls(value) {
      armedCalls = value;
    },
    get alarmDeliveries() {
      return alarmDeliveries;
    },
    get alarmErrors() {
      return alarmErrors;
    },
    resetCounts() {
      armedCalls = [];
      alarmDeliveries = [];
      alarmErrors = [];
    },
  };
}

// Builds the real CenterActor and SenderActor with the saved switches in the
// process environment and a binding between them. Stub calls may take fake
// time so overlapping sender runs can be observed like on a slow Center.
export async function createRealActors({
  start = 1_700_000_000_000,
  switches = { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0", CC_CALLBACKS: "0" },
  centerDelayMs = 0,
  senderDelayMs = 0,
  centerStorage = null,
  centerRecords = null,
  centerVersion = 1,
  extraEnv = {},
  evictBetweenCalls = true,
  coldStartMs = 1000,
  crossActorMinMs = 5,
  crossActorMaxMs = 15,
  methodTimeoutMs = METHOD_WALL_CLOCK_DEFAULT_MS,
  alarmTimeoutMs = ALARM_WALL_CLOCK_MS,
  alarmEarlyMs = null,
  alarmEarlyCapMs = 400,
  flushDelayMs = 0,
  alarmRetryCount = 3,
  alarmRetryMs = 1000,
} = {}) {
  if (Number.isFinite(Number(methodTimeoutMs)) && Number(methodTimeoutMs) > METHOD_WALL_CLOCK_MAX_MS) {
    throw new RangeError(
      `methodTimeoutMs ${methodTimeoutMs} exceeds the ${METHOD_WALL_CLOCK_MAX_MS} ms platform cap`,
    );
  }
  const previous = {};
  const keys = ["CC_PERSON_LOGIN", "CC_TRANSFERS", "CC_BUSY_LINES", "CC_CALLBACKS"];
  for (const key of keys) {
    previous[key] = process.env[key];
    process.env[key] = switches[key] ?? "";
  }
  const realNow = Date.now;
  Date.now = () => platform.now;
  const realWarn = console.warn;
  const realLog = console.log;
  const warnings = [];
  console.warn = (...args) => {
    warnings.push(args);
  };
  console.log = (...args) => {
    warnings.push(args);
  };
  const platform = createActorPlatform({
    start,
    alarmEarlyMs,
    alarmEarlyCapMs,
    alarmRetryCount,
    alarmRetryMs,
  });
  const waits = [];
  const wait = (ms) => {
    if (!ms) return Promise.resolve();
    const promise = platform.after(ms);
    waits.push(promise);
    return promise;
  };

  let rawCenter;
  let rawSender;
  let centerCtx;
  let senderCtx;
  const centerCalls = [];
  const senderKicks = [];
  const executeCalls = [];
  const callLatencies = [];
  const activations = [];
  const turnLog = [];
  const tellLog = [];
  const kickLog = [];
  const mutedAlarmActors = new Set();
  const forcedEvict = new Set();
  let evictions = 0;
  let centerStub = null;
  let senderStub = null;
  const called = { center: false, sender: false };

  const env = {
    ...extraEnv,
    ...(extraEnv.DB ? { DB: wireSqlBinding(extraEnv.DB) } : {}),
    SECRETS: {
      async get(name) {
        if (name === "TELNYX_API_KEY") return "test-key";
        if (name === "SOFTPHONE_RELAY_SECRET") return "test-relay-secret";
        return "";
      },
    },
    CENTER: {
      idFromName(name) {
        assertAddressableActorId(String(name));
        return centerStub;
      },
    },
    SENDER: {
      idFromName(name) {
        assertAddressableActorId(String(name));
        return senderStub;
      },
    },
  };

  centerCtx = platform.ctxFor("center", centerStorage ?? undefined);
  if (centerRecords) {
    for (const [key, value] of Object.entries(centerRecords)) {
      await centerCtx.storage.put(`r:${key}`, JSON.stringify(value));
    }
    await centerCtx.storage.put("__center_version", centerVersion);
  }
  senderCtx = platform.ctxFor("sender");

  let senderActive = 0;
  let maxSenderOverlap = 0;
  const senderRuns = [];
  let centerActive = 0;
  let maxCenterOverlap = 0;

  function instrumentSender(raw) {
    const originalRunAndArm = raw._runAndArm.bind(raw);
    raw._runAndArm = async (...args) => {
      senderActive += 1;
      maxSenderOverlap = Math.max(maxSenderOverlap, senderActive);
      const run = { startedAt: platform.now };
      senderRuns.push(run);
      try {
        return await originalRunAndArm(...args);
      } finally {
        run.endedAt = platform.now;
        senderActive -= 1;
      }
    };
    return raw;
  }

  function instrumentCenter(raw) {
    const originalRun = raw._run.bind(raw);
    raw._run = async (fn) => {
      centerActive += 1;
      maxCenterOverlap = Math.max(maxCenterOverlap, centerActive);
      try {
        return await originalRun(fn);
      } finally {
        centerActive -= 1;
      }
    };
    return raw;
  }

  function buildCenter() {
    return instrumentCenter(new CenterActor(centerCtx, env));
  }

  function buildSender() {
    return instrumentSender(new SenderActor(senderCtx, env));
  }

  rawCenter = buildCenter();
  rawSender = buildSender();

  // Telnyx runs one call at a time per actor in a queue: a method or alarm
  // waits for the previous turn to finish, and calls between actors go through
  // their queues. A wait circle therefore freezes both actors forever; the
  // harness records those waits and fails as soon as a circle is stable.
  const callStore = new AsyncLocalStorage();
  let frameSeq = 0;
  let deadlock = null;
  const queues = new Map();
  const failedInit = new Set();

  platform.setTurnResolver((name) => {
    const frame = callStore.getStore();
    if (!frame || frame.actor !== name) return null;
    if (frame.aborted) return platform.ABORTED_TURN;
    return frame.turn ?? null;
  });

  function queueFor(name) {
    if (!queues.has(name)) {
      queues.set(name, { name, active: null, pending: [] });
    }
    return queues.get(name);
  }

  function rawFor(name) {
    if (name === "center") return rawCenter;
    if (name === "sender") return rawSender;
    return null;
  }

  function cycleLabels(cycle) {
    const kept = [];
    for (const frame of cycle) {
      const prev = kept[kept.length - 1];
      if (prev && prev.actor === frame.actor && frame.waiting) continue;
      kept.push(frame);
    }
    return kept.map((frame) => frame.label);
  }

  function findCycle() {
    const frames = [];
    for (const q of queues.values()) {
      if (q.active) frames.push(q.active);
      for (const frame of q.pending) frames.push(frame);
    }
    frames.sort((a, b) => a.id - b.id);
    const visited = new Set();
    for (const start of frames) {
      if (visited.has(start) || start.done) continue;
      const path = [];
      const index = new Map();
      let cur = start;
      while (cur && !cur.done) {
        if (index.has(cur)) {
          const cycle = path.slice(index.get(cur));
          return cycle;
        }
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
    deadlock = new Error(`${labels.join(" waits for ")} (actor call wait cycle)`);
    deadlock.code = "ACTOR_CALL_CYCLE";
    deadlock.cycle = labels;
    deadlock.stack = `${deadlock.name}: ${deadlock.message}\n${deadlock.stack.split("\n").slice(1).join("\n")}`;
    for (const frame of cycle) {
      if (frame.done) continue;
      frame.done = true;
      const q = queueFor(frame.actor);
      if (q.active === frame) q.active = null;
      frame.reject(deadlock);
    }
    for (const q of queues.values()) {
      if (q.active && q.active.done) q.active = null;
    }
  }

  let cycleCheckRunning = false;
  function scheduleCycleCheck() {
    if (cycleCheckRunning || deadlock) return;
    cycleCheckRunning = true;
    let hops = 40;
    const tick = () => {
      if (deadlock) {
        cycleCheckRunning = false;
        return;
      }
      const cycle = findCycle();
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

  function crossActorLatency(caller, actorName, method) {
    const min = Math.max(0, Number(crossActorMinMs) || 0);
    const max = Math.max(min, Number(crossActorMaxMs) || min);
    const span = max - min + 1;
    const seed = `${caller.actor}.${caller.method}->${actorName}.${method}:${caller.id}`;
    return min + (hash32(seed) % span);
  }

  function invokeCall(actorName, method, fn) {
    if (deadlock) return Promise.reject(deadlock);
    const caller = callStore.getStore() ?? null;
    const q = queueFor(actorName);
    if (caller && !caller.done && caller.actor === actorName && q.active === caller) {
      // Internal same-actor work runs inside the active turn, not as a new call.
      return Promise.resolve().then(fn).then((value) => wireValue(value));
    }
    if (caller && !caller.done && caller.actor !== actorName) {
      const ms = crossActorLatency(caller, actorName, method);
      if (ms > 0) {
        platform.advance(ms);
        callLatencies.push({
          at: platform.now,
          from: caller.actor,
          fromMethod: caller.method,
          to: actorName,
          method,
          ms,
        });
      }
    }
    const frame = {
      id: ++frameSeq,
      actor: actorName,
      method,
      label: `${actorName}.${method}`,
      invoke: fn,
      waiting: null,
      blockedBy: null,
      done: false,
      aborted: false,
      turn: null,
    };
    let resolveFrame;
    let rejectFrame;
    const promise = new Promise((resolve, reject) => {
      resolveFrame = resolve;
      rejectFrame = reject;
    });
    frame.resolve = resolveFrame;
    frame.reject = rejectFrame;
    if (caller && !caller.done && caller.actor !== actorName) {
      const cq = queues.get(caller.actor);
      if (cq && cq.active === caller) {
        caller.waiting = frame;
        scheduleCycleCheck();
      }
    }
    const last = q.pending[q.pending.length - 1] ?? q.active;
    frame.blockedBy = last;
    q.pending.push(frame);
    startNextIfIdle(q);
    return promise.then(
      (value) => {
        if (deadlock) throw deadlock;
        return value;
      },
      (error) => {
        throw deadlock || error;
      },
    );
  }

  async function ensureInstance(frame) {
    const name = frame.actor;
    const actorCtx = name === "center" ? centerCtx : name === "sender" ? senderCtx : null;
    if (!actorCtx) return;
    const cold = Math.max(0, Number(coldStartMs) || 0);
    if (!called[name]) {
      // First activation: the method waits for the cold start before it runs.
      if (cold > 0) platform.advance(cold);
      activations.push({ actor: name, at: platform.now, coldStartMs: cold, first: true });
      called[name] = true;
    } else if (evictBetweenCalls || failedInit.has(name) || forcedEvict.has(name)) {
      // Eviction between any two calls, or after a timed-out init: memory is
      // gone and the next call activates a fresh instance from durable
      // storage. The cold start is paid on the actor's first activation only;
      // later activations are fast, so cross-actor calls stay 5-15 ms.
      failedInit.delete(name);
      forcedEvict.delete(name);
      evictions += 1;
      const at = platform.now;
      if (name === "center") rawCenter = buildCenter();
      else rawSender = buildSender();
      activations.push({ actor: name, at, coldStartMs: 0, first: false, evicted: true });
    }
    await actorCtx.blocked();
  }

  function finishFrame(q, frame, ok, value) {
    if (frame.done) return;
    frame.done = true;
    frame.waiting = null;
    if (q.active === frame) q.active = null;
    for (const other of queues.values()) {
      if (other.active && other.active.waiting === frame) other.active.waiting = null;
      for (const pending of other.pending) {
        if (pending.waiting === frame) pending.waiting = null;
      }
    }
    if (ok) frame.resolve(value);
    else frame.reject(value);
    startNextIfIdle(q);
  }

  function failFrame(q, frame, error, store) {
    if (frame.done) return;
    frame.aborted = true;
    if (frame.turn && store && typeof store.abortTurn === "function") {
      store.abortTurn(frame.turn);
    }
    frame.turn = null;
    finishFrame(q, frame, false, error);
  }

  async function runFrame(q, frame) {
    try {
      await ensureInstance(frame);
    } catch (error) {
      if (error instanceof BlockConcurrencyTimeoutError) failedInit.add(frame.actor);
      failFrame(q, frame, error, null);
      return;
    }
    if (deadlock) {
      failFrame(q, frame, deadlock, null);
      return;
    }
    if (frame.done) return;
    const store =
      frame.actor === "center"
        ? centerCtx.storage
        : frame.actor === "sender"
          ? senderCtx.storage
          : null;
    if (store && typeof store.newTurn === "function") {
      frame.turn = store.newTurn();
    }
    const budget = frame.method === "alarm" ? alarmTimeoutMs : methodTimeoutMs;
    let timeoutId = null;
    if (Number.isFinite(budget) && budget > 0) {
      timeoutId = platform.setTimer(platform.now + budget, () => {
        timeoutId = null;
        const error = actorMethodTimeoutError(frame.method, budget);
        failFrame(q, frame, error, store);
      });
    }
    turnLog.push({
      actor: frame.actor,
      method: frame.method,
      label: frame.label,
      at: platform.now,
      id: frame.id,
    });
    let result;
    try {
      result = await callStore.run(frame, () => frame.invoke());
    } catch (error) {
      if (timeoutId !== null) platform.clearTimer(timeoutId);
      failFrame(q, frame, error, store);
      return;
    }
    if (timeoutId !== null) platform.clearTimer(timeoutId);
    if (frame.done) return;
    if (store && frame.turn) {
      if (frame.turn.dirty && flushDelayMs > 0) {
        platform.advance(flushDelayMs);
        await Promise.resolve();
      }
      if (frame.done) return;
      // The answer is held until the turn's writes are flushed.
      const poisoned = frame.turn.poison ?? null;
      store.commitTurn(frame.turn);
      frame.turn = null;
      if (poisoned) {
        finishFrame(q, frame, false, new ActorOutputGateError(poisoned));
        return;
      }
    }
    try {
      // The platform encodes the answer after the turn's writes flush, so a
      // bad answer still leaves the saved change behind.
      result = wireValue(result);
    } catch (error) {
      if (timeoutId !== null) platform.clearTimer(timeoutId);
      failFrame(q, frame, error, null);
      return;
    }
    finishFrame(q, frame, true, result);
  }

  function startNextIfIdle(q) {
    if (deadlock || q.active) return;
    while (q.pending.length > 0) {
      const frame = q.pending.shift();
      if (frame.done) continue;
      q.active = frame;
      frame.blockedBy = null;
      runFrame(q, frame).catch((error) => failFrame(q, frame, error, null));
      return;
    }
  }

  function queuedActor(name, methods) {
    const target = rawFor(name);
    return new Proxy(target, {
      get(_target, prop) {
        const current = rawFor(name);
        if (typeof prop !== "string") return Reflect.get(current, prop, current);
        const value = Reflect.get(current, prop, current);
        if (prop.startsWith("_") && typeof value === "function") {
          return () => Promise.reject(actorPrivateMethodError(prop));
        }
        if (typeof value !== "function" || !methods.has(prop)) {
          if (typeof value === "function" && !["constructor"].includes(prop)) {
            return () => Promise.reject(actorUnknownMethodError(prop));
          }
          return value;
        }
        return (...args) =>
          invokeCall(name, prop, () => {
            const instance = rawFor(name);
            return instance[prop](...wireArgs(args));
          });
      },
      set(_target, prop, value) {
        const current = rawFor(name);
        return Reflect.set(current, prop, value, current);
      },
    });
  }

  const centerMethods = new Set([
    "health",
    "submit",
    "ask",
    "press",
    "savePress",
    "due",
    "runDue",
    "beginSend",
    "markResult",
    "confirmSound",
    "changes",
    "work",
    "resync",
    "alarm",
    "background",
    "backgroundResult",
  ]);
  const senderMethods = new Set([
    "health",
    "senderCore",
    "hasAlarm",
    "ensureAlarm",
    "noteSupervision",
    "queueSavePress",
    "kick",
    "alarm",
  ]);
  centerStub = createActorStub(
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (typeof prop !== "string") return undefined;
          return (...args) => {
            centerCalls.push(prop);
            return invokeCall("center", prop, async () => {
              if (centerDelayMs) await wait(centerDelayMs);
              return rawCenter[prop](...wireArgs(args));
            });
          };
        },
      },
    ),
    { methods: centerMethods },
  );
  senderStub = createActorStub(
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (typeof prop !== "string") return undefined;
          return (...args) => {
            if (prop === "ensureAlarm" || prop === "noteSupervision") {
              tellLog.push({ at: platform.now, method: prop });
            }
            if (prop === "kick") {
              senderKicks.push(platform.now);
              kickLog.push({ at: platform.now, method: prop });
            }
            return invokeCall("sender", prop, async () => {
              const wiredArgs = wireArgs(args);
              if (prop === "ensureAlarm") {
                const before = await senderCtx.storage.getAlarm();
                const out = await rawSender[prop](...wiredArgs);
                const after = await senderCtx.storage.getAlarm();
                const wasArmed = before !== null && before !== undefined;
                const nowArmed = after !== null && after !== undefined;
                if (!wasArmed && nowArmed) {
                  senderKicks.push(platform.now);
                  kickLog.push({ at: platform.now, method: "ensureAlarm" });
                }
                return out;
              }
              if (senderDelayMs) await wait(senderDelayMs);
              return rawSender[prop](...wiredArgs);
            });
          };
        },
      },
    ),
    { methods: senderMethods },
  );

  platform.setAlarmInvoker((name, method, fn) => {
    if (mutedAlarmActors.has(name)) return Promise.resolve();
    return invokeCall(name, method, () => fn(rawFor(name)));
  });

  const centerActor = queuedActor("center", centerMethods);
  const senderActor = queuedActor("sender", senderMethods);
  platform.register("center", centerActor);
  platform.register("sender", senderActor);
  const rawRunFor = platform.runFor.bind(platform);
  const rawRunUntil = platform.runUntil.bind(platform);
  const throwDeadlock = () => {
    if (deadlock) throw deadlock;
  };
  platform.runFor = async (...args) => {
    const result = await rawRunFor(...args);
    throwDeadlock();
    return result;
  };
  platform.runUntil = async (...args) => {
    const result = await rawRunUntil(...args);
    throwDeadlock();
    return result;
  };
  await centerCtx.blocked();
  await senderCtx.blocked();
  await platform.settle();
  throwDeadlock();

  async function close() {
    platform.stopTimers();
    Date.now = realNow;
    console.warn = realWarn;
    console.log = realLog;
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }

  return {
    platform,
    centerActor,
    senderActor,
    centerCtx,
    senderCtx,
    centerCalls,
    senderKicks,
    senderRuns,
    callLatencies,
    activations,
    turnLog,
    tellLog,
    kickLog,
    warnings,
    setMuted(name, muted = true) {
      if (muted) mutedAlarmActors.add(name);
      else mutedAlarmActors.delete(name);
    },
    restartActor(name) {
      forcedEvict.add(name);
    },
    resetStats() {
      platform.resetCounts();
      centerCalls.length = 0;
      senderKicks.length = 0;
      senderRuns.length = 0;
      callLatencies.length = 0;
      turnLog.length = 0;
      tellLog.length = 0;
      kickLog.length = 0;
    },
    get evictions() {
      return evictions;
    },
    get deadlock() {
      return deadlock;
    },
    get maxSenderOverlap() {
      return maxSenderOverlap;
    },
    get maxCenterOverlap() {
      return maxCenterOverlap;
    },
    close,
  };
}

export function pendingCallback(id, at) {
  const stamp = new Date(at).toISOString();
  return {
    id,
    phone: "+12125550100",
    name: `Callback ${id}`,
    reason: "Callback requested",
    queue_id: "q_intake",
    skill: null,
    source: "caller",
    source_call_id: null,
    scheduled_at: null,
    status: "pending",
    call_id: null,
    agent_id: null,
    disposition: null,
    last_error: null,
    waiting_since: stamp,
    order_since: null,
    next_try_at: null,
    attempts: 0,
    asked_count: 1,
    claimed_at: null,
    offered_agent_id: null,
    offer_expires_at: null,
    skipped_agent_ids: [],
    skipped_until: null,
    created_at: stamp,
    updated_at: stamp,
    started_at: null,
    ended_at: null,
  };
}

export function seedRecords({ callbacks = [], at, settings = {} } = {}) {
  const records = {
    settings: { mode: "demo", softphone: false, ...settings },
    "queue:q_intake": {
      id: "q_intake",
      name: "Intake",
      skill: "intake",
      max_wait_seconds: 600,
    },
  };
  for (const id of callbacks) {
    records[`callback:${id}`] = pendingCallback(id, at);
  }
  return records;
}
