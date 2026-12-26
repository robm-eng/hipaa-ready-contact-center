// Screens and close states for the browser softphone: the words a person sees,
// the plain close reasons, the relay state shape, and what happens when a call
// screen closes. Owns status, gate fields, listenOnly, lastClose, relayState.
import {
  CLOSE_RENEW_FAILED,
  CLOSE_NOT_ALLOWED,
  encodeLive,
} from "./protocol.mjs";

export const LIVE_MESSAGE = "You are live with the caller";
export const LISTENING_MESSAGE = "Listening only. Your microphone is not used.";
export const CALL_ENDED_MESSAGE = "This call ended.";
export const TAKEN_OVER_MESSAGE = "This call is open in another tab.";
export const LEFT_MESSAGE = "You left this call.";
export const NOT_LIVE_MESSAGE = "You are not live with the caller.";
export const REMOVED_MESSAGE = "This call ended for your phone.";
export const NOT_ALLOWED_MESSAGE = "This call is not allowed on your phone.";
export const RENEW_CLOSED_MESSAGE = "The call connection could not be renewed.";

// The phone is shown ready only after the site has answered active for a
// presence request that said ready:true. Until then it is "starting".
export const ACTIVE_CALL_STATUSES = [
  "ready",
  "connecting",
  "connected",
  "reconnecting",
  "live",
  "listening",
];

// Ordered: the first matching rule decides both the fields and which close
// reason wins when a code and a reason disagree.
const CLOSE_RULES = [
  {
    match: (_code, reason) => reason === "replaced",
    build: (code) => ({
      code: code || 4001,
      reason: "replaced",
      state: "replaced",
      message: "This call moved to a newer connection.",
      error: "",
      endedReason: "replaced",
    }),
  },
  {
    match: (code, reason) => reason === "taken_over" || code === 4001,
    build: (code) => ({
      code: code || 4001,
      reason: "taken_over",
      state: "taken-over",
      message: TAKEN_OVER_MESSAGE,
      error: "",
      endedReason: "taken_over",
    }),
  },
  {
    match: (_code, reason) => reason === "left",
    build: (code) => ({
      code: code || 4000,
      reason: "left",
      state: "left",
      message: LEFT_MESSAGE,
      error: "",
      endedReason: "left",
    }),
  },
  {
    match: (_code, reason) => reason === "not_live",
    build: (code) => ({
      code: code || 4000,
      reason: "not_live",
      state: "not-live",
      message: NOT_LIVE_MESSAGE,
      error: "",
      endedReason: "not_live",
    }),
  },
  {
    match: (_code, reason) => reason === "removed",
    build: (code) => ({
      code: code || 4000,
      reason: "removed",
      state: "removed",
      message: REMOVED_MESSAGE,
      error: REMOVED_MESSAGE,
      endedReason: REMOVED_MESSAGE,
    }),
  },
  {
    match: (code) => code === CLOSE_RENEW_FAILED,
    build: () => ({
      code: CLOSE_RENEW_FAILED,
      reason: "renew_failed",
      state: "renew-failed",
      message: RENEW_CLOSED_MESSAGE,
      error: RENEW_CLOSED_MESSAGE,
      endedReason: "renew_failed",
    }),
  },
  {
    match: (code) => code === CLOSE_NOT_ALLOWED,
    build: () => ({
      code: CLOSE_NOT_ALLOWED,
      reason: "not_allowed",
      state: "not-allowed",
      message: NOT_ALLOWED_MESSAGE,
      error: NOT_ALLOWED_MESSAGE,
      endedReason: NOT_ALLOWED_MESSAGE,
    }),
  },
  {
    match: (code, reason) => code === 4000 || reason === "ended",
    build: () => ({
      code: 4000,
      reason: "ended",
      state: "call-ended",
      message: CALL_ENDED_MESSAGE,
      error: "",
      endedReason: "ended",
    }),
  },
  {
    match: (code) => Number.isInteger(code) && code >= 4000 && code <= 4999,
    build: (code, reason) => ({
      code,
      reason: reason || "ended",
      state: "call-ended",
      message: CALL_ENDED_MESSAGE,
      error: CALL_ENDED_MESSAGE,
      endedReason: CALL_ENDED_MESSAGE,
    }),
  },
];

export function closeState(code, reason) {
  const rule = CLOSE_RULES.find((item) => item.match(code, reason));
  return rule ? rule.build(code, reason) : null;
}

// Screen state is the active call status while a call is active, otherwise
// the last plain close state if there is one.
export function screenFor(status, lastClose, listenOnly) {
  if (status === "live") return { state: "live", message: LIVE_MESSAGE };
  if (status === "listening" || (listenOnly && status === "connecting")) {
    return { state: status, message: LISTENING_MESSAGE };
  }
  if (
    status === "connecting" ||
    status === "connected" ||
    status === "reconnecting"
  ) {
    return { state: status, message: "" };
  }
  if (lastClose && lastClose.state) {
    return { state: lastClose.state, message: lastClose.message || "" };
  }
  return { state: status, message: "" };
}

export function makeRelayState(caller, mode, peers, extra = {}) {
  return {
    caller,
    mode,
    peers,
    v: Number.isFinite(extra.v) ? extra.v : null,
    gate: extra.gate === true,
    gateMessage: extra.gateMessage || "",
    listenOnly: extra.listenOnly === true,
    renewing: extra.renewing === true,
  };
}

export function emptyRenew() {
  return { state: "idle", message: "" };
}

// Owns status, gate fields, listenOnly, lastClose and relayState. host links
// presence, the audio engine, the call session and the listeners.
export function createScreens(host) {
  const state = {
    status: "idle",
    lastClose: null,
    gateActive: false,
    gateV: null,
    gateOpen: false,
    listenOnly: false,
    relayState: makeRelayState("waiting", "none", []),
  };

  function getState() {
    const ready =
      !state.listenOnly &&
      host.mic === "granted" &&
      ACTIVE_CALL_STATUSES.includes(state.status);
    const screen = screenFor(state.status, state.lastClose, state.listenOnly);
    return {
      status: state.status,
      ready,
      mic: host.mic,
      busy: host.busy,
      error: host.error,
      notice: host.notice,
      devices: host.devices,
      muted: host.muted,
      localHold: host.localHold,
      selectedMic: host.selectedMic,
      selectedSpeaker: host.selectedSpeaker,
      callId: host.callId,
      relayState: state.relayState,
      stats: host.getStats(),
      screenState: screen.state,
      screenMessage: screen.message,
      gateActive: state.gateActive,
      gateV: state.gateV,
      gateMessage: state.gateActive ? LIVE_MESSAGE : "",
      listenOnly: state.listenOnly,
      renew: host.renew,
      lastClose: state.lastClose,
    };
  }

  function relayStateWith(extra = {}) {
    const r = state.relayState || {};
    return makeRelayState(r.caller || "waiting", r.mode || "none", r.peers || [], {
      v: r.v,
      gate: r.gate === true,
      gateMessage: extra.gateMessage ?? r.gateMessage,
      listenOnly: extra.listenOnly ?? state.listenOnly,
      renewing: extra.renewing ?? r.renewing,
    });
  }

  function sendLive(v) {
    const conn = host.connection;
    if (!conn || typeof conn.sendText !== "function") return false;
    try {
      return conn.sendText(encodeLive(v)) === true;
    } catch {
      return false;
    }
  }

  function handleRelayState(message) {
    const v = Number.isFinite(message.v) ? message.v : null;
    const gated = message.gate === true;
    const renewing = host.renew?.state === "renewing";
    const supervision = host._supervisionActive?.() === true;
    if (state.listenOnly && !supervision) {
      state.relayState = makeRelayState(message.caller, message.mode, message.peers, {
        v,
        gate: gated,
        gateMessage: "",
        listenOnly: true,
        renewing,
      });
      host._emit();
      return;
    }
    // A listening supervisor does not confirm the gate until they pressed
    // Coach or Join; the state is recorded for the bar but nothing is sent.
    if (
      supervision &&
      gated &&
      v !== null &&
      host._supervisionCanConfirm?.() !== true
    ) {
      state.relayState = makeRelayState(message.caller, message.mode, message.peers, {
        v,
        gate: true,
        gateMessage: "",
        listenOnly: true,
        renewing,
      });
      host._emit();
      return;
    }
    const soundReady =
      typeof host._soundIsReady !== "function" || host._soundIsReady() === true;
    if (gated && v !== null) {
      const isNew = !state.gateActive || state.gateV !== v;
      if (isNew) {
        state.gateActive = true;
        state.gateV = v;
        state.gateOpen = false;
        try {
          if (typeof host.engine.dropUnsent === "function") host.engine.dropUnsent();
        } catch {}
        try {
          if (typeof host.engine.playTone === "function") host.engine.playTone();
        } catch {}
        state.relayState = makeRelayState(message.caller, message.mode, message.peers, {
          v,
          gate: true,
          gateMessage: LIVE_MESSAGE,
          listenOnly: false,
          renewing,
        });
        if (soundReady) {
          state.status = "live";
          host._syncPresence();
        }
        if (sendLive(v)) state.gateOpen = true;
        host._emit();
      } else {
        state.relayState = makeRelayState(message.caller, message.mode, message.peers, {
          v,
          gate: true,
          gateMessage: LIVE_MESSAGE,
          listenOnly: false,
          renewing,
        });
        if (sendLive(v)) state.gateOpen = true;
        if (soundReady && state.status !== "live") {
          state.status = "live";
          host._syncPresence();
        }
        host._emit();
      }
      return;
    }
    const wasGated = state.gateActive || state.status === "live";
    state.gateActive = false;
    state.gateV = null;
    state.gateOpen = false;
    state.relayState = makeRelayState(message.caller, message.mode, message.peers, {
      v,
      gate: false,
      gateMessage: "",
      listenOnly: false,
      renewing,
    });
    if (wasGated && soundReady) {
      state.status = state.listenOnly ? "listening" : "connected";
      host._syncPresence();
    }
    host._emit();
  }

  function finishCall(message, close = null, endedReason = null) {
    if (close) {
      state.lastClose = {
        code: close.code ?? null,
        reason: close.reason ?? null,
        state: close.state,
        message: close.message || "",
      };
    }
    host._releaseConnection();
    host.returnCallId = null;
    host._clearCallMute();
    host._resetMute();
    host.error = close && close.error !== undefined ? close.error : message || "";
    host._setStatus(host._baseStatus());
    try {
      host.onCallEnded({ reason: endedReason ?? (message || "ended") });
    } catch {}
  }

  function takenOver(close = closeState(4001, "taken_over")) {
    if (close) {
      state.lastClose = {
        code: close.code ?? null,
        reason: close.reason ?? null,
        state: close.state,
        message: close.message || "",
      };
    }
    host._releaseConnection();
    host.returnCallId = null;
    host._clearCallMute();
    host._resetMute();
    host.presenceActive = false;
    host.presenceConfirmedAgent = undefined;
    host.error = "";
    try {
      host.presence?.markOtherTab();
    } catch {}
    host._setStatus(host.mic === "granted" ? "other-tab" : host._baseStatus());
    try {
      host.onCallEnded({ reason: "taken_over" });
    } catch {}
  }

  return {
    state,
    getState,
    relayStateWith,
    sendLive,
    handleRelayState,
    finishCall,
    takenOver,
  };
}
