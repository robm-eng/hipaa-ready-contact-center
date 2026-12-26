// Retention removes or minimizes old finished work. Center records (pending
// history rows, terminal calls, callbacks and drafts) change in one saved turn
// through this plan; stored history rows are handled by lib/retention.mjs.
function terminalCall(call) {
  return Boolean(call && ["ended", "transferred"].includes(call.state));
}

function endedMs(call) {
  const parsed = Date.parse(call?.ended_at ?? call?.updated_at ?? call?.created_at);
  return Number.isFinite(parsed) ? parsed : null;
}

function redactCall(call) {
  let changed = false;
  if (call.caller_number && call.caller_number !== "[redacted]") {
    call.caller_number = "[redacted]";
    changed = true;
  }
  if (call.destination_number && call.destination_number !== "[redacted]") {
    call.destination_number = "[redacted]";
    changed = true;
  }
  if (call.caller_label && call.caller_label !== "Caller") {
    call.caller_label = "Caller";
    changed = true;
  }
  if (call.wrap_notes) {
    call.wrap_notes = null;
    changed = true;
  }
  if (call.transfer_note) {
    call.transfer_note = null;
    changed = true;
  }
  return changed;
}

export function retentionPlan(state, event) {
  const purgeCutoff = Number(event.purgeCutoff);
  const redactCutoff = Number(event.redactCutoff);
  const changes = {};
  const purgeIds = new Set();
  const redactIds = new Set();
  let purgedCalls = 0;
  let redactedCalls = 0;
  let purgedCallbacks = 0;
  let purgedShifts = 0;

  for (const key of [...Object.keys(state)]) {
    if (key.startsWith("call:")) {
      const call = state[key];
      if (!terminalCall(call)) continue;
      const ended = endedMs(call);
      if (ended !== null && ended < purgeCutoff) {
        changes[key] = null;
        purgeIds.add(call.id);
        purgedCalls += 1;
        for (const legKey of Object.keys(state)) {
          if (legKey.startsWith("leg:") && state[legKey]?.work_item_id === call.id) {
            changes[legKey] = null;
          }
        }
        continue;
      }
      if (ended !== null && ended < redactCutoff) {
        const copy = { ...call };
        if (redactCall(copy)) {
          changes[key] = copy;
          redactIds.add(call.id);
          redactedCalls += 1;
        }
      }
      continue;
    }
    if (key.startsWith("history:")) {
      const row = state[key];
      const call = row?.call;
      if (!call) {
        if (row && (row.kind === "shift" || row.shift)) {
          const at = Date.parse(String(row.shift?.at ?? ""));
          const ts = Number.isFinite(at) ? at : Number(row.finishedAt);
          if (Number.isFinite(ts) && ts < purgeCutoff) {
            changes[key] = null;
            purgedShifts += 1;
          }
        }
        continue;
      }
      const ended = endedMs(call);
      if (ended !== null && ended < purgeCutoff) {
        changes[key] = null;
        purgeIds.add(call.id);
        purgedCalls += 1;
        continue;
      }
      if (ended !== null && ended < redactCutoff) {
        const copy = { ...call };
        if (redactCall(copy)) {
          changes[key] = { ...row, call: copy };
          redactIds.add(call.id);
          redactedCalls += 1;
        }
      }
      continue;
    }
    if (key.startsWith("callback:")) {
      const callback = state[key];
      if (!callback) continue;
      const done = !["pending", "calling"].includes(callback.status);
      const ts = Date.parse(callback.updated_at ?? callback.created_at);
      if (!done || !Number.isFinite(ts)) continue;
      if (ts < purgeCutoff) {
        changes[key] = null;
        purgedCallbacks += 1;
        continue;
      }
      if (ts < redactCutoff) {
        const copy = { ...callback };
        if (copy.phone) copy.phone = "[redacted]";
        if (copy.name) copy.name = "Caller";
        if (copy.reason) copy.reason = "[redacted]";
        changes[key] = copy;
      }
    }
  }

  for (const key of [...Object.keys(state)]) {
    if (!key.startsWith("draft:")) continue;
    const draft = state[key];
    if (!draft) continue;
    const updated = Date.parse(draft.updated_at ?? "");
    const stale = Number.isFinite(updated) && updated < purgeCutoff;
    if (purgeIds.has(draft.call_id) || redactIds.has(draft.call_id) || stale) {
      changes[key] = null;
    }
  }

  return {
    changes,
    commands: [],
    result: {
      purged_calls: purgedCalls,
      purged_callbacks: purgedCallbacks,
      purged_shifts: purgedShifts,
      redacted_calls: redactedCalls,
      purgeIds: [...purgeIds],
      redactIds: [...redactIds],
    },
  };
}

// Removes drafts tied to calls that retention already purged or redacted in
// the stored history tables (they are no longer in Center state).
export function retentionDraftsPlan(state, event) {
  const ids = new Set((event.callIds ?? []).map(String));
  const changes = {};
  for (const key of Object.keys(state)) {
    if (!key.startsWith("draft:")) continue;
    const draft = state[key];
    if (draft && ids.has(String(draft.call_id))) changes[key] = null;
  }
  return {
    changes,
    commands: [],
    result: { drafts_deleted: Object.keys(changes).length },
  };
}

export function retentionPlans() {
  return {
    "app.retention": retentionPlan,
    "app.retention.drafts": retentionDraftsPlan,
  };
}
