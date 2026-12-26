// Round 4 v4 sound client: the browser softphone client and the v4 relay
// protocol helpers (gate screen copy, plain close states, listen-only copy,
// and renewal copy) in one module. The workspace hook and the transfer screens
// read call sound from here.
import { readTabId } from "./presence.mjs";
import { closeState, createScreens } from "./screens.mjs";
import { createTokens, TOKEN_URL } from "./tokens.mjs";
import { createMicrophone } from "./microphone.mjs";
import { createSupervision } from "./supervision.mjs";
import { safeStorage } from "./prefs.mjs";

export { sharedTicker } from "./ticker.mjs";

const MODIFIER_KEYS = new Set([
  "Shift",
  "Control",
  "Alt",
  "Meta",
  "CapsLock",
  "AltGraph",
  "OS",
  "Fn",
  "FnLock",
  "Hyper",
  "Super",
  "Symbol",
  "SymbolLock",
]);
export {
  LIVE_MESSAGE,
  LISTENING_MESSAGE,
  CALL_ENDED_MESSAGE,
  TAKEN_OVER_MESSAGE,
  LEFT_MESSAGE,
  NOT_LIVE_MESSAGE,
  REMOVED_MESSAGE,
  NOT_ALLOWED_MESSAGE,
  RENEW_CLOSED_MESSAGE,
  closeState,
  screenFor,
  makeRelayState,
  emptyRenew,
} from "./screens.mjs";
export {
  RENEWING_MESSAGE,
  RENEWED_MESSAGE,
  RENEW_FAILED_MESSAGE,
  terminalTokenMessage,
} from "./tokens.mjs";
export {
  LOST_MESSAGE as SUPERVISION_LOST_MESSAGE,
  MIC_COACH_MESSAGE,
  MIC_JOIN_MESSAGE,
  SUPERVISION_URL,
} from "./supervision.mjs";

export class SoftphoneClient {
  get status() {
    return this.screens.state.status;
  }
  set status(value) {
    this.screens.state.status = value;
  }
  get lastClose() {
    return this.screens.state.lastClose;
  }
  set lastClose(value) {
    this.screens.state.lastClose = value;
  }
  get gateActive() {
    return this.screens.state.gateActive;
  }
  set gateActive(value) {
    this.screens.state.gateActive = value;
  }
  get gateV() {
    return this.screens.state.gateV;
  }
  set gateV(value) {
    this.screens.state.gateV = value;
  }
  get gateOpen() {
    return this.screens.state.gateOpen;
  }
  set gateOpen(value) {
    this.screens.state.gateOpen = value;
  }
  get listenOnly() {
    return this.screens.state.listenOnly;
  }
  set listenOnly(value) {
    this.screens.state.listenOnly = value;
  }
  get relayState() {
    return this.screens.state.relayState;
  }
  set relayState(value) {
    this.screens.state.relayState = value;
  }
  get connection() {
    return this.tokens.state.connection;
  }
  set connection(value) {
    this.tokens.state.connection = value;
  }
  get callId() {
    return this.tokens.state.callId;
  }
  set callId(value) {
    this.tokens.state.callId = value;
  }
  get returnCallId() {
    return this.tokens.state.returnCallId;
  }
  set returnCallId(value) {
    this.tokens.state.returnCallId = value;
  }
  get returningCallId() {
    return this.tokens.state.returningCallId;
  }
  set returningCallId(value) {
    this.tokens.state.returningCallId = value;
  }
  get returningPromise() {
    return this.tokens.state.returningPromise;
  }
  set returningPromise(value) {
    this.tokens.state.returningPromise = value;
  }
  get connectingCallId() {
    return this.tokens.state.connectingCallId;
  }
  set connectingCallId(value) {
    this.tokens.state.connectingCallId = value;
  }
  get connectingPromise() {
    return this.tokens.state.connectingPromise;
  }
  set connectingPromise(value) {
    this.tokens.state.connectingPromise = value;
  }
  get renew() {
    return this.tokens.state.renew;
  }
  set renew(value) {
    this.tokens.state.renew = value;
  }
  get mic() {
    return this.microphone.state.mic;
  }
  set mic(value) {
    this.microphone.state.mic = value;
  }
  get attempted() {
    return this.microphone.state.attempted;
  }
  set attempted(value) {
    this.microphone.state.attempted = value;
  }
  get needsClick() {
    return this.microphone.state.needsClick;
  }
  set needsClick(value) {
    this.microphone.state.needsClick = value;
  }
  get micWasGranted() {
    return this.microphone.state.micWasGranted;
  }
  set micWasGranted(value) {
    this.microphone.state.micWasGranted = value;
  }
  get busy() {
    return this.microphone.state.busy;
  }
  set busy(value) {
    this.microphone.state.busy = value;
  }
  get error() {
    return this.microphone.state.error;
  }
  set error(value) {
    this.microphone.state.error = value;
  }
  get notice() {
    return this.microphone.state.notice;
  }
  set notice(value) {
    this.microphone.state.notice = value;
  }
  get devices() {
    return this.microphone.state.devices;
  }
  set devices(value) {
    this.microphone.state.devices = value;
  }
  get muted() {
    return this.microphone.state.muted;
  }
  set muted(value) {
    this.microphone.state.muted = value;
  }
  get localHold() {
    return this.microphone.state.localHold;
  }
  set localHold(value) {
    this.microphone.state.localHold = value;
  }
  get localHoldCallId() {
    return this.microphone.state.localHoldCallId;
  }
  set localHoldCallId(value) {
    this.microphone.state.localHoldCallId = value;
  }
  get selectedMic() {
    return this.microphone.state.selectedMic;
  }
  set selectedMic(value) {
    this.microphone.state.selectedMic = value;
  }
  get selectedSpeaker() {
    return this.microphone.state.selectedSpeaker;
  }
  set selectedSpeaker(value) {
    this.microphone.state.selectedSpeaker = value;
  }
  get level() {
    return this.microphone.state.level;
  }
  set level(value) {
    this.microphone.state.level = value;
  }
  get presence() {
    return this.microphone.state.presence;
  }
  set presence(value) {
    this.microphone.state.presence = value;
  }
  get presenceStarted() {
    return this.microphone.state.presenceStarted;
  }
  set presenceStarted(value) {
    this.microphone.state.presenceStarted = value;
  }
  get presenceActive() {
    return this.microphone.state.presenceActive;
  }
  set presenceActive(value) {
    this.microphone.state.presenceActive = value;
  }
  get presenceConfirmedAgent() {
    return this.microphone.state.presenceConfirmedAgent;
  }
  set presenceConfirmedAgent(value) {
    this.microphone.state.presenceConfirmedAgent = value;
  }
  get engine() {
    return this.microphone.state.engine;
  }
  set engine(value) {
    this.microphone.state.engine = value;
  }
  get activating() {
    return this.microphone.state.activating;
  }
  set activating(value) {
    this.microphone.state.activating = value;
  }

  constructor(options = {}) {
    this.options = options;
    this.fetchImpl =
      options.fetchImpl ||
      (typeof fetch !== "undefined" ? fetch.bind(globalThis) : null);
    this.WebSocketCtor = options.WebSocketCtor || globalThis.WebSocket;
    this.tokenUrl = options.tokenUrl || TOKEN_URL;
    this.now = options.now || (() => Date.now());
    this.setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer || ((id) => clearTimeout(id));
    this.connectionOptions = options.connectionOptions || {};
    this.presenceOptions = options.presenceOptions || {};
    this.onCallEnded = options.onCallEnded || (() => {});

    this.sessionStorage = safeStorage(() => options.sessionStorage ?? globalThis.sessionStorage);
    this.prefs = safeStorage(() => options.localStorage ?? globalThis.localStorage);
    this.tabId = options.tabId || readTabId(this.sessionStorage);
    this.agentId = options.agentId || null;
    this.agentSync = Promise.resolve();
    this.autoStartSeq = 0;
    this.autoStarting = null;
    this.waitingForGesture = false;
    this._gestureCleanup = null;
    this.gestureTarget = options.gestureTarget ?? globalThis.window ?? null;
    this.screens = createScreens(this);
    this.tokens = createTokens(this);
    this.rttMs = null;
    this.destroyed = false;
    this.listeners = new Set();
    this.supervision = createSupervision(this);
    this.microphone = createMicrophone(this);
  }

  subscribe(listener) {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  _emit() {
    if (this.destroyed) return;
    const snapshot = this.getState();
    for (const listener of [...this.listeners]) {
      try {
        listener(snapshot);
      } catch {}
    }
  }

  getLevel() {
    return this.engine?.level ?? this.level ?? 0;
  }

  getStats() {
    return {
      rttMs: this.connection?.rttMs ?? this.rttMs ?? null,
      bufferMs: this.engine?.bufferMs ?? 0,
      lost: this.engine?.stats?.lost ?? 0,
    };
  }

  getState() {
    const base = this.screens.getState();
    const sup = this.supervision.getState();
    return {
      ...base,
      supervision: sup,
      supervisionNotice: sup.notice,
      supervisionError: sup.error,
      supervisionLost: sup.lost,
      supervisionBusy: sup.busy,
    };
  }

  _presenceConfirmed() {
    return this.microphone.presenceConfirmed();
  }

  _baseStatus() {
    return this.microphone.baseStatus();
  }

  _setStatus(status) {
    if (this.status === status) {
      this._emit();
      return;
    }
    this.status = status;
    this._syncPresence();
    this._emit();
  }

  _syncPresence() {
    return this.microphone.syncPresence();
  }

  _soundIsReady() {
    return this.tokens.soundIsReady();
  }

  _markNeedsClick() {
    return this.microphone.markNeedsClick();
  }

  refreshPresence() {
    return this.microphone.refreshPresence();
  }

  _ensurePresence() {
    return this.microphone.ensurePresence();
  }

  setAgentId(agentId) {
    this.autoStartSeq += 1;
    this.autoStarting = null;
    return this.microphone.setAgentId(agentId);
  }

  setAgent(agentId) {
    return this.setAgentId(agentId);
  }

  _startPresence() {
    return this.microphone.startPresence();
  }

  _claimPresence() {
    return this.microphone.claimPresence();
  }

  _cancelPrewarm() {
    return this.tokens.cancelPrewarm?.();
  }

  _onPresence(result) {
    return this.microphone.onPresence(result);
  }

  _onEngineMicState(mic, message) {
    return this.microphone.onEngineMicState(mic, message);
  }

  _clearAutoGesture() {
    const remove = this._gestureCleanup;
    this._gestureCleanup = null;
    this.waitingForGesture = false;
    if (remove) {
      try {
        remove();
      } catch {}
    }
  }

  _waitForAutoGesture() {
    if (this._gestureCleanup || this.destroyed) return;
    const target = this.gestureTarget;
    if (!target || typeof target.addEventListener !== "function") return;
    const onGesture = (event) => {
      if (this.destroyed) {
        this._clearAutoGesture();
        return;
      }
      if (event?.type === "keydown") {
        if (event.repeat || event.isComposing) return;
        const key = event.key;
        if (!key || key === "Escape" || key === "Esc" || MODIFIER_KEYS.has(key))
          return;
      } else if (event?.type === "pointerdown") {
        // Only a mouse press is a user activation on pointerdown. Touch and
        // pen become user activations on pointerup, so keep listening then.
        if (event.pointerType !== "mouse") return;
        if (typeof event.button === "number" && event.button !== 0) return;
      } else if (event?.type === "pointerup") {
        if (event.pointerType !== "touch" && event.pointerType !== "pen") return;
      } else {
        return;
      }
      this._clearAutoGesture();
      void this._activateFromAutoGesture();
    };
    const remove = () => {
      try {
        target.removeEventListener("pointerdown", onGesture, true);
      } catch {}
      try {
        target.removeEventListener("pointerup", onGesture, true);
      } catch {}
      try {
        target.removeEventListener("keydown", onGesture, true);
      } catch {}
    };
    try {
      target.addEventListener("pointerdown", onGesture, true);
      target.addEventListener("pointerup", onGesture, true);
      target.addEventListener("keydown", onGesture, true);
    } catch {
      return;
    }
    this._gestureCleanup = remove;
    this.waitingForGesture = true;
  }

  _autoGestureRetryable() {
    return (
      this.needsClick &&
      this.mic !== "denied" &&
      this.mic !== "none" &&
      !this.connection &&
      !this.returnCallId
    );
  }

  async _activateFromAutoGesture() {
    const ok = await this.activate();
    if (this.destroyed || ok) return;
    if (this._autoGestureRetryable()) this._waitForAutoGesture();
  }

  async _micPermissionIsGranted() {
    const permissions =
      this.options.permissions ?? globalThis.navigator?.permissions;
    if (!permissions || typeof permissions.query !== "function") return false;
    try {
      const status = await permissions.query({ name: "microphone" });
      return status?.state === "granted";
    } catch {
      return false;
    }
  }

  async autoStart() {
    if (this.destroyed) return false;
    if (!this.agentId) return false;
    if (!this.micWasGranted) return false;
    if (this.waitingForGesture) return false;
    if (this.autoStarting) return this.autoStarting;
    if (
      this.attempted ||
      this.activating ||
      this.mic === "granted" ||
      this.connection ||
      this.returnCallId ||
      this.returningCallId
    ) {
      return false;
    }
    const seq = ++this.autoStartSeq;
    let run;
    run = (async () => {
      const granted = await this._micPermissionIsGranted();
      if (this.destroyed || seq !== this.autoStartSeq) return false;
      if (!granted || !this.micWasGranted) return false;
      if (
        this.attempted ||
        this.activating ||
        this.mic === "granted" ||
        this.connection ||
        this.returnCallId ||
        this.returningCallId
      ) {
        return false;
      }
      const ok = await this.activate();
      if (this.destroyed || seq !== this.autoStartSeq) return false;
      if (ok) return true;
      if (this._autoGestureRetryable()) this._waitForAutoGesture();
      return false;
    })().finally(() => {
      if (this.autoStarting === run) this.autoStarting = null;
    });
    this.autoStarting = run;
    return run;
  }

  activate() {
    this._clearAutoGesture();
    return this.microphone.activate();
  }

  _doActivate() {
    return this.microphone.doActivate();
  }

  async takeOver() {
    const ok = await this.microphone.takeOver();
    if (ok) this.tokens.noteTakeOver?.();
    return ok;
  }

  _clearCallMute() {
    return this.microphone.clearCallMute();
  }

  setActiveCall(callId) {
    return this.tokens.setActiveCall(callId);
  }

  returnToCall(callId = this.returnCallId, options = {}) {
    return this.tokens.returnToCall(callId, options);
  }

  _doReturnToCall(target) {
    return this.tokens.doReturnToCall(target);
  }

  chooseMic(deviceId) {
    return this.microphone.chooseMic(deviceId);
  }

  chooseSpeaker(deviceId) {
    return this.microphone.chooseSpeaker(deviceId);
  }

  _isMicOff() {
    return this.microphone.isMicOff();
  }

  _canSendMedia() {
    return this.microphone.canSendMedia();
  }

  _applyMicGate() {
    return this.microphone.applyMicGate();
  }

  setLocalHold(on) {
    return this.microphone.setLocalHold(on);
  }

  setMuted(on) {
    return this.microphone.setMuted(on);
  }

  supervisionStart(callId) {
    return this.supervision.start(callId);
  }

  supervisionAttach(callId, sessionId, mode, socket) {
    return this.supervision.attach(callId, sessionId, mode, socket);
  }

  supervisionMode(mode, options = {}) {
    return this.supervision.setMode(mode, options);
  }

  supervisionListen() {
    return this.supervision.listen();
  }

  supervisionLeave() {
    return this.supervision.leave();
  }

  supervisionObserve(view) {
    return this.supervision.observe(view);
  }

  supervisionDismissNotice() {
    return this.supervision.dismissNotice();
  }

  _supervisionActive() {
    return this.supervision?.state.active === true;
  }

  _supervisionCanSend() {
    return this.supervision?.canSend?.() === true;
  }

  _supervisionCanConfirm() {
    return this.supervision?.canConfirmGate?.() === true;
  }

  _createSocket(url, protocols) {
    return this.tokens.createSocket(url, protocols);
  }

  _fetchToken(callId, agentId = this.agentId, opts = {}) {
    return this.tokens.fetchToken(callId, agentId, opts);
  }

  connect(callId, options = {}) {
    return this.tokens.connect(callId, options);
  }

  _doConnect(callId, options = {}) {
    return this.tokens.doConnect(callId, options);
  }

  _prepareConnectionTicket(conn, ticket, callId, explicitListen) {
    return this.tokens.prepareConnectionTicket(conn, ticket, callId, explicitListen);
  }

  _onConnectionEvent(conn, event) {
    if (event.type === "closed" && this.supervision.state.active) {
      if (this.supervision.onSocketClosed(event.code, event.reason)) return;
    }
    if (event.type === "message" && event.message?.t === "bye") {
      this.supervision.onBye(event.message.reason);
    }
    this.tokens.onConnectionEvent(conn, event);
    if (
      (event.type === "prepare_failed" ||
        (event.type === "error" && event.terminal)) &&
      this.supervision.state.active
    ) {
      this.supervision.onConnectFailed(
        this.error || "Could not listen. Try again.",
      );
    }
  }

  _relayStateWith(extra = {}) {
    return this.screens.relayStateWith(extra);
  }

  _sendLive(v) {
    return this.screens.sendLive(v);
  }

  _handleRelayState(message) {
    if (this.supervision.state.active) {
      this.supervision.onRelayState(message);
      try {
        this.screens.handleRelayState(message);
      } finally {
        this.supervision.afterRelayState();
      }
      return;
    }
    return this.screens.handleRelayState(message);
  }

  _releaseConnection() {
    return this.tokens.releaseConnection();
  }

  _resetMute() {
    return this.microphone.resetMute();
  }

  _finishCall(message, close = null, endedReason = null) {
    return this.screens.finishCall(message, close, endedReason);
  }

  _takenOver(close = closeState(4001, "taken_over")) {
    return this.screens.takenOver(close);
  }

  disconnect() {
    return this.tokens.disconnect();
  }

  release() {
    try {
      this.presence?.release();
    } catch {}
  }

  destroy() {
    if (this.destroyed) return;
    this.autoStartSeq += 1;
    this.autoStarting = null;
    this._clearAutoGesture();
    try {
      this.supervision.stopVoice();
    } catch {}
    this._releaseConnection();
    try {
      this.presence?.stop();
    } catch {}
    try {
      this.engine.destroy();
    } catch {}
    this.destroyed = true;
    this.listeners.clear();
  }
}

export default SoftphoneClient;
