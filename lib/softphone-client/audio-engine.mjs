// Browser audio engine for the softphone.
// One AudioContext, one microphone stream, two AudioWorklet nodes (capture and
// playback). Device sound is resampled to 8 kHz and sent as 160-byte PCMU
// frames; received PCMU frames go through the adaptive jitter buffer and are
// played through the playback worklet. All browser objects are injectable so
// the pure rules can be unit tested.

import { encodePcmu, decodePcmu } from "./pcmu.mjs";
import { createResampler } from "./resampler.mjs";
import { JitterBuffer, FRAME_SAMPLES } from "./jitter.mjs";

export const MIC_CONSTRAINTS = Object.freeze({
  echoCancellation: true,
  noiseSuppression: true,
  autoGainControl: true,
});

export const MIC_BLOCKED_MESSAGE =
  "Microphone access is blocked. Allow the microphone in your browser's site settings, then try again.";
export const NO_MIC_MESSAGE =
  "No microphone found. Connect a headset or microphone, then try again.";
export const MIC_UNAVAILABLE_MESSAGE =
  "The microphone could not start. Close other apps that use it, then try again.";
export const BUTTON_MISSING_MESSAGE =
  "This browser cannot use the microphone. Open this page in Chrome, Edge, or Safari.";
export const NEEDS_CLICK_MESSAGE =
  "Your browser needs a click before sound can start. Choose Start phone.";
export const SOUND_START_TIMEOUT_MS = 1000;

// Map a getUserMedia failure to the presence value and a plain message.
export function mapMicError(error) {
  const name = String(error?.name || "");
  if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
    return { kind: "denied", mic: "denied", message: MIC_BLOCKED_MESSAGE };
  }
  if (
    name === "NotFoundError" ||
    name === "DevicesNotFoundError" ||
    name === "OverconstrainedError" ||
    name === "ConstraintNotSatisfiedError"
  ) {
    return { kind: "none", mic: "none", message: NO_MIC_MESSAGE };
  }
  return { kind: "unavailable", mic: "prompt", message: MIC_UNAVAILABLE_MESSAGE };
}

// RMS (0..1) -> meter value (0..1), boosted so normal speech is visible.
export function mapLevel(rms) {
  if (!(rms > 0.0005)) return 0;
  return Math.min(1, Math.pow(Math.min(1, rms * 4), 0.7));
}

function audioTrack(stream) {
  if (!stream || typeof stream.getAudioTracks !== "function") return null;
  return stream.getAudioTracks()[0] || null;
}

export class AudioEngine {
  constructor(options = {}) {
    this.AudioContextClass =
      options.AudioContext || globalThis.AudioContext || globalThis.webkitAudioContext;
    this.AudioWorkletNodeClass = options.AudioWorkletNode || globalThis.AudioWorkletNode;
    this.mediaDevices =
      options.mediaDevices ||
      (typeof navigator !== "undefined" ? navigator.mediaDevices : null);
    this.workletBase = options.workletBase || "/softphone";
    this.userActivation =
      options.userActivation ??
      (typeof navigator !== "undefined" ? navigator.userActivation ?? null : null);
    this.now = options.now || (() => Date.now());
    this.setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer || ((id) => clearTimeout(id));

    this.onMedia = options.onMedia || (() => {});
    this.onLevel = options.onLevel || (() => {});
    this.onNotice = options.onNotice || (() => {});
    this.onDevices = options.onDevices || (() => {});
    this.onMicState = options.onMicState || (() => {});

    this.context = null;
    this.stream = null;
    this.sourceNode = null;
    this.captureNode = null;
    this.playbackNode = null;
    this.modulesPromise = null;
    this.resumePromise = null;
    this.deviceChangeBound = null;

    this.resampler = null;
    this.accum = new Float32Array(FRAME_SAMPLES);
    this.accumLen = 0;
    this.seq = 0;

    this.sending = false;
    this.playing = false;
    this.muted = false;
    this.destroyed = false;
    this.switching = false;
    this.micTrack = null;
    this.framesSent = 0;
    this.lastFrameSentAt = null;
    this._frameWaiters = new Set();

    this.micState = "prompt";
    this.micDeviceId = "";
    this.speakerDeviceId = "";
    this.devices = { microphones: [], speakers: [] };
    this.jitter = new JitterBuffer();
    this._level = 0;
  }

  get level() {
    return this._level;
  }

  get bufferMs() {
    return this.jitter.bufferMs;
  }

  get targetMs() {
    return this.jitter.targetMs;
  }

  get stats() {
    return {
      bufferMs: this.jitter.bufferMs,
      targetMs: this.jitter.targetMs,
      lost: this.jitter.lost,
      dropped: this.jitter.dropped,
      underruns: this.jitter.underruns,
    };
  }

  _setLevel(value) {
    const next = Math.max(0, Math.min(1, Number(value) || 0));
    if (Math.abs(next - this._level) < 0.004 && next !== 0) return;
    this._level = next;
    this.onLevel(next);
  }

  _trackGone(track) {
    return !track || track.readyState === "ended";
  }

  // Ask the AudioContext to resume once, at the moment it is created (inside
  // a click when the person pressed one). A resume started outside a gesture
  // stays pending until the page gets activation; calling it again later only
  // because a microphone capture exists would hide the browser autoplay block.
  _resumeContext() {
    const ctx = this.context;
    if (!ctx) return null;
    try {
      this.resumePromise = Promise.resolve(ctx.resume?.());
    } catch {
      this.resumePromise = Promise.resolve();
    }
    this.resumePromise.catch(() => {});
    return this.resumePromise;
  }

  _ensureContext() {
    if (this.context) return true;
    if (!this.AudioContextClass) return false;
    try {
      this.context = new this.AudioContextClass({ latencyHint: "interactive" });
    } catch {
      this.context = null;
      return false;
    }
    this._startModules();
    return true;
  }

  _startModules() {
    const ctx = this.context;
    if (!ctx) return;
    if (typeof ctx.audioWorklet?.addModule === "function") {
      const prepared = ctx.audioWorklet
        .addModule(this.workletBase + "/capture-worklet.js")
        .then(() => ctx.audioWorklet.addModule(this.workletBase + "/playback-worklet.js"));
      this.modulesPromise = prepared;
      prepared.catch(() => {
        if (this.modulesPromise === prepared) this.modulesPromise = null;
      });
    } else {
      const missing = Promise.reject(new Error("AudioWorklet missing"));
      missing.catch(() => {});
      this.modulesPromise = missing;
    }
  }

  // Create the AudioContext and start loading both worklet modules without
  // resuming sound or asking for the microphone. Safe to call before a click
  // so the click only has to resume the already-prepared graph.
  prepare() {
    if (this.destroyed) return false;
    if (!this._ensureContext()) return false;
    if (!this.modulesPromise) this._startModules();
    return true;
  }

  async _openStream(deviceId) {
    const base = { ...MIC_CONSTRAINTS };
    let firstError = null;
    if (deviceId) {
      try {
        const stream = await this.mediaDevices.getUserMedia({
          audio: { ...base, deviceId: { exact: deviceId } },
          video: false,
        });
        return { stream, fellBack: false };
      } catch (error) {
        const name = String(error?.name || "");
        firstError = error;
        const missing =
          name === "NotFoundError" ||
          name === "DevicesNotFoundError" ||
          name === "OverconstrainedError" ||
          name === "ConstraintNotSatisfiedError";
        if (!missing) throw error;
      }
    }
    const stream = await this.mediaDevices.getUserMedia({ audio: base, video: false });
    return { stream, fellBack: Boolean(deviceId) };
  }

  // Start the microphone and audio graph. Must be called from a user click so
  // the browser allows sound to start.
  async activate(preferredMicId = this.micDeviceId) {
    if (this.destroyed) {
      return { ok: false, mic: "prompt", message: "The phone is closed. Reload the page to try again." };
    }
    if (!this.AudioContextClass || !this.mediaDevices?.getUserMedia) {
      this.micState = "prompt";
      return { ok: false, mic: "prompt", message: BUTTON_MISSING_MESSAGE };
    }
    if (!this._ensureContext()) {
      return { ok: false, mic: "prompt", message: BUTTON_MISSING_MESSAGE };
    }
    if (!this.modulesPromise) this._startModules();
    if (!this.resumePromise) this._resumeContext();

    const attachedTrack = this.micTrack || audioTrack(this.stream);
    const reuseStream = Boolean(
      this.context && this.stream && attachedTrack && !this._trackGone(attachedTrack),
    );
    let opened = null;
    if (!reuseStream) {
      try {
        opened = await this._openStream(preferredMicId || "");
      } catch (error) {
        const mapped = mapMicError(error);
        this.micState = mapped.mic;
        return { ok: false, ...mapped };
      }
    }
    try {
      await this.modulesPromise;
      if (typeof this.AudioWorkletNodeClass !== "function") {
        throw new Error("AudioWorkletNode missing");
      }
    } catch {
      if (opened) {
        for (const track of opened.stream.getTracks?.() || []) {
          try {
            track.stop();
          } catch {}
        }
      }
      return {
        ok: false,
        mic: "prompt",
        message: "The phone sound could not start. Reload the page, then try again.",
      };
    }

    try {
      if (!reuseStream) this._attachStream(opened.stream);
      this._ensurePlayback();
    } catch {
      if (!reuseStream) this._detachStream();
      return {
        ok: false,
        mic: "prompt",
        message: "The phone sound could not start. Reload the page, then try again.",
      };
    }
    // Browsers block sound until a click. Check the real AudioContext state
    // with a short time limit instead of trusting the userActivation flag.
    // Keep the prepared context, worklets, microphone and nodes so the next
    // click only has to resume sound instead of building them again.
    const running = await this._ensureRunning(SOUND_START_TIMEOUT_MS);
    if (!running) {
      this.resumePromise = null;
      this.micState = "prompt";
      return { ok: false, mic: "prompt", needsClick: true, message: NEEDS_CLICK_MESSAGE };
    }
    this.micState = "granted";
    this._bindDeviceChange();
    if (opened?.fellBack) {
      this.onNotice("That microphone is not available. Using the default microphone.");
    } else {
      this.onNotice("");
    }
    await this.refreshDevices();
    return { ok: true, mic: "granted", message: "" };
  }

  // Start only the playback side for a listen-only listener. Never asks for
  // the microphone and never creates capture nodes.
  async activatePlayback() {
    if (this.destroyed) {
      return { ok: false, mic: "prompt", message: "The phone is closed. Reload the page to try again." };
    }
    if (!this._ensureContext()) {
      return { ok: false, mic: "prompt", message: BUTTON_MISSING_MESSAGE };
    }
    if (!this.modulesPromise) this._startModules();
    if (!this.resumePromise) this._resumeContext();
    try {
      await this.modulesPromise;
      if (typeof this.AudioWorkletNodeClass !== "function") {
        throw new Error("AudioWorkletNode missing");
      }
    } catch {
      return {
        ok: false,
        mic: "prompt",
        message: "The phone sound could not start. Reload the page, then try again.",
      };
    }
    try {
      this._ensurePlayback();
    } catch {
      return {
        ok: false,
        mic: "prompt",
        message: "The phone sound could not start. Reload the page, then try again.",
      };
    }
    // Keep the prepared playback graph through an autoplay block so a click
    // only has to resume it.
    const running = await this._ensureRunning(SOUND_START_TIMEOUT_MS);
    if (!running) {
      this.resumePromise = null;
      return { ok: false, mic: "prompt", needsClick: true, message: NEEDS_CLICK_MESSAGE };
    }
    return { ok: true, mic: "prompt", message: "" };
  }

  // Short tone that tells staff the gate opened. Safe no-op without audio.
  playTone() {
    const ctx = this.context;
    if (
      !ctx ||
      typeof ctx.createOscillator !== "function" ||
      typeof ctx.createGain !== "function" ||
      !ctx.destination
    ) {
      return false;
    }
    try {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      const start = Number(ctx.currentTime) || 0;
      osc.type = "sine";
      try {
        osc.frequency.value = 880;
      } catch {}
      try {
        gain.gain.value = 0.06;
        if (typeof gain.gain.setValueAtTime === "function") {
          gain.gain.setValueAtTime(0.06, start);
        }
        if (typeof gain.gain.exponentialRampToValueAtTime === "function") {
          gain.gain.exponentialRampToValueAtTime(0.001, start + 0.12);
        }
      } catch {}
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(start);
      osc.stop(start + 0.12);
      return true;
    } catch {
      return false;
    }
  }

  // Throw away sound captured before the gate opened, keeping the next seq.
  dropUnsent() {
    this.accumLen = 0;
    if (this.context) this.resampler = createResampler(this.context.sampleRate, 8000);
    else this.resampler = null;
  }

  // Wait for the real AudioContext to run. Under browser autoplay rules a
  // context created without a click stays suspended and resume() can hang, so
  // wait only up to timeoutMs and report whether sound can actually start.
  // The userActivation flag is not proof of sound: test tools can set it while
  // the context remains suspended.
  async _ensureRunning(timeoutMs = SOUND_START_TIMEOUT_MS) {
    const ctx = this.context;
    if (!ctx) return false;
    if (ctx.state === undefined || ctx.state === "running") return true;
    const resumePromise = this.resumePromise;
    if (!resumePromise) return false;
    let timer = null;
    try {
      await Promise.race([
        resumePromise.catch(() => {}),
        new Promise((resolve) => {
          timer = this.setTimer(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer !== null) this.clearTimer(timer);
    }
    return ctx.state === undefined || ctx.state === "running";
  }

  // Snapshot of whether sound is really running in this browser.
  soundHealth() {
    const ctx = this.context;
    const contextRunning = Boolean(
      ctx && (ctx.state === undefined || ctx.state === "running"),
    );
    const track = this.micTrack || audioTrack(this.stream);
    return {
      contextRunning,
      micLive: Boolean(track && track.readyState === "live"),
      framesSent: this.framesSent,
      lastFrameSentAt: this.lastFrameSentAt,
    };
  }

  // Throw away the current sound graph so the next click starts fresh.
  abandonSound() {
    this._abandonContext();
    this.sending = false;
    this.playing = false;
    this.micState = "prompt";
    this._resolveFrameWaiters(false);
  }

  _notifyFrameSent() {
    for (const waiter of [...this._frameWaiters]) waiter(true);
  }

  _resolveFrameWaiters(value) {
    for (const waiter of [...this._frameWaiters]) waiter(value);
    this._frameWaiters.clear();
  }

  _waitForFrame(timeoutMs) {
    if (this.framesSent > 0) return Promise.resolve(true);
    return new Promise((resolve) => {
      let done = false;
      let timer = null;
      const finish = (value) => {
        if (done) return;
        done = true;
        this._frameWaiters.delete(waiter);
        if (timer !== null) this.clearTimer(timer);
        resolve(value);
      };
      const waiter = (value) => finish(Boolean(value));
      this._frameWaiters.add(waiter);
      timer = this.setTimer(() => finish(false), timeoutMs);
    });
  }

  // Confirm sound is really running: context "running", microphone track live,
  // and (unless muted or playback-only) at least one frame sent. All of this
  // must happen within timeoutMs, matching the browser autoplay limits.
  async ensureSound(options = {}) {
    const timeoutMs = Number.isFinite(options.timeoutMs)
      ? Math.max(0, options.timeoutMs)
      : SOUND_START_TIMEOUT_MS;
    const deadline = this.now() + timeoutMs;
    const remaining = () => Math.max(0, deadline - this.now());
    const requireMic = options.requireMic !== false;
    const requireFrame = options.requireFrame !== false;
    if (this.destroyed || !this.context) return false;
    let running = this.context.state === undefined || this.context.state === "running";
    if (!running) running = await this._ensureRunning(remaining());
    if (!running) return false;
    if (requireMic) {
      const track = this.micTrack || audioTrack(this.stream);
      if (!track || track.readyState !== "live") return false;
    }
    if (!requireFrame || this.framesSent > 0) return true;
    const left = remaining();
    if (left <= 0) return false;
    return this._waitForFrame(left);
  }

  _abandonContext() {
    this._detachStream();
    this.micTrack = null;
    if (this.playbackNode) {
      try {
        this.playbackNode.port.onmessage = null;
      } catch {}
      try {
        this.playbackNode.port.postMessage({ type: "reset" });
      } catch {}
      try {
        this.playbackNode.disconnect();
      } catch {}
    }
    this.playbackNode = null;
    this.resampler = null;
    this.accumLen = 0;
    this.jitter.reset();
    const ctx = this.context;
    this.context = null;
    this.modulesPromise = null;
    this.resumePromise = null;
    this.framesSent = 0;
    this.lastFrameSentAt = null;
    this._resolveFrameWaiters(false);
    if (ctx) {
      try {
        Promise.resolve(ctx.close?.()).catch(() => {});
      } catch {}
    }
  }

  _attachStream(stream) {
    const ctx = this.context;
    this._detachStream();
    const source = ctx.createMediaStreamSource(stream);
    const capture = new this.AudioWorkletNodeClass(ctx, "cc-capture", {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      channelCount: 1,
      channelCountMode: "explicit",
    });
    capture.port.onmessage = (event) => this._onCaptureMessage(event?.data);
    source.connect(capture);
    capture.connect(ctx.destination);
    this.sourceNode = source;
    this.captureNode = capture;
    this.stream = stream;
    const track = audioTrack(stream);
    this.micTrack = track;
    if (track) {
      track.onended = () => this._onTrackEnded(track);
      const settings = typeof track.getSettings === "function" ? track.getSettings() : {};
      this.micDeviceId = settings.deviceId || this.micDeviceId || "";
    }
    this.resampler = createResampler(ctx.sampleRate, 8000);
    this.accumLen = 0;
    this.jitter.reset();
    this.seq = 0;
    if (this.muted) capture.port.postMessage({ type: "mute", on: true });
  }

  _ensurePlayback() {
    if (this.playbackNode || !this.context) return;
    const node = new this.AudioWorkletNodeClass(this.context, "cc-playback", {
      numberOfInputs: 0,
      numberOfOutputs: 1,
      outputChannelCount: [1],
    });
    node.port.onmessage = (event) => this._onPlaybackMessage(event?.data);
    node.connect(this.context.destination);
    this.playbackNode = node;
  }

  _detachStream() {
    if (this.micTrack) {
      this.micTrack.onended = null;
      this.micTrack = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks?.() || []) {
        try {
          track.onended = null;
          track.stop();
        } catch {}
      }
    }
    try {
      this.sourceNode?.disconnect();
    } catch {}
    try {
      this.captureNode?.disconnect();
    } catch {}
    if (this.captureNode) {
      try {
        this.captureNode.port.onmessage = null;
      } catch {}
    }
    this.sourceNode = null;
    this.captureNode = null;
    this.stream = null;
    this.micTrack = null;
  }

  _bindDeviceChange() {
    if (this.deviceChangeBound) return;
    const target = this.mediaDevices;
    if (!target?.addEventListener) return;
    this.deviceChangeBound = () => {
      this._onDeviceChange().catch(() => {});
    };
    target.addEventListener("devicechange", this.deviceChangeBound);
  }

  _onTrackEnded(track) {
    if (this.destroyed || !this.stream) return;
    if (track && audioTrack(this.stream) !== track) return;
    this._onDeviceChange().catch(() => {});
  }

  async _onDeviceChange() {
    if (this.destroyed || this.switching || !this.mediaDevices?.enumerateDevices) return;
    if (!this.stream) return;
    this.switching = true;
    try {
      let list;
      try {
        list = await this.mediaDevices.enumerateDevices();
      } catch {
        return;
      }
      const inputIds = list.filter((d) => d.kind === "audioinput").map((d) => d.deviceId);
      const outputIds = list.filter((d) => d.kind === "audiooutput").map((d) => d.deviceId);
      let notice = "";
      const track = audioTrack(this.stream);
      const micGone =
        this.micDeviceId && !inputIds.includes(this.micDeviceId);
      const trackEnded = this._trackGone(track);
      if ((micGone || trackEnded) && this.context) {
        try {
          const opened = await this._openStream("");
          this._attachStream(opened.stream);
          this.micDeviceId = "";
          notice = "Your microphone was unplugged. Using the default microphone.";
          this.onMicState("granted", "");
        } catch (error) {
          const mapped = mapMicError(error);
          this.micState = mapped.mic;
          this.onMicState(mapped.mic, mapped.message);
        }
      }
      if (
        this.speakerDeviceId &&
        outputIds.length > 0 &&
        !outputIds.includes(this.speakerDeviceId)
      ) {
        this.speakerDeviceId = "";
        try {
          await this.context?.setSinkId?.("");
        } catch {}
        notice = notice || "Your speaker was unplugged. Using the default speaker.";
      }
      if (notice) this.onNotice(notice);
      await this.refreshDevices();
    } finally {
      this.switching = false;
    }
  }

  async refreshDevices() {
    if (!this.mediaDevices?.enumerateDevices) return this.devices;
    try {
      const list = await this.mediaDevices.enumerateDevices();
      const microphones = list
        .filter((d) => d.kind === "audioinput")
        .map((d, i) => ({ id: d.deviceId, label: d.label || "Microphone " + (i + 1) }));
      const speakers = list
        .filter((d) => d.kind === "audiooutput")
        .map((d, i) => ({ id: d.deviceId, label: d.label || "Speaker " + (i + 1) }));
      this.devices = { microphones, speakers };
      this.onDevices(this.devices);
    } catch {
      // Keep the previous list if devices cannot be listed.
    }
    return this.devices;
  }

  // Switch microphone while running. Falls back to the default device when the
  // chosen one is gone and says so.
  async chooseMic(deviceId) {
    const id = deviceId || "";
    if (!this.context || !this.stream) {
      return { ok: false, mic: this.micState, message: "Start the phone first." };
    }
    if (this.switching) return { ok: false, mic: this.micState, message: "" };
    this.switching = true;
    try {
      let opened;
      try {
        opened = await this._openStream(id);
      } catch (error) {
        const mapped = mapMicError(error);
        this.micState = mapped.mic;
        this.onMicState(mapped.mic, mapped.message);
        return { ok: false, ...mapped };
      }
      this._attachStream(opened.stream);
      this.micState = "granted";
      const message = opened.fellBack
        ? "That microphone is not available. Using the default microphone."
        : "";
      if (opened.fellBack) this.micDeviceId = "";
      this.onNotice(message);
      this.onMicState("granted", "");
      await this.refreshDevices();
      return { ok: true, mic: "granted", message, fellBack: opened.fellBack };
    } finally {
      this.switching = false;
    }
  }

  async chooseSpeaker(deviceId) {
    const id = deviceId || "";
    if (!this.context || typeof this.context.setSinkId !== "function") {
      const message = "This browser cannot switch speakers. Sound plays on the default speaker.";
      this.onNotice(message);
      return { ok: false, message };
    }
    try {
      await this.context.setSinkId(id);
      this.speakerDeviceId = id;
      this.onNotice("");
      return { ok: true, message: "" };
    } catch {
      const message = id
        ? "That speaker could not be used. Using the default speaker."
        : "The default speaker could not be used.";
      if (id) {
        try {
          await this.context.setSinkId("");
        } catch {}
        this.speakerDeviceId = "";
      }
      this.onNotice(message);
      return { ok: false, message };
    }
  }

  // Mute is applied inside the capture worklet first, so nothing is encoded or
  // sent while muted.
  setMuted(on) {
    this.muted = Boolean(on);
    try {
      this.captureNode?.port.postMessage({ type: "mute", on: this.muted });
    } catch {}
    if (this.muted) {
      this.accumLen = 0;
      this._setLevel(0);
    }
    return this.muted;
  }

  startSending() {
    this.seq = 0;
    this.accumLen = 0;
    this.framesSent = 0;
    this.lastFrameSentAt = null;
    if (this.context) this.resampler = createResampler(this.context.sampleRate, 8000);
    this.sending = true;
  }

  stopSending() {
    this.sending = false;
    this.accumLen = 0;
    this._resolveFrameWaiters(false);
  }

  // Stop capture and release the microphone track at once while playback
  // keeps running for listening.
  stopCapture() {
    this.sending = false;
    this.accumLen = 0;
    this._detachStream();
    this._setLevel(0);
  }

  startPlayback() {
    if (!this.context) return;
    this._ensurePlayback();
    this.jitter.reset();
    this.playing = true;
    try {
      this.playbackNode?.port.postMessage({ type: "reset" });
    } catch {}
  }

  stopPlayback() {
    this.playing = false;
    this.jitter.reset();
    try {
      this.playbackNode?.port.postMessage({ type: "reset" });
    } catch {}
  }

  // Feed one decoded frame from the relay into the jitter buffer.
  handleIncoming(frame) {
    if (!this.playing || !frame || !frame.payload) return false;
    const samples = decodePcmu(frame.payload);
    return this.jitter.push(
      samples,
      frame.seq ?? null,
      frame.receivedAt ?? this.now(),
    );
  }

  _onCaptureMessage(msg) {
    if (!msg || this.destroyed) return;
    if (msg.type === "level") {
      this._setLevel(0);
      return;
    }
    if (msg.type !== "block") return;
    this._setLevel(mapLevel(msg.level || 0));
    if (this.muted || !this.sending || !this.context) return;
    if (!this.resampler) this.resampler = createResampler(this.context.sampleRate, 8000);
    const out = this.resampler.push(msg.samples);
    for (let i = 0; i < out.length; i++) {
      this.accum[this.accumLen++] = out[i];
      if (this.accumLen === FRAME_SAMPLES) {
        const payload = encodePcmu(this.accum);
        const seq = this.seq;
        this.seq = (this.seq + 1) & 0xffff;
        this.accumLen = 0;
        let sent = false;
        try {
          sent = this.onMedia(payload, seq, this.now() >>> 0) === true;
        } catch {
          // A send failure must not stop capture.
        }
        if (sent) {
          this.framesSent += 1;
          this.lastFrameSentAt = this.now();
          this._notifyFrameSent();
        }
      }
    }
  }

  _onPlaybackMessage(msg) {
    if (!msg || msg.type !== "need") return;
    if (!this.playing || !this.playbackNode || !this.context) return;
    const frameOut = (FRAME_SAMPLES * this.context.sampleRate) / 8000;
    const target = this.context.sampleRate * 0.03;
    const buffered = Number.isFinite(msg.buffered) ? msg.buffered : 0;
    let want = Math.ceil((target - buffered) / frameOut);
    if (want < 1) want = 1;
    if (want > 4) want = 4;
    for (let i = 0; i < want; i++) {
      const samples = this.jitter.pull();
      if (!samples) break;
      try {
        this.playbackNode.port.postMessage({ type: "frame", samples });
      } catch {
        break;
      }
    }
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.sending = false;
    this.playing = false;
    this._resolveFrameWaiters(false);
    if (this.deviceChangeBound) {
      try {
        this.mediaDevices?.removeEventListener?.("devicechange", this.deviceChangeBound);
      } catch {}
      this.deviceChangeBound = null;
    }
    this._detachStream();
    try {
      this.playbackNode?.port.postMessage({ type: "reset" });
      this.playbackNode?.disconnect();
    } catch {}
    this.playbackNode = null;
    try {
      Promise.resolve(this.context?.close?.()).catch(() => {});
    } catch {}
    this.context = null;
    this.jitter.reset();
  }
}
