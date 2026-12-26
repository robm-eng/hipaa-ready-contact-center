// Supervisor listening, coaching and joining for the browser softphone.
// Owns the /api/supervision session actions, the microphone-on-demand rules
// for Coach and Join, and the sound rules: sound only goes out while the relay
// state says coach or talk for this person and they pressed Coach or Join.

export const SUPERVISION_URL = "/api/supervision";
export const LOST_MESSAGE = "Connection lost. Listen again.";
export const MIC_COACH_MESSAGE = "Allow the microphone to coach.";
export const MIC_JOIN_MESSAGE = "Allow the microphone to join.";
const ENDED_MESSAGE = "This call ended.";
export const TAKEN_OVER_MESSAGE = "This call is open in another tab.";

const VOICE_MODES = new Set(["coach", "join"]);
const RELAY_VOICE_MODES = new Set(["coach", "talk"]);
const ALL_MODES = new Set(["listen", "coach", "join"]);

const keyOf = (callId, sessionId) => `${callId || ""}:${sessionId || ""}`;

export function createSupervision(host) {
  const state = {
    active: false,
    callId: null,
    sessionId: null,
    mode: "listen",
    armed: false,
    relayMode: "none",
    busy: "",
    notice: "",
    error: "",
    lost: false,
    takenOver: false,
    ended: false,
    leaving: false,
    serverEnded: false,
    closedKey: "",
    pendingMode: null,
    seenServerMode: null,
    lastVersion: null,
    floorVersion: null,
    seenInState: false,
    socket: null,
  };

  function emit() {
    try {
      host._emit?.();
    } catch {}
  }

  async function post(body) {
    if (!host.fetchImpl) {
      return { ok: false, error: "Could not reach the site. Try again.", code: "network" };
    }
    let res;
    try {
      res = await host.fetchImpl(SUPERVISION_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch {
      return { ok: false, error: "Could not reach the site. Try again.", code: "network" };
    }
    let data = null;
    try {
      data = await res.json();
    } catch {}
    if (!res.ok) {
      return {
        ok: false,
        error: data?.error || "That could not be done. Try again.",
        code: data?.code || "",
      };
    }
    if (data && data.ok === false) {
      return {
        ok: false,
        error: data.error || "That could not be done. Try again.",
        code: data.code || "",
      };
    }
    return { ok: true, ...(data || {}) };
  }

  function clearMessages() {
    state.notice = "";
    state.error = "";
    state.lost = false;
    state.takenOver = false;
    state.ended = false;
  }

  function dismissNotice() {
    clearMessages();
    emit();
  }

  // One place to clear the fields owned by an active session.
  function resetSession({ serverEnded = false } = {}) {
    state.active = false;
    state.armed = false;
    state.busy = "";
    state.relayMode = "none";
    state.leaving = false;
    state.serverEnded = serverEnded;
    state.pendingMode = null;
    state.seenServerMode = null;
    state.lastVersion = null;
    state.floorVersion = null;
    state.seenInState = false;
  }

  function voiceArmed() {
    return state.active && state.armed && VOICE_MODES.has(state.mode);
  }

  function canSend() {
    if (!voiceArmed()) return false;
    if (host.mic !== "granted") return false;
    if (!RELAY_VOICE_MODES.has(state.relayMode)) return false;
    if (host.gateActive && !host.gateOpen) return false;
    return true;
  }

  function stopCaptureNow() {
    try {
      host.engine?.stopSending?.();
    } catch {}
    try {
      if (typeof host.engine?.stopCapture === "function") host.engine.stopCapture();
      else if (typeof host.engine?._detachStream === "function") host.engine._detachStream();
    } catch {}
  }

  // Turn our voice off at once: disarm, stop sending, stop and release the
  // microphone track. Playback keeps running for listening.
  function stopVoice() {
    state.armed = false;
    stopCaptureNow();
    try {
      host.gateActive = false;
      host.gateV = null;
      host.gateOpen = false;
    } catch {}
  }

  function syncVoice() {
    if (!voiceArmed() || !RELAY_VOICE_MODES.has(state.relayMode)) {
      try {
        host.engine?.stopSending?.();
      } catch {}
      return;
    }
    if (host.gateActive && !host.gateOpen) {
      try {
        host.engine?.stopSending?.();
      } catch {}
      return;
    }
    if (host.mic !== "granted") return;
    try {
      host._applyMicGate?.();
    } catch {}
    try {
      host.engine?.startSending?.();
    } catch {}
  }

  function hasCapture() {
    const engine = host.engine;
    if (!engine) return false;
    if (typeof engine.hasCapture === "function") return engine.hasCapture();
    if ("stream" in engine) return Boolean(engine.stream);
    return host.mic === "granted";
  }

  async function ensureMic() {
    if (host.mic === "granted" && hasCapture()) return true;
    let ok = false;
    try {
      ok = await host.activate();
    } catch {
      ok = false;
    }
    if (host.destroyed) return false;
    if (state.active) {
      // Asking for the microphone must not knock a listener out of the
      // listening screen, whether it was allowed or denied.
      host.error = "";
      if (host.connection) {
        host.status = host.gateActive ? "live" : "listening";
      } else {
        try {
          host.status = host._baseStatus?.() ?? host.status;
        } catch {}
      }
      try {
        host._syncPresence?.();
      } catch {}
      emit();
    }
    return Boolean(ok && host.mic === "granted" && hasCapture());
  }

  function markClosed() {
    if (state.callId && state.sessionId) {
      state.closedKey = keyOf(state.callId, state.sessionId);
    }
  }

  function releaseSocket() {
    try {
      host._releaseConnection?.();
    } catch {}
    try {
      host.status = host._baseStatus?.() ?? host.status;
    } catch {}
  }

  async function start(callId) {
    if (host.destroyed) return { ok: false, error: "The phone is closed." };
    if (!callId) return { ok: false, error: "Choose a call first." };
    if (state.active && state.callId === callId && state.sessionId) {
      if (host.connection && host.callId === callId) {
        return {
          ok: true,
          session: {
            id: state.sessionId,
            callId,
            mode: state.mode,
            state: "active",
          },
        };
      }
    }
    if (state.busy) {
      return { ok: false, error: "That is still starting. Try again." };
    }
    clearMessages();
    state.busy = "start";
    state.leaving = false;
    state.serverEnded = false;
    emit();
    const res = await post({ action: "start", callId });
    if (!res.ok) {
      state.busy = "";
      state.error = res.error || "Could not listen. Try again.";
      emit();
      return { ok: false, error: state.error, code: res.code };
    }
    const session = res.session || res;
    const sessionId = session.id || session.sessionId || res.sessionId;
    if (!sessionId) {
      state.busy = "";
      state.error = "Could not listen. Try again.";
      emit();
      return { ok: false, error: state.error };
    }
    clearMessages();
    state.active = true;
    state.callId = callId;
    state.sessionId = sessionId;
    state.mode = ALL_MODES.has(session.mode) ? session.mode : "listen";
    state.armed = false;
    state.relayMode = "none";
    state.leaving = false;
    state.serverEnded = false;
    state.closedKey = "";
    state.pendingMode = null;
    state.seenServerMode = state.mode;
    state.lastVersion = null;
    state.floorVersion = null;
    state.seenInState = false;
    state.socket = session.socket ?? null;
    try {
      await host.connect(callId, { listenOnly: true });
    } catch {}
    state.busy = "";
    if (!state.active || state.callId !== callId || state.sessionId !== sessionId) {
      emit();
      return {
        ok: false,
        error: state.notice || state.error || "Could not listen. Try again.",
      };
    }
    emit();
    return {
      ok: true,
      session: {
        id: sessionId,
        callId,
        mode: state.mode,
        state: session.state || "starting",
      },
    };
  }

  async function attach(callId, sessionId, mode, socket) {
    if (host.destroyed || !callId || !sessionId) return { ok: false };
    const k = keyOf(callId, sessionId);
    if (state.active && state.callId === callId && state.sessionId === sessionId) {
      if (socket !== null && socket !== undefined) state.socket = socket;
      return { ok: true };
    }
    if (state.closedKey === k) return { ok: false };
    state.callId = callId;
    state.sessionId = sessionId;
    state.mode = ALL_MODES.has(mode) ? mode : "listen";
    state.active = true;
    state.armed = false;
    state.relayMode = "none";
    state.busy = "";
    state.notice = "";
    state.error = "";
    state.lost = false;
    state.takenOver = false;
    state.ended = false;
    state.leaving = false;
    state.serverEnded = false;
    state.pendingMode = null;
    state.seenServerMode = state.mode;
    state.lastVersion = null;
    state.floorVersion = null;
    state.seenInState = false;
    state.socket = socket ?? null;
    emit();
    try {
      await host.connect(callId, { listenOnly: true });
    } catch {}
    emit();
    return { ok: true };
  }

  async function setMode(mode, options = {}) {
    if (!state.active || !state.sessionId) {
      return { ok: false, error: "Start listening first." };
    }
    if (!ALL_MODES.has(mode)) {
      return { ok: false, error: "That could not be done." };
    }
    if (mode === "listen") return listen();
    if (state.busy) {
      return { ok: false, error: "That is still starting. Try again." };
    }
    const callId = state.callId;
    const sessionId = state.sessionId;
    const previousMode = state.mode;
    state.busy = mode;
    state.notice = "";
    state.error = "";
    state.lost = false;
    emit();
    // The microphone comes first. A denied or missing microphone keeps the
    // person listening and posts no mode change.
    const micOk = await ensureMic();
    if (!micOk) {
      stopVoice();
      state.busy = "";
      state.mode = previousMode;
      state.notice = mode === "coach" ? MIC_COACH_MESSAGE : MIC_JOIN_MESSAGE;
      emit();
      return { ok: false, notice: state.notice };
    }
    if (!state.active || state.callId !== callId || state.sessionId !== sessionId) {
      stopVoice();
      state.busy = "";
      return { ok: false, error: "That changed. Look at the call again." };
    }
    const payload = { action: "mode", callId, sessionId, mode };
    if (options?.targetId) payload.targetId = options.targetId;
    const res = await post(payload);
    if (!state.active || state.callId !== callId || state.sessionId !== sessionId) {
      stopVoice();
      state.busy = "";
      return { ok: false, error: "That changed. Look at the call again." };
    }
    if (!res.ok) {
      stopVoice();
      state.busy = "";
      state.mode = previousMode;
      state.armed = false;
      state.pendingMode = null;
      state.seenServerMode = previousMode;
      state.floorVersion = null;
      state.error = res.error || "That could not be done. Try again.";
      emit();
      return { ok: false, error: state.error, code: res.code };
    }
    state.mode = ALL_MODES.has(res.session?.mode) ? res.session.mode : mode;
    state.armed = true;
    state.busy = "";
    state.error = "";
    state.notice = "";
    state.lost = false;
    state.pendingMode = state.mode;
    state.seenServerMode = null;
    state.floorVersion = state.lastVersion;
    // If the relay gate arrived before the mode was confirmed, confirm it now.
    if (host.gateActive && host.gateV !== null && host.gateV !== undefined) {
      try {
        if (host._sendLive?.(host.gateV)) host.gateOpen = true;
      } catch {}
    }
    syncVoice();
    emit();
    return { ok: true, session: res.session };
  }

  async function listen() {
    if (!state.active || !state.sessionId) {
      return { ok: false, error: "You are not listening on this call." };
    }
    if (state.busy) {
      return { ok: false, error: "That is still starting. Try again." };
    }
    const callId = state.callId;
    const sessionId = state.sessionId;
    // Microphone off and track stopped at once, before the request.
    stopVoice();
    state.error = "";
    state.notice = "";
    state.lost = false;
    state.busy = "listen";
    emit();
    const res = await post({ action: "mode", callId, sessionId, mode: "listen" });
    if (!state.active || state.callId !== callId || state.sessionId !== sessionId) {
      state.busy = "";
      return { ok: false, error: "That changed. Look at the call again." };
    }
    state.busy = "";
    if (!res.ok) {
      state.error = res.error || "That could not be done. Try again.";
      emit();
      return { ok: false, error: state.error, code: res.code };
    }
    state.mode = "listen";
    state.armed = false;
    state.pendingMode = "listen";
    state.seenServerMode = null;
    state.floorVersion = state.lastVersion;
    emit();
    return { ok: true };
  }

  async function leave() {
    if (!state.active || !state.sessionId) {
      return { ok: false, error: "You are not listening on this call." };
    }
    if (state.busy === "leave") {
      return { ok: false, error: "That is still finishing. Try again." };
    }
    const callId = state.callId;
    const sessionId = state.sessionId;
    const socket = state.socket;
    // Microphone off and track stopped at once, before the request.
    stopVoice();
    try {
      host._clearCallMute?.();
      host._resetMute?.();
    } catch {}
    state.leaving = true;
    state.busy = "leave";
    state.error = "";
    state.notice = "";
    emit();
    const body = { action: "stop", callId, sessionId, reason: "left" };
    if (socket !== null && socket !== undefined) body.socket = socket;
    const res = await post(body);
    state.busy = "";
    if (!res.ok) {
      state.leaving = false;
      if (state.active && state.callId === callId && state.sessionId === sessionId) {
        state.error = res.error || "That could not be stopped. Try again.";
        emit();
      }
      return { ok: false, error: state.error || res.error, code: res.code };
    }
    const hadConnection = Boolean(host.connection);
    markClosed();
    resetSession();
    state.notice = "";
    state.error = "";
    state.lost = false;
    state.takenOver = false;
    state.ended = false;
    if (hadConnection) releaseSocket();
    emit();
    return { ok: true };
  }

  // Compare the state snapshot with my session. A server drop back to listen
  // turns our voice off at once and never posts anything.
  function observe(view) {
    if (!state.active || !state.sessionId) return;
    if (state.busy) return;
    const myKey = keyOf(state.callId, state.sessionId);
    if (!view || view.callId !== state.callId || view.sessionId !== state.sessionId) {
      if (!state.seenInState) return;
      stopVoice();
      resetSession();
      state.closedKey = myKey;
      releaseSocket();
      emit();
      return;
    }
    state.seenInState = true;
    const version = Number(view.version);
    const hasVersion = Number.isFinite(version);
    if (hasVersion && (state.lastVersion == null || version > state.lastVersion)) {
      state.lastVersion = version;
    }
    if (view.socket !== null && view.socket !== undefined) state.socket = view.socket;
    const serverMode = ALL_MODES.has(view.mode) ? view.mode : "listen";
    // A snapshot from before the last mode request is stale and must not turn
    // off a microphone that request just turned on. A newer snapshot with a
    // different mode is a real server change and is handled at once.
    if (
      serverMode !== state.mode &&
      hasVersion &&
      state.floorVersion != null &&
      version <= state.floorVersion
    ) {
      return;
    }
    if (serverMode === "listen" && VOICE_MODES.has(state.mode)) {
      stopVoice();
      state.mode = "listen";
      state.armed = false;
      state.relayMode = "listen";
      state.pendingMode = null;
      state.seenServerMode = "listen";
      state.floorVersion = null;
      try {
        host.gateActive = false;
        host.gateV = null;
        host.gateOpen = false;
      } catch {}
      emit();
      return;
    }
    if (serverMode === state.mode) {
      state.pendingMode = null;
      state.seenServerMode = serverMode;
      state.floorVersion = null;
      return;
    }
    if (state.pendingMode && serverMode !== state.pendingMode) return;
    if (!state.armed) {
      state.mode = serverMode;
      state.pendingMode = null;
      state.seenServerMode = serverMode;
      state.floorVersion = null;
      emit();
    }
  }

  // Called before screens handle a relay state message. Returns true while a
  // supervision session owns this listen-only socket.
  function onRelayState(message) {
    if (!state.active) return false;
    const previous = state.relayMode;
    const relayMode = message?.mode || "none";
    state.relayMode = relayMode;
    if (!RELAY_VOICE_MODES.has(relayMode)) {
      const wasVoice = RELAY_VOICE_MODES.has(previous);
      if (wasVoice && (state.armed || hasCapture())) {
        // The relay dropped us from coach or talk back to listening. Stop
        // capture and release the microphone at once.
        stopVoice();
        state.mode = "listen";
        state.pendingMode = null;
        state.seenServerMode = "listen";
        state.floorVersion = null;
      } else {
        try {
          host.engine?.stopSending?.();
        } catch {}
      }
    } else {
      syncVoice();
    }
    return true;
  }

  function afterRelayState() {
    if (!state.active) return;
    syncVoice();
  }

  function canConfirmGate() {
    return (
      state.active &&
      state.armed &&
      VOICE_MODES.has(state.mode) &&
      RELAY_VOICE_MODES.has(state.relayMode)
    );
  }

  function onBye(reason) {
    if (!state.active && !state.leaving) return false;
    const wasLeaving = state.leaving;
    stopVoice();
    markClosed();
    const taken = reason === "taken_over" || reason === "replaced";
    resetSession({ serverEnded: true });
    if (!wasLeaving) {
      state.lost = false;
      state.error = "";
      if (taken) {
        state.takenOver = true;
        state.notice = TAKEN_OVER_MESSAGE;
      } else {
        state.takenOver = false;
        state.ended = true;
        state.notice = ENDED_MESSAGE;
      }
    } else {
      state.notice = "";
      state.error = "";
    }
    emit();
    return true;
  }

  // Called before tokens handle a socket close. 4001 takeover and 4002 failed
  // renew never post a stop. Any other unexpected close stops the microphone,
  // posts relay_lost and shows the plain reconnect message.
  function onSocketClosed(code) {
    if (code === 4001 || code === 4002) {
      if (state.active || state.armed || hasCapture()) {
        stopVoice();
        markClosed();
        resetSession();
        state.lost = false;
        if (code === 4001) {
          state.takenOver = true;
          state.notice = TAKEN_OVER_MESSAGE;
        } else {
          state.takenOver = false;
          state.ended = false;
          state.notice = "";
        }
        releaseSocket();
        emit();
      }
      return true;
    }
    if (state.leaving || state.serverEnded || !state.active) {
      if (state.active || state.leaving) stopVoice();
      return true;
    }
    const callId = state.callId;
    const sessionId = state.sessionId;
    const socket = state.socket;
    stopVoice();
    try {
      host._clearCallMute?.();
      host._resetMute?.();
    } catch {}
    markClosed();
    resetSession();
    state.lost = true;
    state.takenOver = false;
    state.ended = false;
    state.error = "";
    state.notice = LOST_MESSAGE;
    releaseSocket();
    emit();
    if (callId && sessionId) {
      const body = { action: "stop", callId, sessionId, reason: "relay_lost" };
      if (socket !== null && socket !== undefined) body.socket = socket;
      void post(body);
    }
    try {
      host.onCallEnded?.({ reason: "relay_lost" });
    } catch {}
    return true;
  }

  function onConnectFailed(message) {
    if (!state.active) return;
    stopVoice();
    markClosed();
    resetSession();
    state.lost = false;
    state.takenOver = false;
    state.ended = false;
    state.error = "";
    state.notice = message || "Could not listen. Try again.";
    emit();
  }

  // Local cleanup when the phone releases its connection for another reason.
  function resetLocal() {
    if (!state.active && !state.leaving) return;
    stopVoice();
    markClosed();
    resetSession();
    emit();
  }

  function getState() {
    return {
      active: state.active,
      callId: state.callId,
      sessionId: state.sessionId,
      mode: state.mode,
      armed: state.armed,
      relayMode: state.relayMode,
      busy: state.busy,
      notice: state.notice,
      error: state.error,
      lost: state.lost,
      takenOver: state.takenOver,
      ended: state.ended,
      voice: canSend(),
    };
  }

  return {
    state,
    getState,
    start,
    attach,
    setMode,
    listen,
    leave,
    observe,
    onRelayState,
    afterRelayState,
    onBye,
    onSocketClosed,
    onConnectFailed,
    resetLocal,
    dismissNotice,
    canSend,
    canConfirmGate,
    voiceArmed,
    stopVoice,
    syncVoice,
  };
}
