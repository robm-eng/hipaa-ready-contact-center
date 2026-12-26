// Shared test harness for behavior tests that used to call lib/runtime.mjs.
// It opens the real Center app (production plans, sender, ticker, startup) on
// the local SQLite database and gives tests the same small surface the old
// runtime exported: reset/ensure, mutate, webhooks, queue tick, reads, drafts,
// presence, and the non-call modules re-exported unchanged.
import { closeApp, openApp } from "../../lib/center/app.mjs";
import { drainSender } from "../../lib/center/drain.mjs";
import { engineFromCallRecords } from "../../lib/center/calls.mjs";
import { runEnginePlan } from "../../lib/center/lines.mjs";
import {
  findCallWithLegs,
  finishedStateForViewer,
  stateForViewer,
} from "../../lib/center/reads.mjs";
import { listDrafts } from "../../lib/center/drafts.mjs";
import { handleVoiceWebhook as centerHandleVoiceWebhook } from "../../lib/center/webhooks.mjs";
import { tick } from "../../lib/center/tick.mjs";
import { sql } from "../../lib/db.mjs";
import { invalidateFaxesCache } from "../../lib/fax-store.mjs";
import { clearUserSessionCache } from "../../lib/auth.mjs";
import { resetPatientRecordsForTests } from "../../lib/patient-messaging.mjs";
import { resetNumberInventoryForTests } from "../../lib/number-inventory.mjs";
import { resetTestRunStateForTests, settleTestRun } from "../../lib/test-runs.mjs";
import { setActiveTestRun } from "../../lib/test-mode.mjs";
import { clearDemoTimers } from "../../lib/demo-timers.mjs";
import { runRetention as newRunRetention } from "../../lib/retention.mjs";
import { reconcileWithTelnyx as newReconcileWithTelnyx } from "../../lib/reconcile.mjs";
import { pruneWebhookEvents as newPruneWebhookEvents } from "../../lib/webhook-cleanup.mjs";
import { liveCall } from "../../lib/ui-state.mjs";
import { personLoginEnabled, viewerScope } from "../../lib/access.mjs";
import { ACCESS_RULES } from "../../lib/center/people.mjs";
import { withViewer } from "../../lib/viewer.mjs";
import {
  saveBranding as saveBrandingBase,
  updateRoutingConfig as updateRoutingConfigBase,
  saveTelnyxSettings as saveTelnyxSettingsBase,
} from "../../lib/settings.mjs";
import { forgetViewers, viewerForAgent } from "./person.mjs";

// With person sign-in on, these helpers act as a signed-in test admin linked
// to the agent they touch. With sign-in off they keep their old no-viewer path.
async function defaultViewer(agentId = "agt_maya") {
  if (!personLoginEnabled()) return null;
  return viewerForAgent(agentId || "agt_maya", { role: "admin" });
}

export async function saveBranding(input = {}, options = {}) {
  if (!options.viewer && !options.actor?.kind) {
    const viewer = await defaultViewer("agt_maya");
    if (viewer) return saveBrandingBase(input, { ...options, viewer });
  }
  return saveBrandingBase(input, options);
}

export async function updateRoutingConfig(patch = {}, viewer = null) {
  return updateRoutingConfigBase(patch, viewer ?? (await defaultViewer("agt_maya")));
}

export async function saveTelnyxSettings(patch = {}, viewer = null) {
  return saveTelnyxSettingsBase(
    patch,
    viewer ?? (await defaultViewer(patch?.agentId || "agt_maya")),
  );
}
export { listFaxes } from "../../lib/fax-store.mjs";
export {
  refreshTestRun,
  startTestRun,
  stopTestRun,
} from "../../lib/test-runs.mjs";
export {
  sendOutboundFax,
  handleFaxWebhook,
  reviewFax,
  readFaxMedia,
  injectDemoFax,
} from "../../lib/faxes.mjs";
export {
  sendClinicianMessage,
  sendPatientMessage,
  receivePatientReply,
  handleMessagingWebhook,
} from "../../lib/messages.mjs";

const APP_KEY = Symbol.for("cc.center.app");
const APP_RESOLVED_KEY = Symbol.for("cc.center.app.resolved");
let pendingMutation = null;

function currentApp() {
  return globalThis[APP_RESOLVED_KEY] ?? null;
}

function liveEngine() {
  const app = currentApp();
  if (!app) throw new Error("center harness app is not open; call ensureRuntime() first");
  return engineFromCallRecords(app.center.read());
}

const testRules = {
  "test.mutate": { kind: "internal" },
  "test.seed": { kind: "internal" },
};

const testPlans = {
  "test.mutate": (state, event, now) => {
    const capture = pendingMutation;
    const outcome = runEnginePlan(state, now, "test.mutate", event, (engine) => {
      const value = capture.fn(engine);
      capture.value = value;
      return value;
    });
    capture.outcome = outcome;
    return outcome;
  },
  "test.seed": (state, event) => {
    const changes = {};
    for (const [key, value] of Object.entries(event.records ?? {})) {
      if (value === null) {
        delete state[key];
        changes[key] = null;
      } else {
        state[key] = value;
        changes[key] = value;
      }
    }
    return { changes, result: { seeded: Object.keys(changes).length } };
  },
};

function markApp(app) {
  if (app && typeof app === "object") app.__centerHarness = true;
  return app;
}

async function ensureHarnessApp(options = {}) {
  let app = globalThis[APP_KEY] ? await globalThis[APP_KEY].catch(() => null) : null;
  if (!app || !app.__centerHarness) {
    if (app) await closeApp();
    app = markApp(
      await openApp({
        plans: testPlans,
        rules: testRules,
        ...(options.start === false ? { start: false } : {}),
      }),
    );
  } else {
    app = markApp(app);
  }
  if (app.ready) await app.ready;
  return app;
}

export async function ensureRuntime(options = {}) {
  return ensureHarnessApp(options);
}

// Simulates a process restart without clearing stored data: closes the open
// app (timers, sender, ticker) and opens it again from the SQLite store.
export async function restartRuntimeForTests(options = {}) {
  const pending = globalThis[APP_KEY];
  if (pending) {
    const app = await pending.catch(() => null);
    if (app?.ready) await app.ready.catch(() => {});
  }
  await closeApp();
  clearDemoTimers();
  clearUserSessionCache();
  forgetViewers();
  return ensureHarnessApp(options);
}

export async function resetRuntimeForTests() {
  // Let a pending startup finish before closing so no timer survives a reset.
  const pending = globalThis[APP_KEY];
  if (pending) {
    const app = await pending.catch(() => null);
    if (app?.ready) await app.ready.catch(() => {});
  }
  await closeApp();
  clearDemoTimers();
  invalidateFaxesCache();
  clearUserSessionCache();
  forgetViewers();
  resetTestRunStateForTests();
  setActiveTestRun(null);
  await sql("delete from webhook_events").catch(() => {});
  await sql("delete from app_snapshot").catch(() => {});
  for (const table of [
    "center_records",
    "call_history",
    "call_history_legs",
    "runtime_state",
    "runtime_calls",
    "runtime_legs",
    "runtime_callbacks",
    "runtime_config",
    "agent_endpoints",
    "number_routes",
    "auth_sessions",
    "login_attempts",
    "audit_log",
    "users",
    "call_drafts",
    "test_runs",
    "softphone_presence",
    "softphone_relay_events",
  ]) {
    await sql(`delete from ${table}`).catch(() => {});
  }
  await sql("update center_version set version = 0 where id = 'main'").catch(() => {});
  await sql("delete from referral_faxes").catch(() => {});
  await sql("delete from messages").catch(() => {});
  await sql("delete from message_threads").catch(() => {});
  await resetPatientRecordsForTests();
  await resetNumberInventoryForTests();
}

// A live read view over the Center records. Rebuilds the engine for each
// property access so a held `engine` variable always reads current state.
export function getEngine() {
  return new Proxy(
    {},
    {
      get(_target, prop) {
        if (prop === "then") return undefined;
        const engine = liveEngine();
        const value = engine[prop];
        if (typeof value === "function") return value.bind(engine);
        return value;
      },
    },
  );
}

async function withSenderPaused(app, fn) {
  const wasRunning = Boolean(app.sender?.running);
  if (wasRunning) app.sender.stop();
  try {
    return await fn();
  } finally {
    if (wasRunning) app.sender.start();
  }
}

// Runs fn with the background sender ticker stopped so a test controls every
// send itself through drainSenderAt().
export async function pauseSender(fn) {
  const app = await ensureHarnessApp();
  return withSenderPaused(app, fn);
}

export async function mutate(fn) {
  const app = await ensureHarnessApp();
  return withSenderPaused(app, async () => {
    const capture = { fn, value: undefined, outcome: null };
    pendingMutation = capture;
    let turn;
    try {
      turn = await app.submit({ type: "test.mutate", internal: true });
    } finally {
      if (pendingMutation === capture) pendingMutation = null;
      mutate.last = capture;
    }
    const failures = await drainAndCollect(app, turn.commandIds, capture.value);
    const value = capture.value;
    let result = {};
    if (value && typeof value === "object" && !Array.isArray(value)) {
      result = { ...value };
    } else if (Array.isArray(value)) {
      result = { result: value };
    } else if (value !== undefined) {
      result = { result: value };
    }
    result.commands = value && typeof value === "object" && Array.isArray(value.commands)
      ? value.commands
      : result.commands;
    if (result.call?.id) {
      const fresh = app.callRecord(result.call.id);
      if (fresh) result.call = fresh;
    }
    if (failures.length > 0) {
      const first = failures[0];
      const error = new Error(first.message || String(first.error || "command failed"));
      error.code = first.code ?? first.error ?? undefined;
      error.status = first.status;
      throw error;
    }
    return { ...result, state: await getPublicState() };
  });
}

// Submits one named Center event and drains its commands, like mutate does for
// engine methods. Behavior tests use this when the action is already an event.
export async function submitEvent(event, { allowFailure = false } = {}) {
  const app = await ensureHarnessApp();
  let outgoing = event;
  if (personLoginEnabled() && event && !event.internal) {
    const rule = ACCESS_RULES[event.type];
    if (rule?.kind === "internal") {
      outgoing = { ...event, internal: true };
    } else if (!event.session_id && !event.by && !event.actor) {
      const viewer = await defaultViewer(event.agentId ?? event.agent_id ?? "agt_maya");
      if (viewer) outgoing = withViewer(viewer, event);
    }
  }
  return withSenderPaused(app, async () => {
    const turn = await app.submit(outgoing);
    const failures = await drainAndCollect(app, turn.commandIds ?? [], turn.result ?? null);
    if (failures.length > 0 && !allowFailure) {
      const first = failures[0];
      const error = new Error(first.message || String(first.error || "command failed"));
      error.code = first.code ?? first.error ?? undefined;
      error.status = first.status;
      throw error;
    }
    return {
      ...(turn.result ?? {}),
      state: await getPublicState(),
      commandIds: turn.commandIds ?? [],
      failures,
    };
  });
}

// Seeding helpers for behavior tests that need stored live records or stored
// finished calls without going through a real call flow.
export async function readCenterRecords() {
  const app = await ensureHarnessApp();
  return app.center.read();
}

export async function drainSenderAt(now = Date.now()) {
  const app = await ensureHarnessApp();
  return withSenderPaused(app, () => app.sender.drain(now));
}

export async function seedCenterRecords(records = {}) {
  const app = await ensureHarnessApp();
  return app.submit({ type: "test.seed", internal: true, records });
}

export async function seedHistory(entries = []) {
  const app = await ensureHarnessApp();
  await app.historyStore.write(entries);
}

async function drainAndCollect(app, commandIds = [], value = null) {
  const failures = [];
  const wanted = new Set(commandIds ?? []);
  const callId = value?.call?.id ?? null;
  for (let step = 0; step < 200; step += 1) {
    const outcome = await app.sender.runOnce(Date.now());
    for (const item of outcome.results ?? []) {
      if (!item || item.ok || item.skipped) continue;
      if (wanted.size === 0 || wanted.has(item.id)) {
        failures.push({ ...item, command: item.command ?? null });
      }
    }
    const due = await app.center.due(Date.now());
    if (outcome.rows === 0 && due.length === 0) break;
  }
  if (callId && failures.length > 0) {
    // Old mutate cleaned up fatal dial/bridge failures by failing the call.
    const call = app.callRecord(callId);
    if (call && call.state !== "ended" && call.state !== "transferred") {
      // The sender failure follow-ups are responsible for this in production;
      // keep the call here so behavior tests surface any missing cleanup.
    }
  }
  return failures;
}

export async function handleVoiceWebhook(event, options = {}) {
  const app = await ensureHarnessApp();
  return withSenderPaused(app, async () => {
    const result = await centerHandleVoiceWebhook(app.center, event, options);
    await drainSender(app);
    return result;
  });
}

export async function handleSoftphoneRelayEvent(args = {}) {
  const app = await ensureHarnessApp();
  const { handleSoftphoneRelayEvent: centerHandler } = await import(
    "../../lib/center/webhooks.mjs"
  );
  return centerHandler(app.center, args);
}

export async function processQueueTick(now = Date.now(), options = {}) {
  const app = await ensureHarnessApp();
  return withSenderPaused(app, async () => {
    const result = await tick(app.center, now, { sender: app.sender });
    await drainSender(app);
    await settleTestRun(now, { retryCleanup: options.retryCleanup !== false }).catch(() => {});
    const outcome = result.result ?? {};
    return {
      ...outcome,
      moved: outcome.moved ?? [],
      expired: outcome.expired ?? [],
      commands: outcome.commands ?? [],
    };
  });
}

export function liveSnapshot(snapshot) {
  const calls = (snapshot.calls ?? []).filter((call) => liveCall(call));
  const ids = new Set(calls.map((call) => call.id));
  return {
    ...snapshot,
    calls,
    legs: (snapshot.legs ?? []).filter((leg) => ids.has(leg.work_item_id)),
    callbacks: (snapshot.callbacks ?? []).filter((callback) =>
      ["pending", "calling", "failed"].includes(callback.status),
    ),
  };
}

export async function getPublicState() {
  const app = await ensureHarnessApp();
  const state = await stateForViewer(app, { role: "admin" });
  const snapshot = liveSnapshot(app.read({ role: "admin" }).snapshot);
  return { ...state, snapshot };
}

export async function getPublicStateForViewer(viewer, options = {}) {
  const app = await ensureHarnessApp();
  const state = await stateForViewer(app, viewer, options);
  if (state.snapshot) state.snapshot = state.snapshot;
  return state;
}

export async function getFinishedStateForViewer(viewer, options = {}) {
  const app = await ensureHarnessApp();
  return finishedStateForViewer(app, viewer, options);
}

export async function getCallWithLegs(callId) {
  const app = await ensureHarnessApp();
  return findCallWithLegs(app, callId);
}

export function scopeStateForViewer(state, viewer, { light = false } = {}) {
  const scope = viewerScope(viewer);
  if (scope.scope === "all") return light ? lightenState(state) : state;
  if (scope.scope !== "own") {
    const empty = {
      ...state,
      faxes: [],
      snapshot: {
        agents: [],
        queues: [],
        contacts: [],
        routes: [],
        dispositions: [],
        calls: [],
        legs: [],
        callbacks: [],
        settings: {},
      },
    };
    return light ? lightenState(empty) : empty;
  }
  const agentId = scope.agentId;
  const snap = state.snapshot ?? {};
  const ownAgent = (snap.agents ?? []).find((agent) => agent.id === agentId) ?? null;
  const queues = snap.queues ?? [];
  const skills = new Set((ownAgent?.skills ?? []).map((entry) => entry?.skill).filter(Boolean));
  const queueById = new Map(queues.map((queue) => [queue.id, queue]));
  const visibleCalls = (snap.calls ?? []).filter((call) => {
    if (call.agent_id === agentId || call.offered_agent_id === agentId) return true;
    if (call.state === "queued") {
      const queue = queueById.get(call.queue_id);
      return Boolean(queue && skills.has(queue.skill));
    }
    return false;
  });
  const ownCallIds = new Set(
    visibleCalls
      .filter((call) => call.agent_id === agentId || call.offered_agent_id === agentId)
      .map((call) => call.id),
  );
  const calls = visibleCalls.map((call) =>
    ownCallIds.has(call.id)
      ? call
      : { ...call, caller_number: "[redacted]", caller_label: "Caller" },
  );
  const callIds = new Set(calls.map((call) => call.id));
  const callbacks = (snap.callbacks ?? [])
    .filter((callback) => {
      if (callback.agent_id === agentId) return true;
      if (callback.agent_id) return false;
      if (callback.status !== "pending") return false;
      if (!callback.queue_id) return true;
      const queue = queueById.get(callback.queue_id);
      return Boolean(queue && skills.has(queue.skill));
    })
    .map((callback) =>
      callback.agent_id === agentId
        ? callback
        : { ...callback, phone: "[redacted]", name: "Caller" },
    );
  const scoped = {
    ...state,
    viewer: state.viewer
      ? { ...state.viewer, scoped: true, agentId }
      : { scoped: true, agentId, role: "agent" },
    snapshot: {
      agents: ownAgent ? [ownAgent] : [],
      queues,
      contacts: [],
      routes: [],
      dispositions: snap.dispositions ?? [],
      calls,
      legs: (snap.legs ?? []).filter((leg) => callIds.has(leg.work_item_id)),
      callbacks,
      settings: {
        autoRing: Boolean(snap.settings?.autoRing),
        retentionDays: snap.settings?.retentionDays,
        mode: snap.settings?.mode,
        softphone: Boolean(snap.settings?.softphone),
      },
      queuesView: (snap.queuesView ?? []).map((queue) => ({
        id: queue.id,
        name: queue.name,
        skill: queue.skill,
        waiting: queue.waiting,
        active: queue.active,
        longest_wait_seconds: queue.longest_wait_seconds,
        available_agents: queue.available_agents,
        busy_agents: queue.busy_agents,
      })),
    },
  };
  const payload = { ...scoped, faxes: [] };
  return light ? lightenState(payload) : payload;
}

export function lightenState(state) {
  const snap = state.snapshot ?? {};
  return {
    mode: state.mode,
    testRun: state.testRun,
    liveReady: state.liveReady,
    signatureEnforced: state.signatureEnforced,
    apiKeyConfigured: state.apiKeyConfigured,
    softphone: state.softphone ?? { enabled: false },
    light: true,
    viewer: state.viewer,
    snapshot: {
      agents: (snap.agents ?? []).map((agent) => ({
        id: agent.id,
        display_name: agent.display_name,
        role_label: agent.role_label,
        skills: agent.skills,
        status: agent.status,
        pending_status: agent.pending_status,
        kind: agent.kind,
        updated_at: agent.updated_at,
        softphone_notice: agent.softphone_notice ?? null,
        status_notice: agent.status_notice ?? null,
      })),
      queues: snap.queues ?? [],
      dispositions: snap.dispositions ?? [],
      calls: snap.calls ?? [],
      callbacks: (snap.callbacks ?? []).slice(0, 50),
      settings: {
        autoRing: Boolean(snap.settings?.autoRing),
        retentionDays: snap.settings?.retentionDays,
        mode: snap.settings?.mode,
        softphone: Boolean(snap.settings?.softphone),
      },
      queuesView: snap.queuesView ?? [],
    },
  };
}

export async function saveCallDraft(input = {}) {
  const app = await ensureHarnessApp();
  const event = {
    type: "draft.save",
    callId: input.callId,
    agentId: input.agentId,
    notes: input.notes,
    outcome: input.outcome,
  };
  const viewer = await defaultViewer(input.agentId || "agt_maya");
  const turn = await app.submit(viewer ? withViewer(viewer, event) : event);
  return turn.result?.draft ?? null;
}

export async function deleteCallDraft(callId, agentId = null) {
  const app = await ensureHarnessApp();
  const event = { type: "draft.delete", callId, agentId };
  const viewer = await defaultViewer(agentId || "agt_maya");
  await app.submit(viewer ? withViewer(viewer, event) : event);
}

export async function listCallDrafts(viewer = null) {
  const app = await ensureHarnessApp();
  return listDrafts(app, viewer);
}

export async function setSoftphonePresence(
  agentId,
  { tab, ready, mic, takeover, release = false, epoch, seq } = {},
) {
  const app = await ensureHarnessApp();
  const event = {
    type: "app.presence",
    agentId,
    tab,
    ready,
    mic,
    takeover,
    release,
    epoch,
    seq,
  };
  const viewer = await defaultViewer(agentId);
  const turn = await app.submit(viewer ? withViewer(viewer, event) : event);
  await drainSender(app);
  const result = turn.result ?? {};
  const out = { active: result.active === true };
  if (result.reason) out.reason = result.reason;
  if (result.released) out.released = true;
  if (result.offered) out.offered = true;
  return out;
}

export async function runRetention(now = Date.now(), { skipEnsure = false } = {}) {
  const app = skipEnsure ? await ensureHarnessApp() : await ensureHarnessApp();
  return newRunRetention(now, { app, skipEnsure: true });
}

export async function reconcileWithTelnyx(options = {}) {
  const app = await ensureHarnessApp();
  return newReconcileWithTelnyx(app, options);
}

export async function pruneWebhookEvents(now = Date.now(), options = {}) {
  const app = await ensureHarnessApp();
  return newPruneWebhookEvents(now, { ...options, app });
}

export async function flushSoftphonePresenceForTests() {
  const app = globalThis[APP_KEY] ? await globalThis[APP_KEY].catch(() => null) : null;
  if (app?.sender && !app.sender.running) await drainSender(app);
}
