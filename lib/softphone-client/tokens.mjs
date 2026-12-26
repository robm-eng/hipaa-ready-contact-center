// Tokens and renewing for the browser softphone: token requests, connection
// lifecycle, return-to-call joining, terminal token messages and renewal
// state. Owns connection, callId, returnCallId, the returning/connecting
// flow and renew.
import { SoftphoneConnection } from "./connection.mjs";
import { closeState, emptyRenew, makeRelayState } from "./screens.mjs";
import { readCallMute } from "./prefs.mjs";

export const RENEWING_MESSAGE = "Keeping your call connected.";
export const RENEWED_MESSAGE = "";
export const RENEW_FAILED_MESSAGE =
  "The call connection could not be renewed. The call is still connected; trying again.";
export const TOKEN_URL = "/api/softphone/token";

export function terminalTokenMessage(status) {
  if (status === 401) return "Your session ended. Sign in again.";
  if (status === 403) return "You can no longer take this call.";
  if (status === 404 || status === 409) return "This call has ended.";
  return "The phone could not join this call.";
}

// host links the screen state, the audio engine, the microphone and the
// listeners. Does not close over mutable client fields other than those
// reached through the host accessors.
const SOUND_READY_TIMEOUT_MS = 1000;

export function createTokens(host) {
  const state = {
    connection: null,
    callId: null,
    returnCallId: null,
    returningCallId: null,
    returningPromise: null,
    connectingCallId: null,
    connectingPromise: null,
    warm: null,
    renew: emptyRenew(),
  };
  let soundReady = false;
  let soundVerifySeq = 0;
  let requireFirstFrame = false;
  let takeoverPending = false;
  let warmSeq = 0;
  let pendingWarmRelay = null;

  function soundIsReady() {
    return soundReady;
  }

  function invalidateSoundCheck() {
    soundVerifySeq += 1;
    soundReady = false;
  }

  // Synchronous check for a page whose sound is already running (the person
  // started the phone earlier). No first-frame wait on a normal Answer.
  function soundRunningNow(engine) {
    if (!engine || typeof engine.soundHealth !== "function") return false;
    let health;
    try {
      health = engine.soundHealth();
    } catch {
      return false;
    }
    if (!health || health.contextRunning !== true) return false;
    if (!host.listenOnly && health.micLive !== true) return false;
    return true;
  }

  function noteTakeOver() {
    if (!state.connection && !state.connectingPromise && !state.returningCallId) {
      takeoverPending = true;
    }
  }

  function applyConnectedStatus() {
    if (host.listenOnly) {
      host.error = "";
      host._setStatus("listening");
    } else {
      host.error = "";
      if (host.gateActive) host._setStatus("live");
      else host._setStatus("connected");
    }
  }

  function soundFailed(callId) {
    const listening = host.listenOnly;
    releaseConnection();
    try {
      host.engine?.abandonSound?.();
    } catch {}
    if (listening) {
      host.error =
        "The phone sound could not start. Reload the page, then try again.";
      host._setStatus(host._baseStatus());
      return;
    }
    try {
      host._markNeedsClick?.();
    } catch {}
    state.returnCallId = callId || state.returnCallId;
    host.error = "";
    host._setStatus(host._baseStatus());
    if (state.returnCallId) startPrewarm(state.returnCallId);
  }

  async function verifySound(conn, callId, engine, options = {}) {
    const seq = soundVerifySeq;
    let ok = false;
    try {
      ok = await engine.ensureSound({
        timeoutMs: SOUND_READY_TIMEOUT_MS,
        requireMic: !host.listenOnly,
        requireFrame: options.requireFrame === true,
      });
    } catch {
      ok = false;
    }
    if (
      seq !== soundVerifySeq ||
      host.destroyed ||
      state.connection !== conn ||
      state.callId !== callId
    ) {
      return false;
    }
    if (!ok) {
      soundFailed(callId);
      return false;
    }
    soundReady = true;
    requireFirstFrame = false;
    applyConnectedStatus();
    return true;
  }

  function fetchToken(callId, agentId = host.agentId, opts = {}) {
    return (async () => {
      if (!host.fetchImpl) throw new Error("Network is not available");
      const body = { callId, tab: host.tabId, agentId };
      if (opts?.listenOnly === true) body.listenOnly = true;
      if (opts?.renew === true) body.renew = true;
      let res;
      try {
        res = await host.fetchImpl(host.tokenUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
      } catch {
        throw new Error("Could not reach the phone service.");
      }
      let data = null;
      try {
        data = await res.json();
      } catch {}
      if (!res.ok) {
        throw Object.assign(new Error(data?.error || "token request failed"), {
          status: res.status,
          code: data?.error,
        });
      }
      if (
        !data ||
        typeof data.url !== "string" ||
        typeof data.token !== "string"
      ) {
        throw new Error("Token response is incomplete.");
      }
      return {
        url: data.url,
        token: data.token,
        room: data.room,
        listenOnly: data.listenOnly === true,
      };
    })();
  }

  function createSocket(url, protocols) {
    if (typeof host.options.createSocket === "function") {
      return host.options.createSocket(url, protocols);
    }
    if (!host.WebSocketCtor) throw new Error("WebSocket is not available");
    return new host.WebSocketCtor(url, protocols);
  }

  function cancelWarm() {
    const warm = state.warm;
    if (!warm) return null;
    state.warm = null;
    warm.cancelled = true;
    const conn = warm.connection;
    warm.connection = null;
    if (conn) {
      try {
        conn.close();
      } catch {}
    }
    return warm;
  }

  function stopPreparedSound() {
    if (host.mic === "granted") return;
    try {
      host.engine?.abandonSound?.();
    } catch {}
  }

  function makeWarmConnection(warm) {
    const target = warm.callId;
    const callAgentId = host.agentId;
    let conn;
    conn = new SoftphoneConnection({
      now: host.now,
      setTimer: host.setTimer,
      clearTimer: host.clearTimer,
      ...host.connectionOptions,
      fetchToken: (opts = {}) =>
        fetchToken(target, callAgentId, { renew: opts?.renew === true }),
      createSocket: (url, protocols) => createSocket(url, protocols),
      // No prepareTicket: the warm connection joins the room text-only and
      // never starts the microphone, playback or sending.
      onEvent: (event) => {
        if (state.connection === conn) onConnectionEvent(conn, event);
        else if (state.warm === warm && warm.connection === conn) {
          onWarmEvent(warm, event);
        }
      },
    });
    return conn;
  }

  function onWarmEvent(warm, event) {
    if (host.destroyed || state.warm !== warm || warm.cancelled) return;
    switch (event.type) {
      case "state": {
        warm.open = event.state === "connected";
        break;
      }
      case "open": {
        warm.open = true;
        break;
      }
      case "message": {
        const message = event.message;
        if (message.t === "state") {
          warm.relayMessage = message;
        } else if (message.t === "bye") {
          if (message.reason === "taken_over") {
            cancelWarm();
            stopPreparedSound();
            host._takenOver(closeState(4001, "taken_over"));
          } else {
            const close = closeState(4000, message.reason);
            cancelWarm();
            stopPreparedSound();
            if (close) host._finishCall(close.error, close, close.endedReason);
            else host._finishCall("");
          }
        }
        break;
      }
      case "error": {
        if (event.terminal) {
          const message = terminalTokenMessage(event.error?.status);
          cancelWarm();
          stopPreparedSound();
          state.returnCallId = null;
          host._clearCallMute();
          host._resetMute();
          host.lastClose = closeState(4000, "ended");
          host.error = message;
          host._setStatus(host._baseStatus());
        }
        break;
      }
      case "prepare_failed": {
        cancelWarm();
        break;
      }
      case "closed": {
        const close = closeState(event.code, event.reason);
        if (!close) break;
        cancelWarm();
        stopPreparedSound();
        if (close.state === "taken-over") host._takenOver(close);
        else host._finishCall(close.error, close, close.endedReason);
        break;
      }
      default:
        break;
    }
  }

  // Prepare everything that does not need a click for a live call after a
  // reload: AudioContext and worklet modules, tab ownership, token, relay
  // socket and room join. The connection stays in state.warm and does not
  // start playback, send frames or look connected until the click promotes it.
  function startPrewarm(target) {
    if (
      state.warm &&
      state.warm.callId === target &&
      !state.warm.cancelled
    ) {
      return state.warm;
    }
    if (state.warm) cancelWarm();
    const warm = {
      callId: target,
      seq: ++warmSeq,
      connection: null,
      cancelled: false,
      otherTab: false,
      claimed: false,
      open: false,
      relayMessage: null,
      readyPromise: null,
    };
    state.warm = warm;
    try {
      host.engine?.prepare?.();
    } catch {}
    const live = () =>
      !host.destroyed &&
      !warm.cancelled &&
      state.warm === warm &&
      state.returnCallId === target;
    let started = null;
    try {
      started = host._startPresence?.();
    } catch {}
    let checkPromise =
      started && typeof started.then === "function" ? started : null;
    if (!checkPromise) {
      try {
        checkPromise = host.refreshPresence?.();
      } catch {}
    }
    warm.readyPromise = (async () => {
      let check = null;
      try {
        check = await checkPromise;
      } catch {
        check = null;
      }
      if (!live()) return { ok: false, reason: "cancelled" };
      const checkFailed = !check || check.failed === true;
      const active = !checkFailed && check.active === true;
      if (!active) {
        if (!checkFailed && check.active === false) {
          warm.otherTab = true;
          return { ok: false, reason: "other_tab" };
        }
        return { ok: false, reason: "check_failed" };
      }
      const claimPromise = (async () => {
        try {
          return await host._claimPresence?.();
        } catch {
          return false;
        }
      })();
      let conn = null;
      try {
        conn = makeWarmConnection(warm);
        warm.connection = conn;
        conn.open();
      } catch {
        conn = null;
        warm.connection = null;
      }
      let claimed = false;
      try {
        claimed = await claimPromise;
      } catch {
        claimed = false;
      }
      if (!live()) return { ok: false, reason: "cancelled" };
      if (!claimed) {
        warm.otherTab = true;
        if (state.warm === warm) cancelWarm();
        return { ok: false, reason: "other_tab" };
      }
      if (!conn) {
        if (state.warm === warm) cancelWarm();
        return { ok: false, reason: "unavailable" };
      }
      warm.claimed = true;
      return { ok: true };
    })().catch(() => {
      if (state.warm === warm) cancelWarm();
      return { ok: false, reason: "error" };
    });
    return warm;
  }

  // Turn a prepared warm connection into the live call connection. The same
  // connected/verify/first-frame rules run as a normal return.
  function promoteWarm(target, warm) {
    if (!warm || !warm.connection || host.destroyed) return false;
    if (state.returnCallId !== target) return false;
    const conn = warm.connection;
    state.warm = null;
    warm.cancelled = true;
    warm.connection = null;
    invalidateSoundCheck();
    takeoverPending = false;
    requireFirstFrame = true;
    host.listenOnly = false;
    host.gateActive = false;
    host.gateV = null;
    host.gateOpen = false;
    host.lastClose = null;
    state.renew = emptyRenew();
    if (
      host.localHold &&
      host.localHoldCallId &&
      host.localHoldCallId !== target
    ) {
      host.localHold = false;
      host.localHoldCallId = null;
    }
    const saved = readCallMute(host.sessionStorage);
    const nextMuted = saved && saved.callId === target ? saved.muted : false;
    if (!saved || saved.callId !== target) host._clearCallMute();
    host.muted = nextMuted;
    if (host.localHold && !host.localHoldCallId) {
      host.localHoldCallId = target;
    }
    host._applyMicGate();
    state.callId = target;
    state.returnCallId = null;
    host.error = "";
    host.notice = "";
    host.rttMs = null;
    host.relayState = makeRelayState("waiting", "none", [], { listenOnly: false });
    pendingWarmRelay = warm.relayMessage || null;
    state.connection = conn;
    host._setStatus("connecting");
    try {
      conn.sendMute(host._isMicOff());
    } catch {}
    if (conn.connected) {
      onConnectionEvent(conn, { type: "state", state: "connected" });
    }
    return true;
  }

  async function connect(callId, options = {}) {
    if (!callId || host.destroyed) return false;
    if (state.connection && state.callId === callId) {
      state.returnCallId = null;
      return true;
    }
    if (state.connectingPromise && state.connectingCallId === callId) {
      return state.connectingPromise;
    }
    if (state.connectingPromise) {
      try {
        await state.connectingPromise;
      } catch {}
      if (host.destroyed) return false;
      if (state.connection && state.callId === callId) {
        state.returnCallId = null;
        return true;
      }
    }
    if (host.destroyed) return false;
    state.connectingCallId = callId;
    const promise = doConnect(callId, options).finally(() => {
      if (state.connectingPromise === promise) {
        state.connectingPromise = null;
        state.connectingCallId = null;
      }
    });
    state.connectingPromise = promise;
    return promise;
  }

  async function doConnect(callId, options = {}) {
    const fromReturn =
      state.returningCallId === callId || state.returnCallId === callId;
    const fromTakeover = takeoverPending;
    if (state.connection) releaseConnection();
    if (state.warm) cancelWarm();
    pendingWarmRelay = null;
    invalidateSoundCheck();
    takeoverPending = false;
    requireFirstFrame = Boolean(fromReturn || fromTakeover);
    const explicitListen = options?.listenOnly === true;
    host.listenOnly = explicitListen;
    host.gateActive = false;
    host.gateV = null;
    host.gateOpen = false;
    host.lastClose = null;
    state.renew = emptyRenew();
    if (
      host.localHold &&
      host.localHoldCallId &&
      host.localHoldCallId !== callId
    ) {
      host.localHold = false;
      host.localHoldCallId = null;
    }
    // Rejoining the same call after a reload keeps its mute; any other call
    // starts unmuted and drops a stale saved mute.
    const saved = readCallMute(host.sessionStorage);
    const nextMuted = saved && saved.callId === callId ? saved.muted : false;
    if (!saved || saved.callId !== callId) host._clearCallMute();
    host.muted = nextMuted;
    if (host.localHold && !host.localHoldCallId) {
      host.localHoldCallId = callId;
    }
    host._applyMicGate();
    state.callId = callId;
    state.returnCallId = null;
    host.error = "";
    host.notice = "";
    host.rttMs = null;
    host.relayState = makeRelayState("waiting", "none", [], {
      listenOnly: explicitListen,
    });
    const callAgentId = host.agentId;
    const conn = new SoftphoneConnection({
      now: host.now,
      setTimer: host.setTimer,
      clearTimer: host.clearTimer,
      ...host.connectionOptions,
      fetchToken: (opts = {}) =>
        fetchToken(callId, callAgentId, {
          renew: opts?.renew === true,
          listenOnly: explicitListen || host.listenOnly === true,
        }),
      prepareTicket: (ticket) =>
        prepareConnectionTicket(conn, ticket, callId, explicitListen),
      createSocket: (url, protocols) => createSocket(url, protocols),
      onEvent: (event) => {
        if (state.connection !== conn) return;
        if (typeof host._onConnectionEvent === "function") {
          host._onConnectionEvent(conn, event);
        } else {
          onConnectionEvent(conn, event);
        }
      },
    });
    state.connection = conn;
    host._setStatus("connecting");
    conn.open();
    return true;
  }

  async function prepareConnectionTicket(conn, ticket, callId, explicitListen) {
    const cancelled = () =>
      Object.assign(new Error("connect cancelled"), { handled: true, clientError: "" });
    if (host.destroyed || state.connection !== conn || state.callId !== callId) {
      throw cancelled();
    }
    const listen = explicitListen || ticket?.listenOnly === true;
    if (listen) {
      host.listenOnly = true;
      host.relayState = makeRelayState("waiting", "none", [], { listenOnly: true });
      let result = { ok: true };
      if (typeof host.engine?.activatePlayback === "function") {
        try {
          result = await host.engine.activatePlayback();
        } catch {
          result = {
            ok: false,
            message: "The phone sound could not start. Reload the page, then try again.",
          };
        }
      }
      if (host.destroyed || state.connection !== conn || state.callId !== callId) {
        throw cancelled();
      }
      if (!result?.ok) {
        host.error = result?.message || "The phone sound could not start.";
        if (result?.needsClick) host.needsClick = true;
        throw Object.assign(new Error(host.error), {
          handled: true,
          clientError: host.error,
        });
      }
      host.error = "";
      host._emit();
      return;
    }
    const wasReconnecting = host.status === "reconnecting";
    if (host.status === "other-tab") {
      const ok = await host.takeOver();
      if (!ok) {
        host.error = "Your phone is open in another tab. Choose Use it here first.";
        host._emit();
        throw Object.assign(new Error(host.error), {
          handled: true,
          clientError: host.error,
        });
      }
      requireFirstFrame = true;
      takeoverPending = false;
    }
    if (host.mic !== "granted") {
      const ok = await host.activate();
      if (!ok) {
        throw Object.assign(new Error(host.error || "activate failed"), {
          handled: true,
          clientError: host.error,
        });
      }
    }
    if (host.destroyed || state.connection !== conn || state.callId !== callId) {
      throw cancelled();
    }
    if (host.status === "other-tab") {
      host.error = "Your phone is open in another tab. Choose Use it here first.";
      host._emit();
      throw Object.assign(new Error(host.error), {
        handled: true,
        clientError: host.error,
      });
    }
    host._applyMicGate();
    try {
      conn.sendMute(host._isMicOff());
    } catch {}
    if (wasReconnecting) {
      if (host.status !== "reconnecting") host._setStatus("reconnecting");
    } else if (host.status !== "connecting") {
      host._setStatus("connecting");
    }
  }

  function onConnectionEvent(conn, event) {
    if (host.destroyed) return;
    switch (event.type) {
      case "state": {
        if (event.state === "connected") {
          invalidateSoundCheck();
          const callId = state.callId;
          const warmRelay = pendingWarmRelay;
          pendingWarmRelay = null;
          if (host.listenOnly) {
            try {
              if (host.localHold) host.engine.stopPlayback();
              else host.engine.startPlayback();
            } catch {}
          } else {
            try {
              host._applyMicGate();
              host.engine.startSending();
              if (host.localHold) host.engine.stopPlayback();
              else host.engine.startPlayback();
            } catch {}
          }
          host.error = "";
          const engine = host.engine;
          if (engine && typeof engine.ensureSound === "function") {
            const strict = requireFirstFrame;
            if (!strict && soundRunningNow(engine)) {
              // Sound is already running on this page: no first-frame wait.
              soundReady = true;
              requireFirstFrame = false;
              applyConnectedStatus();
            } else {
              if (["connected", "live", "listening"].includes(host.status)) {
                host._setStatus("connecting");
              }
              void verifySound(conn, callId, engine, {
                requireFrame:
                  strict && !host.listenOnly && !host._isMicOff(),
              });
            }
          } else {
            soundReady = true;
            requireFirstFrame = false;
            applyConnectedStatus();
          }
          if (warmRelay) host._handleRelayState(warmRelay);
        } else if (event.state === "reconnecting") {
          invalidateSoundCheck();
          pendingWarmRelay = null;
          requireFirstFrame = true;
          try {
            host.engine.stopSending();
            host.engine.stopPlayback();
          } catch {}
          host.gateActive = false;
          host.gateV = null;
          host.gateOpen = false;
          state.renew = emptyRenew();
          host._setStatus("reconnecting");
        }
        break;
      }
      case "media": {
        if (host.localHold) break;
        try {
          host.engine.handleIncoming({
            seq: event.seq,
            payload: event.payload,
            receivedAt: event.receivedAt,
          });
        } catch {}
        break;
      }
      case "pong": {
        host.rttMs = event.rttMs;
        host._emit();
        break;
      }
      case "message": {
        const message = event.message;
        if (message.t === "state") {
          host._handleRelayState(message);
        } else if (message.t === "bye") {
          if (message.reason === "taken_over") {
            host._takenOver(closeState(4001, "taken_over"));
          } else {
            const close = closeState(4000, message.reason);
            if (close) host._finishCall(close.error, close, close.endedReason);
            else host._finishCall("");
          }
        }
        break;
      }
      case "renewing": {
        state.renew = { state: "renewing", message: RENEWING_MESSAGE };
        host.relayState = host._relayStateWith({ renewing: true });
        host._emit();
        break;
      }
      case "renewed": {
        state.renew = { state: "renewed", message: RENEWED_MESSAGE };
        host.relayState = host._relayStateWith({ renewing: false });
        host._emit();
        break;
      }
      case "renew_failed": {
        state.renew = { state: "renew_failed", message: RENEW_FAILED_MESSAGE };
        host.relayState = host._relayStateWith({ renewing: false });
        host._emit();
        break;
      }
      case "prepare_failed": {
        const error = event.error;
        const clientError =
          error?.clientError !== undefined
            ? error.clientError
            : error?.message || "The phone could not join this call.";
        releaseConnection();
        host.error = clientError;
        host._setStatus(host._baseStatus());
        break;
      }
      case "error": {
        if (event.terminal) {
          releaseConnection();
          state.returnCallId = null;
          host._clearCallMute();
          host._resetMute();
          host.lastClose = closeState(4000, "ended");
          host.error = terminalTokenMessage(event.error?.status);
          host._setStatus(host._baseStatus());
        }
        break;
      }
      case "closed": {
        const code = event.code;
        const reason =
          typeof event.reason === "string" && event.reason
            ? event.reason
            : code === 4001
              ? "taken_over"
              : "";
        const close = closeState(code, reason);
        if (!close) break;
        if (close.state === "taken-over") host._takenOver(close);
        else host._finishCall(close.error, close, close.endedReason);
        break;
      }
      default:
        break;
    }
  }

  function releaseConnection() {
    invalidateSoundCheck();
    if (state.warm) cancelWarm();
    pendingWarmRelay = null;
    const conn = state.connection;
    state.connection = null;
    if (conn) {
      try {
        conn.close();
      } catch {}
    }
    try {
      host.engine.stopSending();
      host.engine.stopPlayback();
    } catch {}
    state.callId = null;
    host.rttMs = null;
    host.listenOnly = false;
    host.gateActive = false;
    host.gateV = null;
    host.gateOpen = false;
    state.renew = emptyRenew();
    host.relayState = makeRelayState("waiting", "none", []);
  }

  // The workspace tells the phone which live call belongs to this person.
  // On a fresh page (reload or crash-reopen) a connected call starts the
  // return flow instead of waiting for a new call to ring.
  function setActiveCall(callId) {
    if (host.destroyed) return false;
    const next = callId || null;
    if (!next) {
      if (!state.returnCallId) return false;
      const pending = state.returnCallId;
      state.returnCallId = null;
      if (state.warm) {
        cancelWarm();
        stopPreparedSound();
      }
      if (readCallMute(host.sessionStorage)?.callId === pending) {
        host._clearCallMute();
      }
      host._resetMute();
      if (host.status === "return") host._setStatus(host._baseStatus());
      else host._emit();
      return false;
    }
    if (state.connection && state.callId === next) {
      state.returnCallId = null;
      return false;
    }
    // This page already has the phone running; its normal connect effect
    // joins calls. Only a fresh page rejoins a live call on its own.
    // An earlier auto-start attempt may already have failed under the browser
    // autoplay rules; a live call must still show Return to call then.
    if (
      host.mic === "granted" ||
      state.connection ||
      state.connectingPromise ||
      state.returningCallId
    ) {
      return false;
    }
    const already = state.returnCallId === next;
    state.returnCallId = next;
    if (host.localHold && !host.localHoldCallId) host.localHoldCallId = next;
    const saved = readCallMute(host.sessionStorage);
    if (saved && saved.callId === next) {
      if (host.muted !== saved.muted) {
        host.muted = saved.muted;
      }
      host._applyMicGate();
    } else if (saved) {
      host._clearCallMute();
    }
    if (host.localHold) host._applyMicGate();
    if (already) return false;
    const autoReturn = host.micWasGranted && !host.needsClick;
    if (host.needsClick) host.error = "";
    // While an automatic attempt is still starting, show Connecting instead
    // of Return to call; Return to call is only for a phone that needs a click.
    host._setStatus(autoReturn ? "connecting" : host._baseStatus());
    startPrewarm(next);
    if (autoReturn) {
      void returnToCall(next, { auto: true });
      return true;
    }
    return false;
  }

  // Rejoin a live call after a reload. Without enough permission or a click
  // the status stays "return" until the person chooses Return to call.
  function returnToCall(callId = state.returnCallId, options = {}) {
    if (host.destroyed) return Promise.resolve(false);
    const target = callId || state.returnCallId;
    if (!target) return Promise.resolve(false);
    if (options?.auto && !host.micWasGranted) {
      state.returnCallId = target;
      host._setStatus(host._baseStatus());
      return Promise.resolve(false);
    }
    if (state.connection && state.callId === target) {
      state.returnCallId = null;
      return Promise.resolve(true);
    }
    if (state.returningPromise && state.returningCallId === target) {
      return state.returningPromise;
    }
    state.returnCallId = target;
    state.returningCallId = target;
    if (host.localHold && !host.localHoldCallId) host.localHoldCallId = target;
    const saved = readCallMute(host.sessionStorage);
    if (saved && saved.callId === target) {
      host.muted = saved.muted;
    }
    host._applyMicGate();
    const run = doReturnToCall(target, options).finally(() => {
      if (state.returningPromise === run) {
        state.returningPromise = null;
        state.returningCallId = null;
      }
    });
    state.returningPromise = run;
    return run;
  }

  async function doReturnToCall(target, options = {}) {
    if (host.mic !== "granted") {
      const ok = await host.activate();
      if (!ok) return false;
    }
    if (host.destroyed || state.returnCallId !== target) return false;
    const auto = options?.auto === true;
    let warm =
      state.warm && state.warm.callId === target && !state.warm.cancelled
        ? state.warm
        : null;
    if (!warm && !state.connection && !state.connectingPromise) {
      warm = startPrewarm(target);
    }
    if (warm) {
      const result = await warm.readyPromise;
      if (host.destroyed || state.returnCallId !== target) return false;
      if (result?.ok && warm.connection) {
        return promoteWarm(target, warm);
      }
      if (state.warm === warm) cancelWarm();
      if (auto && (result?.reason === "other_tab" || warm.otherTab)) {
        state.returnCallId = null;
        state.presenceActive = false;
        state.presenceConfirmedAgent = undefined;
        if (!host.connection && host.mic === "granted") host._setStatus("other-tab");
        else host._emit();
        return false;
      }
    }
    if (auto) {
      // A reload rejoins its call on its own only when this tab still owns
      // the phone. A new tab with another tab already active must not steal
      // the call; it shows Another tab until the person chooses Use it here.
      const check = await host.refreshPresence?.();
      if (host.destroyed || state.returnCallId !== target) return false;
      if (!check || check.failed === true) {
        if (!host.connection && host.mic === "granted") host._setStatus(host._baseStatus());
        else host._emit();
        return false;
      }
      if (check.active !== true) {
        state.returnCallId = null;
        state.presenceActive = false;
        state.presenceConfirmedAgent = undefined;
        if (!host.connection && host.mic === "granted") host._setStatus("other-tab");
        else host._emit();
        return false;
      }
    }
    // Claim the phone for this tab before joining, so the newest tab wins
    // and only one tab plays call sound.
    const took = await host.takeOver();
    if (!took) return false;
    requireFirstFrame = true;
    takeoverPending = false;
    if (host.destroyed || state.returnCallId !== target) return false;
    return connect(target);
  }

  function disconnect() {
    if (!state.connection) {
      if (state.warm) {
        cancelWarm();
        stopPreparedSound();
      }
      return;
    }
    // Remember a deliberate hangup as a close so the workspace does not
    // rejoin the same call while its state view is still catching up.
    host.lastClose = closeState(4000, "ended");
    releaseConnection();
    state.returnCallId = null;
    host._clearCallMute();
    host._resetMute();
    host.error = "";
    host._setStatus(host._baseStatus());
  }

  return {
    state,
    fetchToken,
    createSocket,
    connect,
    doConnect,
    prepareConnectionTicket,
    onConnectionEvent,
    releaseConnection,
    cancelPrewarm: cancelWarm,
    soundIsReady,
    noteTakeOver,
    setActiveCall,
    returnToCall,
    doReturnToCall,
    disconnect,
  };
}
