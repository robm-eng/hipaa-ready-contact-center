// WebSocket connection to the softphone relay: token, subprotocol, ping/pong,
// reconnect with short growing waits, mute replay, and backpressure drops.
// All environment pieces are injectable so the rules can be unit tested.

import {
  SUBPROTOCOL,
  PING_INTERVAL_MS,
  PONG_TIMEOUT_MS,
  MAX_BUFFERED_BYTES,
  encodeMediaFrame,
  decodeMediaFrame,
  encodeMute,
  encodePing,
  encodeRenewed,
  parseRelayMessage,
  isTerminalClose,
  backoffDelay,
  shouldDropForBackpressure,
  RENEW_AFTER_MS,
  RENEW_RETRY_MS,
} from "./protocol.mjs";

const WATCHDOG_MS = 1000;
const STABLE_OPEN_MS = 5000;
const OPEN = 1;

export function isTerminalTokenError(error) {
  const status = Number(error?.status);
  if (!Number.isInteger(status)) return false;
  if (status === 408 || status === 429) return false;
  return status >= 400 && status < 500;
}

export class SoftphoneConnection {
  constructor(options = {}) {
    if (typeof options.fetchToken !== "function") {
      throw new Error("fetchToken is required");
    }
    if (typeof options.createSocket !== "function") {
      throw new Error("createSocket is required");
    }
    this.fetchToken = options.fetchToken;
    this.createSocket = options.createSocket;
    this.now = options.now || (() => Date.now());
    this.setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer || ((id) => clearTimeout(id));
    this.onEvent = options.onEvent || (() => {});
    this.pingIntervalMs = options.pingIntervalMs ?? PING_INTERVAL_MS;
    this.pongTimeoutMs = options.pongTimeoutMs ?? PONG_TIMEOUT_MS;
    this.maxBufferedBytes = options.maxBufferedBytes ?? MAX_BUFFERED_BYTES;
    this.prepareTicket =
      typeof options.prepareTicket === "function" ? options.prepareTicket : null;
    this.renewAfterMs = options.renewAfterMs ?? RENEW_AFTER_MS;
    this.renewRetryMs = options.renewRetryMs ?? RENEW_RETRY_MS;

    this.active = false;
    this.generation = 0;
    this.socket = null;
    this.connected = false;
    this.state = "idle";
    this.everOpened = false;
    this.attempt = 0;
    this.muted = false;
    this.rttMs = null;
    this.lastPongAt = 0;
    this.closeCode = null;
    this.lastError = "";
    this.pingTimer = null;
    this.watchdogTimer = null;
    this.stableTimer = null;
    this.retryTimer = null;
    this.renewTimer = null;
    this.pending = null;
    this.renewing = false;
    this.seqBase = 0;
    this.lastMappedSeq = null;
    this.sent = 0;
    this.dropped = 0;
    this.reconnectCount = 0;
  }

  _emit(event) {
    try {
      this.onEvent(event);
    } catch {
      // Listener failures must not break the connection state machine.
    }
  }

  _setState(state) {
    if (this.state === state) return;
    this.state = state;
    this._emit({ type: "state", state });
  }

  _clearSocketTimers() {
    if (this.pingTimer !== null) {
      this.clearTimer(this.pingTimer);
      this.pingTimer = null;
    }
    if (this.watchdogTimer !== null) {
      this.clearTimer(this.watchdogTimer);
      this.watchdogTimer = null;
    }
    if (this.stableTimer !== null) {
      this.clearTimer(this.stableTimer);
      this.stableTimer = null;
    }
  }

  _clearRetry() {
    if (this.retryTimer !== null) {
      this.clearTimer(this.retryTimer);
      this.retryTimer = null;
    }
  }

  // Start a call connection. Safe to call when already active.
  open() {
    if (this.active) return;
    this.active = true;
    this.everOpened = false;
    this.attempt = 0;
    this.rttMs = null;
    this.closeCode = null;
    this.lastError = "";
    this._setState("connecting");
    this._connect();
  }

  async _connect() {
    this._clearRetry();
    this._abortRenew();
    const gen = ++this.generation;
    let ticket;
    try {
      ticket = await this.fetchToken();
    } catch (error) {
      if (gen !== this.generation || !this.active) return;
      this.lastError = String(error?.message || "token failed");
      if (isTerminalTokenError(error)) {
        this.active = false;
        this._emit({ type: "error", terminal: true, error });
        this._setState("closed");
        return;
      }
      this._emit({ type: "error", terminal: false, error });
      this._scheduleReconnect();
      return;
    }
    if (gen !== this.generation || !this.active) return;
    if (!ticket || typeof ticket.url !== "string" || typeof ticket.token !== "string") {
      this.lastError = "token response incomplete";
      this._scheduleReconnect();
      return;
    }
    if (this.prepareTicket) {
      try {
        await this.prepareTicket(ticket);
      } catch (error) {
        if (gen !== this.generation || !this.active) return;
        this.lastError = String(error?.message || "prepare failed");
        this.active = false;
        this.generation += 1;
        this._emit({ type: "prepare_failed", error });
        this._setState("closed");
        return;
      }
      if (gen !== this.generation || !this.active) return;
    }
    let socket;
    try {
      socket = this.createSocket(ticket.url, [SUBPROTOCOL, ticket.token]);
    } catch (error) {
      if (gen !== this.generation || !this.active) return;
      this.lastError = String(error?.message || "socket failed");
      this._scheduleReconnect();
      return;
    }
    this.socket = socket;
    try {
      socket.binaryType = "arraybuffer";
    } catch {}
    socket.onopen = () => this._onOpen(gen, socket);
    socket.onmessage = (event) => this._onMessage(gen, socket, event);
    socket.onclose = (event) => this._onClose(gen, socket, event);
    socket.onerror = () => {};
  }

  _onOpen(gen, socket) {
    if (gen !== this.generation || !this.active || this.socket !== socket) {
      try {
        socket.close(1000);
      } catch {}
      return;
    }
    if (socket.protocol && socket.protocol !== SUBPROTOCOL) {
      // Relay did not accept our protocol: drop and retry.
      this.lastError = "protocol mismatch";
      try {
        socket.close(1002);
      } catch {}
      return;
    }
    this.connected = true;
    this.everOpened = true;
    this.closeCode = null;
    this.lastPongAt = this.now();
    this.seqBase = 0;
    this.lastMappedSeq = null;
    this._setState("connected");
    this._emit({ type: "open" });
    if (this.muted) {
      try {
        socket.send(encodeMute(true));
      } catch {}
    }
    this._startTimers(gen);
    this._scheduleRenew(gen, this.renewAfterMs);
  }

  _scheduleRenew(gen, delay) {
    this._clearRenewTimer();
    if (!this.active || !this.connected) return;
    this.renewTimer = this.setTimer(() => {
      this.renewTimer = null;
      if (gen !== this.generation || !this.active || !this.connected) return;
      this._startRenew(gen);
    }, delay);
    // In Node tests and scripts a long renew timer must not keep the process
    // alive on its own. Browsers return a number and have no unref.
    if (this.renewTimer && typeof this.renewTimer.unref === "function") {
      this.renewTimer.unref();
    }
  }

  _clearRenewTimer() {
    if (this.renewTimer !== null) {
      this.clearTimer(this.renewTimer);
      this.renewTimer = null;
    }
  }

  async _startRenew(gen) {
    if (!this.active || !this.connected || this.pending || this.renewing) return;
    this.renewing = true;
    this._emit({ type: "renewing" });
    let ticket;
    try {
      ticket = await this.fetchToken({ renew: true });
    } catch (error) {
      if (gen !== this.generation || !this.active || !this.connected) return;
      this._failRenew(null, 0, String(error?.message || "renew token failed"), gen);
      return;
    }
    if (gen !== this.generation || !this.active || !this.connected) return;
    if (!ticket || typeof ticket.url !== "string" || typeof ticket.token !== "string") {
      this._failRenew(null, 0, "token response incomplete", gen);
      return;
    }
    let socket;
    try {
      socket = this.createSocket(ticket.url, [SUBPROTOCOL, ticket.token]);
    } catch (error) {
      if (gen !== this.generation || !this.active || !this.connected) return;
      this._failRenew(null, 0, String(error?.message || "socket failed"), gen);
      return;
    }
    const pending = { socket, gen };
    this.pending = pending;
    try {
      socket.binaryType = "arraybuffer";
    } catch {}
    // Before the swap, nothing on the new socket is acted on.
    socket.onopen = () => this._onPendingOpen(pending);
    socket.onmessage = () => {};
    socket.onclose = (event) => {
      if (this.pending !== pending) return;
      const code = Number.isInteger(event?.code) ? event.code : 1006;
      const reason = typeof event?.reason === "string" ? event.reason : "";
      this._failRenew(pending, code, reason, gen);
    };
    socket.onerror = () => {};
  }

  _onPendingOpen(pending) {
    const { socket, gen } = pending;
    if (
      this.pending !== pending ||
      gen !== this.generation ||
      !this.active ||
      !this.connected ||
      this.socket === null ||
      this.socket.readyState !== OPEN
    ) {
      this._failRenew(pending, 1000, "renew socket no longer needed", gen);
      return;
    }
    if (socket.protocol && socket.protocol !== SUBPROTOCOL) {
      try {
        socket.close(1002);
      } catch {}
      this._failRenew(pending, 1002, "protocol mismatch", gen);
      return;
    }
    try {
      socket.send(encodeRenewed());
    } catch {
      this._failRenew(pending, 1006, "renewed send failed", gen);
      return;
    }
    // Swap synchronously: from here on all traffic uses the new socket.
    const newGen = ++this.generation;
    this.pending = null;
    this.renewing = false;
    this._clearSocketTimers();
    this._clearRenewTimer();
    this.socket = socket;
    this.connected = true;
    this.closeCode = null;
    this.lastPongAt = this.now();
    this.seqBase =
      (this.lastMappedSeq == null ? 0 : this.lastMappedSeq + 1) & 0xffff;
    socket.onopen = () => {};
    socket.onmessage = (event) => this._onMessage(newGen, socket, event);
    socket.onclose = (event) => this._onClose(newGen, socket, event);
    socket.onerror = () => {};
    if (this.muted) {
      try {
        socket.send(encodeMute(true));
      } catch {}
    }
    this._startTimers(newGen);
    this._emit({ type: "renewed" });
    this._scheduleRenew(newGen, this.renewAfterMs);
  }

  _failRenew(pending, code, reason, gen) {
    // A socket close can fire synchronously from close() above; ignore a
    // second failure notice for the same pending attempt.
    if (pending && this.pending !== pending) {
      try {
        pending.socket.close(1000);
      } catch {}
      return;
    }
    this._clearRenewTimer();
    this.renewing = false;
    if (pending) {
      this.pending = null;
      try {
        pending.socket.close(1000);
      } catch {}
    } else if (this.pending) {
      const old = this.pending;
      this.pending = null;
      try {
        old.socket.close(1000);
      } catch {}
    }
    if (!this.active || !this.connected || gen !== this.generation) return;
    if (this.socket !== null && this.socket.readyState !== OPEN) return;
    this._emit({ type: "renew_failed", code, reason });
    if (!this.active || !this.connected || gen !== this.generation) return;
    this._scheduleRenew(gen, this.renewRetryMs);
  }

  _abortRenew() {
    this._clearRenewTimer();
    this.renewing = false;
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      try {
        pending.socket.close(1000);
      } catch {}
    }
  }

  _startTimers(gen) {
    this._clearSocketTimers();
    const ping = () => {
      if (gen !== this.generation || !this.connected) return;
      const now = this.now();
      if (now - this.lastPongAt >= this.pongTimeoutMs) {
        this._forceReconnect("pong timeout");
        return;
      }
      this._sendText(encodePing(now));
      this.pingTimer = this.setTimer(ping, this.pingIntervalMs);
    };
    const watch = () => {
      if (gen !== this.generation || !this.connected) return;
      if (this.now() - this.lastPongAt >= this.pongTimeoutMs) {
        this._forceReconnect("pong timeout");
        return;
      }
      this.watchdogTimer = this.setTimer(watch, WATCHDOG_MS);
    };
    this.pingTimer = this.setTimer(ping, this.pingIntervalMs);
    this.watchdogTimer = this.setTimer(watch, WATCHDOG_MS);
    // The retry waits only go back to 250 ms after the link has stayed up a
    // little while, so a socket that opens and closes at once does not loop
    // on the shortest wait forever.
    this.stableTimer = this.setTimer(() => {
      this.stableTimer = null;
      if (gen === this.generation && this.connected) this.attempt = 0;
    }, STABLE_OPEN_MS);
  }

  _onMessage(gen, socket, event) {
    if (gen !== this.generation || this.socket !== socket) return;
    const data = event?.data;
    if (typeof data === "string") {
      const message = parseRelayMessage(data);
      if (!message) return;
      if (message.t === "pong") {
        this.lastPongAt = this.now();
        if (typeof message.at === "number") {
          this.rttMs = Math.max(0, this.lastPongAt - message.at);
        }
        this._emit({ type: "pong", at: message.at, rttMs: this.rttMs });
      } else {
        this._emit({ type: "message", message });
      }
      return;
    }
    if (data && typeof data.arrayBuffer === "function") {
      // Blob fallback (binaryType was not honoured).
      data
        .arrayBuffer()
        .then((buf) => this._handleBinary(gen, socket, buf))
        .catch(() => {});
      return;
    }
    this._handleBinary(gen, socket, data);
  }

  _handleBinary(gen, socket, data) {
    if (gen !== this.generation || this.socket !== socket) return;
    const frame = decodeMediaFrame(data);
    if (!frame) return;
    const seq = (frame.seq + this.seqBase) & 0xffff;
    this.lastMappedSeq = seq;
    this._emit({
      type: "media",
      seq,
      clockMs: frame.clockMs,
      flags: frame.flags,
      payload: frame.payload,
      receivedAt: this.now(),
    });
  }

  _onClose(gen, socket, event) {
    if (gen !== this.generation || this.socket !== socket) return;
    this.socket = null;
    this.connected = false;
    this._clearSocketTimers();
    this._abortRenew();
    const code = Number.isInteger(event?.code) ? event.code : 1006;
    const reason = typeof event?.reason === "string" ? event.reason : "";
    this.closeCode = code;
    this._emit({ type: "closed", code, reason });
    if (!this.active) {
      this._setState("closed");
      return;
    }
    if (isTerminalClose(code)) {
      this.active = false;
      this._clearRetry();
      this._setState("closed");
      this._emit({ type: "terminal", code });
      return;
    }
    this._scheduleReconnect();
  }

  _forceReconnect(reason) {
    if (!this.active) return;
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    this.generation += 1;
    this._clearSocketTimers();
    this._abortRenew();
    this.lastError = reason;
    if (socket) {
      try {
        socket.close(1000, "reconnect");
      } catch {}
    }
    this._scheduleReconnect();
  }

  _scheduleReconnect() {
    if (!this.active) return;
    this._clearSocketTimers();
    this._clearRetry();
    this._abortRenew();
    this._setState("reconnecting");
    const delay = backoffDelay(this.attempt);
    this.attempt += 1;
    this.reconnectCount += 1;
    this._emit({ type: "retry", delay, attempt: this.attempt });
    this.retryTimer = this.setTimer(() => {
      this.retryTimer = null;
      if (this.active) this._connect();
    }, delay);
  }

  _sendText(text) {
    const socket = this.socket;
    if (!socket || socket.readyState !== OPEN) return false;
    try {
      socket.send(text);
      return true;
    } catch {
      return false;
    }
  }

  sendText(text) {
    return this._sendText(typeof text === "string" ? text : String(text));
  }

  // Send one 168-byte media frame. Returns false when it was dropped because
  // the socket is not open or too much sound is already waiting to go out.
  sendMedia(seq, clockMs, payload) {
    const socket = this.socket;
    if (!this.connected || !socket || socket.readyState !== OPEN) {
      this.dropped += 1;
      return false;
    }
    if (shouldDropForBackpressure(socket.bufferedAmount || 0, this.maxBufferedBytes)) {
      this.dropped += 1;
      this._emit({ type: "drop", reason: "backpressure" });
      return false;
    }
    try {
      socket.send(encodeMediaFrame(seq, clockMs, payload));
      this.sent += 1;
      return true;
    } catch {
      this.dropped += 1;
      return false;
    }
  }

  // Mute is remembered across reconnects and replayed as soon as a socket opens.
  sendMute(on) {
    this.muted = Boolean(on);
    return this._sendText(encodeMute(this.muted));
  }

  // Stop for good (call ended, user hung up, or tab closing). No reconnect.
  close() {
    this.active = false;
    this.generation += 1;
    this._clearSocketTimers();
    this._clearRetry();
    this._abortRenew();
    const socket = this.socket;
    this.socket = null;
    this.connected = false;
    if (socket) {
      try {
        socket.close(1000);
      } catch {}
    }
    this._setState("idle");
  }

  snapshot() {
    return {
      state: this.state,
      rttMs: this.rttMs,
      closeCode: this.closeCode,
      lastError: this.lastError,
      sent: this.sent,
      dropped: this.dropped,
      reconnectCount: this.reconnectCount,
      muted: this.muted,
      renewing: this.renewing,
      seqBase: this.seqBase,
    };
  }
}
