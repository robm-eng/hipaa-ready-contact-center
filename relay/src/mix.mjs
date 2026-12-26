// Per-listener sound for a relay room (MIX.md v4): who hears whom, straight
// forwarding, the 20 ms mixed-listener clock, source FIFOs, caller hold rule,
// purge rules, and gate planning. Plain functions on 160-byte PCMU frames;
// sockets/timers live in core.mjs.
import {
  SOUND_FRAME_BYTES, mixUlawFrames, encodeUlawInt16,
} from "./contract.mjs";
import { boostStaffFrame } from "./staff-gain.mjs";

export const FRAME_MS = 20;
export const PREFILL_FRAMES = 2;
export const MAX_SOURCE_FRAMES = 3;
export const MAX_FRAME_AGE_MS = 40;
export const OUTSIDE_GUARD_MS = 250;
export const GATE_RETRY_MS = 750;
export const GATE_RETRIES = 3;

export function createMixState() {
  return {
    routes: new Map(), // listener id -> source ids
    queues: new Map(), // listener id -> Map(source id -> { frames: [{payload, at}], started })
    held: { caller: true, outside: false },
    tickDueAt: null,
    lastTickAt: null,
    droppedStale: 0,
    mixCount: 0,
    mixedListeners: 0,
  };
}

export function isSocketOpen(ws) {
  if (!ws) return false;
  if (typeof ws.closed === "boolean") return !ws.closed;
  return ws.readyState === 1;
}

export function staffOpen(room, user) {
  if (!room.browsers) return false;
  const rec = room.browsers.get(user);
  if (!rec) return false;
  if (rec.connected === false) return false;
  return isSocketOpen(rec.ws);
}

export function callerLegOpen(room) {
  return Boolean(room.telnyx && room.telnyxReady && isSocketOpen(room.telnyx.ws));
}

// "caller (when open)" for other listeners: leg open and room not held.
export function callerSourceOpen(room) {
  return !room.hold && callerLegOpen(room);
}

export function outsideConnected(room) {
  const o = room.outside;
  return Boolean(o && o.ready && isSocketOpen(o.ws));
}

export function outsidePlaying(room) {
  const o = room.outside;
  return Boolean(o && o.hasMedia && o.ready && isSocketOpen(o.ws));
}

export function outsideInGuard(room, now = 0) {
  const o = room.outside;
  return Boolean(o && o.guardUntil && now < o.guardUntil);
}

export function outsideHoldActive(room) {
  if (!outsideConnected(room)) return false;
  return !(room.talk && room.talk.has("@outside")) && !(room.consult && room.consult.has("@outside"));
}

// Caller hears hold frames whenever there is no open voice in talk.
export function isCallerHeld(room, now = 0) {
  return sourcesFor(room, "@caller", now).length === 0;
}

// What a listener hears, per MIX.md: caller gets talk (gated staff hidden,
// outside guarded); outside gets talk or consult with gated staff hidden;
// talk/consult staff get their room plus coaches aimed at them; listeners and
// coaches get caller + talk + consult + all coach voices.
function listenerRow(room, listener) {
  if (listener === "@caller") {
    return room.hold ? null : { caller: false, talk: true, consult: false, coach: "none", guard: true };
  }
  if (listener === "@outside") {
    if (!outsideConnected(room)) return null;
    if (room.talk && room.talk.has("@outside")) return { caller: true, talk: true, consult: false, coach: "none" };
    if (room.consult && room.consult.has("@outside")) return { caller: false, talk: false, consult: true, coach: "none" };
    return null;
  }
  if (room.talk && room.talk.has(listener)) {
    // A gated talk staff hears the caller only after confirming (MIX.md line 28/row 51).
    const gated = Boolean(room.gate && room.gate.has(listener));
    return { caller: !gated, talk: true, consult: false, coach: "to" };
  }
  if (room.consult && room.consult.has(listener)) return { caller: false, talk: false, consult: true, coach: "to" };
  if ((room.listen && room.listen.has(listener)) || (room.coach && room.coach.has(listener))) {
    return { caller: true, talk: true, consult: true, coach: "all" };
  }
  return null;
}

function addGroup(out, room, group, listener, row, now) {
  for (const id of group || []) {
    if (id === listener || id === "@caller") continue;
    if (id === "@outside") {
      if (outsidePlaying(room) && !(row.guard && outsideInGuard(room, now))) out.push(id);
      continue;
    }
    // A gated user's frames are forwarded only after the exact live confirm.
    if (room.gate && room.gate.has(id)) continue;
    if (staffOpen(room, id)) out.push(id);
  }
}

function addCoaches(out, room, listener, mode) {
  if (mode === "none") return;
  for (const [by, to] of room.coach || new Map()) {
    if (by === listener) continue;
    if (mode === "to" && (!to || !to.has(listener))) continue;
    if (room.gate && room.gate.has(by)) continue;
    if (staffOpen(room, by)) out.push(by);
  }
}

export function sourcesFor(room, listener, now = 0) {
  if (!room) return [];
  const row = listenerRow(room, listener);
  if (!row) return [];
  const out = [];
  if (row.caller && callerSourceOpen(room)) out.push("@caller");
  if (row.talk) addGroup(out, room, room.talk, listener, row, now);
  if (row.consult) addGroup(out, room, room.consult, listener, row, now);
  addCoaches(out, room, listener, row.coach);
  return uniqueExcluding(out, listener);
}

function uniqueExcluding(list, exclude) {
  const seen = new Set();
  const out = [];
  for (const id of list) {
    if (!id || id === exclude || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function listenerIds(room) {
  const ids = new Set();
  if (callerLegOpen(room)) ids.add("@caller");
  if (outsideConnected(room)) ids.add("@outside");
  for (const [user, rec] of room.browsers || new Map()) {
    if (!isSocketOpen(rec && rec.ws)) continue;
    if ((room.talk && room.talk.has(user)) || (room.consult && room.consult.has(user))
      || (room.listen && room.listen.has(user)) || (room.coach && room.coach.has(user))) {
      ids.add(user);
    }
  }
  return [...ids];
}

export function computeRoutes(room, now = 0) {
  const routes = new Map();
  for (const id of listenerIds(room)) routes.set(id, sourcesFor(room, id, now));
  return routes;
}

// Recompute routes; report listeners to purge and Telnyx legs to clear.
export function reconcile(room, now = 0) {
  if (!room.mix) room.mix = createMixState();
  const mix = room.mix;
  const old = mix.routes;
  const next = computeRoutes(room, now);
  const oldHeld = mix.held;
  const nextHeld = {
    caller: sourcesFor(room, "@caller", now).length === 0,
    outside: outsideHoldActive(room),
  };
  const purged = [];
  const clearLegs = [];

  for (const [listener, prevSources] of old) {
    const nextSources = next.get(listener) || [];
    const lost = prevSources.some((s) => !nextSources.includes(s));
    if (lost) {
      purged.push(listener);
      if (listener === "@caller" || listener === "@outside") clearLegs.push(listener);
    }
  }
  if (oldHeld.caller !== nextHeld.caller) {
    if (!purged.includes("@caller")) purged.push("@caller");
    if (!clearLegs.includes("@caller")) clearLegs.push("@caller");
  }
  if (oldHeld.outside !== nextHeld.outside) {
    if (!purged.includes("@outside")) purged.push("@outside");
    if (!clearLegs.includes("@outside")) clearLegs.push("@outside");
  }
  for (const listener of next.keys()) {
    if (!old.has(listener)) mix.queues.delete(listener);
  }
  for (const listener of purged) mix.queues.delete(listener);

  mix.routes = next;
  mix.held = nextHeld;
  let mixed = 0;
  for (const sources of next.values()) if (sources.length >= 2) mixed += 1;
  mix.mixedListeners = mixed;
  return { routes: next, purged, clearLegs };
}

function bumpDropped(room, n) {
  if (!n) return;
  room.mix.droppedStale += n;
}

export function pushFrame(room, sourceId, payload, now) {
  if (!room.mix) return [];
  const deliveries = [];
  const routes = room.mix.routes;
  const staffVoice = sourceId !== "@caller" && sourceId !== "@outside";
  let frame = null;
  for (const [listener, sources] of routes) {
    if (!sources.includes(sourceId)) continue;
    if (frame === null) frame = staffVoice ? boostStaffFrame(payload) : payload;
    if (sources.length === 1) {
      deliveries.push({ listener, frame });
      continue;
    }
    let byListener = room.mix.queues.get(listener);
    if (!byListener) { byListener = new Map(); room.mix.queues.set(listener, byListener); }
    let q = byListener.get(sourceId);
    if (!q) { q = { frames: [], started: false }; byListener.set(sourceId, q); }
    q.frames.push({ payload: frame, at: now });
    while (q.frames.length > MAX_SOURCE_FRAMES) {
      q.frames.shift();
      bumpDropped(room, 1);
    }
  }
  return deliveries;
}

function popSource(q, now) {
  if (!q) return { frame: null, dropped: 0 };
  let dropped = 0;
  while (q.frames.length && now - q.frames[0].at > MAX_FRAME_AGE_MS) {
    q.frames.shift();
    dropped += 1;
  }
  if (!q.started) {
    if (q.frames.length < PREFILL_FRAMES) return { frame: null, dropped };
    q.started = true;
  }
  if (!q.frames.length) return { frame: null, dropped };
  return { frame: q.frames.shift().payload, dropped };
}

export function mixPcmuFrames(frames) {
  const mixed = mixUlawFrames(frames);
  return mixed || Buffer.alloc(SOUND_FRAME_BYTES, 0xff);
}

// One tick of the mixed-listener clock. One frame per mixed listener; silence
// for any source with no fresh frame. Never catches up.
export function tick(room, now) {
  if (!room.mix) room.mix = createMixState();
  const deliveries = [];
  const routes = room.mix.routes;
  let mixed = 0;
  for (const [listener, sources] of routes) {
    if (sources.length < 2) continue;
    mixed += 1;
    const byListener = room.mix.queues.get(listener);
    const frames = [];
    let dropped = 0;
    for (const source of sources) {
      const q = byListener && byListener.get(source);
      const r = popSource(q, now);
      if (r.dropped) dropped += r.dropped;
      frames.push(r.frame);
    }
    bumpDropped(room, dropped);
    const frame = mixPcmuFrames(frames);
    room.mix.mixCount += 1;
    deliveries.push({ listener, frame });
  }
  room.mix.mixedListeners = mixed;
  room.mix.lastTickAt = now;
  return deliveries;
}

export function isOutsideGuardMove(prev, next) {
  const wasConsult = Boolean(prev && prev.consult && prev.consult.has("@outside"));
  const wasTalk = Boolean(prev && prev.talk && prev.talk.has("@outside"));
  const nowTalk = Boolean(next && next.talk && next.talk.has("@outside"));
  return Boolean(wasConsult && !wasTalk && nowTalk);
}

// Short soft cue played to @outside when leaving private talk for the caller.
export function guardToneFrame(index = 0) {
  const out = Buffer.alloc(SOUND_FRAME_BYTES);
  const sr = 8000;
  for (let i = 0; i < SOUND_FRAME_BYTES; i++) {
    const t = (index * SOUND_FRAME_BYTES + i) / sr;
    const v = 0.05 * Math.sin(2 * Math.PI * 660 * t);
    out[i] = encodeUlawInt16(Math.round(v * 32767));
  }
  return out;
}
