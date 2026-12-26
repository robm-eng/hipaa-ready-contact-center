import { normalizePhoneInput } from "../phone.mjs";

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

export function normalizeAudit(raw, finishedAt) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const action = typeof raw.action === "string" ? raw.action : "";
  if (!action) return null;
  const finished = Number(finishedAt);
  const at =
    typeof raw.at === "string" && raw.at
      ? raw.at
      : Number.isFinite(finished)
        ? new Date(finished).toISOString()
        : null;
  return {
    userId: raw.userId ?? null,
    role: raw.role ?? null,
    action,
    resource: raw.resource ?? null,
    detail: raw.detail ?? "",
    at,
  };
}

export function normalizeShift(raw, finishedAt) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const agentId = typeof raw.agent_id === "string" ? raw.agent_id : "";
  if (!agentId) return null;
  const finished = Number(finishedAt);
  const at =
    typeof raw.at === "string" && raw.at
      ? raw.at
      : Number.isFinite(finished)
        ? new Date(finished).toISOString()
        : null;
  if (typeof raw.working !== "boolean") return null;
  return { agent_id: agentId, at, working: raw.working };
}

function normalizeEntry(entry) {
  if (!entry || typeof entry !== "object" || !entry.id) return null;
  const finishedAt = Number(entry.finishedAt ?? 0);
  if (entry.kind === "audit") {
    const audit = normalizeAudit(entry.audit, finishedAt);
    return audit ? { id: String(entry.id), kind: "audit", audit, finishedAt } : null;
  }
  if (entry.kind === "shift") {
    const shift = normalizeShift(entry.shift, finishedAt);
    return shift ? { id: String(entry.id), kind: "shift", shift, finishedAt } : null;
  }
  if (!entry.call) return null;
  return {
    id: String(entry.id),
    call: entry.call,
    legs: Array.isArray(entry.legs) ? entry.legs : [],
    finishedAt,
  };
}

export function pendingHistoryRows(records = {}) {
  const out = [];
  for (const [key, value] of Object.entries(records ?? {})) {
    if (!key.startsWith("history:") || !value || typeof value !== "object") continue;
    const entry = normalizeEntry(value);
    if (entry) out.push(entry);
  }
  return out;
}

// Stored history rows and pending Center rows are keyed by call id; a call that
// exists in both is returned once. Newest created_at first, as engine.snapshot.
export function mergeHistoryEntries(stored = [], pending = []) {
  const byId = new Map();
  for (const raw of stored ?? []) {
    const entry = normalizeEntry(raw);
    if (entry?.call) byId.set(entry.id, entry);
  }
  for (const raw of pending ?? []) {
    const entry = normalizeEntry(raw);
    if (!entry?.call) continue;
    const existing = byId.get(entry.id);
    if (!existing || entry.finishedAt >= existing.finishedAt) byId.set(entry.id, entry);
  }
  const calls = [...byId.values()].sort((a, b) => {
    const byCreated = String(b.call.created_at ?? "").localeCompare(String(a.call.created_at ?? ""));
    if (byCreated !== 0) return byCreated;
    return String(a.id).localeCompare(String(b.id));
  });
  const legs = [];
  for (const entry of calls) {
    legs.push(...entry.legs.map(clone));
  }
  return { calls: calls.map((entry) => clone(entry.call)), legs };
}

function hasClientOnlyFilter(filters = {}) {
  return Boolean(
    String(filters.term ?? "").trim() ||
      String(filters.label ?? "").trim() ||
      String(filters.number ?? "").trim(),
  );
}

function parseLimit(limit) {
  if (limit === null || limit === undefined) return null;
  const value = Number(limit);
  if (!Number.isFinite(value)) return null;
  return Math.max(0, Math.floor(value));
}

export async function readFinishedCalls({
  store,
  records,
  filters: nestedFilters = null,
  limit = null,
  window = null,
  ...flatFilters
} = {}) {
  const filters = {
    ...(flatFilters && typeof flatFilters === "object" ? flatFilters : {}),
    ...(nestedFilters && typeof nestedFilters === "object" ? nestedFilters : {}),
  };
  const maxRows = parseLimit(limit);
  if (maxRows === 0) return { calls: [], legs: [] };
  const pending = pendingHistoryRows(records ?? {});
  const pendingCalls = pending.filter((entry) => entry.call);
  const pendingCount = pendingCalls.length;
  const windowSinceMs = window ? Date.parse(String(window.since ?? "")) : null;
  const newest = window ? Math.max(1, Math.floor(Number(window.newest) || 6)) : null;
  const clientOnly = hasClientOnlyFilter(filters);
  let stored = [];
  const canFilter = store && typeof store.readFiltered === "function";
  if (canFilter) {
    if (
      window &&
      !clientOnly &&
      Number.isFinite(windowSinceMs) &&
      typeof store.readWindow === "function"
    ) {
      stored = await store.readWindow(filters, {
        since: new Date(windowSinceMs).toISOString(),
        newest: newest + pendingCount,
      });
    } else {
      const sqlLimit =
        !window && !clientOnly && maxRows !== null && maxRows > 0
          ? maxRows + pendingCount
          : null;
      stored = await store.readFiltered(filters, { limit: sqlLimit });
    }
  } else if (store && typeof store.readAll === "function") {
    stored = await store.readAll();
  }

  // A pending row may be older than the stored copy of the same call. Fetch
  // stored copies that SQL filtering skipped so merging keeps the same winner.
  if (canFilter && pendingCount > 0 && store && typeof store.read === "function") {
    const have = new Set(stored.map((entry) => entry?.id));
    const missing = [...new Set(pendingCalls.map((entry) => entry.id))].filter(
      (id) => !have.has(id),
    );
    if (missing.length > 0) {
      const extra = await store.read(missing);
      if (Array.isArray(extra) && extra.length > 0) stored = stored.concat(extra);
    }
  }

  const merged = mergeHistoryEntries(stored, pending);
  let calls = filterFinishedCalls(merged.calls, filters);
  if (window && Number.isFinite(windowSinceMs)) {
    const recent = new Set(calls.slice(0, newest).map((call) => call.id));
    calls = calls.filter((call) => {
      if (recent.has(call.id)) return true;
      const created = timeOf(call.created_at);
      return created !== null && created >= windowSinceMs;
    });
  }
  if (maxRows !== null) calls = calls.slice(0, maxRows);
  const selected = new Set(calls.map((call) => call.id));
  const legs = merged.legs.filter((leg) => selected.has(leg.work_item_id));
  return { calls, legs };
}

function termText(call) {
  return [
    call.id,
    call.caller_label,
    call.caller_number,
    call.contact_id,
    call.queue_id,
    call.agent_id,
    call.direction,
    call.state,
    call.disposition,
  ]
    .filter((value) => value !== null && value !== undefined)
    .join(" ")
    .toLowerCase();
}

function timeOf(value) {
  const parsed = Date.parse(String(value ?? ""));
  return Number.isFinite(parsed) ? parsed : null;
}

export function filterFinishedCalls(calls = [], filters = {}) {
  const term = String(filters.term ?? "").trim().toLowerCase();
  const rawNumber = String(filters.number ?? "").trim();
  const number = rawNumber ? normalizePhoneInput(rawNumber) || rawNumber : "";
  const label = String(filters.label ?? "").trim().toLowerCase();
  const visibleAgentId =
    filters.visibleAgentId === null || filters.visibleAgentId === undefined
      ? ""
      : String(filters.visibleAgentId);
  const since = filters.since ? Date.parse(String(filters.since)) : null;
  const until = filters.until ? Date.parse(String(filters.until)) : null;
  return (calls ?? []).filter((call) => {
    if (!call) return false;
    if (filters.contactId && call.contact_id !== filters.contactId) return false;
    if (filters.queueId && call.queue_id !== filters.queueId) return false;
    if (filters.agentId && call.agent_id !== filters.agentId) return false;
    if (filters.direction && call.direction !== filters.direction) return false;
    if (filters.state && call.state !== filters.state) return false;
    if (filters.disposition && call.disposition !== filters.disposition) return false;
    if (visibleAgentId) {
      const direct =
        call.agent_id !== null &&
        call.agent_id !== undefined &&
        String(call.agent_id) === visibleAgentId;
      const part = Array.isArray(call.parts)
        ? call.parts.some(
            (item) =>
              item &&
              item.agent_id !== null &&
              item.agent_id !== undefined &&
              String(item.agent_id) === visibleAgentId,
          )
        : false;
      if (!direct && !part) return false;
    }
    if (number) {
      const callNumber = normalizePhoneInput(call.caller_number) || String(call.caller_number ?? "");
      if (callNumber !== number) return false;
    }
    if (label && !String(call.caller_label ?? "").toLowerCase().includes(label)) return false;
    if (term && !termText(call).includes(term)) return false;
    if (since !== null && Number.isFinite(since)) {
      const created = timeOf(call.created_at);
      if (created === null || created < since) return false;
    }
    if (until !== null && Number.isFinite(until)) {
      const created = timeOf(call.created_at);
      if (created === null || created > until) return false;
    }
    return true;
  });
}

export async function searchFinishedCalls({ store, records, limit = null, ...filters } = {}) {
  const finished = await readFinishedCalls({ store, records, filters, limit });
  return finished.calls;
}
