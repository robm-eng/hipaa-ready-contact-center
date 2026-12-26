// Which staff pages care about one saved Center change. Works on record keys
// and the known staff fields only; returns agent ids and nothing else (no
// caller data ever leaves this function).
const TARGET_PREFIXES = new Set(["call", "history", "callback", "draft", "agent"]);

function addId(out, value) {
  if (typeof value !== "string") return;
  const id = value.trim();
  if (id) out.add(id);
}

function addCallStaff(call, out) {
  if (!call || typeof call !== "object" || Array.isArray(call)) return;
  addId(out, call.agent_id);
  addId(out, call.offered_agent_id);
  addCallParticipants(call, out);
}

function addCallParticipants(call, out) {
  const transfer = call.transfer;
  if (transfer && typeof transfer === "object") {
    addId(out, transfer.from);
    addId(out, transfer.to);
    addId(out, transfer.agent_id);
    addId(out, transfer.agentId);
    addId(out, transfer.taken_by);
    addId(out, transfer.by);
    if (transfer.target && typeof transfer.target === "object") {
      addId(out, transfer.target.id);
      addId(out, transfer.target.agentId);
      addId(out, transfer.target.agent_id);
    }
  }
  if (call.joining && typeof call.joining === "object") {
    addId(out, call.joining.agentId);
    addId(out, call.joining.agent_id);
  }
  if (Array.isArray(call.parts)) {
    for (const part of call.parts) addId(out, part?.agent_id ?? part?.agentId);
  }
  if (Array.isArray(call.listen)) {
    for (const id of call.listen) addId(out, id);
  }
  if (Array.isArray(call.coach)) {
    for (const item of call.coach) {
      if (typeof item === "string") addId(out, item);
      else if (item && typeof item === "object") {
        addId(out, item.by);
        if (Array.isArray(item.to)) for (const id of item.to) addId(out, id);
      }
    }
  }
  if (Array.isArray(call.gate_staff)) {
    for (const id of call.gate_staff) addId(out, id);
  }
  if (Array.isArray(call.owner_lost_candidates)) {
    for (const entry of call.owner_lost_candidates) {
      addId(out, entry?.agentId ?? entry?.agent_id ?? entry?.id);
    }
  }
}

function addRecordStaff(key, record, out) {
  if (!record || typeof record !== "object" || Array.isArray(record)) return;
  const sep = key.indexOf(":");
  const prefix = sep > 0 ? key.slice(0, sep) : key;
  if (prefix === "call") addCallStaff(record, out);
  else if (prefix === "history") addCallStaff(record.call, out);
  else if (prefix === "callback") {
    addId(out, record.agent_id);
    addId(out, record.offered_agent_id);
  } else if (prefix === "draft") addId(out, record.agent_id);
  else if (prefix === "agent") addId(out, record.id ?? key.slice(sep + 1));
}

// entries: [{ key, before, after }]
export function staffForChangedRecords(entries) {
  const out = new Set();
  let allStaff = false;
  for (const entry of entries || []) {
    const key = typeof entry?.key === "string" ? entry.key : "";
    if (!key) continue;
    const sep = key.indexOf(":");
    const prefix = sep > 0 ? key.slice(0, sep) : key;
    if (!TARGET_PREFIXES.has(prefix)) allStaff = true;
    addRecordStaff(key, entry.before, out);
    addRecordStaff(key, entry.after, out);
  }
  if (out.size === 0) allStaff = true;
  return { staff: [...out], allStaff };
}
