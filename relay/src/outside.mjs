// Outside phone leg: stream=@outside marker, guard timer, attach/close.
import { OUTSIDE_GUARD_MS, guardToneFrame } from "./mix.mjs";
import { isOpen, closeWs } from "./socket.mjs";

export function isOutsideStreamUrl(streamUrl) {
  if (typeof streamUrl !== "string") return false;
  try {
    return new URL(streamUrl, "http://placeholder.local").searchParams.get("stream") === "@outside";
  } catch {
    return false;
  }
}

export function clearOutsideGuard(room) {
  const o = room.outside;
  if (!o) return;
  if (o.guardTimer) { clearTimeout(o.guardTimer); o.guardTimer = null; }
  o.guardUntil = 0;
}

export function startOutsideGuard(core, room, now) {
  const o = room.outside;
  if (!o) return;
  clearOutsideGuard(room);
  o.guardUntil = now + OUTSIDE_GUARD_MS;
  if (o.ready && isOpen(o.ws)) core.sendLegMedia(room, o, guardToneFrame(0), false);
  o.guardTimer = setTimeout(() => {
    if (room.ended || room.outside !== o) return;
    o.guardTimer = null;
    o.guardUntil = 0;
    core.syncRoom(room, core.now());
  }, OUTSIDE_GUARD_MS);
  o.guardTimer.unref?.();
}

export function attachOutsideLeg(core, room, ws, meta = {}) {
  if (room.outside) {
    const old = room.outside;
    clearOutsideGuard(room);
    room.outside = null;
    core.dropQueue(room, old.ws);
    if (old.ws && old.ws !== ws) closeWs(old.ws, 1000, "replaced");
  }
  clearOutsideGuard(room);
  const socket = core.nextSocket(room, "@outside");
  const o = {
    user: "@outside", socket, ws, connectedAt: Date.now(), streamUrl: meta.streamUrl || "",
    ready: false, hasMedia: false, guardUntil: 0, guardTimer: null,
  };
  room.outside = o;
  core.updateLegSockets(room);
  ws.on("message", (data, isBinary) => core.handleTelnyxMessage(room, ws, data, isBinary, "outside"));
  ws.on("close", (code) => {
    if (room.outside !== o) return;
    if (o.guardTimer) { clearTimeout(o.guardTimer); o.guardTimer = null; }
    o.guardUntil = 0;
    room.outside = null;
    core.dropQueue(room, ws);
    core.updateLegSockets(room);
    if (!room.ended) core.syncRoom(room, core.now());
    core.log(`outside_closed room=${room.id} code=${code}`);
  });
}
