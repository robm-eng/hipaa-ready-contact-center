// Shared background ticker for the browser softphone and the workspace refresh.
// One small Web Worker (public/softphone/ticker-worker.js) posts a tick every
// 50 ms. Timers come from that ticker instead of page timers, because Chrome
// slows page timers in hidden tabs to about once a minute. If a Worker cannot
// start, the same schedule falls back to page setInterval so the phone still
// works everywhere.
//
// The API mirrors setTimeout/setInterval so callers only swap the timer source.
// Timers start lazily on the first subscriber and the worker stops when the
// last timer is cleared.

export const TICKER_URL = "/softphone/ticker-worker.js";
export const TICKER_BASE_MS = 50;

export class Ticker {
  constructor(options = {}) {
    this.WorkerCtor =
      options.WorkerCtor !== undefined
        ? options.WorkerCtor
        : typeof globalThis.Worker === "function"
          ? globalThis.Worker
          : null;
    this.url = options.url || TICKER_URL;
    this.baseMs = options.baseMs ?? TICKER_BASE_MS;
    this.now = options.now || (() => Date.now());
    this.pageSetInterval =
      options.setInterval ||
      ((fn, ms) => globalThis.setInterval(fn, ms));
    this.pageClearInterval =
      options.clearInterval || ((id) => globalThis.clearInterval(id));
    this.onError = options.onError || (() => {});

    this.seq = 0;
    this.subs = new Map();
    this.worker = null;
    this.fallbackTimer = null;
    this.fallbackReason = "";
    this.mode = "stopped";
    this.inTick = false;
    this.tickCount = 0;

    // Safe to pass around as plain functions (SoftphoneClient and Presence
    // store them as setTimer/clearTimer and call them from another object).
    this.setTimeout = this.setTimeout.bind(this);
    this.setInterval = this.setInterval.bind(this);
    this.clearTimeout = this.clearTimeout.bind(this);
    this.clearInterval = this.clearInterval.bind(this);
  }

  // setTimeout(fn, ms): run fn once after ms (on the next tick at or after).
  setTimeout(fn, ms) {
    return this._add(fn, ms, true);
  }

  setInterval(fn, ms) {
    return this._add(fn, ms, false);
  }

  clearTimeout(id) {
    this._remove(id);
  }

  clearInterval(id) {
    this._remove(id);
  }

  // Stop everything (used by tests and page teardown).
  destroy() {
    this.subs.clear();
    this._stopBackend();
  }

  _add(fn, ms, once) {
    if (typeof fn !== "function") throw new TypeError("ticker callback must be a function");
    const every = Math.max(1, Number(ms) || 0);
    const id = ++this.seq;
    this.subs.set(id, { fn, every, once, next: this.now() + every });
    if (this.mode === "stopped") this._startBackend();
    return id;
  }

  _remove(id) {
    if (!this.subs.delete(id)) return;
    if (!this.inTick && this.subs.size === 0) this._stopBackend();
  }

  _startBackend() {
    if (this.mode !== "stopped") return;
    if (typeof this.WorkerCtor === "function") {
      try {
        const worker = new this.WorkerCtor(this.url);
        this.worker = worker;
        this.mode = "worker";
        worker.onmessage = (event) => {
          if (worker !== this.worker) return;
          const data = event && event.data ? event.data : null;
          if (!data || data.t !== "tick") return;
          this._onTick(typeof data.at === "number" ? data.at : this.now());
        };
        worker.onerror = () => {
          if (worker !== this.worker) return;
          this._fallback("error");
        };
        worker.onmessageerror = () => {
          if (worker !== this.worker) return;
          this._fallback("messageerror");
        };
        return;
      } catch {
        this.worker = null;
      }
    }
    this._fallback("unavailable");
  }

  _fallback(reason) {
    if (this.worker) {
      try {
        this.worker.onmessage = null;
        this.worker.onerror = null;
        this.worker.onmessageerror = null;
        this.worker.terminate?.();
      } catch {}
      this.worker = null;
    }
    if (this.fallbackTimer !== null) return;
    this.fallbackReason = reason || "unavailable";
    this.mode = "interval";
    this.fallbackTimer = this.pageSetInterval(() => {
      this._onTick(this.now());
    }, this.baseMs);
  }

  _stopBackend() {
    if (this.worker) {
      try {
        this.worker.postMessage?.({ t: "stop" });
        this.worker.onmessage = null;
        this.worker.onerror = null;
        this.worker.onmessageerror = null;
        this.worker.terminate?.();
      } catch {}
      this.worker = null;
    }
    if (this.fallbackTimer !== null) {
      try {
        this.pageClearInterval(this.fallbackTimer);
      } catch {}
      this.fallbackTimer = null;
    }
    this.mode = "stopped";
  }

  _onTick(now) {
    if (this.mode === "stopped") return;
    const at = Number.isFinite(now) ? now : this.now();
    this.tickCount += 1;
    const due = [];
    for (const [id, sub] of this.subs) {
      if (sub.next <= at) due.push(id);
    }
    this.inTick = true;
    try {
      for (const id of due) {
        const sub = this.subs.get(id);
        if (!sub) continue;
        if (sub.once) {
          this.subs.delete(id);
        } else {
          // If ticks were missed (for example after a stall), run once and
          // start the next interval from now instead of firing a burst.
          const late = at - sub.next;
          sub.next = late >= sub.every ? at + sub.every : sub.next + sub.every;
        }
        try {
          sub.fn();
        } catch (error) {
          try {
            this.onError(error);
          } catch {}
        }
      }
    } finally {
      this.inTick = false;
    }
    if (this.mode !== "stopped" && this.subs.size === 0) this._stopBackend();
  }
}

let shared = null;

// One ticker per page: presence, the relay connection, the hook pollers and
// the workspace refresh all share the same tiny worker.
export function sharedTicker() {
  if (!shared) shared = new Ticker();
  return shared;
}

// Test helper: forget the shared instance.
export function resetSharedTickerForTests() {
  if (shared) {
    try {
      shared.destroy();
    } catch {}
  }
  shared = null;
}
