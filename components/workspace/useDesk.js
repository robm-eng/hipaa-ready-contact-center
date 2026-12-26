import { useCallback, useEffect, useRef, useState } from "react";
import {
  applyDeskState,
  createDeskSync,
  finishDeskCommand,
} from "../../lib/ui-state.mjs";
import { STAFF_PHONE_MESSAGES } from "../../lib/staff-phone.mjs";
import { SWITCHES_MISSING_MESSAGE } from "../../lib/access.mjs";
import {
  REQUEST_DECLINED_MESSAGE,
  REQUEST_NOT_CONFIRMED_SUFFIX,
  REQUEST_NOT_SENT_MESSAGE,
  REQUEST_STALE_MESSAGE,
} from "../../lib/refusal-messages.mjs";
import { sharedTicker } from "../../lib/softphone-client/v4.mjs";
import {
  PAGE_VERSION_HEADER,
  pageReloadPlan,
  pageVersion,
  readReloadedVersion,
} from "../../lib/page-version.mjs";
import { ACCESS_CHANGED_EVENT } from "../../lib/access-gate.mjs";

const MAX_PRESS_REPORTS = 10;

function makePressId() {
  try {
    if (globalThis.crypto?.randomUUID) return "p_" + globalThis.crypto.randomUUID();
  } catch {}
  return "p_" + Date.now().toString(36) + "_" + Math.random().toString(36).slice(2, 12);
}

// A press is one button on one call/record for one action. While its request
// is out, another press of the same call and kind is ignored until the reply.
function pressKey(path, body) {
  const target = String(path ?? "");
  const kind =
    typeof body?.action === "string" && body.action ? body.action : target;
  let call = "";
  if (typeof body?.callId === "string" && body.callId) call = body.callId;
  else if (target.startsWith("calls/")) {
    try {
      call = decodeURIComponent(target.slice("calls/".length));
    } catch {
      call = target.slice("calls/".length);
    }
  } else if (typeof body?.callbackId === "string" && body.callbackId) call = body.callbackId;
  else if (typeof body?.lineId === "string" && body.lineId) call = body.lineId;
  else if (typeof body?.destination === "string" && body.destination) call = body.destination;
  else if (typeof body?.agentId === "string" && body.agentId) call = body.agentId;
  return target + "|" + kind + "|" + call;
}

// A request that got no HTTP answer (the 30 s abort or a network failure), or
// an answer that is not our site's JSON (Telnyx Edge 502/503/504 and other
// non-JSON or shapeless answers), is reported. Errors our own site sent (JSON
// with an error string) have their own server-side records and are not.
function pressFailureKind(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "timeout";
  if (error instanceof TypeError) return "no_answer";
  if (error?.gateway === true) return "gateway";
  return null;
}

function gatewayError(status) {
  return Object.assign(new Error("Unexpected answer from the site"), {
    status: typeof status === "number" ? status : 0,
    code: "",
    detail: "",
    gateway: true,
  });
}

export async function request(url, body, expectSnapshot = false, options = {}) {
  const extra =
    options && typeof options === "object" && options.headers && typeof options.headers === "object"
      ? options.headers
      : options && typeof options === "object"
        ? options
        : {};
  const headers = { ...extra };
  if (body) headers["Content-Type"] = "application/json";
  const response = await fetch(url, {
    cache: "no-store",
    signal: AbortSignal.timeout(body ? 30000 : 20000),
    ...(body
      ? {
          method: "POST",
          headers,
          body: JSON.stringify(body),
        }
      : Object.keys(headers).length
        ? { headers }
        : {}),
  });
  if (!response.ok) {
    let payload = null;
    try {
      payload = await response.json();
    } catch {
      payload = null;
    }
    // Only a JSON body with our error string is our own site's error. Any
    // other HTTP error body (Edge HTML page, proxy JSON, empty) is a gateway
    // answer that never reached our code.
    if (!payload || typeof payload !== "object" || Array.isArray(payload) ||
        typeof payload.error !== "string" || !payload.error.trim()) {
      throw gatewayError(response.status);
    }
    throw Object.assign(new Error(payload.error || "Request failed"), {
      status: response.status,
      code: typeof payload?.code === "string" ? payload.code : "",
      detail: typeof payload?.error === "string" ? payload.error : "",
      ...(payload?.state && typeof payload.state === "object" && !Array.isArray(payload.state)
        ? { state: payload.state }
        : {}),
    });
  }
  let result;
  try {
    result = await response.json();
  } catch {
    throw gatewayError(response.status);
  }
  if (!result || typeof result !== "object" || Array.isArray(result)) {
    throw gatewayError(response.status);
  }
  if (expectSnapshot && !result.snapshot && result.ok !== true) {
    throw gatewayError(response.status);
  }
  return result;
}

// Never apply an older poll after a command. SSE is an invalidation signal:
// only the viewer-scoped GET includes both the viewer and the current snapshot.
export function useDesk() {
  const [state, setState] = useState(null),
    [error, setError] = useState(""),
    [pending, setPending] = useState(""),
    [stale, setStale] = useState(false),
    [updated, setUpdated] = useState(0),
    [offlineStream, setOfflineStream] = useState(false),
    [streamConnected, setStreamConnected] = useState(false),
    [reload, setReload] = useState(null),
    [denied, setDenied] = useState(false),
    [denial, setDenial] = useState(null);
  const sync = useRef(null);
  if (!sync.current) sync.current = createDeskSync();
  const presses = useRef(null);
  if (!presses.current) presses.current = new Set();
  const stateRef = useRef(null);
  stateRef.current = state;
  const needsFull = useRef(false);
  const warnedReload = useRef("");
  const acceptedVersion = useRef("");
  const applyServerState = useCallback((incoming) => {
    setState((previous) => {
      const next = applyDeskState(previous, incoming);
      stateRef.current = next;
      return next;
    });
    if (incoming?.partial === true) needsFull.current = true;
  }, []);
  const pressReports = useRef([]);
  const pressReporting = useRef(false);
  const flushPressReports = useCallback(async () => {
    if (pressReporting.current || !pressReports.current.length) return;
    pressReporting.current = true;
    try {
      while (pressReports.current.length) {
        const item = pressReports.current[0];
        let response = null;
        try {
          response = await fetch("/api/calls/press-report", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(item),
            cache: "no-store",
            signal: AbortSignal.timeout(10000),
          });
        } catch {
          break;
        }
        const status = response?.status;
        // Keep the report (and stop for now) when the report request itself
        // gets a 5xx or no usable answer; drop it on 2xx and 4xx.
        if (typeof status !== "number") break;
        if (status >= 500) break;
        if ((status >= 200 && status < 300) || (status >= 400 && status < 500)) {
          pressReports.current.shift();
          continue;
        }
        break;
      }
    } finally {
      pressReporting.current = false;
    }
  }, []);
  const queuePressReport = useCallback(
    (report) => {
      pressReports.current.push(report);
      if (pressReports.current.length > MAX_PRESS_REPORTS)
        pressReports.current.splice(0, pressReports.current.length - MAX_PRESS_REPORTS);
      void flushPressReports();
    },
    [flushPressReports],
  );
  const lose = useCallback((e) => {
    sync.current.block();
    if ([401, 403].includes(e?.status)) {
      sync.current.expire();
      setState(null);
      setDenied(true);
      setDenial({
        status: e.status,
        code: typeof e?.code === "string" ? e.code : "",
        error: typeof e?.detail === "string" ? e.detail : "",
      });
    }
    setStale(true);
  }, []);
  const refresh = useCallback(async () => {
    if (sync.current.isExpired()) return;
    // A refresh is allowed while a command is pending so the confirmed state
    // published by the server can reach the screen before the command's own
    // save returns. The serial token discards any read older than the command.
    const token = sync.current.beginRead();
    if (token === null) return;
    try {
      const previous = stateRef.current;
      const version = Number(previous?.version);
      const since =
        !needsFull.current && Number.isFinite(version) && version >= 0
          ? version
          : null;
      const headers = {
        [PAGE_VERSION_HEADER]: acceptedVersion.current || pageVersion(),
      };
      if (since !== null) headers["X-CC-Since"] = String(since);
      let fresh = await request("/api/state", undefined, false, { headers });
      if (fresh?.reload === true) {
        const storage = typeof window !== "undefined" ? window.sessionStorage : null;
        const plan = pageReloadPlan({
          serverVersion: fresh.pageVersion,
          reloadedVersion: readReloadedVersion(storage),
        });
        if (plan.action === "work-on") {
          // Reloading once for this server version did not change the page
          // bundle. Carry on with the server's version and warn once rather
          // than locking the person out behind the reload notice.
          if (warnedReload.current !== plan.serverVersion) {
            warnedReload.current = plan.serverVersion;
            console.warn(
              `page_version_still_old: page ${pageVersion()} still differs from server ${plan.serverVersion} after a reload; continuing`,
            );
          }
          acceptedVersion.current = plan.serverVersion;
          fresh = await request("/api/state", undefined, false, {
            headers: { ...headers, [PAGE_VERSION_HEADER]: plan.serverVersion },
          });
        }
        if (fresh?.reload === true) {
          if (sync.current.isCurrent(token)) {
            setReload({
              needed: true,
              pageVersion:
                typeof fresh.pageVersion === "string" ? fresh.pageVersion : "",
            });
            setStale(false);
            sync.current.clearBlocked();
          }
          return;
        }
      }
      const unchanged = fresh?.unchanged === true;
      if (unchanged) {
        if (!previous?.snapshot) throw Error();
      } else if (!fresh?.snapshot || !["demo", "live"].includes(fresh.mode)) {
        throw Error();
      }
      if (sync.current.isCurrent(token)) {
        setReload(null);
        setState((prior) => {
          const next = applyDeskState(prior, fresh);
          stateRef.current = next;
          return next;
        });
        if (!unchanged && fresh.partial !== true) needsFull.current = false;
        if (fresh.partial === true) needsFull.current = true;
        setUpdated(Date.now());
        setStale(false);
        sync.current.clearBlocked();
        void flushPressReports();
      }
    } catch (e) {
      if (sync.current.isCurrent(token)) lose(e);
    } finally {
      if (sync.current.endRead()) void refresh();
    }
  }, [lose, flushPressReports]);
  // Collapse a burst of events into one read (at most one waiting read).
  // 25 ms keeps a ringing offer feeling instant.
  const refreshTimer = useRef(null);
  const scheduleRefresh = useCallback(() => {
    if (refreshTimer.current) return;
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null;
      void refresh();
    }, 25);
  }, [refresh]);
  useEffect(() => {
    if (denied) return;
    refresh();
    // Server-sent invalidation works on every origin (local and hosted) so an
    // offer reaches the browser in well under a second instead of waiting for
    // the safety poll.
    const stream = new EventSource("/api/events");
    stream.onopen = () => {
      setStreamConnected(true);
      setOfflineStream(false);
      refresh();
    };
    stream.onmessage = (event) => {
      setStreamConnected(true);
      setOfflineStream(false);
      let message = null;
      try {
        message = JSON.parse(event?.data ?? "null");
      } catch {
        message = null;
      }
      if (
        message?.reason === "access" &&
        typeof window?.dispatchEvent === "function"
      ) {
        window.dispatchEvent(new Event(ACCESS_CHANGED_EVENT));
      }
      scheduleRefresh();
    };
    stream.onerror = () => {
      // EventSource reconnects on its own. Keep polling quickly meanwhile and
      // do not mark call data stale just because the stream is unavailable.
      setStreamConnected(false);
      setOfflineStream(true);
      refresh();
    };
    const drop = () => {
      sync.current.invalidate();
      lose();
    };
    // Worker-backed ticker: hidden tabs still refresh on time so an offer
    // rings quickly even without SSE.
    const timer = sharedTicker().setInterval(refresh, 2500);
    window.addEventListener("offline", drop);
    window.addEventListener("online", refresh);
    window.addEventListener("focus", refresh);
    return () => {
      sync.current.invalidate();
      stream.close();
      if (refreshTimer.current) {
        clearTimeout(refreshTimer.current);
        refreshTimer.current = null;
      }
      sharedTicker().clearInterval(timer);
      window.removeEventListener("offline", drop);
      window.removeEventListener("online", refresh);
      window.removeEventListener("focus", refresh);
    };
  }, [denied, refresh, lose, scheduleRefresh]);
  // When the stream is unavailable (proxy buffering, hosts that block SSE),
  // fall back to a fast poll so ringing still starts quickly.
  useEffect(() => {
    if (denied || streamConnected) return;
    const timer = sharedTicker().setInterval(refresh, 800);
    return () => sharedTicker().clearInterval(timer);
  }, [denied, streamConnected, refresh]);
  // options.retry: called once when the site refuses a phone Call or Answer
  // with SOFTPHONE_NOT_READY (the site did nothing, so one retry is safe).
  async function post(path, body, title, options = {}) {
    const key = pressKey(path, body);
    if (presses.current.has(key)) return false;
    const isPress =
      path === "calls" && (body?.action === "outbound" || body?.action === "answer");
    const startedAt = Date.now();
    const pressId = isPress ? makePressId() : null;
    const payload = isPress ? { ...body, pressId } : body;
    const report = (kind, ms, status) => {
      if (!isPress) return;
      const entry = {
        pressId,
        action: body.action,
        agentId: body.agentId ?? null,
        kind,
        startedAt,
        ms: Math.max(0, Math.round(ms)),
      };
      if (kind === "gateway" && Number.isInteger(status) && status >= 100 && status <= 599)
        entry.status = status;
      queuePressReport(entry);
    };
    const mismatch = state?.switchMismatch;
    if (mismatch) {
      report("blocked", Date.now() - startedAt);
      setError(mismatch.message || SWITCHES_MISSING_MESSAGE);
      return false;
    }
    if (!sync.current.beginCommand({ allowStale: Boolean(stateRef.current) })) {
      report("blocked", Date.now() - startedAt);
      setError(REQUEST_NOT_SENT_MESSAGE);
      return false;
    }
    presses.current.add(key);
    setPending(title);
    setError("");
    let succeeded = false;
    let refused = false;
    try {
      let attempt = 0;
      for (;;) {
        try {
          const result = await request("/api/" + path, payload, true);
          // The command result is newer than any refresh that started while
          // it was pending, so invalidate those reads before applying it.
          sync.current.commandApplied();
          if (result?.snapshot || result?.partial) {
            applyServerState(result);
          } else {
            needsFull.current = true;
          }
          succeeded = true;
          return true;
        } catch (e) {
          if (
            attempt === 0 &&
            e?.code === "SOFTPHONE_NOT_READY" &&
            typeof options?.retry === "function"
          ) {
            attempt += 1;
            try {
              await options.retry();
            } catch {}
            continue;
          }
          throw e;
        }
      }
    } catch (e) {
      if (isPress) {
        const kind = pressFailureKind(e);
        if (kind) report(kind, Date.now() - startedAt, e.status);
      }
      const refusalState =
        e?.status === 409 &&
        e?.state &&
        typeof e.state === "object" &&
        !Array.isArray(e.state)
          ? e.state
          : null;
      if (refusalState) {
        sync.current.commandApplied();
        applyServerState(refusalState);
        setStale(false);
        refused = true;
      } else {
        lose(e);
      }
      setError(
        STAFF_PHONE_MESSAGES[e.code] ||
          e.detail ||
          (e.status === 409
            ? REQUEST_STALE_MESSAGE
            : e.status === 400
              ? REQUEST_DECLINED_MESSAGE
              : title + REQUEST_NOT_CONFIRMED_SUFFIX),
      );
      return false;
    } finally {
      presses.current.delete(key);
      if (succeeded || refused) {
        // The reply already put this person's change on screen: free the
        // button now and let one background refresh catch other changes.
        sync.current.succeedCommand();
        setPending("");
        if (refused) void refresh();
        else scheduleRefresh();
      } else {
        sync.current.endCommand();
        // Wait for a read that started after the command before clearing
        // pending, so a slow in-flight read cannot leave the desk blocked.
        // No automatic command retries, including on ambiguous timeouts.
        await finishDeskCommand(sync.current, refresh);
        setPending("");
      }
    }
  }
  // Transfer screen presses: same command lock and server reply as post(),
  // but a refusal goes back to the screen instead of the shared banner.
  async function command(path, body, title) {
    const key = pressKey(path, body);
    if (presses.current.has(key)) return { ok: true, state: null };
    const mismatch = state?.switchMismatch;
    if (mismatch) {
      const message = mismatch.message || SWITCHES_MISSING_MESSAGE;
      return {
        ok: false,
        status: 409,
        code: "CENTER_SWITCH_MISMATCH",
        detail: message,
        message,
      };
    }
    if (!sync.current.beginCommand()) {
      return {
        ok: false,
        status: 0,
        code: "",
        detail: "",
        message: REQUEST_NOT_SENT_MESSAGE,
      };
    }
    presses.current.add(key);
    setPending(title);
    let succeeded = false;
    let wasRefused = false;
    try {
      const result = await request("/api/" + path, body, true);
      // The command result is newer than any refresh that started while it
      // was pending, so invalidate those reads before applying it.
      sync.current.commandApplied();
      if (result?.snapshot || result?.partial) {
        applyServerState(result);
      } else {
        needsFull.current = true;
      }
      succeeded = true;
      return { ok: true, state: result };
    } catch (e) {
      // A refused action (409) or an account that cannot act (403 FORBIDDEN)
      // is answered on the screen. A 401 or lost connection still pauses the
      // desk and refreshes like any other command.
      const refused =
        e?.status === 409 || (e?.status === 403 && e?.code === "FORBIDDEN");
      wasRefused = refused;
      const refusalState =
        e?.status === 409 &&
        e?.state &&
        typeof e.state === "object" &&
        !Array.isArray(e.state)
          ? e.state
          : null;
      if (refusalState) {
        sync.current.commandApplied();
        applyServerState(refusalState);
        setStale(false);
      } else if (!refused) lose(e);
      return {
        ok: false,
        status: Number.isInteger(e?.status) ? e.status : 0,
        code: typeof e?.code === "string" ? e.code : "",
        detail: typeof e?.detail === "string" ? e.detail : "",
        message: typeof e?.message === "string" ? e.message : "",
      };
    } finally {
      presses.current.delete(key);
      if (succeeded || wasRefused) {
        sync.current.succeedCommand();
        setPending("");
        if (wasRefused) void refresh();
        else scheduleRefresh();
      } else {
        sync.current.endCommand();
        await finishDeskCommand(sync.current, refresh);
        setPending("");
      }
    }
  }
  return {
    state,
    post,
    command,
    refresh,
    scheduleRefresh,
    stale,
    updated,
    denied,
    denial,
    reload,
    error,
    setError,
    pending,
    offlineStream,
    streamConnected,
    disabled: stale || !!pending || Boolean(state?.switchMismatch),
  };
}
