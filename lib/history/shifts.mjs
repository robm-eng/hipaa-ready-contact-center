// Working-time shift rows: one small pending history row whenever a staff
// member crosses between working (Available, Busy) and not working, or signs
// in or out of a staff-linked session.
const WORKING_STATUSES = new Set(["Available", "Busy"]);
const HISTORY_PREFIX = "history:shift:";

export function isWorkingStatus(status) {
  return WORKING_STATUSES.has(status);
}

export function shiftChange(beforeAgent, afterAgent) {
  const before = isWorkingStatus(beforeAgent?.status);
  const after = isWorkingStatus(afterAgent?.status);
  return before === after ? null : after;
}

const isRecord = (value) => Boolean(value) && typeof value === "object" && !Array.isArray(value);

// Builds the pending rows for every working-status crossing and every
// staff-linked sign-in/sign-out in this turn. Row ids are derived from the
// person and the moment, so a retry or a second appender cannot mint a
// duplicate sequence number. Nothing is mutated on failure.
export function appendShiftRows(previous, next, keys, now) {
  const changes = {};
  const reported = [...keys]
    .filter((key) => typeof key === "string" && (key.startsWith("agent:") || key.startsWith("session:")))
    .sort();
  if (reported.length === 0) return changes;

  const rows = new Map();
  const addShift = (agentId, working) => {
    if (!agentId) return;
    const id = `shift:${agentId}:${now}`;
    const historyKey = `${HISTORY_PREFIX}${id.slice("shift:".length)}`;
    if (rows.has(historyKey) || next[historyKey] || previous[historyKey]) return;
    rows.set(historyKey, {
      id,
      kind: "shift",
      finishedAt: now,
      shift: { agent_id: agentId, at: new Date(now).toISOString(), working },
    });
  };

  for (const key of reported) {
    if (!key.startsWith("agent:")) continue;
    const agentId = key.slice("agent:".length);
    if (!agentId) continue;
    const before = previous[key];
    const after = next[key];
    if (!isRecord(before) || !isRecord(after)) continue;
    const working = shiftChange(before, after);
    if (working === null) continue;
    addShift(agentId, working);
  }

  for (const key of reported) {
    if (!key.startsWith("session:")) continue;
    const before = previous[key];
    const after = next[key];
    const beforeActive = isRecord(before) && !before.revoked_at;
    const afterActive = isRecord(after) && !after.revoked_at;
    const signedIn = !isRecord(before) && afterActive;
    const signedOut = beforeActive && (!isRecord(after) || Boolean(after.revoked_at));
    if (!signedIn && !signedOut) continue;
    const session = isRecord(after) ? after : before;
    const userId = session?.user_id;
    const person = next[`person:${userId}`] ?? previous[`person:${userId}`];
    const staffId = typeof person?.staff_id === "string" ? person.staff_id : "";
    if (!staffId) continue;
    const agentKey = `agent:${staffId}`;
    const agent = next[agentKey] ?? previous[agentKey];
    if (!isRecord(agent)) continue;
    // Seeding or importing the staff record in the same turn as the session
    // (app bootstrap) is not a sign-in; only a session opened beside an
    // existing staff record is.
    if (signedIn && !isRecord(previous[agentKey])) continue;
    if (signedOut && !isRecord(next[agentKey])) continue;
    addShift(staffId, signedIn ? isWorkingStatus(agent.status) : false);
  }

  for (const [key, row] of rows) {
    next[key] = row;
    changes[key] = row;
  }
  return changes;
}
