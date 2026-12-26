// Keeps one caller's line waits on the call itself. Pure: a call before and
// after one Center turn in, the call with updated waits (or null if unchanged).
const WAITING_STATES = new Set(["queued", "agent_ringing", "agent_answered"]);

function text(value) {
  return typeof value === "string" && value !== "" ? value : null;
}

function msOf(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value !== "string" || value === "") return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : null;
}

function isoOf(value) {
  const ms = msOf(value);
  return ms === null ? null : new Date(ms).toISOString();
}

function lineNameFrom(resolver, lineId) {
  if (typeof resolver !== "function") return null;
  try {
    return text(resolver(lineId));
  } catch {
    return null;
  }
}

function waitingLineId(call) {
  if (!call || typeof call !== "object") return null;
  if (call.direction !== "inbound") return null;
  if (!WAITING_STATES.has(call.state)) return null;
  return text(call.queue_id);
}

// The newest of the line-entry timestamps. Busy lines update wait_entered_at;
// live rules and overflow update queue_entered_at; old calls fall back to
// waiting_since / created_at.
function lineEnteredAt(call, fallbackIso) {
  let best = null;
  let bestMs = -Infinity;
  for (const field of [
    call?.wait_entered_at,
    call?.queue_entered_at,
    call?.waiting_since,
    call?.created_at,
  ]) {
    const ms = msOf(field);
    if (ms !== null && ms > bestMs) {
      bestMs = ms;
      best = new Date(ms).toISOString();
    }
  }
  return best ?? fallbackIso;
}

function personLive(call) {
  if (!call || typeof call !== "object") return false;
  if (call.state !== "bridged" && call.state !== "held") return false;
  if (text(call.agent_id)) return true;
  return (
    Array.isArray(call.parts) &&
    call.parts.some(
      (part) => part && typeof part === "object" && part.ended_at == null && text(part.agent_id),
    )
  );
}

function answeredAt(before, after, fallbackIso) {
  const beforeConnected = msOf(before?.connected_at);
  const afterConnected = msOf(after?.connected_at);
  if (afterConnected !== null && (beforeConnected === null || afterConnected > beforeConnected)) {
    return new Date(afterConnected).toISOString();
  }
  const beforeParts = new Set(
    (Array.isArray(before?.parts) ? before.parts : [])
      .map((part) => part?.id)
      .filter(Boolean),
  );
  let partMs = null;
  for (const part of Array.isArray(after?.parts) ? after.parts : []) {
    if (!part || typeof part !== "object" || beforeParts.has(part.id)) continue;
    const started = msOf(part.started_at);
    if (started !== null && (partMs === null || started > partMs)) partMs = started;
  }
  if (partMs !== null) return new Date(partMs).toISOString();
  return fallbackIso;
}

function copyWait(wait) {
  return {
    ...wait,
    line_id: text(wait.line_id),
    line_name: text(wait.line_name),
    entered_at: text(wait.entered_at),
    ended_at: text(wait.ended_at),
    how: text(wait.how),
  };
}

function sameWait(a, b) {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, key)) return false;
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function sameWaits(a, b) {
  if (!Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (!sameWait(a[i], b[i])) return false;
  }
  return true;
}

export function reconcileCallWaits(before, after, now, lineName) {
  if (!after || typeof after !== "object" || Array.isArray(after)) return null;
  const nowIso = isoOf(now);
  const hadWaits = Array.isArray(after.waits);
  const source = Array.isArray(before?.waits)
    ? before.waits
    : hadWaits
      ? after.waits
      : [];
  const waits = [];
  for (const item of source) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    waits.push(copyWait(item));
  }
  let openIndex = -1;
  for (let i = waits.length - 1; i >= 0; i -= 1) {
    if (waits[i].ended_at == null) {
      openIndex = i;
      break;
    }
  }
  const beforeLine = waitingLineId(before);
  if (openIndex === -1 && beforeLine) {
    waits.push({
      line_id: beforeLine,
      line_name: lineNameFrom(lineName, beforeLine),
      entered_at: lineEnteredAt(before, nowIso),
      ended_at: null,
      how: null,
    });
    openIndex = waits.length - 1;
  }

  let open = openIndex >= 0 ? waits[openIndex] : null;
  const afterLine = waitingLineId(after);
  const beforeCallback = text(before?.callback_id);
  const afterCallback = text(after?.callback_id);
  const callbackNew = Boolean(afterCallback) && afterCallback !== beforeCallback;
  const live = personLive(after);
  const ended = after.state === "ended" || text(after.ended_at) !== null;

  if (open && afterLine && open.line_id && afterLine !== open.line_id) {
    const newEntered = lineEnteredAt(after, nowIso);
    open.ended_at = newEntered;
    open.how = "moved_on";
    open = {
      line_id: afterLine,
      line_name: lineNameFrom(lineName, afterLine),
      entered_at: newEntered,
      ended_at: null,
      how: null,
    };
    waits.push(open);
  } else if (!open && afterLine) {
    open = {
      line_id: afterLine,
      line_name: lineNameFrom(lineName, afterLine),
      entered_at: lineEnteredAt(after, nowIso),
      ended_at: null,
      how: null,
    };
    waits.push(open);
  }

  if (open) {
    if (live) {
      open.how = "answered";
      open.ended_at = answeredAt(before, after, nowIso);
    } else if (callbackNew) {
      open.how = "callback_asked";
      open.ended_at = nowIso;
    } else if (ended) {
      if (afterCallback) {
        open.how = "callback_asked";
        open.ended_at = nowIso;
      } else {
        open.how = "abandoned";
        open.ended_at = isoOf(after.ended_at) ?? nowIso;
      }
    }
  }

  if (!hadWaits && waits.length === 0) return null;
  if (hadWaits && sameWaits(waits, after.waits)) return null;
  return { ...after, waits };
}
