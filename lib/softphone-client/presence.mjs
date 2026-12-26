// Presence heartbeat for the browser softphone.
// POST /api/softphone/presence {tab, agentId, ready, mic} every 20 s and on
// every change, plus {takeover:true} when this tab takes the phone back. The
// answer decides whether this tab is the active one or another tab already has
// it. agentId is the person chosen in "working as"; when it changes, the old
// person is turned off (ready:false) before the new one starts.

export const PRESENCE_INTERVAL_MS = 20000;
export const PRESENCE_URL = "/api/softphone/presence";
export const MIC_VALUES = ["granted", "denied", "prompt", "none"];

export function normalizeMic(value) {
  return MIC_VALUES.includes(value) ? value : "prompt";
}

export function readTabId(storage) {
  const key = "cc-softphone-tab";
  const fresh = () =>
    globalThis.crypto?.randomUUID?.() ||
    "tab-" + Math.random().toString(36).slice(2) + "-" + Date.now().toString(36);
  try {
    const saved = storage?.getItem?.(key);
    if (saved && typeof saved === "string" && saved.length <= 80) return saved;
    const id = fresh();
    storage?.setItem?.(key, id);
    return id;
  } catch {
    return fresh();
  }
}

export class Presence {
  constructor(options = {}) {
    this.fetchImpl = options.fetchImpl || globalThis.fetch?.bind(globalThis);
    this.url = options.url || PRESENCE_URL;
    this.tabId = options.tabId || readTabId(options.storage);
    this.intervalMs = options.intervalMs ?? PRESENCE_INTERVAL_MS;
    this.setTimer = options.setTimer || ((fn, ms) => setTimeout(fn, ms));
    this.clearTimer = options.clearTimer || ((id) => clearTimeout(id));
    this.onStatus = options.onStatus || (() => {});
    this.onError = options.onError || (() => {});
    this.beacon = options.beacon || null;

    this.running = false;
    this.started = false;
    this.switching = false;
    this.timer = null;
    this.sendSeq = 0;
    this.appliedSeq = 0;
    this.epoch =
      options.epoch ||
      globalThis.crypto?.randomUUID?.() ||
      "e-" + Math.random().toString(36).slice(2) + "-" + Date.now().toString(36);
    this.state = {
      ready: false,
      mic: "prompt",
      agentId: options.agentId || null,
    };
    this.active = null; // true, false (other tab), or null while unknown
    this.unsupported = false;
  }

  start(initial = {}) {
    if (this.running) return;
    this.running = true;
    this.started = true;
    this.state = {
      ready: initial.ready === undefined ? this.state.ready : Boolean(initial.ready),
      mic: normalizeMic(initial.mic === undefined ? this.state.mic : initial.mic),
      agentId:
        initial.agentId === undefined
          ? this.state.agentId
          : initial.agentId || null,
    };
    this._schedule();
    return this._send();
  }

  stop() {
    this.running = false;
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  // Post one presence body and ignore the answer. Used when closing out the
  // old person during a switch, where only the request order matters.
  _post(body, options = {}) {
    if (!this.fetchImpl) return Promise.resolve(null);
    try {
      const init = {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(
          body.seq !== undefined
            ? body
            : { ...body, epoch: this.epoch, seq: ++this.sendSeq },
        ),
      };
      if (options.keepalive) init.keepalive = true;
      return Promise.resolve(this.fetchImpl(this.url, init)).catch(() => null);
    } catch {
      return Promise.resolve(null);
    }
  }

  // Change the person chosen in "working as". The old person is turned off
  // first and that request finishes before the new person's heartbeat starts.
  async setAgentId(agentId) {
    const next = agentId || null;
    if (next === this.state.agentId) return;
    const previous = this.state.agentId;
    const wasRunning = this.running;
    const mic = this.state.mic;
    const hadStarted = this.started || wasRunning;
    if (wasRunning) this.stop();
    this.switching = true;
    this.state = { ready: false, mic, agentId: next };
    try {
      if (previous && hadStarted) {
        await this._post(
          { tab: this.tabId, agentId: previous, ready: false, mic },
          { keepalive: true },
        );
      }
    } finally {
      this.switching = false;
    }
    if (wasRunning && next) {
      this.start({ ready: false, mic, agentId: next });
    }
  }

  _schedule() {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (!this.running) return;
      this._send();
      this._schedule();
    }, this.intervalMs);
  }

  // Call when ready or microphone state changes. Only changed values send.
  update(patch = {}) {
    const next = {
      ready: patch.ready === undefined ? this.state.ready : Boolean(patch.ready),
      mic: patch.mic === undefined ? this.state.mic : normalizeMic(patch.mic),
      agentId: this.state.agentId,
    };
    const changed = next.ready !== this.state.ready || next.mic !== this.state.mic;
    this.state = next;
    if (this.running && changed && !this.switching) return this._send();
    return Promise.resolve({ active: this.active !== false });
  }

  // Send the current state again now and return the server's answer. Used
  // when the site says the phone is not ready yet, or after a page restore.
  resend() {
    if (!this.running) this.start(this.state);
    else if (this.timer !== null) this._schedule();
    return this._send();
  }

  async takeOver() {
    if (!this.running) this.start(this.state);
    if (this.state.mic === "granted" && this.state.ready !== true) {
      this.state = { ...this.state, ready: true };
    }
    return this._send({ takeover: true });
  }

  // Claim this tab as the phone owner without claiming readiness or touching
  // the microphone. Used to prepare a reloaded page before the click.
  async claim() {
    if (!this.running) this.start(this.state);
    return this._send({ takeover: true });
  }

  // Local note that another tab took the socket over (close code 4001).
  markOtherTab() {
    this.active = false;
    this.onStatus({
      active: false,
      reason: "other_tab",
      unsupported: this.unsupported,
      ready: this.state.ready,
      agentId: this.state.agentId,
    });
  }

  // Tell the server this tab is gone (closing tab) and stop. Uses a beacon
  // first so the request still goes out while the page is unloading.
  release() {
    this.stop();
    this.state = { ...this.state, ready: false };
    const body = {
      tab: this.tabId,
      agentId: this.state.agentId,
      ready: false,
      mic: this.state.mic,
      release: true,
      epoch: this.epoch,
      seq: ++this.sendSeq,
    };
    const beacon =
      this.beacon ||
      (typeof globalThis.navigator?.sendBeacon === "function"
        ? globalThis.navigator.sendBeacon.bind(globalThis.navigator)
        : null);
    if (beacon && typeof Blob !== "undefined") {
      try {
        const sent = beacon(
          this.url,
          new Blob([JSON.stringify(body)], { type: "application/json" }),
        );
        if (sent !== false) return Promise.resolve({ active: true, beacon: true });
      } catch {}
    }
    return this._post(body, { keepalive: true });
  }

  _send(extra = null) {
    if (!this.fetchImpl) return Promise.resolve({ active: this.active !== false });
    const seq = ++this.sendSeq;
    const body = {
      tab: this.tabId,
      agentId: this.state.agentId,
      ready: this.state.ready,
      mic: this.state.mic,
      epoch: this.epoch,
      seq,
    };
    if (extra?.takeover) body.takeover = true;
    let request;
    try {
      request = this.fetchImpl(this.url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    } catch (error) {
      this.onError(error);
      return Promise.resolve({ active: this.active !== false });
    }
    return Promise.resolve(request)
      .then(async (res) => {
        if (res.status === 404 || res.status === 405) {
          // The route is not wired yet: keep the phone usable.
          this.unsupported = true;
          if (seq >= this.appliedSeq) {
            this.appliedSeq = seq;
            this.active = true;
            this.onStatus({
              active: true,
              unsupported: true,
              ready: body.ready,
              agentId: body.agentId ?? null,
            });
          }
          return {
            active: true,
            unsupported: true,
            ready: body.ready,
            agentId: body.agentId ?? null,
          };
        }
        if (!res.ok) {
          this.onError(Object.assign(new Error("presence failed"), { status: res.status }));
          return { active: this.active !== false, failed: true };
        }
        let data = null;
        try {
          data = await res.json();
        } catch {
          data = { active: true };
        }
        const active = !(data && data.active === false);
        const result = active
          ? { active: true, ready: body.ready, agentId: body.agentId ?? null }
          : {
              active: false,
              reason: "other_tab",
              ready: body.ready,
              agentId: body.agentId ?? null,
            };
        if (seq >= this.appliedSeq) {
          this.appliedSeq = seq;
          this.active = active;
          this.onStatus({
            ...result,
            unsupported: false,
            ready: body.ready,
            agentId: body.agentId ?? null,
          });
        }
        return result;
      })
      .catch((error) => {
        this.onError(error);
        return { active: this.active !== false, failed: true };
      });
  }
}

export function createPresence(options) {
  return new Presence(options);
}
