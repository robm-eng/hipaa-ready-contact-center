import {
  DONE_PHASES,
  addCommands,
  beginSend as beginOutboxSend,
  commandKey,
  dueCommands,
  expireCommands,
  failureFollowUps,
  isUnsentCommand,
  markResult as markOutboxResult,
  staleAtMostOnceChanges,
  unsentCommands,
} from "./outbox.mjs";
import { createDialPacer, dialAccountId } from "./dial-checks.mjs";
import { reconcileCallWaits } from "../history/waits.mjs";
import { appendShiftRows } from "../history/shifts.mjs";
import { staffForChangedRecords } from "./change-staff.mjs";

const DEFAULT_DEDUPE_MS = 10 * 60 * 1000;
const DEDUPE_PREFIX = "dedupe:";
const SESSION_PREFIX = "session:";
const SESSION_KEEP_MS = 24 * 60 * 60 * 1000;
const CHANGES_LIMIT = 500;

function newEpoch() {
  try {
    if (globalThis.crypto && typeof globalThis.crypto.randomUUID === "function") {
      return globalThis.crypto.randomUUID();
    }
  } catch {
    /* fall through to a local id */
  }
  return `ep_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

// Shallow copy of the full record set for a turn. Object spread on a
// dictionary-shaped object with thousands of records is much slower than a
// key loop on V8, and this runs on every turn.
function shallowCopyRecords(records) {
  const copy = {};
  const keys = Object.keys(records);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    copy[key] = records[key];
  }
  return copy;
}

// Stable JSON so a plan returning an equal record with keys in another
// order is not treated as a change.
function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const keys = Object.keys(value).sort();
  return `{${keys
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

function unknownEventError(event) {
  return Object.assign(new Error(`unknown event: ${event?.type ?? ""}`), {
    code: "CENTER_UNKNOWN_EVENT",
    status: 400,
  });
}

function storeUnavailableError(cause) {
  return Object.assign(new Error("center store unavailable"), {
    code: "CENTER_STORE_UNAVAILABLE",
    status: 503,
    cause,
  });
}

function hasRecord(records, key) {
  return (
    Object.prototype.hasOwnProperty.call(records, key) &&
    records[key] !== undefined &&
    records[key] !== null
  );
}

function supervisionAuditRecord(row) {
  const audit = row?.audit ?? row;
  return (
    audit &&
    typeof audit === "object" &&
    typeof audit.action === "string" &&
    audit.action.startsWith("supervision.")
  );
}

// The Sender sweeper only needs a signal when supervision work appears, moves
// or clears, not for every other change on a supervised call.
function supervisionWorkChanged(key, before, after) {
  if (typeof key !== "string") return false;
  if (key.startsWith("call:")) {
    const beforeList = Array.isArray(before?.supervision) ? before.supervision : [];
    const afterList = Array.isArray(after?.supervision) ? after.supervision : [];
    if (beforeList.length === 0 && afterList.length === 0) return false;
    return stableStringify(beforeList) !== stableStringify(afterList);
  }
  if (key.startsWith("history:") || key.startsWith("access:audit:")) {
    const beforeAudit = supervisionAuditRecord(before);
    const afterAudit = supervisionAuditRecord(after);
    if (!beforeAudit && !afterAudit) return false;
    if (beforeAudit !== afterAudit) return true;
    return stableStringify(before) !== stableStringify(after);
  }
  return false;
}

function applyChanges(records, changes) {
  if (changes === undefined || changes === null) return;
  if (typeof changes !== "object" || Array.isArray(changes)) {
    throw new TypeError("changes must be an object of record key to value or null");
  }
  for (const [key, value] of Object.entries(changes)) {
    if (typeof key !== "string" || !key) {
      throw new TypeError("record keys must be non-empty strings");
    }
    if (value === undefined) {
      throw new TypeError(`record ${key} is undefined; use null to delete`);
    }
    if (value === null) delete records[key];
    else records[key] = value;
  }
}

// One funnel for every saving turn (submit, due, markResult): line waits are
// compared on the changed call records just before the final diff. A failure
// in waits must never fail the turn.
function keepCallWaits(previous, next, key, now, lineName) {
  try {
    const value = next[key];
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    if (key.startsWith("call:")) {
      const updated = reconcileCallWaits(previous[key], value, now, lineName);
      if (updated) next[key] = updated;
      return;
    }
    if (key.startsWith("history:")) {
      const call = value.call;
      if (!call || typeof call !== "object" || Array.isArray(call)) return;
      const id = value.id ?? call.id ?? key.slice("history:".length);
      const beforeCall =
        previous[key]?.call && typeof previous[key].call === "object"
          ? previous[key].call
          : previous[`call:${id}`];
      const updated = reconcileCallWaits(beforeCall, call, now, lineName);
      if (updated) next[key] = { ...value, call: updated };
    }
  } catch {
    // Keeping a turn and its saved changes is more important than waits.
  }
}

// Compares only the records the plan reported (or, for the engine, the ones it
// holds) against the previous state.
function diffKeys(previous, next, keys, now, { skipShifts = false } = {}) {
  const lineName = (lineId) => {
    if (!lineId || typeof lineId !== "string") return null;
    const row = next[`queue:${lineId}`] ?? previous[`queue:${lineId}`];
    const name = row && typeof row === "object" ? row.name ?? row.label ?? row.title : null;
    return typeof name === "string" && name !== "" ? name : null;
  };
  const changed = {};
  for (const key of keys) {
    const hasNext = hasRecord(next, key);
    const hasPrevious = hasRecord(previous, key);
    if (!hasNext) {
      if (hasPrevious) changed[key] = null;
      continue;
    }
    keepCallWaits(previous, next, key, now, lineName);
    if (!hasPrevious || stableStringify(previous[key]) !== stableStringify(next[key])) {
      changed[key] = cloneJson(next[key]);
    }
  }
  if (!skipShifts) try {
    const shifts = appendShiftRows(previous, next, keys, now);
    for (const [key, row] of Object.entries(shifts)) changed[key] = cloneJson(row);
  } catch {
    // A failure in shift rows must never fail a call turn.
  }
  return changed;
}

function relaySpec(spec) {
  const kind = spec.kind ?? (spec.body !== undefined ? "relay_control" : "command");
  return kind === "relay_control" || kind === "relay_warm";
}

// Stamps v for relay sound bodies and adds command rows to the turn state.
// v is made only here: max(stored relay_version + 2, now + 1, last sent + 1).
function addTurnCommands(records, rawCommands, now) {
  if (!rawCommands || rawCommands.length === 0) return { commandIds: [], touched: [] };
  const specs = [];
  const touched = [];
  for (const raw of rawCommands) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new TypeError("commands must be objects");
    }
    const spec = cloneJson(raw);
    if (relaySpec(spec)) {
      if (!spec.callId) throw new TypeError("a relay body command needs callId");
      const body = spec.body;
      if (!body || typeof body !== "object" || Array.isArray(body)) {
        throw new TypeError("a relay body command needs an object body");
      }
      const meta = {
        schema: 1,
        outboxSeq: 0,
        ...(records.meta ?? {}),
      };
      const callKey = `call:${spec.callId}`;
      const call = records[callKey];
      const stored = Number(call?.relay_version ?? 0);
      const lastSent = Math.max(
        Number(meta.relay?.[spec.callId] ?? 0),
        Number(meta.relayFloor ?? 0),
      );
      const v = Math.max(stored + 2, now + 1, lastSent + 1);
      spec.body = { ...body, v };
      spec.v = v;
      if (call) {
        records[callKey] = { ...call, relay_version: v };
        touched.push(callKey);
      }
      records.meta = {
        ...meta,
        relay: { ...(meta.relay ?? {}), [spec.callId]: v },
      };
    }
    specs.push(spec);
  }

  const added = addCommands(records, specs, now);
  applyChanges(records, added.changes);
  // The saved row id is the Telnyx command_id (design section 6). Keep the
  // engine's speech and stream identity in step with that saved id so a
  // webhook or acceptance event matches the same attempt.
  for (let index = 0; index < added.commands.length; index += 1) {
    const row = records[commandKey(added.commands[index].id)];
    const params = row?.params;
    if (!row || row.kind !== "command" || !params || typeof params !== "object") continue;
    const type = row.command ?? params.type;
    const callId = params.sessionId ?? row.callId ?? null;
    const callKey = callId ? `call:${callId}` : null;
    const call = callKey ? records[callKey] : null;
    if (type === "speak") {
      const oldId = params.speechId ?? params.commandId ?? null;
      params.speechId = row.id;
      params.commandId = row.id;
      if (params.clientState && typeof params.clientState === "object") {
        if (params.clientState.speechId !== undefined || params.clientState.role === "speak") {
          params.clientState = { ...params.clientState, speechId: row.id };
        }
      }
      if (call && callKey && call.caller_speech && oldId && call.caller_speech.id === oldId) {
        records[callKey] = {
          ...call,
          caller_speech: { ...call.caller_speech, id: row.id },
        };
        touched.push(callKey);
      }
    } else if (type === "stream_start") {
      const oldId = params.commandId ?? null;
      params.commandId = row.id;
      if (call && callKey && call.stream_command_id && call.stream_command_id === oldId) {
        records[callKey] = { ...call, stream_command_id: row.id };
        touched.push(callKey);
      }
    }
  }
  const meta = { schema: 1, ...(records.meta ?? {}) };
  records.meta = { ...meta, outboxSeq: added.nextSeq };
  touched.push(...Object.keys(added.changes), "meta");
  return { commandIds: added.commands.map((row) => row.id), touched };
}

function sessionEndedAt(row) {
  if (!row || typeof row !== "object") return null;
  const times = [];
  for (const field of ["revoked_at", "expires_at"]) {
    const value = row[field];
    if (typeof value !== "string" || value === "") continue;
    const at = Date.parse(value);
    if (Number.isFinite(at)) times.push(at);
  }
  if (times.length === 0) return null;
  return Math.min(...times);
}

function waitingCallIds(records) {
  const ids = new Set();
  for (const [key, row] of Object.entries(records)) {
    if (!key.startsWith("cmd:") || !row || typeof row !== "object") continue;
    if (!isUnsentCommand(row)) continue;
    if (row.callId != null) ids.add(row.callId);
    if (row.params?.sessionId != null) ids.add(row.params.sessionId);
    if (row.command?.sessionId != null) ids.add(row.command.sessionId);
  }
  return ids;
}

// A finished call keeps its last relay number until every row for it is sent.
// The highest removed number becomes a floor so a later sound body never gets
// a lower v than one already sent.
function pruneRelayMeta(working) {
  const meta = working.meta;
  const relay = meta?.relay;
  if (!relay || typeof relay !== "object" || Array.isArray(relay)) return null;
  const candidates = Object.entries(relay).filter(
    ([callId]) => Boolean(working[`history:${callId}`]) && !working[`call:${callId}`],
  );
  if (candidates.length === 0) return null;
  const waiting = waitingCallIds(working);
  let nextRelay = null;
  let floor = Number(meta.relayFloor ?? 0);
  if (!Number.isFinite(floor)) floor = 0;
  let removed = false;
  for (const [callId, value] of candidates) {
    if (waiting.has(callId)) continue;
    if (!nextRelay) nextRelay = { ...relay };
    delete nextRelay[callId];
    const sent = Number(value);
    if (Number.isFinite(sent) && sent > floor) floor = sent;
    removed = true;
  }
  if (!removed) return null;
  const nextMeta = { ...meta, relay: nextRelay };
  if (floor > 0) nextMeta.relayFloor = floor;
  working.meta = nextMeta;
  return nextMeta;
}

// Removes expired dedupe rows, finished command rows and sessions ended more
// than a day ago from the turn copy, and drops finished calls from meta.relay.
// Only called on turns that already save.
function pruneOldRows(working, previous, reported, now) {
  const removed = [];
  for (const key in previous) {
    const first = key.charCodeAt(0);
    if (first === 99) {
      if (!key.startsWith("cmd:")) continue;
      if (reported.has(key)) continue;
      const row = previous[key];
      if (row && DONE_PHASES.has(row.phase)) {
        delete working[key];
        removed.push(key);
      }
    } else if (first === 100) {
      if (!key.startsWith(DEDUPE_PREFIX)) continue;
      if (reported.has(key)) continue;
      const row = previous[key];
      if (row && now >= Number(row.expiresAt ?? 0)) {
        delete working[key];
        removed.push(key);
      }
    } else if (first === 115) {
      if (!key.startsWith(SESSION_PREFIX)) continue;
      if (reported.has(key)) continue;
      const row = previous[key];
      const endedAt = sessionEndedAt(row);
      if (endedAt !== null && now - endedAt >= SESSION_KEEP_MS) {
        delete working[key];
        removed.push(key);
      }
    }
  }
  const meta = pruneRelayMeta(working);
  return { removed, meta };
}

function validatePlans(plans) {
  if (!plans || typeof plans !== "object" || Array.isArray(plans)) {
    throw new TypeError("plans must be an object keyed by event type");
  }
  for (const [type, plan] of Object.entries(plans)) {
    if (typeof plan !== "function") {
      throw new TypeError(`plan for ${type} must be a function`);
    }
  }
}

// Applies Center follow-up events to a working record copy and reports every
// record they touched. Plans run synchronously like every Center plan.
function applyFollowUps(working, followUps, now, plans, reported) {
  const followUpCommands = [];
  for (const rawEvent of followUps) {
    if (!rawEvent || typeof rawEvent !== "object" || Array.isArray(rawEvent)) {
      throw new TypeError("follow-up events must be objects");
    }
    const event = cloneJson(rawEvent);
    // Follow-ups are facts produced by Center from a saved command's result,
    // never input from a person; the guard must see them as internal.
    Object.defineProperty(event, "internal", { value: true, enumerable: false });
    const plan = plans[event.type];
    if (typeof plan !== "function") throw unknownEventError(event);
    const result = plan(working, event, now);
    if (typeof result?.then === "function") {
      throw new TypeError("event plans must be synchronous");
    }
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      throw new TypeError("an event plan must return {changes, keys, commands, result}");
    }
    if (result.changes !== undefined && result.changes !== null) {
      applyChanges(working, result.changes);
      for (const changedKey of Object.keys(result.changes)) reported.add(changedKey);
    }
    if (result.keys !== undefined) {
      if (!Array.isArray(result.keys)) {
        throw new TypeError("a plan keys field must be an array of record keys");
      }
      for (const changedKey of result.keys) {
        if (typeof changedKey !== "string" || !changedKey) {
          throw new TypeError("record keys must be non-empty strings");
        }
        reported.add(changedKey);
      }
    }
    if (Array.isArray(result.commands)) followUpCommands.push(...result.commands);
  }
  if (followUpCommands.length > 0) {
    const added = addTurnCommands(working, followUpCommands, now);
    for (const changedKey of added.touched) reported.add(changedKey);
  }
}

function dtmfRepeatRefused(records, row) {
  if (Number(row?.attempts ?? 0) < 1) return false;
  const params = row?.params ?? {};
  if ((row?.command ?? params.type) !== "dtmf") return false;
  if (typeof params.callState !== "string" || !params.callState) return false;
  const callId = params.sessionId ?? row.callId ?? null;
  if (!callId) return false;
  const call = records[`call:${callId}`];
  return !call || call.state !== params.callState;
}

export async function openCenter({
  store,
  plans = {},
  clock = Date.now,
  dedupeMs = DEFAULT_DEDUPE_MS,
  dialPacer = createDialPacer(),
  deriveSoftphone = null,
} = {}) {
  if (!store || typeof store.load !== "function" || typeof store.commit !== "function") {
    throw new TypeError("openCenter needs a store with load and commit");
  }
  validatePlans(plans);
  if (!Number.isFinite(dedupeMs) || dedupeMs <= 0) {
    throw new TypeError("dedupeMs must be a positive number");
  }
  if (!dialPacer || typeof dialPacer.take !== "function") {
    throw new TypeError("dialPacer must expose take(accountId, now)");
  }
  if (deriveSoftphone !== null && typeof deriveSoftphone !== "function") {
    throw new TypeError("deriveSoftphone must be a function");
  }
  function applyDerivedSoftphone(records) {
    if (typeof deriveSoftphone !== "function") return records;
    if (!records || typeof records !== "object") return records;
    const settings = records.settings;
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) return records;
    let value = false;
    try {
      value = Boolean(deriveSoftphone());
    } catch {
      value = false;
    }
    if (settings.softphone === value) return records;
    records.settings = { ...settings, softphone: value };
    return records;
  }
  function stripStoredSoftphone(changed) {
    if (typeof deriveSoftphone !== "function") return changed;
    if (!changed || typeof changed !== "object" || !Object.hasOwn(changed, "settings")) {
      return changed;
    }
    const settings = changed.settings;
    if (!settings || typeof settings !== "object" || Array.isArray(settings)) return changed;
    if (!Object.hasOwn(settings, "softphone")) return changed;
    const { softphone: _softphone, ...rest } = settings;
    return { ...changed, settings: rest };
  }
  let epoch = newEpoch();
  // Ring of the last saved versions: {version, type, records, removed}.
  // A client that knows its version and epoch can be brought up to date with
  // just the changed records instead of the whole record set.
  let ring = [];
  let current = null;
  // One unsaved press decided in memory (browser Answer). Every next writing
  // turn saves it first; changes/versions stay on the saved records only.
  let pending = null;
  let expiredPending = null;
  const PENDING_PRESS_MAX_AGE_MS = 60_000;

  function pendingExpired() {
    if (!pending) return false;
    let now = Number(clock());
    if (!Number.isFinite(now)) return false;
    return now - Number(pending.at ?? now) >= PENDING_PRESS_MAX_AGE_MS;
  }

  function expirePending() {
    if (!pendingExpired()) return null;
    const item = pending;
    pending = null;
    expiredPending = item;
    return item;
  }

  async function noteExpiredPending() {
    const item = expiredPending;
    if (!item) return;
    expiredPending = null;
    try {
      console.warn("pending_press_dropped reason=expired");
    } catch {
      /* logging never blocks the Center */
    }
    if (!item.agentId) return;
    try {
      await runTurn({
        type: "call.answerNotSaved",
        agentId: item.agentId,
        callId: item.callId ?? null,
        internal: true,
      });
    } catch {
      /* the page still corrects itself from saved state */
    }
  }

  function effectiveRecords() {
    applyDerivedSoftphone(current.records);
    expirePending();
    if (!pending) return current.records;
    const merged = shallowCopyRecords(current.records);
    for (const [key, value] of Object.entries(pending.changed)) {
      if (value === null) delete merged[key];
      else merged[key] = value;
    }
    return merged;
  }

  async function flushPending() {
    await noteExpiredPending();
    if (!pending) return { ok: true, saved: false, version: current.version };
    const expired = expirePending();
    if (expired) {
      await noteExpiredPending();
      return { ok: true, saved: false, expired: true, version: current.version };
    }
    const item = pending;
    try {
      const nextVersion = await commitOrReload(item.changed, current.version, {
        type: item.type,
      });
      if (pending === item) pending = null;
      return { ok: true, saved: true, version: nextVersion };
    } catch (error) {
      return { ok: false, saved: false, retry: true, error };
    }
  }

  async function flushPendingOrThrow() {
    await noteExpiredPending();
    if (!pending) return;
    const flushed = await flushPending();
    if (!flushed.ok) throw storeUnavailableError(flushed.error);
  }

  function installLoaded(loadedRecords) {
    current = {
      version: Number(loadedRecords?.version ?? 0),
      records: cloneJson(loadedRecords?.records ?? {}),
    };
    applyDerivedSoftphone(current.records);
    ring = [];
    epoch = newEpoch();
    return current;
  }

  installLoaded(await store.load());
  let needsReload = false;
  let tail = Promise.resolve();
  const listeners = new Set();

  function notify(change) {
    for (const listener of [...listeners]) {
      try {
        listener(change);
      } catch {
        // A listener can never break a saved turn.
      }
    }
  }

  async function reloadOrRefuse() {
    try {
      installLoaded(await store.load());
      needsReload = false;
    } catch (error) {
      needsReload = true;
      throw storeUnavailableError(error);
    }
  }

  // One commit path for every turn. On error, reload from the store (a timeout
  // may still have landed) so the next turn sees the real version and records.
  async function commitOrReload(changed, expectedVersion, change = {}) {
    const stripped = stripStoredSoftphone(changed);
    const durableChanged = {};
    for (const [key, value] of Object.entries(stripped)) {
      const previous = current.records[key];
      const hadPrevious = hasRecord(current.records, key);
      if (value === null) {
        if (hadPrevious) durableChanged[key] = null;
        continue;
      }
      const hadDerived = previous !== undefined && previous !== null;
      if (hadDerived && stableStringify(previous) === stableStringify(value)) continue;
      durableChanged[key] = value;
    }
    if (Object.keys(durableChanged).length === 0) return current.version;
    let saved;
    try {
      saved = await store.commit(durableChanged, { expectedVersion });
    } catch (error) {
      try {
        installLoaded(await store.load());
        needsReload = false;
      } catch {
        needsReload = true;
      }
      throw error;
    }
    const nextVersion = Number(saved?.version ?? expectedVersion);
    // Update the committed record set in place: only the changed records are
    // replaced or deleted and each saved value is cloned once below. Readers
    // get clones (read/changes) or the read-only records() view, never a
    // mutable snapshot to keep.
    const nextRecords = current.records;
    const changedRecords = {};
    const removed = [];
    const staffEntries = [];
    let supervisionChanged = false;
    for (const [key, value] of Object.entries(durableChanged)) {
      const before = nextRecords[key] ?? null;
      let after = null;
      if (value === null) {
        delete nextRecords[key];
        removed.push(key);
        staffEntries.push({ key, before, after: null });
      } else {
        const stored = cloneJson(value);
        nextRecords[key] = stored;
        changedRecords[key] = stored;
        after = stored;
        staffEntries.push({ key, before, after: stored });
      }
      if (!supervisionChanged && supervisionWorkChanged(key, before, after)) {
        supervisionChanged = true;
      }
    }
    current = { version: nextVersion, records: nextRecords };
    applyDerivedSoftphone(current.records);
    ring.push({ version: nextVersion, type: change.type ?? null, records: changedRecords, removed });
    if (ring.length > CHANGES_LIMIT) ring.splice(0, ring.length - CHANGES_LIMIT);
    const notice = staffForChangedRecords(staffEntries);
    const savedChange = { version: nextVersion, ...change };
    // Internal routing metadata stays non-enumerable so existing subscribers
    // (and the client subscribe deep-equal contract) see the same change shape.
    Object.defineProperty(savedChange, "noticeStaff", { value: notice.staff, enumerable: false });
    Object.defineProperty(savedChange, "noticeAll", { value: notice.allStaff, enumerable: false });
    Object.defineProperty(savedChange, "supervisionChanged", {
      value: supervisionChanged,
      enumerable: false,
    });
    notify(savedChange);
    return nextVersion;
  }

  function changesSince(sinceArg, epochArg) {
    const since = Number(sinceArg);
    const sameEpoch = epochArg === epoch;
    const canIncrement =
      sameEpoch &&
      Number.isFinite(since) &&
      since >= 0 &&
      since <= current.version &&
      (since === current.version || (ring.length > 0 && since >= ring[0].version - 1));
    if (!canIncrement) {
      const lastType = ring.length > 0 ? ring[ring.length - 1].type : null;
      const records = cloneJson(current.records);
      return {
        version: current.version,
        epoch,
        full: true,
        changed: true,
        type: lastType,
        records,
        removed: [],
      };
    }
    if (since === current.version) {
      return {
        version: current.version,
        epoch,
        full: false,
        changed: false,
        type: null,
        records: {},
        removed: [],
      };
    }
    const records = {};
    const removedSet = new Set();
    let type = null;
    for (const entry of ring) {
      if (entry.version <= since) continue;
      type = entry.type;
      for (const [key, value] of Object.entries(entry.records)) {
        records[key] = cloneJson(value);
        removedSet.delete(key);
      }
      for (const key of entry.removed) {
        removedSet.add(key);
        delete records[key];
      }
    }
    if (Object.hasOwn(records, "settings")) applyDerivedSoftphone(records);
    return {
      version: current.version,
      epoch,
      full: false,
      changed: true,
      type,
      records,
      removed: [...removedSet],
    };
  }

  function serialized(fn) {
    const turn = tail.then(fn);
    tail = turn.catch(() => {});
    return turn;
  }

  function nowOf(value) {
    const now = Number(value ?? clock());
    if (!Number.isFinite(now)) throw new TypeError("clock must return a finite number");
    return now;
  }

  function recordKeyOf(id) {
    const key = String(id ?? "");
    return key.startsWith("cmd:") ? key : commandKey(key);
  }

  function eventIdOf(event) {
    if (event?.id === undefined || event?.id === null) return null;
    const id = String(event.id);
    return id === "" ? null : id;
  }

  // Plans one turn on a base record set without committing anything.
  function planTurn(base, event, now, internal, dedupeOnNoopFlag, eventId) {
    const plan = plans[event.type];
    if (typeof plan !== "function") throw unknownEventError(event);
    // One shallow copy per turn; plans replace or delete records they touch,
    // so untouched records stay shared instead of being cloned every turn.
    const working = shallowCopyRecords(base);
    const plannedEvent = cloneJson(event);
    if (internal) {
      Object.defineProperty(plannedEvent, "internal", { value: true, enumerable: false });
    }
    const outcome = plan(working, plannedEvent, now);
    if (typeof outcome?.then === "function") {
      throw new TypeError("event plans must be synchronous");
    }
    if (!outcome || typeof outcome !== "object" || Array.isArray(outcome)) {
      throw new TypeError("an event plan must return {changes, keys, commands, result}");
    }
    const reported = new Set();
    if (outcome.changes !== undefined && outcome.changes !== null) {
      applyChanges(working, outcome.changes);
      for (const key of Object.keys(outcome.changes)) reported.add(key);
    }
    if (outcome.keys !== undefined) {
      if (!Array.isArray(outcome.keys)) {
        throw new TypeError("a plan keys field must be an array of record keys");
      }
      for (const key of outcome.keys) {
        if (typeof key !== "string" || !key) {
          throw new TypeError("record keys must be non-empty strings");
        }
        reported.add(key);
      }
    }
    const result = outcome.result === undefined ? null : cloneJson(outcome.result);
    const rawCommands = Array.isArray(outcome.commands) ? outcome.commands : [];
    const { commandIds, touched } = addTurnCommands(working, rawCommands, now);
    for (const key of touched) reported.add(key);
    const skipShifts = typeof event?.type === "string" && event.type.startsWith("records.");
    const changed = diffKeys(base, working, reported, now, { skipShifts });
    const dedupeNoop = dedupeOnNoopFlag && Boolean(eventId);
    // A refusal (or a no-op outcome) writes nothing, prunes nothing, and is not
    // deduped. Relay events opt in so a received event is remembered once.
    if (Object.keys(changed).length === 0 && !dedupeNoop) {
      return {
        result,
        commandIds,
        version: current.version,
        duplicate: false,
        changed,
        working,
        reported,
      };
    }
    const reportedSet = new Set(reported);
    if (Object.keys(changed).length > 0) {
      const pruned = pruneOldRows(working, base, reportedSet, now);
      for (const key of pruned.removed) changed[key] = null;
      if (pruned.meta) changed.meta = cloneJson(pruned.meta);
    }
    return { result, commandIds, changed, working, dedupeNoop };
  }

  async function runTurn(input, heldPressId = null) {
    if (needsReload) await reloadOrRefuse();
    applyDerivedSoftphone(current.records);
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new TypeError("an event must be an object");
    }
    const event = cloneJson(input);
    const internal = input.internal === true;
    const dedupeOnNoopFlag = input.dedupeOnNoop === true;
    delete event.internal;
    delete event.dedupeOnNoop;
    if (internal) {
      Object.defineProperty(event, "internal", { value: true, enumerable: false });
    }
    const now = Number(clock());
    if (!Number.isFinite(now)) throw new TypeError("clock must return a finite number");
    const eventId = eventIdOf(event);

    if (eventId) {
      const saved = current.records[`${DEDUPE_PREFIX}${eventId}`];
      if (saved && now < Number(saved.expiresAt)) {
        return {
          result: cloneJson(saved.result),
          commandIds: cloneJson(saved.commandIds ?? []),
          version: saved.version,
          duplicate: true,
        };
      }
    }
    if (typeof plans[event.type] !== "function") throw unknownEventError(event);

    // A held press plans against the in-memory unsaved overlay so one person
    // is already the winner before any write. Other writing turns first save
    // the unsaved press in order; refusal/no-op turns write nothing and leave
    // the unsaved press alone.
    const base = effectiveRecords();
    let turn = planTurn(base, event, now, internal, dedupeOnNoopFlag, eventId);
    if (Object.keys(turn.changed).length === 0 && !turn.dedupeNoop) {
      return {
        result: cloneJson(turn.result),
        commandIds: cloneJson(turn.commandIds),
        version: current.version,
        duplicate: false,
      };
    }
    if (pending) {
      await flushPendingOrThrow();
      applyDerivedSoftphone(current.records);
      turn = planTurn(current.records, event, now, internal, dedupeOnNoopFlag, eventId);
    }
    const { result, commandIds, changed } = turn;
    const dedupeNoop = turn.dedupeNoop;
    if (Object.keys(changed).length === 0 && !dedupeNoop) {
      return {
        result,
        commandIds,
        version: current.version,
        duplicate: false,
      };
    }
    const expectedVersion = current.version + 1;
    if (eventId) {
      const dedupeKey = `${DEDUPE_PREFIX}${eventId}`;
      const dedupeRecord = {
        at: now,
        expiresAt: now + dedupeMs,
        result,
        commandIds,
        version: expectedVersion,
      };
      turn.working[dedupeKey] = cloneJson(dedupeRecord);
      changed[dedupeKey] = cloneJson(dedupeRecord);
    }
    if (heldPressId) {
      const id = String(heldPressId);
      pending = {
        pressId: id,
        changed,
        type: event.type,
        event: cloneJson(event),
        agentId: event.agentId ?? null,
        callId: event.callId ?? null,
        at: now,
      };
      return {
        result: cloneJson(result),
        commandIds: cloneJson(commandIds),
        version: current.version,
        duplicate: false,
        unsaved: true,
        pressId: id,
        changed: cloneJson(changed),
      };
    }
    const nextVersion = await commitOrReload(
      changed,
      current.version,
      { type: event.type },
    );
    return {
      result: cloneJson(result),
      commandIds: cloneJson(commandIds),
      version: nextVersion,
      duplicate: false,
    };
  }

  async function runSavePress(args = {}) {
    if (needsReload) {
      try {
        await reloadOrRefuse();
      } catch {
        return { ok: false, saved: false, retry: true };
      }
    }
    await noteExpiredPending();
    const id = String(args?.pressId ?? args?.id ?? "");
    const expired = expirePending();
    if (expired) {
      await noteExpiredPending();
      if (!id || expired.pressId === id) {
        return { ok: true, saved: false, expired: true, version: current.version };
      }
    }
    if (pending && (!id || pending.pressId === id)) {
      const flushed = await flushPending();
      if (!flushed.ok) return { ok: false, saved: false, retry: true };
      return { ok: true, saved: true, version: flushed.version };
    }
    // No unsaved copy (Center restarted) or another press id: re-decide from
    // the saved records with the carried press event. A successful decision is
    // held again in memory and then saved, so a storage failure stays a retry
    // instead of turning into a false refusal.
    const carried = args?.press && typeof args.press === "object" ? args.press : args;
    const event =
      carried?.event && typeof carried.event === "object" ? carried.event : carried;
    if (!event || typeof event !== "object" || event.type !== "call.answerQueued") {
      return { ok: true, saved: false, ignored: true };
    }
    const redoId = String(
      args?.pressId ?? carried?.pressId ?? event.id ?? `press_resave_${Number(clock())}`,
    );
    const retryable = (error) =>
      error?.status === 503 || String(error?.code ?? "") === "CENTER_STORE_UNAVAILABLE";
    let refused = false;
    try {
      const attempt = await runTurn(event, redoId);
      const result = attempt?.result ?? null;
      if (result && result.ok === false) {
        refused = true;
      } else if (attempt?.unsaved) {
        const flushed = await flushPending();
        if (!flushed.ok) return { ok: false, saved: false, retry: true };
        return { ok: true, saved: true, version: flushed.version };
      } else {
        return { ok: true, saved: true, version: current.version };
      }
    } catch (error) {
      if (retryable(error)) return { ok: false, saved: false, retry: true };
      if (Number.isInteger(error?.status) && error.status >= 400 && error.status < 500) {
        refused = true;
      } else {
        throw error;
      }
    }
    if (!refused) return { ok: true, saved: false, version: current.version };
    const agentId = event.agentId ?? carried?.agentId ?? null;
    if (agentId) {
      try {
        await runTurn({
          type: "call.answerNotSaved",
          agentId,
          callId: event.callId ?? null,
          internal: true,
        });
      } catch (error) {
        if (retryable(error)) return { ok: false, saved: false, retry: true };
        /* the page still corrects itself from the saved state */
      }
    }
    return { ok: true, saved: false, refused: true, notice: true };
  }

  // Expires rows whose time passed (including an at-most-once send whose lease
  // ran out: unknown, never resent), applies the rules that need Center
  // records (hang-up expiry, DTMF repeat state, dial account pacing) and
  // returns the rows ready to send. Both hosted and local senders share this.
  async function runDue(nowArg) {
    if (needsReload) await reloadOrRefuse();
    await flushPendingOrThrow();
    applyDerivedSoftphone(current.records);
    const now = nowOf(nowArg);
    const working = shallowCopyRecords(current.records);
    const reported = new Set();

    function saveDueResult(key, row, outcome) {
      const predicted = markOutboxResult(row, outcome, now);
      if (!predicted) return;
      working[key] = predicted;
      reported.add(key);
      const followUps = failureFollowUps(row, predicted);
      if (followUps.length === 0) return;
      applyFollowUps(working, followUps, now, plans, reported);
      const factChanged = [...reported].some(
        (changedKey) =>
          changedKey !== key &&
          stableStringify(current.records[changedKey] ?? null) !==
            stableStringify(working[changedKey] ?? null),
      );
      if (factChanged && DONE_PHASES.has(predicted.phase)) delete working[key];
    }

    // A hang-up row that reached its expiry between attempts still tells the
    // Center the leg may be open; an expired recording row tells the rules
    // the wish did not land so a starting row becomes failed.
    const expiryTypes = new Set(["hangup", "record_start", "record_pause", "record_resume", "record_stop"]);
    for (const [key, row] of Object.entries(working)) {
      if (!key.startsWith("cmd:") || !row || typeof row !== "object") continue;
      if (DONE_PHASES.has(row.phase)) continue;
      if (row.kind !== "command" || !expiryTypes.has(row.command ?? row.params?.type)) continue;
      if (row.expiresAt === null || row.expiresAt === undefined || now < row.expiresAt) continue;
      saveDueResult(key, row, { ok: false, unknown: true, error: "expired" });
    }

    const expired = {
      ...expireCommands(working, now),
      ...staleAtMostOnceChanges(working, now),
    };
    for (const [key, value] of Object.entries(expired)) {
      working[key] = value;
      reported.add(key);
    }

    const rows = [];
    for (const row of dueCommands(working, now)) {
      if (dtmfRepeatRefused(working, row)) {
        saveDueResult(commandKey(row.id), row, {
          ok: false,
          unknown: false,
          error: "call_state_changed",
          terminal: true,
        });
        continue;
      }
      rows.push(row);
    }

    // Pace dials per account (30/s, fixed 5 s windows of 150). Anything else,
    // including a caller's answer or hang-up, is never held behind a dial.
    const accountId = dialAccountId(working);
    const ready = [];
    for (const row of rows) {
      if (row.kind === "command" && (row.command ?? row.params?.type) === "dial") {
        const slot = dialPacer.take(accountId, now);
        if (!slot.allowed) continue;
      }
      ready.push(row);
    }

    const changed = diffKeys(current.records, working, reported, now);
    if (Object.keys(changed).length > 0) {
      const pruned = pruneOldRows(working, current.records, new Set(reported), now);
      for (const key of pruned.removed) changed[key] = null;
      if (pruned.meta) changed.meta = cloneJson(pruned.meta);
      await commitOrReload(changed, current.version, { type: "outbox.due" });
    }
    return cloneJson(ready);
  }

  async function runBeginSend(id, nowArg) {
    if (needsReload) await reloadOrRefuse();
    await flushPendingOrThrow();
    applyDerivedSoftphone(current.records);
    const now = nowOf(nowArg);
    const key = recordKeyOf(id);
    const row = current.records[key];
    if (!row || DONE_PHASES.has(row.phase)) return null;
    const next = beginOutboxSend(row, now);
    if (!next) return null;
    await commitOrReload({ [key]: next }, current.version, { type: "outbox.beginSend" });
    return cloneJson(next);
  }

  async function runResync() {
    await reloadOrRefuse();
    applyDerivedSoftphone(current.records);
    return { version: current.version };
  }

  async function runMetaPatch(patch, nowArg) {
    if (needsReload) await reloadOrRefuse();
    await flushPendingOrThrow();
    nowOf(nowArg);
    const meta = { ...(current.records.meta ?? {}) };
    for (const [key, value] of Object.entries(patch ?? {})) {
      if (value === null) delete meta[key];
      else meta[key] = cloneJson(value);
    }
    if (stableStringify(meta) === stableStringify(current.records.meta ?? {})) {
      return current.version;
    }
    await commitOrReload({ meta }, current.version, { type: "center.meta" });
    return current.version;
  }

  async function runMarkResult(id, outcomeArg, nowArg, extraFollowUps) {
    if (needsReload) await reloadOrRefuse();
    await flushPendingOrThrow();
    applyDerivedSoftphone(current.records);
    const now = nowOf(nowArg);
    const key = recordKeyOf(id);
    const row = current.records[key];
    if (!row) return null;
    if (DONE_PHASES.has(row.phase)) return cloneJson(row);
    const rawOutcome =
      outcomeArg && typeof outcomeArg === "object" && !Array.isArray(outcomeArg)
        ? outcomeArg
        : {};
    const { followUps: outcomeFollowUps, ...outcome } = rawOutcome;
    const followUps = [];
    if (Array.isArray(outcomeFollowUps)) followUps.push(...outcomeFollowUps);
    if (Array.isArray(extraFollowUps)) followUps.push(...extraFollowUps);
    const next = markOutboxResult(row, outcome, now);
    if (!next || stableStringify(next) === stableStringify(row)) return cloneJson(row);

    // The result and the facts it produced (a dialed leg's control id,
    // conference id, control acknowledgement) save in the same commit.
    const working = shallowCopyRecords(current.records);
    working[key] = cloneJson(next);
    const reported = new Set([key]);
    applyFollowUps(working, followUps, now, plans, reported);
    const changed = diffKeys(current.records, working, reported, now);
    const factChanged = Object.keys(changed).some((changedKey) => changedKey !== key);
    if (followUps.length > 0 && factChanged) {
      const pruneReported = new Set(reported);
      pruneReported.delete(key);
      const pruned = pruneOldRows(working, current.records, pruneReported, now);
      for (const prunedKey of pruned.removed) {
        changed[prunedKey] = null;
      }
      if (pruned.meta) changed.meta = cloneJson(pruned.meta);
      if (DONE_PHASES.has(next.phase)) {
        delete working[key];
        changed[key] = null;
      }
    }
    if (Object.keys(changed).length === 0) return cloneJson(next);
    await commitOrReload(changed, current.version, { type: "outbox.markResult" });
    return cloneJson(next);
  }

  return {
    get version() {
      return current.version;
    },
    submit(event) {
      return serialized(() => runTurn(event));
    },
    submitHeld(event, pressId) {
      return serialized(() => runTurn(event, String(pressId)));
    },
    savePress(args) {
      return serialized(() => runSavePress(args));
    },
    flushPending() {
      return serialized(async () => {
        if (needsReload) await reloadOrRefuse();
        await flushPendingOrThrow();
        return { ok: true, version: current.version };
      });
    },
    hasPendingPress() {
      return Boolean(pending) && !pendingExpired();
    },
    pendingPressId() {
      return pending ? pending.pressId : null;
    },
    due(now) {
      return serialized(() => runDue(now));
    },
    beginSend(id, now) {
      return serialized(() => runBeginSend(id, now));
    },
    markResult(id, outcome, now, followUps) {
      return serialized(() => runMarkResult(id, outcome, now, followUps));
    },
    resync() {
      return serialized(() => runResync());
    },
    metaPatch(patch, now) {
      return serialized(() => runMetaPatch(patch, now));
    },
    subscribe(listener) {
      if (typeof listener !== "function") {
        throw new TypeError("subscribe needs a listener function");
      }
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    changes(since, sinceEpoch) {
      return changesSince(since, sinceEpoch);
    },
    read() {
      return cloneJson(effectiveRecords());
    },
    // Read-only view for questions and core internals inside the Center; it
    // avoids cloning every record for small reads. Never mutate the result.
    records() {
      return effectiveRecords();
    },
    // Saved records only, without the held Answer overlay. /api/state and
    // /changes read this so no other page sees an unsaved press.
    savedRecords() {
      applyDerivedSoftphone(current.records);
      return current.records;
    },
    unsentCommands() {
      applyDerivedSoftphone(current.records);
      return cloneJson(unsentCommands(current.records));
    },
  };
}
