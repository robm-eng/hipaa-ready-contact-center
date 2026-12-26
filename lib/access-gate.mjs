// Pure gate decisions for the person sign-in screen. Safe for the browser:
// no storage, network or Node imports.
import { IDLE_LOCK_MS, TOUCH_MIN_MS } from "./access.mjs";

export {
  PERSON_LOGIN_ENV,
  personLoginEnabled,
} from "./access.mjs";

// Page mirror of the session may be up to 30 s old before a lock tick must ask
// Center; lock itself always waits for Center's reply.
export const MIRROR_MAX_AGE_MS = 30000;
export const LOCK_CHECK_MS = 1000;
export const LOCK_ASK_BACKOFF_MS = 5000;
export const LOCK_POLL_MS = 15000;

function timeMs(value) {
  if (typeof value === "number") return Number.isFinite(value) ? value : NaN;
  if (typeof value !== "string" || !value) return NaN;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : NaN;
}

export function mirrorFresh(checkedAt, now, maxAge = MIRROR_MAX_AGE_MS) {
  const checked = Number(checkedAt);
  return Number.isFinite(checked) && checked > 0 && now - checked <= maxAge;
}

// Idle tick: due after IDLE_LOCK_MS with no local activity or touch from any
// tab. Center is authoritative, so a due tick always asks before locking; a
// stale mirror (no reply for over 30 s) also asks Center before it is trusted.
export function gateLockCheck({ now, idleAt, checkedAt }) {
  const idle = timeMs(idleAt);
  const due = Number.isFinite(idle) && now - idle >= IDLE_LOCK_MS;
  const fresh = mirrorFresh(checkedAt, now);
  return { due, fresh, askCenter: due || !fresh };
}

export function gateIdleAnchor(payload, now) {
  const idle = timeMs(payload?.idle_at);
  return Number.isFinite(idle) ? idle : now;
}

export function gateShouldTouch({ now, lastTouchAt }) {
  const last = Number(lastTouchAt);
  return !Number.isFinite(last) || last <= 0 || now - last >= TOUCH_MIN_MS;
}

export const CHECK_FAILED_NOTICE = "Could not check your sign-in. Try again.";

export function gateScreenForResponse(status, payload, options = {}) {
  const current = typeof options.screen === "string" ? options.screen : "loading";
  const currentNotice = typeof options.notice === "string" ? options.notice : "";
  const liveCall = Boolean(options.liveCall);
  const body =
    payload && typeof payload === "object" && !Array.isArray(payload)
      ? payload
      : null;
  if (status === 200 && body && body.ok === true && body.signed_in === true) {
    if (body.finishing === true) return { screen: "workspace", notice: "" };
    if (body.locked === true) {
      if (liveCall && current === "workspace") {
        return { screen: "workspace", notice: currentNotice, retry: true };
      }
      return { screen: "locked", notice: "" };
    }
    if (body.must_change_password === true) {
      return { screen: "change-password", notice: "" };
    }
    return { screen: "workspace", notice: "" };
  }
  if (status === 401 && body) {
    if (body.code === "ACCESS_ENDED") return { screen: "ended", notice: "" };
    if (body.code === "SIGNED_OUT") return { screen: "sign-in", notice: "" };
    if (body.code === "SESSION_EXPIRED" || body.code === "SESSION_REVOKED") {
      const notice =
        typeof body.error === "string" && body.error.trim()
          ? body.error
          : "Sign in again.";
      return { screen: "sign-in", notice };
    }
  }
  if (!current || current === "loading" || current === "check-failed") {
    return { screen: "check-failed", notice: CHECK_FAILED_NOTICE, retry: true };
  }
  return { screen: current, notice: currentNotice, retry: true };
}

export function gateScreenAfterSignIn(payload) {
  return payload?.next === "change_password" ? "change-password" : "workspace";
}

export function gateScreenAfterEnded(payload) {
  if (payload?.code === "ACCESS_ENDED") return { screen: "ended", notice: "" };
  if (payload?.code === "SESSION_LOCKED") return { screen: "locked", notice: "" };
  return {
    screen: "sign-in",
    notice:
      typeof payload?.error === "string" && payload.error.trim()
        ? payload.error
        : "Sign in again.",
  };
}

export const ACTIVITY_CHANNEL = "aie-access-activity";
// Fired inside a tab when the server pushes an access change (role change,
// reset, removal) so the gate re-reads its own identity at once instead of
// waiting for the next poll.
export const ACCESS_CHANGED_EVENT = "aie-access-changed";

// The whole sign-in gate clock as one plain object: no React, no browser, no
// network. Screens tell it `now`, activity and answers, and it says what to do.
export function createAccessGate() {
  let screen = "loading";
  let notice = "";
  let me = null;
  let finishing = false;
  let liveCall = false;
  let idleAt = null;
  let checkedAt = 0;
  let lastTouchAt = 0;
  let lastAskAt = 0;
  let lastPollAt = 0;
  let inFlight = false;
  let refreshQueued = false;

  function begin(kind) {
    if (inFlight) return null;
    inFlight = true;
    return { check: kind };
  }

  function rememberIdle(payload, now) {
    idleAt = gateIdleAnchor(payload, now);
    checkedAt = now;
    lastTouchAt = now;
    lastAskAt = 0;
    lastPollAt = now;
  }

  function signedInHome(data, now) {
    me = {
      ok: true,
      signed_in: true,
      locked: false,
      must_change_password: false,
      person: data?.person ?? null,
      expires_at: data?.expires_at ?? "",
      idle_at: data?.idle_at ?? new Date(now).toISOString(),
      permissions: Array.isArray(data?.permissions) ? data.permissions : [],
      role_name: typeof data?.role_name === "string" ? data.role_name : "",
    };
    screen = "workspace";
    notice = "";
    finishing = false;
    liveCall = false;
    inFlight = false;
  }

  const view = () => ({
    screen,
    notice,
    person: me?.person ?? null,
    permissions: Array.isArray(me?.permissions) ? me.permissions : [],
    role_name: typeof me?.role_name === "string" ? me.role_name : "",
    expiresAt: me?.expires_at ?? "",
    endingSoon: Boolean(me?.ending_soon),
    finishing,
    liveCall,
    channel: screen === "workspace" ? "activity" : screen === "locked" ? "unlocked" : null,
  });

  function start() {
    return begin("me");
  }

  function tick(now) {
    if (screen !== "workspace") return null;
    if (idleAt == null) idleAt = now;
    if (!checkedAt) checkedAt = now;
    if (!lastPollAt) lastPollAt = now;
    const check = gateLockCheck({ now, idleAt, checkedAt });
    if (check.askCenter) {
      const wait = check.due ? LOCK_ASK_BACKOFF_MS : LOCK_POLL_MS;
      const last = check.due ? lastAskAt : lastPollAt;
      if (now - last >= wait) {
        if (check.due) lastAskAt = now;
        lastPollAt = now;
        return begin("me");
      }
      return null;
    }
    if (now - lastPollAt >= LOCK_POLL_MS) {
      lastPollAt = now;
      return begin("me");
    }
    return null;
  }

  function activity(now) {
    idleAt = Math.max(idleAt ?? 0, now);
    const action = { broadcast: { type: "activity", at: now } };
    if (gateShouldTouch({ now, lastTouchAt })) {
      lastTouchAt = now;
      const check = begin("touch");
      if (check) Object.assign(action, check);
    }
    return action;
  }

  function message(data, now) {
    const at = Number(data?.at);
    if (Number.isFinite(at)) idleAt = Math.max(idleAt ?? 0, at);
    if (data?.type === "unlocked" && screen === "locked") return begin("me");
    return null;
  }

  function visible(now) {
    if (screen !== "workspace") return null;
    lastPollAt = now;
    return begin("me");
  }

  // Access push arrived: re-read /api/auth/me now so a demoted role leaves the
  // page at once. If another check is already in flight, ask again as soon as
  // its answer lands rather than trusting a response that started earlier.
  function refresh(now) {
    if (screen !== "workspace") return null;
    lastPollAt = now;
    const action = begin("me");
    if (action) return action;
    refreshQueued = true;
    return null;
  }

  function setLiveCall(value, now) {
    const next = Boolean(value);
    if (next === liveCall) return null;
    const was = liveCall;
    liveCall = next;
    if (!next && was && screen === "workspace") return begin("me");
    return null;
  }

  function answer(status, payload, now) {
    inFlight = false;
    const next = gateScreenForResponse(status, payload, { screen, notice, liveCall });
    if (next.retry) {
      screen = next.screen;
      if (screen === "check-failed") {
        me = null;
        notice = next.notice;
        finishing = false;
      }
      if (screen !== "workspace") refreshQueued = false;
      if (screen === "workspace" && refreshQueued) {
        refreshQueued = false;
        return begin("me");
      }
      return null;
    }
    screen = next.screen;
    notice = next.notice;
    if (screen !== "workspace") liveCall = false;
    if (payload && payload.signed_in === true) {
      checkedAt = now;
      if (screen === "workspace" || screen === "change-password") {
        const serverIdle = gateIdleAnchor(payload, null);
        if (Number.isFinite(serverIdle)) {
          idleAt = idleAt == null ? serverIdle : Math.max(idleAt, serverIdle);
        } else if (idleAt == null) {
          idleAt = now;
        }
      }
      if (screen === "workspace" || screen === "change-password" || screen === "locked") {
        me = payload;
      } else {
        me = null;
      }
      finishing = screen === "workspace" && payload.finishing === true;
    } else {
      idleAt = null;
      checkedAt = 0;
      me = null;
      finishing = false;
      refreshQueued = false;
    }
    if (screen !== "workspace") refreshQueued = false;
    if (screen === "workspace" && refreshQueued) {
      refreshQueued = false;
      return begin("me");
    }
    return null;
  }

  function retry() {
    if (screen !== "check-failed") return null;
    return begin("me");
  }

  function signIn(data, now) {
    const next = gateScreenAfterSignIn(data);
    rememberIdle(data, now);
    if (next === "change-password") {
      me = {
        person: data?.person ?? null,
        expires_at: data?.expires_at ?? "",
        permissions: Array.isArray(data?.permissions) ? data.permissions : [],
        role_name: typeof data?.role_name === "string" ? data.role_name : "",
      };
      screen = "change-password";
      notice = "";
      finishing = false;
      liveCall = false;
      inFlight = false;
      return null;
    }
    signedInHome(data, now);
    return null;
  }

  function changed(data, now) {
    rememberIdle(data, now);
    signedInHome(data, now);
    return null;
  }

  function unlocked(data, now) {
    rememberIdle(data, now);
    const broadcast = { type: "unlocked", at: now };
    if (data?.must_change_password) {
      me = data;
      screen = "change-password";
      finishing = false;
      liveCall = false;
      inFlight = false;
      return { broadcast };
    }
    me = {
      ...data,
      ok: true,
      signed_in: true,
      locked: false,
      person: data?.person ?? null,
      permissions: Array.isArray(data?.permissions) ? data.permissions : [],
      role_name: typeof data?.role_name === "string" ? data.role_name : "",
    };
    screen = "workspace";
    notice = "";
    finishing = false;
    liveCall = false;
    inFlight = false;
    return { broadcast };
  }

  function ended(data) {
    const next = gateScreenAfterEnded(data);
    idleAt = null;
    checkedAt = 0;
    lastTouchAt = 0;
    lastAskAt = 0;
    lastPollAt = 0;
    me = null;
    finishing = false;
    liveCall = false;
    inFlight = false;
    refreshQueued = false;
    screen = next.screen;
    notice = next.notice;
    return null;
  }

  function sessionSignedOut() {
    idleAt = null;
    checkedAt = 0;
    lastTouchAt = 0;
    lastAskAt = 0;
    lastPollAt = 0;
    me = null;
    finishing = false;
    liveCall = false;
    inFlight = false;
    refreshQueued = false;
    screen = "sign-in";
    notice = "";
    return null;
  }

  function showFirstAdmin() {
    notice = "";
    screen = "first-admin";
    inFlight = false;
    return null;
  }

  function showSignIn() {
    notice = "";
    screen = "sign-in";
    liveCall = false;
    inFlight = false;
    return null;
  }

  return {
    view,
    start,
    tick,
    activity,
    message,
    visible,
    refresh,
    setLiveCall,
    answer,
    retry,
    signIn,
    changed,
    unlocked,
    ended,
    sessionSignedOut,
    showFirstAdmin,
    showSignIn,
  };
}
