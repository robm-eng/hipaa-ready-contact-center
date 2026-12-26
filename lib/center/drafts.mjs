import { callPlans } from "./calls.mjs";
import {
  viewerPermissions,
  canViewAllPermissions,
  hasPermission,
} from "../access.mjs";

const DRAFT_PREFIX = "draft:";

function httpError(status, code, message) {
  const error = new Error(message);
  error.status = status;
  if (code) error.code = code;
  return error;
}

function draftKey(callId, agentId) {
  return `${DRAFT_PREFIX}${callId}:${agentId}`;
}

function callFromState(state, callId) {
  return state[`call:${callId}`] ?? state[`history:${callId}`]?.call ?? null;
}

function savePlan(state, event, now) {
  const callId = String(event.callId ?? "");
  const call = callFromState(state, callId);
  if (!call) throw httpError(404, null, "Unknown call");
  if (call.disposition) {
    throw httpError(409, "CALL_DISPOSED", "This call is already finished.");
  }
  const agentId = String(event.agentId ?? "").trim();
  if (!agentId) throw httpError(400, null, "An agent is required.");
  const cleanNotes = String(event.notes ?? "").slice(0, 4000);
  const cleanOutcome = event.outcome ? String(event.outcome).trim().slice(0, 80) || null : null;
  const key = draftKey(callId, agentId);
  if (!cleanNotes.trim() && !cleanOutcome) {
    delete state[key];
    return { keys: [key], commands: [], result: { draft: null } };
  }
  const draft = {
    call_id: callId,
    agent_id: agentId,
    notes: cleanNotes,
    outcome: cleanOutcome,
    updated_at: new Date(now).toISOString(),
  };
  state[key] = draft;
  return { keys: [key], commands: [], result: { draft: { ...draft } } };
}

function deletePlan(state, event) {
  const callId = String(event.callId ?? "");
  const agentId = event.agentId ? String(event.agentId).trim() : null;
  const prefix = agentId ? draftKey(callId, agentId) : `${DRAFT_PREFIX}${callId}:`;
  const keys = [];
  for (const key of Object.keys(state)) {
    if (key === prefix || (!agentId && key.startsWith(prefix))) {
      delete state[key];
      keys.push(key);
    }
  }
  return { keys, commands: [], result: { deleted: keys.length > 0 } };
}

export function listDrafts(app, viewer = null) {
  const center = app.center;
  const records =
    typeof center.records === "function" ? center.records() ?? {} : center.read();
  let rows = [];
  for (const key in records) {
    if (!key.startsWith(DRAFT_PREFIX)) continue;
    const row = records[key];
    if (!row || typeof row !== "object") continue;
    rows.push(row);
  }
  if (viewer) {
    const permissions = viewerPermissions(viewer);
    if (!canViewAllPermissions(permissions)) {
      if (!hasPermission(permissions, "call:own") || !viewer.agentId) return [];
      rows = rows.filter((row) => row.agent_id === viewer.agentId);
    }
  }
  return rows
    .sort((a, b) => String(b.updated_at ?? "").localeCompare(String(a.updated_at ?? "")))
    .map((row) => ({ ...row }));
}

export function draftsPlans() {
  const baseCallPlans = callPlans();
  return {
    "draft.save": savePlan,
    "draft.delete": deletePlan,
    "call.dispose": (state, event, now) => {
      const outcome = baseCallPlans["call.dispose"](state, event, now);
      const prefix = `${DRAFT_PREFIX}${event.callId}:`;
      const removed = [];
      for (const key of Object.keys(state)) {
        if (key.startsWith(prefix)) {
          delete state[key];
          removed.push(key);
        }
      }
      return { ...outcome, keys: [...(outcome.keys ?? []), ...removed] };
    },
  };
}
