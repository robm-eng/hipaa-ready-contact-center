import {
  featureSwitches,
  hasPermission,
  readVisibility,
  viewerPermissions,
  viewerScope,
} from "../access.mjs";
import { cachedFaxes } from "../fax-store.mjs";
import { readFinishedCalls } from "../history/read.mjs";
import { telnyxConfig } from "../mode.mjs";
import { publicTestRun } from "../test-mode.mjs";
import { engineFromCallRecords } from "./calls.mjs";

// Failed rows stay open until staff reopen or close them; only completed and
// cancelled rows belong to the finished reads.
const OPEN_CALLBACK_STATUSES = new Set(["pending", "calling", "failed"]);

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function timeMs(value) {
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : null;
}

function legsForCalls(legs = [], calls = []) {
  const ids = new Set(calls.map((call) => call.id));
  return legs.filter((leg) => ids.has(leg.work_item_id)).map(clone);
}

function callbacksFromRecords(records = {}) {
  return Object.entries(records)
    .filter(([key]) => key.startsWith("callback:"))
    .map(([, value]) => value)
    .filter((value) => value && typeof value === "object")
    .sort((a, b) => String(b.created_at ?? "").localeCompare(String(a.created_at ?? "")));
}

// Today's reads: live Center records plus finished calls from the history
// tables and rows still waiting in the Center. Used by customer profile,
// reports and recording controls so they see the same calls as History.
export async function snapshotWithHistory(app, viewer = null) {
  const records = app.center.read();
  const live = engineFromCallRecords(records).snapshot({ liveOnly: true });
  const finished = await readFinishedCalls({ store: app.historyStore, records });
  const callsById = new Map();
  for (const call of live.calls) callsById.set(call.id, call);
  for (const call of finished.calls) if (!callsById.has(call.id)) callsById.set(call.id, call);
  const legsById = new Map();
  for (const leg of live.legs) legsById.set(leg.id, leg);
  for (const leg of finished.legs) if (!legsById.has(leg.id)) legsById.set(leg.id, leg);
  const snapshot = {
    ...live,
    calls: [...callsById.values()].sort((a, b) => {
      const byCreated = String(b.created_at ?? "").localeCompare(String(a.created_at ?? ""));
      return byCreated !== 0 ? byCreated : String(a.id).localeCompare(String(b.id));
    }),
    legs: [...legsById.values()],
    callbacks: callbacksFromRecords(records),
  };
  if (viewer == null) return snapshot;
  const reads = readVisibility(viewer);
  const calls = snapshot.calls.filter((call) => reads.call(call));
  const callIds = new Set(calls.map((call) => call.id));
  return {
    ...snapshot,
    calls,
    legs: snapshot.legs.filter((leg) => callIds.has(leg.work_item_id)),
    callbacks: snapshot.callbacks.filter((callback) => reads.callback(callback)),
  };
}

export async function findCallWithLegs(app, callId) {
  const id = String(callId ?? "");
  if (!id) return null;
  const records = app.center.read();
  const live = records[`call:${id}`];
  if (live) {
    const legs = Object.entries(records)
      .filter(([key, value]) => key.startsWith("leg:") && value?.work_item_id === id)
      .map(([, value]) => clone(value));
    return { call: clone(live), legs };
  }
  const pending = records[`history:${id}`];
  if (pending) return { call: clone(pending.call), legs: clone(pending.legs ?? []) };
  const stored = await app.historyStore.read([id]);
  const entry = stored?.[0];
  if (!entry) return null;
  return { call: clone(entry.call), legs: clone(entry.legs ?? []) };
}

// A read-only engine view that also knows finished history calls, so the
// recording controls can look up a call and its legs without an old runtime.
export async function engineForReads(app) {
  const records = app.center.read();
  const engine = engineFromCallRecords(records);
  const live = engine.snapshot({ liveOnly: true });
  const finished = await readFinishedCalls({ store: app.historyStore, records });
  if (finished.calls.length === 0 && finished.legs.length === 0) return engine;
  const calls = [...live.calls];
  const seen = new Set(calls.map((call) => call.id));
  for (const call of finished.calls) if (!seen.has(call.id)) calls.push(call);
  engine.hydrate({ calls, legs: [...live.legs, ...finished.legs] });
  return engine;
}

function supervisionStaffId(viewer) {
  const raw =
    viewer?.person?.staff_id ?? viewer?.agentId ?? viewer?.staffId ?? viewer?.staff_id ?? null;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function staffOnCall(call, staffId) {
  if (!call || !staffId) return false;
  if (call.agent_id === staffId) return true;
  if (
    Array.isArray(call.parts) &&
    call.parts.some((part) => part?.agent_id === staffId && part.ended_at == null)
  ) {
    return true;
  }
  return Boolean(call.joining && call.joining.agentId === staffId);
}

function scopeCallSupervision(state, viewer) {
  const calls = state?.snapshot?.calls;
  if (!Array.isArray(calls)) return;
  const full = hasPermission(viewerPermissions(viewer), "state:full");
  const staffId = supervisionStaffId(viewer);
  state.snapshot.calls = calls.map((call) => {
    if (!call || typeof call !== "object") return call;
    if (full) return call;
    const next = { ...call };
    const entries = Array.isArray(call.supervision) ? call.supervision : [];
    const active = staffOnCall(call, staffId)
      ? entries
          .filter((entry) => entry && entry.state === "active")
          .map((entry) => ({ name: entry.name, mode: entry.mode }))
      : [];
    if (active.length) next.supervision = active;
    else delete next.supervision;
    return next;
  });
}

export async function stateForViewer(app, viewer, { light = false, env = null } = {}) {
  const state = app.read(viewer, { light });
  const config = telnyxConfig(env ?? undefined);
  // Readiness is about the whole site, not what this viewer may see. A scoped
  // agent snapshot leaves connectionId/fromNumber out of its settings, so use
  // the stored settings when the app exposes them.
  const center = app?.center;
  const stored =
    typeof center?.savedRecords === "function"
      ? center.savedRecords()?.settings
      : typeof center?.records === "function"
        ? center.records()?.settings
        : typeof center?.read === "function"
          ? center.read()?.settings
          : null;
  const settings = stored ?? state.snapshot?.settings ?? {};
  const scope = viewerScope(viewer);
  const switches =
    typeof app?.switches === "function" ? app.switches() : featureSwitches();
  const configuredForLive =
    state.configuredForLive !== undefined
      ? Boolean(state.configuredForLive)
      : Boolean(settings.connectionId && settings.fromNumber);
  // Only Center-known values are derived here (actor API key and stored
  // settings). Site-only secrets are filled by applySiteStateConfig at the
  // site facade; see lib/state-config.mjs for the full ownership list.
  const extras = {
    mode: config.mode,
    testRun: publicTestRun(),
    liveReady: Boolean(config.live && configuredForLive),
    apiKeyConfigured: config.live,
    softphone: { enabled: Boolean(settings.softphone) },
    switches,
    transfersEnabled: switches.transfers,
    busyLinesEnabled: switches.busyLines,
    supervisionEnabled: switches.supervision === true,
    callbacksEnabled: switches.callbacks,
    faxSetup: {
      live: config.live,
      fromNumberConfigured: Boolean(settings.fromNumber || config.fromNumber),
    },
    messagingSetup: {
      live: config.live,
      fromNumberConfigured: Boolean(settings.fromNumber || config.fromNumber),
    },
  };
  const out = { ...state, ...extras };
  scopeCallSupervision(out, viewer);
  if (!light) {
    out.faxes = scope.scope === "all" ? await cachedFaxes().catch(() => []) : [];
  }
  return out;
}

export async function finishedStateForViewer(
  app,
  viewer,
  { since = null, contact = null, limit = null, offset = 0 } = {},
) {
  const records = app.center.read();
  const reads = readVisibility(viewer);
  const closedCallbacks = callbacksFromRecords(records).filter(
    (callback) => !OPEN_CALLBACK_STATUSES.has(callback.status) && reads.callback(callback),
  );
  let callbacks = closedCallbacks;
  const contactId = typeof contact === "string" && contact.trim() ? contact.trim() : null;
  const visibleAgentId = reads.scope === "own" ? reads.agentId : null;
  const visibilityFilter = visibleAgentId ? { visibleAgentId } : {};
  if (contactId) {
    if (reads.scope === "none") {
      return { calls: [], legs: [], callbacks: [], closedCallbacksCount: 0 };
    }
    const finished = await readFinishedCalls({
      store: app.historyStore,
      records,
      filters: { ...visibilityFilter, contactId },
    });
    const calls = finished.calls
      .filter((call) => call.contact_id === contactId)
      .filter((call) => reads.call(call));
    return {
      calls,
      legs: legsForCalls(finished.legs, calls),
      callbacks: [],
      closedCallbacksCount: 0,
    };
  }

  let sinceMs = null;
  let sinceIso = null;
  if (since) {
    sinceMs = Date.parse(since);
    if (!Number.isFinite(sinceMs)) {
      throw Object.assign(new Error("Invalid since time"), {
        status: 400,
        code: "INVALID_SINCE",
      });
    }
    sinceIso = new Date(sinceMs).toISOString();
  }
  if (reads.scope === "none") {
    return { calls: [], legs: [], callbacks: [], closedCallbacksCount: 0 };
  }
  const closedCallbacksCount = closedCallbacks.length;
  if (sinceMs !== null) {
    callbacks = callbacks.filter((callback) => {
      const created = timeMs(callback.created_at);
      const closed = timeMs(callback.ended_at || callback.updated_at || callback.created_at);
      return (
        (created !== null && created >= sinceMs) ||
        (closed !== null && closed >= sinceMs)
      );
    });
  }

  const finished =
    sinceIso !== null
      ? await readFinishedCalls({
          store: app.historyStore,
          records,
          filters: visibilityFilter,
          window: { since: sinceIso, newest: 6 },
        })
      : await readFinishedCalls({
          store: app.historyStore,
          records,
          filters: visibilityFilter,
        });
  let calls = finished.calls.filter((call) => reads.call(call));
  const total = calls.length;
  const pageLimit = limit === null || limit === undefined ? null : Math.max(1, Math.min(500, Number(limit) || 0));
  const pageOffset = Math.max(0, Number(offset) || 0);
  if (pageLimit !== null) {
    calls = calls.slice(pageOffset, pageOffset + pageLimit);
  }
  return {
    calls,
    legs: legsForCalls(finished.legs, calls),
    callbacks: callbacks.map(clone),
    closedCallbacksCount,
    ...(pageLimit !== null
      ? {
          total,
          offset: pageOffset,
          limit: pageLimit,
          hasMore: pageOffset + calls.length < total,
          nextOffset: pageOffset + calls.length < total ? pageOffset + calls.length : null,
        }
      : {}),
  };
}
