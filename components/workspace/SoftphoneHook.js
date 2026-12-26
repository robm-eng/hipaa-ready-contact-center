"use client";
import { useCallback, useEffect, useRef, useState } from "react";
import { SoftphoneClient, sharedTicker } from "../../lib/softphone-client/v4.mjs";

// Plain state shown before the browser client exists (server render and the
// first paint on the page).
export const INITIAL_PHONE = Object.freeze({
  status: "idle",
  ready: false,
  mic: "prompt",
  busy: false,
  error: "",
  notice: "",
  devices: { microphones: [], speakers: [] },
  muted: false,
  localHold: false,
  selectedMic: "",
  selectedSpeaker: "",
  callId: null,
  lastClose: null,
  relayState: { caller: "waiting", mode: "none", peers: [] },
  stats: { rttMs: null, bufferMs: 0, lost: 0 },
  screenState: "idle",
  screenMessage: "",
  gateActive: false,
  gateV: null,
  gateMessage: "",
  listenOnly: false,
  supervision: {
    active: false,
    callId: null,
    sessionId: null,
    mode: "listen",
    armed: false,
    relayMode: "none",
    busy: "",
    notice: "",
    error: "",
    lost: false,
    takenOver: false,
    ended: false,
    voice: false,
  },
  supervisionNotice: "",
  supervisionError: "",
  supervisionLost: false,
  supervisionBusy: "",
});

const LEVEL_POLL_MS = 120;
const STATS_POLL_MS = 1000;

function sameStats(a, b) {
  if (!a || !b) return false;
  return (
    a.rttMs === b.rttMs &&
    Math.round(a.bufferMs) === Math.round(b.bufferMs) &&
    a.lost === b.lost
  );
}

function sameList(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i].id !== b[i].id || a[i].label !== b[i].label) return false;
  }
  return true;
}

function sameDevices(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return sameList(a.microphones, b.microphones) && sameList(a.speakers, b.speakers);
}

function sameSupervision(a, b) {
  if (a === b) return true;
  if (!a || !b) return !a && !b;
  return (
    Boolean(a.active) === Boolean(b.active) &&
    (a.callId || null) === (b.callId || null) &&
    (a.sessionId || null) === (b.sessionId || null) &&
    (a.mode || "listen") === (b.mode || "listen") &&
    Boolean(a.armed) === Boolean(b.armed) &&
    (a.busy || "") === (b.busy || "") &&
    (a.notice || "") === (b.notice || "") &&
    (a.error || "") === (b.error || "") &&
    Boolean(a.lost) === Boolean(b.lost)
  );
}

// useSoftphone connects the workspace UI to the browser softphone client.
// Every browser API stays inside lib/softphone-client; this hook only keeps
// React state, polls the level meter and stats, and releases presence on exit.
export function useSoftphone(options = {}) {
  const agentId = options.agentId || null;
  const activeCallId = options.callId || null;
  const [state, setState] = useState(() => ({
    ...INITIAL_PHONE,
    devices: { microphones: [], speakers: [] },
    relayState: { caller: "waiting", mode: "none", peers: [] },
    stats: { rttMs: null, bufferMs: 0, lost: 0 },
  }));
  const [level, setLevel] = useState(0);
  const clientRef = useRef(null);
  const pendingLocalHoldRef = useRef(false);
  const onCallEndedRef = useRef(options.onCallEnded);
  onCallEndedRef.current = options.onCallEnded;
  const lastAgentRef = useRef(agentId);

  useEffect(() => {
    let client;
    // Timers come from the shared worker ticker, not page timers, so the
    // presence heartbeat and relay keepalive keep their pace while this tab is
    // in the background.
    const ticker = sharedTicker();
    try {
      client = new SoftphoneClient({
        agentId,
        setTimer: ticker.setTimeout,
        clearTimer: ticker.clearTimeout,
        onCallEnded: (info) => {
          try {
            onCallEndedRef.current?.(info);
          } catch {}
        },
      });
    } catch {
      setState((prev) => ({
        ...prev,
        status: "mic-blocked",
        error: "The phone could not start in this browser.",
      }));
      return undefined;
    }
    clientRef.current = client;
    // A call bar can ask for a local hold before this effect creates the
    // client (child effects run before parent effects on reload). Apply that
    // pending hold as soon as the client exists.
    if (pendingLocalHoldRef.current) {
      pendingLocalHoldRef.current = false;
      try {
        client.setLocalHold?.(true);
      } catch {}
    }
    const apply = (snapshot) => {
      setState((prev) => {
        if (
          prev.status === snapshot.status &&
          prev.ready === snapshot.ready &&
          prev.mic === snapshot.mic &&
          prev.busy === snapshot.busy &&
          prev.error === snapshot.error &&
          prev.notice === snapshot.notice &&
          prev.muted === snapshot.muted &&
          Boolean(prev.localHold) === Boolean(snapshot.localHold) &&
          prev.selectedMic === snapshot.selectedMic &&
          prev.selectedSpeaker === snapshot.selectedSpeaker &&
          prev.callId === snapshot.callId &&
          (prev.lastClose || null) === (snapshot.lastClose || null) &&
          prev.relayState === snapshot.relayState &&
          prev.screenState === snapshot.screenState &&
          prev.screenMessage === snapshot.screenMessage &&
          Boolean(prev.gateActive) === Boolean(snapshot.gateActive) &&
          prev.gateV === snapshot.gateV &&
          (prev.gateMessage || "") === (snapshot.gateMessage || "") &&
          Boolean(prev.listenOnly) === Boolean(snapshot.listenOnly) &&
          sameSupervision(prev.supervision || null, snapshot.supervision || null) &&
          (prev.supervisionNotice || "") === (snapshot.supervisionNotice || "") &&
          (prev.supervisionError || "") === (snapshot.supervisionError || "") &&
          Boolean(prev.supervisionLost) === Boolean(snapshot.supervisionLost) &&
          (prev.supervisionBusy || "") === (snapshot.supervisionBusy || "") &&
          sameDevices(prev.devices, snapshot.devices) &&
          sameStats(prev.stats, snapshot.stats)
        ) {
          return prev;
        }
        return { ...snapshot };
      });
    };
    try {
      apply(client.getState());
    } catch {}
    const unsubscribe = client.subscribe(apply);

    let lastLevel = 0;
    const levelTimer = ticker.setInterval(() => {
      const next = Math.max(0, Math.min(1, Number(client.getLevel()) || 0));
      if (Math.abs(next - lastLevel) >= 0.015 || (next === 0 && lastLevel !== 0)) {
        lastLevel = next;
        setLevel(next);
      }
    }, LEVEL_POLL_MS);
    const statsTimer = ticker.setInterval(() => {
      let stats;
      try {
        stats = client.getStats();
      } catch {
        return;
      }
      setState((prev) => (sameStats(prev.stats, stats) ? prev : { ...prev, stats }));
    }, STATS_POLL_MS);

    const onPageHide = () => {
      try {
        client.release();
      } catch {}
    };
    // A page restored from the back/forward cache missed its heartbeats, so
    // tell the site this tab is here again.
    const onPageShow = (event) => {
      if (!event?.persisted) return;
      try {
        client.refreshPresence();
      } catch {}
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);

    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      ticker.clearInterval(levelTimer);
      ticker.clearInterval(statsTimer);
      unsubscribe();
      if (clientRef.current === client) clientRef.current = null;
      try {
        client.destroy();
      } catch {}
    };
  }, []);

  // When the person chosen in "working as" changes, the client turns off
  // presence for the old person before starting the new one.
  useEffect(() => {
    if (lastAgentRef.current === agentId) return undefined;
    lastAgentRef.current = agentId;
    const client = clientRef.current;
    if (!client) return undefined;
    try {
      const switched = client.setAgentId(agentId);
      if (typeof client.autoStart === "function") {
        Promise.resolve(switched)
          .catch(() => {})
          .then(() => {
            if (clientRef.current !== client) return;
            try {
              void client.autoStart();
            } catch {}
          });
      }
    } catch {}
    return undefined;
  }, [agentId]);

  // Tell the client which live call belongs to this person. After a reload
  // the client uses this to rejoin the same call on its own.
  useEffect(() => {
    const client = clientRef.current;
    if (!client || typeof client.setActiveCall !== "function") return;
    try {
      client.setActiveCall(activeCallId);
    } catch {}
  }, [activeCallId]);

  // After the live-call handoff above: start the phone on its own only when
  // this browser already allowed the microphone.
  useEffect(() => {
    const client = clientRef.current;
    if (!client || typeof client.autoStart !== "function") return undefined;
    try {
      void client.autoStart();
    } catch {}
    return undefined;
  }, []);

  const activate = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return false;
    return client.activate();
  }, []);

  const takeOver = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return false;
    return client.takeOver();
  }, []);

  // Send presence again now and wait for the site's answer. Used when a Call
  // or Answer was refused because the site had not saved this phone as ready.
  const refreshPresence = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return null;
    return client.refreshPresence();
  }, []);

  const connect = useCallback(async (callId, options = {}) => {
    const client = clientRef.current;
    if (!client) return false;
    return client.connect(callId, options);
  }, []);

  const returnToCall = useCallback(async (callId) => {
    const client = clientRef.current;
    if (!client || typeof client.returnToCall !== "function") return false;
    return client.returnToCall(callId);
  }, []);

  const disconnect = useCallback(() => {
    const client = clientRef.current;
    if (!client) return;
    client.disconnect();
  }, []);

  const setMuted = useCallback((on) => {
    const client = clientRef.current;
    if (!client) return Boolean(on);
    return client.setMuted(on);
  }, []);

  const setLocalHold = useCallback((on) => {
    const next = Boolean(on);
    const client = clientRef.current;
    if (!client) {
      pendingLocalHoldRef.current = next;
      return next;
    }
    pendingLocalHoldRef.current = false;
    if (typeof client.setLocalHold === "function") {
      return client.setLocalHold(next);
    }
    return next;
  }, []);

  const chooseMic = useCallback(async (deviceId) => {
    const client = clientRef.current;
    if (!client) return { ok: false };
    return client.chooseMic(deviceId);
  }, []);

  const chooseSpeaker = useCallback(async (deviceId) => {
    const client = clientRef.current;
    if (!client) return { ok: false };
    return client.chooseSpeaker(deviceId);
  }, []);

  const supervisionStart = useCallback(async (callId) => {
    const client = clientRef.current;
    if (!client) return { ok: false, error: "The phone is not ready. Try again." };
    return client.supervisionStart(callId);
  }, []);

  const supervisionAttach = useCallback(async (callId, sessionId, mode, socket) => {
    const client = clientRef.current;
    if (!client) return { ok: false, error: "The phone is not ready. Try again." };
    return client.supervisionAttach(callId, sessionId, mode, socket);
  }, []);

  const supervisionMode = useCallback(async (mode, options = {}) => {
    const client = clientRef.current;
    if (!client) return { ok: false, error: "The phone is not ready. Try again." };
    return client.supervisionMode(mode, options);
  }, []);

  const supervisionListen = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return { ok: false, error: "The phone is not ready. Try again." };
    return client.supervisionListen();
  }, []);

  const supervisionLeave = useCallback(async () => {
    const client = clientRef.current;
    if (!client) return { ok: false, error: "The phone is not ready. Try again." };
    return client.supervisionLeave();
  }, []);

  const supervisionObserve = useCallback((view) => {
    const client = clientRef.current;
    if (!client || typeof client.supervisionObserve !== "function") return;
    client.supervisionObserve(view);
  }, []);

  const supervisionDismissNotice = useCallback(() => {
    const client = clientRef.current;
    if (!client || typeof client.supervisionDismissNotice !== "function") return;
    client.supervisionDismissNotice();
  }, []);

  return {
    status: state.status,
    ready: state.ready,
    error: state.error,
    notice: state.notice,
    mic: state.mic,
    busy: state.busy,
    activate,
    takeOver,
    refreshPresence,
    connect,
    returnToCall,
    disconnect,
    muted: state.muted,
    setMuted,
    localHold: Boolean(state.localHold),
    setLocalHold,
    devices: state.devices,
    selectedMic: state.selectedMic,
    selectedSpeaker: state.selectedSpeaker,
    chooseMic,
    chooseSpeaker,
    level,
    stats: state.stats,
    callId: state.callId,
    lastClose: state.lastClose || null,
    relayState: state.relayState,
    screenState: state.screenState || state.status,
    screenMessage: state.screenMessage || "",
    gateActive: Boolean(state.gateActive),
    gateV: state.gateV ?? null,
    gateMessage: state.gateMessage || "",
    listenOnly: Boolean(state.listenOnly),
    supervision: state.supervision || INITIAL_PHONE.supervision,
    supervisionNotice: state.supervisionNotice || "",
    supervisionError: state.supervisionError || "",
    supervisionLost: Boolean(state.supervisionLost),
    supervisionBusy: state.supervisionBusy || "",
    supervisionStart,
    supervisionAttach,
    supervisionMode,
    supervisionListen,
    supervisionLeave,
    supervisionObserve,
    supervisionDismissNotice,
  };
}

export default useSoftphone;
