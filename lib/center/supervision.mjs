// Adapter between the Center's saved call records and lib/supervision.mjs.
// Every supervision change saves the call record, the activity row and the
// relay body command in the same Center turn. No network, storage or clock in
// a plan; the sweeper runs on the Sender's due hooks.
import * as S from "../supervision.mjs";
import { supervisionEnabled } from "../access.mjs";
import { relayWanted } from "../transfers.mjs";
import { pendingHistoryRows } from "../history/read.mjs";
import { defaultEnv } from "../env-default.mjs";
import { sendRelayControl } from "../softphone.mjs";
import { waitActor } from "./edge/actor-calls.mjs";
import { appendAudit } from "./audit.mjs";
import { runEnginePlan } from "./lines.mjs";
import { presenceRows, staffRows } from "./transfers.mjs";

const clone = (value) =>
  value === undefined ? undefined : JSON.parse(JSON.stringify(value));
const iso = (ms) => new Date(ms).toISOString();

function refusal(error) {
  return { changes: {}, keys: [], commands: [], result: { ok: false, error } };
}

function sessionView(callId, entry) {
  if (!entry) return null;
  return {
    id: entry.id,
    callId,
    mode: entry.mode,
    state: entry.state,
  };
}

function bodyCommands(call, commands) {
  const out = [];
  for (const cmd of commands ?? []) {
    if (cmd?.t === "body") {
      out.push({
        kind: "relay_control",
        callId: call.id,
        body: relayWanted(call),
      });
    } else if (cmd && typeof cmd === "object") {
      out.push(cmd);
    }
  }
  return out;
}

// Appends audit rows returned by lib/supervision.mjs to a plan outcome so the
// guarded Center save commits the call, the log row and the command together.
export function appendSupervisionRows(state, outcome, rows, now) {
  if (!Array.isArray(rows) || rows.length === 0) return outcome;
  const changes = {};
  const keys = [];
  for (const row of rows) appendAudit(state, changes, keys, row, now);
  return {
    ...outcome,
    changes: { ...(outcome.changes ?? {}), ...changes },
    keys: [...(outcome.keys ?? []), ...keys],
  };
}

const STEP = {
  "supervision.start": (engine, call, event, now) => {
    const supervisorId = event.supervisorId ?? event.actorId ?? null;
    const staff = staffRows(engine);
    const name =
      event.name ?? staff.find((row) => row.agentId === supervisorId)?.name ?? supervisorId;
    const snapshot = engine.snapshot({ view: false });
    return S.startListen(call, staff, {
      supervisorId,
      userId: event.userId ?? supervisorId,
      role: event.role ?? null,
      name,
      now,
      liveCalls: snapshot.calls,
      presence: presenceRows(engine),
    });
  },
  "supervision.mode": (engine, call, event, now) =>
    S.setMode(call, {
      actorId: event.actorId ?? event.supervisorId ?? null,
      sessionId: event.sessionId,
      mode: event.mode,
      targetId: event.targetId ?? null,
      now,
    }),
  "supervision.stop": (engine, call, event, now) =>
    S.stopListen(call, {
      actorId: event.actorId ?? event.supervisorId ?? null,
      sessionId: event.sessionId,
      socket: event.socket,
      reason: event.reason ?? "left",
      now,
    }),
  "supervision.reap": (engine, call, event, now) =>
    S.reapSupervision(call, {
      now,
      ...(event.connectedSockets !== undefined
        ? { connectedSockets: event.connectedSockets }
        : {}),
    }),
};

function runSupervisionPlan(type) {
  const listening = type === "supervision.start" || type === "supervision.mode";
  return (state, event, now) => {
    if (listening && !supervisionEnabled()) return refusal("off");
    const callId = event?.callId ?? null;
    if (!callId) return refusal("stale");
    let logRows = [];
    const turn = runEnginePlan(state, now, type, event, (engine) => {
      const existing = engine.callById(callId);
      if (!existing) return { ok: false, error: "not_staffed" };
      const result = STEP[type](engine, clone(existing), event, now);
      if (!result) return { ok: false, error: "stale" };
      if (result.ok === false) {
        if (type === "supervision.start" && result.error === "already" && result.session) {
          return {
            ok: true,
            existing: true,
            callId,
            session: sessionView(callId, result.session),
          };
        }
        return { ok: false, error: result.error ?? "stale" };
      }
      engine.replaceRecords({ calls: [result.call] });
      logRows = result.log ?? [];
      const out = {
        ok: true,
        callId: result.call.id,
        commands: bodyCommands(result.call, result.commands),
        events: [],
        notices: result.notices ?? [],
      };
      if (type === "supervision.start") {
        const supervisorId = event.supervisorId ?? event.actorId ?? null;
        const entry = [...(result.call.supervision ?? [])]
          .reverse()
          .find((item) => item?.supervisor_id === supervisorId);
        out.session = sessionView(result.call.id, entry);
      }
      if (type === "supervision.mode") {
        const entry = (result.call.supervision ?? []).find((item) => item?.id === event.sessionId);
        out.session = sessionView(result.call.id, entry);
      }
      return out;
    });
    if (turn.result?.ok === true && logRows.length) {
      return appendSupervisionRows(state, turn, logRows, now);
    }
    return turn;
  };
}

function reconcilePlan(state, event, now) {
  const calls = Object.entries(state)
    .filter(([key, value]) => key.startsWith("call:") && value && typeof value === "object")
    .map(([, value]) => value);
  const outcome = S.reconcileLog(calls, event.openRows ?? [], { now });
  const rows = outcome.log ?? [];
  if (rows.length === 0) {
    return { changes: {}, keys: [], commands: [], result: { ok: true, added: 0 } };
  }
  const changes = {};
  const keys = [];
  for (const row of rows) appendAudit(state, changes, keys, row, now);
  return {
    changes,
    keys,
    commands: [],
    result: { ok: true, added: rows.length },
  };
}

export function supervisionPlans() {
  const plans = {};
  for (const type of Object.keys(STEP)) plans[type] = runSupervisionPlan(type);
  plans["supervision.reconcile"] = reconcilePlan;
  return plans;
}

// Relay events for a supervisor id belong to supervision before transfers or
// the engine see them. Returns null when the user has no supervision entry.
export function relaySupervisionTurn(engine, event, now) {
  const callId = event?.callId ?? event?.room ?? null;
  const name = event?.event ?? event?.type ?? null;
  if (!callId || !name) return null;
  const call = engine.callById(callId);
  if (!call) return null;
  const userId = event.user ?? event.userId ?? null;
  if (!userId) return null;
  const entries = Array.isArray(call.supervision) ? call.supervision : [];
  const entry = entries.find((item) => item?.supervisor_id === userId);
  if (!entry) return null;
  const at = event.at ?? now;
  let result = null;
  if (name === "staff_connected") {
    result = S.onSocketConnected(clone(call), {
      supervisorId: userId,
      sessionId: entry.id,
      socket: event.socket ?? null,
      at,
      now,
    });
  } else if (name === "staff_lost") {
    result = S.onSocketLost(clone(call), {
      supervisorId: userId,
      socket: event.socket ?? null,
      at,
      now,
    });
  } else if (name === "user_live") {
    result = S.onUserLive(clone(call), { supervisorId: userId, v: event.v, now });
  } else if (name === "confirm_timeout") {
    result = S.onConfirmTimeout(clone(call), { supervisorId: userId, v: event.v, now });
  } else {
    return null;
  }
  if (!result || result.ok === false) {
    return {
      ok: true,
      ignored: true,
      callId,
      commands: [],
      events: [],
      notices: [],
      log: [],
    };
  }
  engine.replaceRecords({ calls: [result.call] });
  return {
    ok: true,
    callId: result.call.id,
    commands: bodyCommands(result.call, result.commands),
    events: [],
    notices: result.notices ?? [],
    log: result.log ?? [],
  };
}

function supervisionAuditRow(row) {
  const audit = row?.audit ?? row;
  return (
    audit &&
    typeof audit.action === "string" &&
    audit.action.startsWith("supervision.")
  );
}

function mergeOpenRows(stored, pending) {
  const byId = new Map();
  const out = [];
  for (const row of [...(stored ?? []), ...(pending ?? [])]) {
    if (!supervisionAuditRow(row)) continue;
    const id = row?.id ?? null;
    if (id && byId.has(id)) {
      const index = byId.get(id);
      out[index] = row;
      continue;
    }
    if (id) byId.set(id, out.length);
    out.push(row);
  }
  return out;
}

function dueStarting(call, now, timeoutMs) {
  for (const entry of Array.isArray(call?.supervision) ? call.supervision : []) {
    if (!entry || entry.state !== "starting") continue;
    const started = S.msOf(entry.started_at);
    if (started != null && now - started > timeoutMs) return true;
  }
  return false;
}

function socketsFromReply(reply) {
  const body = reply?.body && typeof reply.body === "object" ? reply.body : null;
  if (body && Array.isArray(body.sockets)) return body.sockets;
  return Array.isArray(reply?.sockets) ? reply.sockets : null;
}

// Reads the relay's current socket list from a control reply. The probe sends
// an intentionally stale v (0): the relay ignores the body and returns its
// state plus sockets, so nothing in the room changes. Hosted actors reach the
// room through the ROOMS binding (one actor-calls module); the signed HTTP
// control call remains only for a build with no ROOMS binding.
export function relaySocketProbe({
  env = defaultEnv(),
  send = sendRelayControl,
  rooms = null,
  from = "sender",
} = {}) {
  return async (callId) => {
    const room = String(callId);
    const reply = rooms
      ? await waitActor({
          from,
          to: "room",
          binding: rooms,
          name: room,
          method: "applyControl",
          args: [{ v: 0 }],
        })
      : await send({ room: callId, body: { v: 0 }, env });
    return socketsFromReply(reply);
  };
}

// Sender due(now) hook: probes the relay control reply for current sockets,
// reaps stale starting/relay-lost sessions and closes audit rows left open by
// a crash. Network happens here, never inside a Center turn.
export function createSupervisionSweeper({
  center,
  historyStore = null,
  probeSockets = null,
  readRecords = null,
  clock = Date.now,
  intervalMs = 60000,
  startTimeoutMs = S.START_TIMEOUT_MS,
  logger = console,
  state = null,
  saveState = null,
} = {}) {
  if (!center || typeof center.submit !== "function") {
    throw new TypeError("createSupervisionSweeper needs a center with submit");
  }
  const st =
    state && typeof state === "object"
      ? state
      : { dirty: false, knownWork: false, nextSweepAt: null, lastFullSweepAt: null };
  if (typeof st.dirty !== "boolean") st.dirty = false;
  if (typeof st.knownWork !== "boolean") st.knownWork = false;
  if (st.nextSweepAt === undefined) st.nextSweepAt = null;
  if (st.lastFullSweepAt === undefined) st.lastFullSweepAt = null;
  const hasDurableState = Boolean(state && typeof state === "object");
  const canSaveState = hasDurableState && typeof saveState === "function";
  let running = null;

  // Hosted Sender has no records copy: it learns about supervision work from
  // the Center's small answer and then wakes for the next sweep, not every
  // second while idle or while rows are deferred. When durable state is
  // passed, the dirty flag, work hint and next sweep survive actor eviction.
  const hasSyncRead =
    typeof readRecords === "function" || typeof center.read === "function";

  async function save() {
    if (!canSaveState) return;
    await saveState();
  }

  function quiet() {
    return { reaped: [], probed: 0, reconciled: 0 };
  }

  function hostedDueReady(now) {
    if (!hasDurableState) return true;
    if (st.dirty === true) return true;
    if (st.knownWork !== true) return false;
    const raw = st.nextSweepAt;
    if (raw === null || raw === undefined) return false;
    const at = Number(raw);
    if (!Number.isFinite(at)) return false;
    return now >= at;
  }

  function read() {
    if (typeof readRecords === "function") return readRecords() ?? {};
    if (typeof center.read === "function") return center.read() ?? {};
    return {};
  }

  function callsWithSupervision(records) {
    return Object.entries(records ?? {})
      .filter(([key, value]) =>
        key.startsWith("call:") &&
        value &&
        typeof value === "object" &&
        Array.isArray(value.supervision) &&
        value.supervision.length > 0,
      )
      .map(([, value]) => value);
  }

  async function load() {
    if (hasSyncRead) {
      const records = read();
      return {
        calls: callsWithSupervision(records),
        pending: pendingHistoryRows(records).filter(supervisionAuditRow),
      };
    }
    if (typeof center.ask === "function") {
      const answer = await center.ask("supervisionSweep", {});
      return {
        calls: Array.isArray(answer?.calls) ? answer.calls : [],
        pending: Array.isArray(answer?.pending) ? answer.pending : [],
      };
    }
    return { calls: [], pending: [] };
  }

  function hasWork(nowArg) {
    if (!hasSyncRead) return Boolean(st.knownWork || st.dirty);
    const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Number(clock());
    const records = read();
    if (callsWithSupervision(records).length > 0) return true;
    if (dueStarting(records, now)) return true;
    for (const row of pendingHistoryRows(records)) {
      if (supervisionAuditRow(row)) return true;
    }
    return false;
  }

  function nextAt(nowArg) {
    if (hasSyncRead) return null;
    if (st.dirty) return null;
    if (!st.knownWork) return null;
    const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Number(clock());
    const raw = st.nextSweepAt;
    if (raw === null || raw === undefined) return null;
    const at = Number(raw);
    if (!Number.isFinite(at)) return null;
    return Math.max(now + 1000, at);
  }

  function scheduleNext(calls, pending, now) {
    if (hasSyncRead) return;
    if (calls.length === 0 && pending.length === 0) {
      st.knownWork = false;
      st.nextSweepAt = null;
      return;
    }
    st.knownWork = true;
    const fullBase =
      typeof st.lastFullSweepAt === "number" && Number.isFinite(st.lastFullSweepAt)
        ? st.lastFullSweepAt
        : now;
    let at = Math.max(now + 1000, fullBase + intervalMs);
    for (const call of calls) {
      for (const entry of Array.isArray(call?.supervision) ? call.supervision : []) {
        if (entry?.state !== "starting") continue;
        const started = S.msOf(entry.started_at);
        if (started === null || started === undefined) continue;
        const dueAt = started + startTimeoutMs;
        at = Math.min(at, dueAt <= now ? now + 1000 : dueAt);
      }
    }
    st.nextSweepAt = at;
  }

  async function due(nowArg) {
    const now = Number.isFinite(Number(nowArg)) ? Number(nowArg) : Number(clock());
    if (running) return running;
    // Local sweeps read records directly; hosted sweeps ask the Center only
    // when a Center change marked work dirty or the durable next sweep is due.
    if (hasSyncRead && !hasWork(now)) return quiet();
    if (!hasSyncRead && !hostedDueReady(now)) return quiet();
    running = (async () => {
      const summary = { reaped: [], probed: 0, reconciled: 0 };
      try {
        const { calls, pending } = await load();
        const full =
          st.lastFullSweepAt == null || now - st.lastFullSweepAt >= intervalMs || st.dirty;
        for (const call of calls) {
          const entries = Array.isArray(call.supervision) ? call.supervision : [];
          const hasActive = entries.some((entry) => entry?.state === "active");
          const staleStarting = dueStarting(call, now, startTimeoutMs);
          if (!full && !staleStarting) continue;
          if (!full && hasActive && !staleStarting) continue;
          let connectedSockets;
          let probed = false;
          if (full && hasActive && typeof probeSockets === "function") {
            try {
              const sockets = await probeSockets(call.id);
              if (Array.isArray(sockets)) {
                connectedSockets = sockets;
                probed = true;
                summary.probed += 1;
              }
            } catch (error) {
              logger?.warn?.("supervision_socket_probe_failed", {
                callId: call.id ?? null,
                code: error?.code ?? null,
                status: error?.status ?? 0,
              });
            }
          }
          const event = { type: "supervision.reap", internal: true, callId: call.id };
          if (probed) event.connectedSockets = connectedSockets;
          const turn = await center.submit(event);
          if (turn?.result?.ok !== false) summary.reaped.push(call.id);
        }
        if (full) {
          if (calls.length > 0 || pending.length > 0) {
            let stored = [];
            if (historyStore && typeof historyStore.readAudits === "function") {
              try {
                const rows = await historyStore.readAudits();
                if (Array.isArray(rows)) stored = rows;
              } catch (error) {
                logger?.warn?.("supervision_audit_read_failed", {
                  code: error?.code ?? null,
                  status: error?.status ?? 0,
                });
              }
            }
            const openRows = mergeOpenRows(stored, pending);
            if (openRows.some((row) => (row.audit ?? row).action === "supervision.started")) {
              const turn = await center.submit({
                type: "supervision.reconcile",
                internal: true,
                openRows: clone(openRows),
              });
              summary.reconciled = Number(turn?.result?.added ?? 0);
            }
          }
          st.lastFullSweepAt = now;
          st.dirty = false;
        }
        scheduleNext(calls, pending, now);
        await save();
      } finally {
        running = null;
      }
      return summary;
    })();
    return running;
  }

  return { due, hasWork, nextAt, sweep: due };
}
