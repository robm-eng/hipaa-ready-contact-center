// Local hold controller for the call bar.
//
// Hold must silence this browser at once, before the relay catches up. The
// browser therefore keeps its own "local hold" gate while the server and the
// relay agree that the call is held. Resume waits until the server says the
// call is bridged again AND the relay no longer says this person is on hold,
// with a 5 s cap so the phone can never stay silent for good.

export const HOLD_RESUME_CAP_MS = 5000;

export class LocalHold {
  constructor() {
    this.reset();
  }

  reset() {
    this.localHold = false;
    this.serverHeld = false;
    this.serverBridged = false;
    this.relayMode = "none";
    this.waiting = false;
    this.waitStartedAt = null;
    return this;
  }

  // The person chose Hold. Silence this browser right away.
  pressHold() {
    this.localHold = true;
    this.waiting = false;
    this.waitStartedAt = null;
    return this.localHold;
  }

  // The Hold or Resume request failed on the site. Undo the local hold only
  // when the server does not say the call is held.
  holdRequestFailed() {
    this.localHold = Boolean(this.serverHeld);
    this.waiting = false;
    this.waitStartedAt = null;
    return this.localHold;
  }

  // Server call state: held and bridged are mutually exclusive.
  setServer(held, bridged, now = Date.now()) {
    const isHeld = Boolean(held);
    const isBridged = Boolean(bridged) && !isHeld;
    this.serverHeld = isHeld;
    this.serverBridged = isBridged;
    if (isHeld) {
      this.localHold = true;
      this.waiting = false;
      this.waitStartedAt = null;
      return this.localHold;
    }
    if (!isBridged) {
      // Not connected or held any more (call ended, transfer, new stage).
      this.localHold = false;
      this.waiting = false;
      this.waitStartedAt = null;
      return this.localHold;
    }
    if (this.localHold) {
      if (!this.waiting) {
        this.waiting = true;
        this.waitStartedAt = Number.isFinite(now) ? now : Date.now();
      }
      if (this.relayMode !== "hold") {
        this.localHold = false;
        this.waiting = false;
        this.waitStartedAt = null;
      }
    }
    return this.localHold;
  }

  // Relay state message: "hold" means the relay still applies the hold for
  // this person. Any other mode means sound can flow again.
  setRelayMode(mode, now = Date.now()) {
    this.relayMode =
      typeof mode === "string" && mode.length > 0 ? mode : "none";
    if (
      this.localHold &&
      this.waiting &&
      this.serverBridged &&
      !this.serverHeld &&
      this.relayMode !== "hold"
    ) {
      this.localHold = false;
      this.waiting = false;
      this.waitStartedAt = null;
    }
    return this.localHold;
  }

  // Clear the 5 s resume wait if it has run out.
  expire(now = Date.now()) {
    if (!this.waiting || this.waitStartedAt == null) return false;
    const at = Number.isFinite(now) ? now : Date.now();
    if (at - this.waitStartedAt < HOLD_RESUME_CAP_MS) return false;
    this.localHold = false;
    this.waiting = false;
    this.waitStartedAt = null;
    return true;
  }
}

export function createLocalHold() {
  return new LocalHold();
}

export default createLocalHold;
