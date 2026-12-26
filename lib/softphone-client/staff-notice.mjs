// Small persistent page socket to the sound program's staff notice room.
// The server sends only {"t":"changed"} (no caller data); the page then
// re-reads its own /api/state once. Best effort: retries with the same short
// backoff as the call socket and never blocks the page.
import {
  SUBPROTOCOL,
  PING_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  encodePing,
  parseRelayMessage,
  backoffDelay,
} from "./protocol.mjs";

export const STAFF_TOKEN_URL = "/api/softphone/staff-token";

function terminalTokenStatus(status) {
  return Number.isInteger(status) && status >= 400 && status < 500 && status !== 408 && status !== 429;
}

export function startStaffNotice(options = {}) {
  const agentId = String(options.agentId ?? "").trim();
  const onChanged = typeof options.onChanged === "function" ? options.onChanged : () => {};
  const tokenUrl = options.tokenUrl || STAFF_TOKEN_URL;
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const WebSocketCtor = options.WebSocketCtor || globalThis.WebSocket;
  const setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
  const clearTimer = options.clearTimer || ((id) => clearTimeout(id));
  const now = options.now || (() => Date.now());
  const tab = String(options.tab || "");
  const pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS;
  const pongTimeoutMs = options.pongTimeoutMs ?? PONG_TIMEOUT_MS;
  const retryMaxMs = options.retryMaxMs ?? 4000;

  let stopped = !agentId || !fetchImpl || typeof WebSocketCtor !== "function";
  let generation = 0;
  let socket = null;
  let retryTimer = null;
  let pingTimer = null;
  let watchdogTimer = null;
  let pongTimer = null;
  let attempt = 0;
  let lastPongAt = 0;

  function clearTimers() {
    if (retryTimer !== null) { clearTimer(retryTimer); retryTimer = null; }
    if (pingTimer !== null) { clearTimer(pingTimer); pingTimer = null; }
    if (watchdogTimer !== null) { clearTimer(watchdogTimer); watchdogTimer = null; }
    if (pongTimer !== null) { clearTimer(pongTimer); pongTimer = null; }
  }

  function closeSocket() {
    const old = socket;
    socket = null;
    if (old) {
      try { old.onopen = null; old.onmessage = null; old.onclose = null; old.onerror = null; } catch {}
      try { old.close(1000); } catch {}
    }
  }

  function scheduleRetry(gen) {
    if (stopped || gen !== generation) return;
    clearTimers();
    closeSocket();
    const delay = Math.min(retryMaxMs, backoffDelay(attempt));
    attempt += 1;
    retryTimer = setTimer(() => {
      retryTimer = null;
      void connect();
    }, delay);
    if (retryTimer && typeof retryTimer.unref === "function") retryTimer.unref();
  }

  function startTimers(gen) {
    lastPongAt = now();
    const ping = () => {
      if (stopped || gen !== generation || !socket) return;
      try { socket.send(encodePing(now())); } catch {}
      pingTimer = setTimer(ping, pingIntervalMs);
      if (pingTimer && typeof pingTimer.unref === "function") pingTimer.unref();
    };
    const watch = () => {
      if (stopped || gen !== generation || !socket) return;
      if (now() - lastPongAt >= pongTimeoutMs) {
        scheduleRetry(gen);
        return;
      }
      watchdogTimer = setTimer(watch, Math.min(1000, Math.max(50, pongTimeoutMs / 4)));
      if (watchdogTimer && typeof watchdogTimer.unref === "function") watchdogTimer.unref();
    };
    pingTimer = setTimer(ping, pingIntervalMs);
    if (pingTimer && typeof pingTimer.unref === "function") pingTimer.unref();
    watchdogTimer = setTimer(watch, Math.min(1000, Math.max(50, pongTimeoutMs / 4)));
    if (watchdogTimer && typeof watchdogTimer.unref === "function") watchdogTimer.unref();
  }

  async function connect() {
    if (stopped) return;
    const gen = ++generation;
    clearTimers();
    closeSocket();
    let response;
    try {
      response = await fetchImpl(tokenUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentId, tab }),
      });
    } catch {
      scheduleRetry(gen);
      return;
    }
    if (stopped || gen !== generation) return;
    if (!response || !response.ok) {
      if (response && terminalTokenStatus(Number(response.status))) {
        stopped = true;
        return;
      }
      scheduleRetry(gen);
      return;
    }
    let ticket = null;
    try { ticket = await response.json(); } catch { ticket = null; }
    if (stopped || gen !== generation) return;
    if (!ticket || typeof ticket.url !== "string" || typeof ticket.token !== "string") {
      scheduleRetry(gen);
      return;
    }
    let next;
    try {
      next = new WebSocketCtor(ticket.url, [SUBPROTOCOL, ticket.token]);
    } catch {
      scheduleRetry(gen);
      return;
    }
    socket = next;
    next.onopen = () => {
      if (stopped || gen !== generation || socket !== next) {
        try { next.close(1000); } catch {}
        return;
      }
      attempt = 0;
      startTimers(gen);
    };
    next.onmessage = (event) => {
      if (stopped || gen !== generation || socket !== next) return;
      if (typeof event?.data !== "string") return;
      const message = parseRelayMessage(event.data);
      if (!message) return;
      if (message.t === "pong") {
        lastPongAt = now();
        return;
      }
      if (message.t === "changed") {
        try { onChanged(); } catch {}
      }
    };
    next.onclose = () => {
      if (stopped || gen !== generation || socket !== next) return;
      scheduleRetry(gen);
    };
    next.onerror = () => {};
  }

  function stop() {
    stopped = true;
    generation += 1;
    clearTimers();
    closeSocket();
  }

  if (!stopped) void connect();
  return {
    stop,
    get stopped() { return stopped; },
    reconnect() {
      if (stopped) return;
      attempt = 0;
      void connect();
    },
  };
}
