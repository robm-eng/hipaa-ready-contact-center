import { engineFromCallRecords } from "./calls.mjs";
import { staffRows, presenceRows, lineRows } from "./transfers.mjs";
import { transferInvolved } from "../transfers.mjs";
import { viewerScope } from "../access.mjs";

const OPEN_CALLBACK_STATUSES = new Set(["pending", "calling", "failed"]);
const LINE_MANAGEMENT_FIELDS = [
  "business_hours",
  "after_hours_message",
  "max_wait_seconds",
  "max_waiting",
  "overflow_queue_id",
];

function agentQueue(queue) {
  const safe = { ...queue };
  for (const field of LINE_MANAGEMENT_FIELDS) delete safe[field];
  return safe;
}

function buildState(center, nowMs = Date.now()) {
  const records =
    typeof center.savedRecords === "function"
      ? center.savedRecords() ?? {}
      : typeof center.records === "function"
        ? center.records() ?? {}
        : center.read();
  const engine = engineFromCallRecords(records);
  const snapshot = engine.snapshot({ liveOnly: true });
  snapshot.staff = staffRows(engine, snapshot);
  snapshot.presence = presenceRows(engine, snapshot);
  snapshot.lines = lineRows(engine, nowMs, snapshot);
  snapshot.callbacks = (snapshot.callbacks ?? [])
    .filter((callback) => OPEN_CALLBACK_STATUSES.has(callback.status))
    .map((callback) => {
      if (!callback.offered_agent_id) return callback;
      const until = Date.parse(String(callback.offer_expires_at ?? ""));
      if (Number.isFinite(until) && until <= nowMs) {
        return { ...callback, offered_agent_id: null, offer_expires_at: null };
      }
      return callback;
    });
  const settings = snapshot.settings ?? {};
  return {
    version: center.version,
    mode: settings.mode ?? "demo",
    softphone: { enabled: Boolean(settings.softphone) },
    snapshot,
  };
}

function emptyState(state) {
  return {
    version: state.version,
    mode: state.mode,
    softphone: state.softphone,
    viewer: { scoped: true, denied: true },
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
      queuesView: [],
      staff: [],
      lines: [],
      presence: {},
    },
  };
}

// Mirrors runtime scopeStateForViewer for an agent: own agent only, own or
// offered calls, calls where the agent is part of a transfer, plus queued
// calls matching the agent's skills (other callers redacted; a call held for
// a transfer is never shown by skill alone), own or unassigned matching
// callbacks, legs for visible calls, no contacts or routes, staff names and
// availability the transfer screen needs, and only safe settings fields.
function scopeForAgent(state, agentId) {
  const snap = state.snapshot ?? {};
  const ownAgent = (snap.agents ?? []).find((agent) => agent.id === agentId) ?? null;
  const queues = snap.queues ?? [];
  const queueById = new Map(queues.map((queue) => [queue.id, queue]));
  const skills = new Set(
    (ownAgent?.skills ?? []).map((entry) => entry?.skill).filter(Boolean),
  );
  const visibleCalls = (snap.calls ?? []).filter((call) => {
    if (transferInvolved(call, agentId)) return true;
    if (call.transfer || call.joining || call.owner_lost_at != null) return false;
    if (call.state === "queued") {
      const queue = queueById.get(call.queue_id);
      return Boolean(queue && skills.has(queue.skill));
    }
    return false;
  });
  const ownCallIds = new Set(
    visibleCalls
      .filter((call) => transferInvolved(call, agentId))
      .map((call) => call.id),
  );
  const calls = visibleCalls.map((call) =>
    ownCallIds.has(call.id)
      ? call
      : { ...call, caller_number: "[redacted]", caller_label: "Caller" },
  );
  const callIds = new Set(calls.map((call) => call.id));
  const callbacks = (snap.callbacks ?? [])
    .map((callback) => {
      if (callback.agent_id === agentId || callback.offered_agent_id === agentId) {
        return { visible: "whole", callback };
      }
      if (callback.agent_id || callback.offered_agent_id) {
        return { visible: "hide", callback };
      }
      if (!["pending", "failed"].includes(callback.status)) {
        return { visible: "hide", callback };
      }
      if (callback.queue_id) {
        const queue = queueById.get(callback.queue_id);
        if (!queue || !skills.has(queue.skill)) {
          return { visible: "hide", callback };
        }
      }
      return { visible: "redacted", callback };
    })
    .filter((entry) => entry.visible !== "hide")
    .map(({ visible, callback }) =>
      visible === "redacted"
        ? { ...callback, phone: "[redacted]", name: "Caller" }
        : callback,
    );
  return {
    version: state.version,
    mode: state.mode,
    softphone: state.softphone,
    configuredForLive: Boolean(
      state.liveReady ?? (snap.settings?.connectionId && snap.settings?.fromNumber),
    ),
    viewer: { scoped: true, agentId, role: "agent" },
    snapshot: {
      agents: ownAgent ? [ownAgent] : [],
      queues: queues.map(agentQueue),
      contacts: [],
      routes: [],
      dispositions: snap.dispositions ?? [],
      calls,
      legs: (snap.legs ?? []).filter((leg) => callIds.has(leg.work_item_id)),
      callbacks,
      staff: snap.staff ?? [],
      lines: snap.lines ?? [],
      presence: snap.presence ?? {},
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
}

// Light poll view: no legs, contacts, routes or endpoint details.
function lightenState(state) {
  const snap = state.snapshot ?? {};
  const light = {
    version: state.version,
    mode: state.mode,
    softphone: state.softphone ?? { enabled: false },
    light: true,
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
      staff: snap.staff ?? [],
      lines: snap.lines ?? [],
      presence: snap.presence ?? {},
      settings: {
        autoRing: Boolean(snap.settings?.autoRing),
        retentionDays: snap.settings?.retentionDays,
        mode: snap.settings?.mode,
        softphone: Boolean(snap.settings?.softphone),
      },
      queuesView: snap.queuesView ?? [],
    },
  };
  if (state.viewer) light.viewer = state.viewer;
  if (state.configuredForLive !== undefined) {
    light.configuredForLive = state.configuredForLive;
  }
  return light;
}

export function createClient({ center, clock = Date.now } = {}) {
  if (
    !center ||
    typeof center.submit !== "function" ||
    typeof center.read !== "function" ||
    typeof center.subscribe !== "function"
  ) {
    throw new TypeError("createClient needs a center with submit, read and subscribe");
  }

  return {
    get version() {
      return center.version;
    },
    submit(event) {
      return center.submit(event);
    },
    read(viewer, { light = false } = {}) {
      const now = Number(clock());
      const state = buildState(center, Number.isFinite(now) ? now : Date.now());
      const scope = viewerScope(viewer);
      if (scope.scope === "all") {
        return light ? lightenState(state) : state;
      }
      if (scope.scope === "own") {
        const scoped = scopeForAgent(state, scope.agentId);
        return light ? lightenState(scoped) : scoped;
      }
      const empty = emptyState(state);
      return light ? lightenState(empty) : empty;
    },
    subscribe(listener) {
      if (typeof listener !== "function") {
        throw new TypeError("subscribe needs a listener function");
      }
      return center.subscribe(listener);
    },
  };
}
