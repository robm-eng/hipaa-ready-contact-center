// Staff browser connections: attach, renewal overlap, takeover, and close.
import { sendText, closeWs, textOfMessage } from "./socket.mjs";

function newBrowserRec(ws, payload, socket, pending, key = payload.user) {
  return {
    key, user: payload.user, name: payload.name || payload.user, tab: payload.tab || "",
    ws, connectedAt: Date.now(), muted: false, lastAudioAt: null, seq: 0,
    socket, pending, renewTimer: null,
  };
}

export function attachBrowser(core, roomId, ws, payload) {
  const room = core.getRoom(roomId);
  if (room.ended) {
    sendText(ws, JSON.stringify({ t: "bye", reason: "ended" }));
    closeWs(ws, 4000, "ended");
    return;
  }
  core.markJtiUsed(room, payload.jti, payload.exp);
  room.knownStaff.add(payload.user);
  core.persistRoom(room);
  // Notice-only staff rooms keep one socket per token/tab so several tabs for
  // the same person never take each other over; call rooms stay one per user.
  const key = room.noticeOnly ? `${payload.user}\u0000${payload.jti}` : payload.user;
  const existing = room.browsers.get(key);
  const socket = core.nextSocket(room, payload.user);
  if (existing && payload.renew === true) {
    const oldPending = room.pendingRenews.get(key);
    if (oldPending) {
      if (oldPending.renewTimer) clearTimeout(oldPending.renewTimer);
      room.pendingRenews.delete(key);
      closeWs(oldPending.ws, 4002, "renew_failed");
    }
    const rec = newBrowserRec(ws, payload, socket, true, key);
    if (ws && typeof ws.on === "function") {
      ws.on("message", (data, isBinary) => handleBrowserSocketMessage(core, room, rec, data, isBinary));
      ws.on("close", (code) => handleBrowserSocketClose(core, room, rec, code));
    }
    room.pendingRenews.set(key, rec);
    sendText(ws, JSON.stringify(core.stateFor(room, rec.user)));
    rec.renewTimer = setTimeout(() => {
      if (room.ended || room.pendingRenews.get(key) !== rec) return;
      room.pendingRenews.delete(key);
      closeWs(ws, 4002, "renew_failed");
    }, core.renewWindowMs);
    rec.renewTimer.unref?.();
    core.log(`browser_renew_pending room=${room.id} user=${rec.user}`);
    return;
  }
  const rec = newBrowserRec(ws, payload, socket, false, key);
  if (existing) {
    room.browsers.set(key, rec); // replacement is current before old closes
    core.dropQueue(room, existing.ws);
    sendText(existing.ws, JSON.stringify({ t: "bye", reason: "taken_over" }));
    closeWs(existing.ws, 4001, "taken_over");
  } else {
    room.browsers.set(key, rec);
  }
  room.stats.browserConnections += 1;
  if (ws && typeof ws.on === "function") {
    ws.on("message", (data, isBinary) => handleBrowserSocketMessage(core, room, rec, data, isBinary));
    ws.on("close", (code) => handleBrowserSocketClose(core, room, rec, code));
  }
  core.log(`browser_connected room=${room.id} user=${rec.user}`);
  if (!room.noticeOnly) sendText(ws, JSON.stringify(core.stateFor(room, rec.user)));
  core.postAppEvent(room, "staff_connected", rec.user, { socket: rec.socket });
  core.syncRoom(room, core.now());
  core.broadcastState(room);
}

function handleBrowserSocketMessage(core, room, rec, data, isBinary) {
  if (room.pendingRenews.get(rec.key) === rec) {
    handlePendingBrowserMessage(core, room, rec, data, isBinary);
    return;
  }
  if (room.browsers.get(rec.key) !== rec) return;
  core.handleBrowserMessage(room, rec, data, isBinary);
}

function handlePendingBrowserMessage(core, room, rec, data, isBinary) {
  if (room.pendingRenews.get(rec.key) !== rec) return;
  if (isBinary) return;
  const text = textOfMessage(data, false);
  if (text == null) return;
  let msg;
  try { msg = JSON.parse(text); } catch { return; }
  if (!msg || typeof msg !== "object") return;
  if (msg.t === "ping") {
    room.stats.pings += 1;
    sendText(rec.ws, JSON.stringify({ t: "pong", at: msg.at ?? null }));
    return;
  }
  if (msg.t === "renewed") swapRenewSocket(core, room, rec);
}

function swapRenewSocket(core, room, rec) {
  if (room.pendingRenews.get(rec.key) !== rec) return;
  if (rec.renewTimer) { clearTimeout(rec.renewTimer); rec.renewTimer = null; }
  room.pendingRenews.delete(rec.key);
  const old = room.browsers.get(rec.key);
  rec.pending = false;
  room.browsers.set(rec.key, rec);
  if (old) {
    core.dropQueue(room, old.ws);
    sendText(old.ws, JSON.stringify({ t: "bye", reason: "replaced" }));
    closeWs(old.ws, 4001, "replaced");
  }
  sendText(rec.ws, JSON.stringify(core.stateFor(room, rec.user)));
  core.postAppEvent(room, "staff_connected", rec.user, { socket: rec.socket });
  core.log(`browser_renewed room=${room.id} user=${rec.user} socket=${rec.socket}`);
}

function handleBrowserSocketClose(core, room, rec, code) {
  room.stats.browserCloses.push({ user: rec.user, code, at: Date.now() });
  if (room.stats.browserCloses.length > 100) room.stats.browserCloses.shift();
  if (room.pendingRenews.get(rec.key) === rec) {
    if (rec.renewTimer) { clearTimeout(rec.renewTimer); rec.renewTimer = null; }
    room.pendingRenews.delete(rec.key);
    return;
  }
  if (room.browsers.get(rec.key) !== rec) return;
  room.browsers.delete(rec.key);
  core.dropQueue(room, rec.ws);
  core.log(`browser_closed room=${room.id} user=${rec.user} code=${code}`);
  if (!room.ended) {
    core.postAppEvent(room, "staff_lost", rec.user, { socket: rec.socket });
    core.syncRoom(room, core.now());
    core.broadcastState(room);
  }
}
