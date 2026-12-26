// Center event plans for history. Removing a pending history row is its own
// saved turn after the history writer has read the row back.
import { liveCall } from "../ui-state.mjs";

function finishedCallRecord(call) {
  if (!call || typeof call !== "object") return false;
  if (call.state !== "ended" && call.state !== "transferred") return false;
  const parts = Array.isArray(call.parts) ? call.parts : [];
  if (parts.some((part) => part.ended_at == null || part.outcome == null)) return false;
  return !liveCall(call);
}

function writtenEntries(event) {
  if (Array.isArray(event?.written)) return event.written;
  if (event?.callId !== undefined && event?.callId !== null) {
    return [{ id: event.callId, finishedAt: event.finishedAt }];
  }
  return [];
}

export function historyPlans() {
  return {
    "history.written": (state, event) => {
      const changes = {};
      const writtenIds = new Set();
      let removed = 0;
      for (const entry of writtenEntries(event)) {
        const id = String(entry?.id ?? "");
        if (!id) continue;
        const key = `history:${id}`;
        if (Object.prototype.hasOwnProperty.call(changes, key)) continue;
        const row = state[key];
        if (!row) continue;
        if (
          entry.finishedAt !== undefined &&
          entry.finishedAt !== null &&
          Number(row.finishedAt) !== Number(entry.finishedAt)
        ) {
          continue;
        }
        changes[key] = null;
        writtenIds.add(id);
        removed += 1;
      }
      if (writtenIds.size > 0) {
        // Once the history row is safely in the history tables, remove the
        // pending row and any finished live call/leg records left beside it.
        for (const id of writtenIds) {
          const callKey = `call:${id}`;
          if (finishedCallRecord(state[callKey])) changes[callKey] = null;
        }
        for (const [key, value] of Object.entries(state)) {
          if (!key.startsWith("leg:") || !value || typeof value !== "object") continue;
          if (Object.prototype.hasOwnProperty.call(changes, key)) continue;
          const callId = String(value.work_item_id ?? "");
          if (!writtenIds.has(callId)) continue;
          const callKey = `call:${callId}`;
          if (value.state === "ended" || finishedCallRecord(state[callKey])) {
            changes[key] = null;
          }
        }
      }
      return {
        changes,
        commands: [],
        result: { removed },
      };
    },
  };
}
