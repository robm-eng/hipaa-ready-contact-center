// Ordered clip player for the relay. Reads stored PCMU 8 kHz clips and paces
// their 160-byte (20 ms) frames into the relay's Telnyx send path. Hold audio
// must pause while `active` is true. No sockets or timers of its own beyond
// the injected interval hooks.
import { SOUND_FRAME_BYTES } from "./contract.mjs";

const FRAME_MS = 20;

const defaultSetInterval = (fn, ms) => {
  const timer = globalThis.setInterval(fn, ms);
  timer?.unref?.();
  return timer;
};
const defaultClearInterval = (timer) => globalThis.clearInterval(timer);

function framesFor(buffer, clipId) {
  const out = [];
  for (let offset = 0; offset < buffer.length; offset += SOUND_FRAME_BYTES) {
    const piece = buffer.subarray(offset, offset + SOUND_FRAME_BYTES);
    const frame = Buffer.alloc(SOUND_FRAME_BYTES, 0xff);
    piece.copy(frame);
    out.push({ frame, clipId });
  }
  return out;
}

export class ClipPlayer {
  constructor({
    callId = null,
    loadClip,
    sendFrame,
    onEvent = () => {},
    setInterval: startInterval = defaultSetInterval,
    clearInterval: stopInterval = defaultClearInterval,
  } = {}) {
    if (typeof loadClip !== "function") throw new Error("ClipPlayer needs loadClip");
    if (typeof sendFrame !== "function") throw new Error("ClipPlayer needs sendFrame");
    this.callId = callId;
    this.loadClip = loadClip;
    this.sendFrame = sendFrame;
    this.onEvent = onEvent;
    this.startInterval = startInterval;
    this.stopInterval = stopInterval;
    this.current = null;
    this.sayId = null;
  }

  get active() {
    return this.current !== null;
  }

  sayDone(state, reason) {
    const event = {
      type: "say_done",
      callId: this.callId,
      reason,
      clips: state.clips.slice(),
    };
    if (state.sayId != null) event.sayId = state.sayId;
    if (Array.isArray(state.missing) && state.missing.length > 0) {
      event.missing = state.missing.slice();
    }
    this.emit(event);
  }

  // Ordered list of clip ids. A new list replaces and cuts the current list;
  // an empty list only cuts.
  say(clips, sayId = null) {
    if (this.current) this.finish("cut");
    this.sayId = sayId == null ? null : sayId;
    const ids = Array.isArray(clips) ? clips.slice() : [];
    if (ids.length === 0) return;
    const frames = [];
    const missing = [];
    for (const id of ids) {
      const buffer = this.readClip(id);
      if (!buffer) {
        missing.push(id);
        this.emit({ type: "clip_missing", callId: this.callId, clipId: id });
        continue;
      }
      frames.push(...framesFor(buffer, id));
    }
    if (frames.length === 0) {
      this.sayDone(
        { clips: ids, sayId: this.sayId, missing },
        missing.length > 0 ? "missing" : "ended",
      );
      return;
    }
    const state = { clips: ids, sayId: this.sayId, frames, index: 0, timer: null, missing };
    this.current = state;
    if (!this.send(frames[0])) {
      this.finish("failed");
      return;
    }
    state.index = 1;
    state.timer = this.startInterval(() => this.tick(state), FRAME_MS);
  }

  // Answer, hangup, real voice or a replacement list ends the current list.
  cut(reason = "cut") {
    if (this.current) this.finish(reason);
  }

  tick(state) {
    if (this.current !== state) return;
    if (state.index >= state.frames.length) {
      this.finish(state.missing.length > 0 ? "missing" : "ended");
      return;
    }
    if (!this.send(state.frames[state.index])) {
      this.finish("failed");
      return;
    }
    state.index += 1;
  }

  readClip(id) {
    if (typeof id !== "string" || id.length === 0) return null;
    let raw;
    try {
      raw = this.loadClip(id);
    } catch {
      return null;
    }
    if (raw == null) return null;
    let buffer;
    if (Buffer.isBuffer(raw)) buffer = raw;
    else if (raw instanceof Uint8Array) buffer = Buffer.from(raw);
    else if (Array.isArray(raw) && raw.every((part) => Buffer.isBuffer(part) || part instanceof Uint8Array)) {
      buffer = Buffer.concat(raw.map((part) => Buffer.from(part)));
    } else return null;
    return buffer.length > 0 ? buffer : null;
  }

  send(entry) {
    try {
      return this.sendFrame(entry.frame, { clipId: entry.clipId, callId: this.callId }) !== false;
    } catch {
      return false;
    }
  }

  finish(reason) {
    const state = this.current;
    if (!state) return;
    if (state.timer != null) {
      this.stopInterval(state.timer);
      state.timer = null;
    }
    this.current = null;
    this.sayDone(state, reason);
  }

  emit(event) {
    try {
      this.onEvent(event);
    } catch {
      // A reporting listener must never wedge audio playback.
    }
  }
}
