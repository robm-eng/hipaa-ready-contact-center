// Microphone, mute and local hold for the browser softphone: microphone
// permission and device choice, the audio engine, presence readiness and tab
// ownership, local mute, call mute memory and the local hold gate. Owns the
// engine, mic state, devices, presence, mute and hold state.
import {
  AudioEngine,
  MIC_UNAVAILABLE_MESSAGE,
  NEEDS_CLICK_MESSAGE,
} from "./audio-engine.mjs";
import { Presence } from "./presence.mjs";
import { ACTIVE_CALL_STATUSES } from "./screens.mjs";
import {
  PREF_MIC,
  PREF_SPEAKER,
  PREF_MIC_GRANTED,
  CALL_MUTE_KEY,
  readPref,
  writePref,
  readCallMute,
} from "./prefs.mjs";

const PRESENCE_READY_STATUSES = ["starting", ...ACTIVE_CALL_STATUSES];

// host links the screen state, the token/connection state and the listeners.
export function createMicrophone(host) {
  const state = {
    mic: "prompt",
    attempted: false,
    needsClick: false,
    micWasGranted: readPref(host.prefs, PREF_MIC_GRANTED) === "1",
    busy: false,
    error: "",
    notice: "",
    devices: { microphones: [], speakers: [] },
    muted: false,
    localHold: false,
    localHoldCallId: null,
    selectedMic: readPref(host.prefs, PREF_MIC),
    selectedSpeaker: readPref(host.prefs, PREF_SPEAKER),
    level: 0,
    presence: null,
    presenceStarted: false,
    presenceActive: null,
    presenceConfirmedAgent: undefined,
    engine: null,
    activating: null,
  };

  function createEngine() {
    return new AudioEngine({
      AudioContext: host.options.AudioContext,
      AudioWorkletNode: host.options.AudioWorkletNode,
      mediaDevices: host.options.mediaDevices,
      workletBase: host.options.workletBase,
      userActivation: host.options.userActivation,
      now: host.now,
    });
  }

  function wireEngine() {
    const engine = state.engine;
    engine.onMedia = (payload, seq, clockMs) => {
      if (isMicOff() || !canSendMedia()) return false;
      try {
        return host.connection?.sendMedia(seq, clockMs, payload) === true;
      } catch {
        return false;
      }
    };
    engine.onLevel = (level) => {
      state.level = level;
    };
    engine.onNotice = (message) => {
      state.notice = message || "";
      host._emit();
    };
    engine.onDevices = (devices) => {
      state.devices = devices || { microphones: [], speakers: [] };
      host._emit();
    };
    engine.onMicState = (mic, message) => onEngineMicState(mic, message);
  }

  function presenceConfirmed() {
    return (
      state.presenceConfirmedAgent !== undefined &&
      (state.presenceConfirmedAgent ?? null) === (host.agentId ?? null)
    );
  }

  // A return already under way (microphone granted) is Connecting, not a
  // request for a click: never flash Return to call while it joins.
  function returnInProgress() {
    return (
      Boolean(host.returnCallId) &&
      state.mic === "granted" &&
      host.returningCallId === host.returnCallId
    );
  }

  function baseStatus() {
    if (state.mic === "none") return "no-mic";
    if (state.mic === "denied") return "mic-blocked";
    if (host.returnCallId) return returnInProgress() ? "connecting" : "return";
    if (state.mic !== "granted") {
      return state.attempted && !state.needsClick ? "mic-blocked" : "idle";
    }
    if (state.presenceActive === false) return "other-tab";
    return presenceConfirmed() ? "ready" : "starting";
  }

  function syncPresence() {
    if (!state.presence) {
      return Promise.resolve({ active: state.presenceActive !== false });
    }
    const mic =
      state.mic === "granted"
        ? "granted"
        : state.mic === "denied"
          ? "denied"
          : state.mic === "none"
            ? "none"
            : "prompt";
    const ready =
      !host.listenOnly &&
      state.mic === "granted" &&
      PRESENCE_READY_STATUSES.includes(host.status);
    return state.presence.update({ ready, mic });
  }

  async function refreshPresence() {
    if (host.destroyed) return null;
    if (!state.presence) return null;
    if (typeof state.presence.resend !== "function") {
      return { active: state.presenceActive !== false };
    }
    return state.presence.resend();
  }

  function ensurePresence() {
    if (state.presence) return state.presence;
    const onStatus = (result) => host._onPresence(result);
    state.presence = host.options.createPresence
      ? host.options.createPresence({ onStatus, agentId: host.agentId })
      : new Presence({
          fetchImpl: host.fetchImpl,
          tabId: host.tabId,
          setTimer: host.setTimer,
          clearTimer: host.clearTimer,
          onStatus,
          onError: () => {},
          ...host.presenceOptions,
          agentId: host.agentId,
        });
    return state.presence;
  }

  // Change the person chosen in "working as". Presence sends ready:false for
  // the old person and finishes that request before starting the new one.
  // Token requests for an active call keep the person the call began with.
  function setAgentId(agentId) {
    const next = agentId || null;
    if (host.destroyed) return Promise.resolve();
    if (next === host.agentId) return host.agentSync;
    host.agentId = next;
    const run = async () => {
      if (host.destroyed) return;
      const presence = state.presence;
      if (presence && typeof presence.setAgentId === "function") {
        await presence.setAgentId(next);
      } else if (presence) {
        await presence.release();
        presence.agentId = next;
        if (state.presenceStarted && next) {
          presence.start({
            ready: false,
            mic: state.mic === "granted" ? "granted" : state.mic,
          });
        }
      }
      if (host.destroyed) return;
      if (host.agentId !== next) return;
      // The new person's readiness must be confirmed again by the site.
      state.presenceConfirmedAgent = undefined;
      if (
        !host.connection &&
        state.mic === "granted" &&
        ["ready", "starting", "other-tab"].includes(host.status)
      ) {
        host.status = "starting";
        host._emit();
        const sent = syncPresence();
        if (sent && typeof sent.then === "function") {
          try {
            await sent;
          } catch {}
        }
      } else {
        syncPresence();
        host._emit();
      }
    };
    host.agentSync = host.agentSync.then(run, run);
    return host.agentSync;
  }

  function startPresence() {
    if (state.presenceStarted) return null;
    state.presenceStarted = true;
    const presence = ensurePresence();
    return presence.start({
      ready: false,
      mic: state.mic === "granted" ? "granted" : state.mic,
    });
  }

  // Claim the phone for this tab without changing readiness or starting the
  // microphone. Returns true when the site confirms this tab is active.
  async function claimPresence() {
    if (host.destroyed) return false;
    if (!state.presenceStarted) startPresence();
    const presence = ensurePresence();
    let result = null;
    try {
      result =
        typeof presence.claim === "function"
          ? await presence.claim()
          : await presence.takeOver();
    } catch {
      result = null;
    }
    if (host.destroyed) return false;
    if (!result || result.active === false) {
      state.presenceActive = false;
      state.presenceConfirmedAgent = undefined;
      host._emit();
      return false;
    }
    state.presenceActive = true;
    host.lastClose = null;
    host._emit();
    return true;
  }

  function onPresence(result) {
    if (host.destroyed) return;
    const forMe =
      result.agentId !== undefined &&
      (result.agentId ?? null) === (host.agentId ?? null);
    // A late answer for the person chosen before "working as" changed is
    // ignored so it cannot mark the new person ready or taken over.
    if (result.agentId !== undefined && !forMe) return;
    if (result.active) {
      state.presenceActive = true;
      if (forMe && result.ready === true) {
        state.presenceConfirmedAgent = host.agentId;
      } else if (forMe && result.ready === false) {
        if (presenceConfirmed()) state.presenceConfirmedAgent = undefined;
      }
      if (
        !host.connection &&
        state.mic === "granted" &&
        ["ready", "starting", "other-tab"].includes(host.status)
      ) {
        host._setStatus(host._baseStatus());
      } else {
        host._emit();
      }
    } else {
      state.presenceActive = false;
      state.presenceConfirmedAgent = undefined;
      if (!host.connection && state.mic === "granted" && host.status !== "other-tab") {
        host._setStatus(host.returnCallId ? "return" : "other-tab");
      } else {
        host._emit();
      }
    }
  }

  function onEngineMicState(mic, message) {
    if (host.destroyed) return;
    state.presenceConfirmedAgent = undefined;
    if (mic === "granted") {
      state.mic = "granted";
      state.micWasGranted = true;
      writePref(host.prefs, PREF_MIC_GRANTED, "1");
      if (message) state.error = message;
      else if (host.status === "mic-blocked" || host.status === "no-mic") state.error = "";
      if (state.engine?.micDeviceId === "" && state.selectedMic) {
        state.selectedMic = "";
        writePref(host.prefs, PREF_MIC, "");
      }
      if (!host.connection && ["mic-blocked", "no-mic"].includes(host.status)) {
        host._setStatus(host._baseStatus());
      } else {
        syncPresence();
        host._emit();
      }
      return;
    }
    state.mic = mic || "prompt";
    if (state.mic === "denied" || state.mic === "none") {
      state.micWasGranted = false;
      writePref(host.prefs, PREF_MIC_GRANTED, "");
    }
    if (message) state.error = message;
    if (host.listenOnly && host.connection) {
      // A supervisor whose microphone was refused stays listening.
      syncPresence();
      host._emit();
      return;
    }
    if (host.connection) host._releaseConnection();
    else if (state.mic === "denied" || state.mic === "none") {
      try {
        host._cancelPrewarm?.();
      } catch {}
    }
    host._setStatus(host._baseStatus());
  }

  // Start the microphone and audio graph from a click.
  async function activate() {
    if (host.destroyed) return false;
    if (state.activating) return state.activating;
    const attempt = doActivate().finally(() => {
      if (state.activating === attempt) state.activating = null;
    });
    state.activating = attempt;
    const ok = await attempt;
    if (
      ok &&
      !host.destroyed &&
      host.returnCallId &&
      !host.returningCallId &&
      !host.connectingPromise
    ) {
      // A click that started the microphone while a live call was waiting to
      // be rejoined continues straight back into that call.
      await host.returnToCall(host.returnCallId, { auto: false });
    }
    return ok;
  }

  async function doActivate() {
    state.attempted = true;
    state.busy = true;
    state.error = "";
    startPresence();
    host._emit();
    const savedMic = state.selectedMic;
    let result;
    try {
      result = await state.engine.activate(savedMic);
    } catch {
      result = { ok: false, mic: "prompt", message: MIC_UNAVAILABLE_MESSAGE };
    }
    state.busy = false;
    if (!result?.ok) {
      const mic = result?.mic || "prompt";
      state.mic = mic;
      if (result?.needsClick) {
        // The browser kept sound off until a click. A live call may be
        // waiting: keep the single "Return to call" action and no error text.
        state.needsClick = true;
        state.error = host.returnCallId
          ? ""
          : result?.message || NEEDS_CLICK_MESSAGE;
        if (
          !host.returnCallId &&
          typeof state.engine.abandonSound === "function"
        ) {
          // No live call is waiting for a click: do not keep a prepared
          // microphone hot on an idle page.
          try {
            state.engine.abandonSound();
          } catch {}
        }
        host.status = baseStatus();
        syncPresence();
        host._emit();
        return false;
      }
      state.needsClick = false;
      state.error = result?.message || MIC_UNAVAILABLE_MESSAGE;
      if (mic === "denied" || mic === "none") {
        state.micWasGranted = false;
        writePref(host.prefs, PREF_MIC_GRANTED, "");
        try {
          host._cancelPrewarm?.();
        } catch {}
      }
      host.status = mic === "none" ? "no-mic" : "mic-blocked";
      syncPresence();
      host._emit();
      return false;
    }
    state.mic = "granted";
    state.needsClick = false;
    state.micWasGranted = true;
    writePref(host.prefs, PREF_MIC_GRANTED, "1");
    state.error = "";
    host.lastClose = null;
    state.presenceConfirmedAgent = undefined;
    state.devices = state.engine.devices || state.devices;
    if (state.engine?.micDeviceId === "" && savedMic) {
      state.selectedMic = "";
      writePref(host.prefs, PREF_MIC, "");
    }
    applyMicGate();
    host.status = host.returnCallId
      ? returnInProgress()
        ? "connecting"
        : "return"
      : state.presenceActive === false
        ? "other-tab"
        : "starting";
    host._emit();
    const sent = syncPresence();
    if (host.status === "starting" && sent && typeof sent.then === "function") {
      try {
        await sent;
      } catch {}
    }
    return true;
  }

  async function takeOver() {
    if (host.destroyed) return false;
    if (!state.presenceStarted) {
      ensurePresence();
      state.presenceStarted = true;
      state.presence.start({
        ready: false,
        mic: state.mic === "granted" ? "granted" : state.mic === "prompt" ? "prompt" : state.mic,
      });
    } else {
      ensurePresence();
    }
    const result = await state.presence.takeOver();
    if (!result?.active) {
      state.presenceActive = false;
      state.presenceConfirmedAgent = undefined;
      if (state.mic === "granted") {
        host._setStatus(host.returnCallId ? "return" : "other-tab");
      } else host._emit();
      return false;
    }
    state.presenceActive = true;
    host.lastClose = null;
    if (state.mic !== "granted") {
      return activate();
    }
    if (presenceConfirmed()) {
      if (!host.connection) host._setStatus(host._baseStatus());
      else host._emit();
      return true;
    }
    state.presenceConfirmedAgent = undefined;
    if (!host.connection) {
      host.status = "starting";
      host._emit();
      try {
        await state.presence.resend();
      } catch {}
    } else {
      host._emit();
    }
    return true;
  }

  async function chooseMic(deviceId) {
    const id = deviceId || "";
    if (state.mic !== "granted" || !state.engine) return { ok: false };
    let result;
    try {
      result = await state.engine.chooseMic(id);
    } catch {
      result = { ok: false, mic: state.mic, message: MIC_UNAVAILABLE_MESSAGE };
    }
    state.devices = state.engine.devices || state.devices;
    if (result?.ok) {
      if (result.fellBack) {
        state.selectedMic = "";
        writePref(host.prefs, PREF_MIC, "");
      } else {
        state.selectedMic = id;
        writePref(host.prefs, PREF_MIC, id);
      }
    }
    host._emit();
    return result;
  }

  async function chooseSpeaker(deviceId) {
    const id = deviceId || "";
    let result;
    try {
      result = await state.engine.chooseSpeaker(id);
    } catch {
      result = { ok: false, message: "The speaker could not be changed." };
    }
    state.devices = state.engine.devices || state.devices;
    if (result?.ok) {
      state.selectedSpeaker = id;
      writePref(host.prefs, PREF_SPEAKER, id);
    } else if (id) {
      state.selectedSpeaker = "";
      writePref(host.prefs, PREF_SPEAKER, "");
    }
    host._emit();
    return result;
  }

  function clearCallMute() {
    writePref(host.sessionStorage, CALL_MUTE_KEY, "");
  }

  // True when this browser must not send microphone sound. Local hold is a
  // privacy gate separate from mute: it also silences caller playback at once.
  function isMicOff() {
    return Boolean(state.muted || state.localHold);
  }

  function canSendMedia() {
    if (host.listenOnly) {
      // A listening supervisor only sends while their own sound is armed and
      // the relay state says coach or talk for them.
      return host._supervisionCanSend?.() === true;
    }
    if (host.gateActive && !host.gateOpen) return false;
    return true;
  }

  function applyMicGate() {
    try {
      state.engine.setMuted(isMicOff());
    } catch {}
  }

  // Stop or resume sound in this browser for a hold. Called the moment Hold
  // or Resume is chosen so no sound leaks while the relay catches up.
  function setLocalHold(on) {
    const next = Boolean(on);
    if (next) {
      state.localHold = true;
      if (!state.localHoldCallId) {
        state.localHoldCallId = host.callId || host.returnCallId || null;
      }
      applyMicGate();
      try {
        state.engine.stopPlayback();
      } catch {}
    } else {
      state.localHold = false;
      state.localHoldCallId = null;
      applyMicGate();
      if (
        ["connected", "live", "listening"].includes(host.status) &&
        host.connection
      ) {
        try {
          state.engine.startPlayback();
        } catch {}
      }
    }
    if (host.connection && !host.listenOnly) {
      try {
        host.connection.sendMute(isMicOff());
      } catch {}
    }
    host._emit();
    return state.localHold;
  }

  function setMuted(on) {
    const next = Boolean(on);
    state.muted = next;
    const callId = host.callId || host.returnCallId;
    if (callId) {
      writePref(
        host.sessionStorage,
        CALL_MUTE_KEY,
        JSON.stringify({ callId, muted: next }),
      );
    } else {
      clearCallMute();
    }
    applyMicGate();
    if (host.connection && !host.listenOnly) {
      try {
        host.connection.sendMute(isMicOff());
      } catch {}
    }
    host._emit();
    return next;
  }

  // Sound could not be proven running on the connection. Drop back to the
  // click-to-start state so Return to call builds a fresh AudioContext.
  function markNeedsClick() {
    state.mic = "prompt";
    state.needsClick = true;
    state.error = "";
    state.busy = false;
    state.presenceConfirmedAgent = undefined;
    if (state.engine) state.engine.micState = "prompt";
  }

  function resetMute() {
    state.muted = false;
    state.localHold = false;
    state.localHoldCallId = null;
    try {
      state.engine.setMuted(false);
    } catch {}
  }

  state.engine = host.options.engine || createEngine();
  wireEngine();
  applyMicGate();

  return {
    state,
    presenceConfirmed,
    baseStatus,
    syncPresence,
    refreshPresence,
    ensurePresence,
    setAgentId,
    startPresence,
    claimPresence,
    onPresence,
    onEngineMicState,
    activate,
    doActivate,
    takeOver,
    chooseMic,
    chooseSpeaker,
    clearCallMute,
    isMicOff,
    canSendMedia,
    applyMicGate,
    setLocalHold,
    setMuted,
    resetMute,
    markNeedsClick,
  };
}
