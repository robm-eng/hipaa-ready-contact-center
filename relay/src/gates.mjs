// Staff live-confirm gates and their retry timers (MIX.md v4).
import { GATE_RETRIES } from "./mix.mjs";
import { isOpen, sendText } from "./socket.mjs";

export function clearGateTimer(room, user) {
  const t = room.gateTimers.get(user);
  if (t) { clearTimeout(t); room.gateTimers.delete(user); }
}

export function clearGateTimers(room) {
  for (const [, timer] of room.gateTimers) clearTimeout(timer);
  room.gateTimers.clear();
}

export function armGate(core, room, user, v) {
  clearGateTimer(room, user);
  const schedule = (attempt) => {
    const timer = setTimeout(() => {
      if (room.ended || room.gate.get(user) !== v) return;
      const b = room.browsers.get(user);
      if (b && isOpen(b.ws)) sendText(b.ws, JSON.stringify(core.stateFor(room, user)));
      if (attempt >= GATE_RETRIES) {
        room.gateTimers.delete(user);
        room.stats.confirmTimeouts += 1;
        core.postAppEvent(room, "confirm_timeout", user, { v });
        return;
      }
      schedule(attempt + 1);
    }, core.gateRetryMs);
    timer.unref?.();
    room.gateTimers.set(user, timer);
  };
  schedule(1);
}

export function confirmGate(core, room, user, v) {
  if (room.gate.get(user) !== v) return false;
  room.gate.delete(user);
  clearGateTimer(room, user);
  if (room.talk.has(user)) room.gateConfirmed.add(user);
  core.syncRoom(room, core.now(), { live: { user, v } });
  core.broadcastState(room);
  return true;
}

// Apply a new control body's talk list and explicit gate ids.
export function updateGates(core, room, talk, gateIds) {
  for (const [user] of [...room.gate]) {
    if (!talk.has(user) || !gateIds.has(user)) {
      room.gate.delete(user);
      clearGateTimer(room, user);
    }
  }
  for (const user of [...room.gateConfirmed]) {
    if (!talk.has(user)) room.gateConfirmed.delete(user);
  }
  for (const id of gateIds) {
    if (!talk.has(id) || room.gateConfirmed.has(id)) continue;
    room.gate.set(id, room.v);
    armGate(core, room, id, room.v);
  }
}
