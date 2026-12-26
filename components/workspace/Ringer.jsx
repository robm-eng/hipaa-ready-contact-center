"use client";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  DEFAULT_RINGER_SETTINGS,
  RINGTONES,
  RINGER_MAX_MS,
  RINGER_POLL_MS,
  RINGER_TEST_MS,
  ringtoneFor,
  ringOfferFor,
  ringStartedAt,
  isRingTimedOut,
  notificationPayload,
  readRingerSettings,
  writeRingerSettings,
  readRingerEnabled,
  writeRingerEnabled,
  tryClaimRing,
  releaseRingLease,
  leaseBelongsTo,
} from "../../lib/ringer.mjs";
import { State } from "./Kit";

function storage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

// Incoming-call ringer. The audio element only plays a local alert tone; it
// never carries call audio and never asks for a microphone.
export function useRinger({ agentId, snapshot, stale = false, denied = false }) {
  const audioRef = useRef(null);
  const tabIdRef = useRef("");
  const testTimer = useRef(null);
  const notificationRef = useRef(null);
  const [settings, setSettings] = useState({ ...DEFAULT_RINGER_SETTINGS });
  const [enabled, setEnabled] = useState(false);
  const [loadedFor, setLoadedFor] = useState("");
  const [soundBlocked, setSoundBlocked] = useState(false);
  const [testPlaying, setTestPlaying] = useState(false);
  const [leader, setLeader] = useState(false);
  const [online, setOnline] = useState(true);
  const [now, setNow] = useState(() => Date.now());
  const [notificationNote, setNotificationNote] = useState("");

  useEffect(() => {
    if (!tabIdRef.current) {
      tabIdRef.current =
        globalThis.crypto?.randomUUID?.() ||
        `tab-${Math.random().toString(36).slice(2)}-${Date.now()}`;
    }
  }, []);

  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    setOnline(typeof navigator === "undefined" ? true : navigator.onLine !== false);
    window.addEventListener("online", onOnline);
    window.addEventListener("offline", onOffline);
    return () => {
      window.removeEventListener("online", onOnline);
      window.removeEventListener("offline", onOffline);
    };
  }, []);

  useEffect(() => {
    if (!agentId) return;
    setSettings(readRingerSettings(agentId, storage()));
    setEnabled(readRingerEnabled(agentId, storage()));
    setSoundBlocked(false);
    setTestPlaying(false);
    setNotificationNote("");
    setLoadedFor(agentId);
    return () => {
      clearTimeout(testTimer.current);
      testTimer.current = null;
    };
  }, [agentId]);

  const offer = useMemo(
    () =>
      ringOfferFor({
        snapshot,
        agentId,
        stale,
        denied,
        online,
      }),
    [snapshot, agentId, stale, denied, online],
  );

  // A safety timeout guarantees the ring can never get stuck.
  useEffect(() => {
    if (!offer) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [offer?.id]);

  const startedAt = offer ? ringStartedAt(offer) : NaN;
  const activeOffer =
    offer && !isRingTimedOut(startedAt, now, RINGER_MAX_MS) ? offer : null;

  // One tab owns the sound for an offer; the others keep the visual banner.
  useEffect(() => {
    if (!activeOffer || !enabled || settings.muted || loadedFor !== agentId) {
      setLeader(false);
      return;
    }
    const store = storage();
    const tabId = tabIdRef.current;
    const claim = () => {
      if (
        tryClaimRing({
          agentId,
          offerId: activeOffer.id,
          tabId,
          storage: store,
          leaseMs: Math.max(RINGER_POLL_MS * 3, 2500),
        }) ||
        leaseBelongsTo({
          agentId,
          offerId: activeOffer.id,
          tabId,
          storage: store,
        })
      ) {
        setLeader(true);
      } else {
        setLeader(false);
      }
    };
    claim();
    const timer = setInterval(claim, RINGER_POLL_MS);
    return () => {
      clearInterval(timer);
      releaseRingLease({
        agentId,
        offerId: activeOffer.id,
        tabId,
        storage: store,
      });
      setLeader(false);
    };
  }, [activeOffer?.id, enabled, settings.muted, agentId, loadedFor]);

  const ringtone = ringtoneFor(settings.ringtone);
  const loopPlay = Boolean(
    activeOffer && enabled && !settings.muted && leader && loadedFor === agentId,
  );

  // Audio playback. play() rejection means the browser blocked sound until a
  // click; surface that clearly instead of failing silently.
  useEffect(() => {
    const el = audioRef.current;
    if (!el) return;
    const shouldPlay = loopPlay || testPlaying;
    if (!shouldPlay) {
      el.pause();
      try {
        el.currentTime = 0;
      } catch {
        // Ignore media reset failures before metadata loads.
      }
      return;
    }
    el.loop = loopPlay;
    el.volume = Math.max(0, Math.min(1, Number(settings.volume) || 0));
    let cancelled = false;
    Promise.resolve(el.play())
      .then(() => {
        if (!cancelled) setSoundBlocked(false);
      })
      .catch((error) => {
        if (!cancelled && error?.name !== "AbortError") setSoundBlocked(true);
      });
    return () => {
      cancelled = true;
    };
  }, [
    loopPlay,
    testPlaying,
    settings.volume,
    settings.ringtone,
    ringtone.src,
  ]);

  useEffect(
    () => () => {
      clearTimeout(testTimer.current);
      audioRef.current?.pause();
      try {
        notificationRef.current?.close?.();
      } catch {
        // Ignore close failures.
      }
    },
    [],
  );

  const updateSettings = useCallback(
    (patch) => {
      setSettings((previous) => {
        const next = writeRingerSettings(agentId, { ...previous, ...patch }, storage());
        return next;
      });
    },
    [agentId],
  );

  const testRing = useCallback(() => {
    if (!enabled) return;
    const el = audioRef.current;
    setSoundBlocked(false);
    setTestPlaying(true);
    clearTimeout(testTimer.current);
    testTimer.current = setTimeout(() => {
      testTimer.current = null;
      setTestPlaying(false);
    }, RINGER_TEST_MS);
    if (el) {
      el.loop = false;
      el.volume = Math.max(0, Math.min(1, Number(settings.volume) || 0));
      Promise.resolve(el.play())
        .then(() => setSoundBlocked(false))
        .catch((error) => {
          if (error?.name !== "AbortError") setSoundBlocked(true);
        });
    }
  }, [enabled, settings.volume]);

  const enable = useCallback(() => {
    if (!agentId) return;
    writeRingerEnabled(agentId, true, storage());
    setEnabled(true);
    setSoundBlocked(false);
    // Start a short test ring inside the click so the browser unlocks audio.
    testRingAfterEnable();
    function testRingAfterEnable() {
      const el = audioRef.current;
      setTestPlaying(true);
      clearTimeout(testTimer.current);
      testTimer.current = setTimeout(() => {
        testTimer.current = null;
        setTestPlaying(false);
      }, RINGER_TEST_MS);
      if (el) {
        el.loop = false;
        el.volume = Math.max(0, Math.min(1, Number(settings.volume) || 0));
        Promise.resolve(el.play())
          .then(() => setSoundBlocked(false))
          .catch((error) => {
            if (error?.name !== "AbortError") setSoundBlocked(true);
          });
      }
    }
  }, [agentId, settings.volume]);

  async function updateNotifications(checked) {
    if (!checked) {
      updateSettings({ notifications: false });
      setNotificationNote("");
      return;
    }
    if (typeof Notification === "undefined") {
      setNotificationNote("This browser does not support desktop notifications.");
      return;
    }
    let permission = Notification.permission;
    if (permission === "default") {
      try {
        permission = await Notification.requestPermission();
      } catch {
        permission = "denied";
      }
    }
    if (permission === "granted") {
      updateSettings({ notifications: true });
      setNotificationNote("");
    } else {
      setNotificationNote("Desktop notifications are blocked in the browser.");
    }
  }

  const activeQueueName = activeOffer
    ? (snapshot?.queues || []).find((queue) => queue.id === activeOffer.queue_id)?.name || ""
    : "";

  // Optional background notification: queue name only, never caller details.
  useEffect(() => {
    if (!activeOffer || !settings.notifications) return;
    if (typeof Notification === "undefined" || Notification.permission !== "granted") {
      return;
    }
    const payload = notificationPayload(activeOffer, activeQueueName);
    let shown = false;
    function maybeShow() {
      if (shown || document.visibilityState !== "hidden") return;
      try {
        notificationRef.current = new Notification(payload.title, {
          body: payload.body,
          tag: payload.tag,
        });
        shown = true;
      } catch {
        // Notification failures must not affect the ring or call controls.
      }
    }
    maybeShow();
    document.addEventListener("visibilitychange", maybeShow);
    return () => {
      document.removeEventListener("visibilitychange", maybeShow);
      if (shown) {
        try {
          notificationRef.current?.close?.();
        } catch {
          // Ignore close failures.
        }
        notificationRef.current = null;
      }
    };
  }, [activeOffer?.id, settings.notifications, activeQueueName]);

  return {
    audioRef,
    ringtone,
    offer: activeOffer,
    settings,
    updateSettings,
    enabled,
    enable,
    soundBlocked,
    testRing,
    updateNotifications,
    notificationNote,
    ringing: loopPlay,
  };
}

export function RingerAudio({ ringer }) {
  return (
    <audio
      ref={ringer.audioRef}
      src={ringer.ringtone.src}
      loop
      preload="auto"
      aria-hidden="true"
    />
  );
}

export function RingerNotice({ ringer }) {
  if (!ringer.enabled) {
    return (
      <div className="notice ringer-notice">
        Turn on the ringer to hear incoming calls.
        <button type="button" onClick={ringer.enable}>
          Turn on
        </button>
      </div>
    );
  }
  if (ringer.soundBlocked) {
    return (
      <div className="notice ringer-notice alert" role="alert">
        Your browser is blocking the ring sound. Click to unlock it.
        <button type="button" onClick={ringer.enable}>
          Turn on
        </button>
      </div>
    );
  }
  return null;
}

export function RingerPanel({ ringer }) {
  const { settings, enabled } = ringer;
  const status = !enabled
    ? "Off"
    : ringer.soundBlocked
      ? "Sound blocked"
      : settings.muted
        ? "Muted"
        : "On";
  return (
    <section className="ringer-panel" aria-label="Ringer settings">
      <div className="ringer-row">
        <div className="ringer-head">
          <strong>Ringer</strong>
          <State tone={status === "On" ? "live" : status === "Sound blocked" ? "alert" : "held"}>
            {status}
          </State>
        </div>
        <div className="field-rows ringer-fields">
          <label>
            <span>Volume</span>
            <input
              type="range"
              min="0"
              max="100"
              step="5"
              aria-label="Ringer volume"
              value={Math.round(settings.volume * 100)}
              onChange={(e) =>
                ringer.updateSettings({ volume: Number(e.target.value) / 100 })
              }
            />
          </label>
          <label>
            <span>Sound</span>
            <select
              aria-label="Ringtone"
              value={settings.ringtone}
              onChange={(e) => ringer.updateSettings({ ringtone: e.target.value })}
            >
              {RINGTONES.map((tone) => (
                <option key={tone.id} value={tone.id}>
                  {tone.label}
                </option>
              ))}
            </select>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={settings.muted}
              onChange={(e) => ringer.updateSettings({ muted: e.target.checked })}
            />
            <span>Silent: show calls without sound</span>
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={settings.notifications}
              onChange={(e) => ringer.updateNotifications(e.target.checked)}
            />
            <span>Notify me when this page is in the background</span>
          </label>
        </div>
        <div className="ringer-actions">
          {enabled ? (
            <button type="button" onClick={ringer.testRing}>
              Test ring
            </button>
          ) : (
            <button type="button" className="primary" onClick={ringer.enable}>
              Turn on
            </button>
          )}
          {ringer.notificationNote && <small>{ringer.notificationNote}</small>}
        </div>
      </div>
    </section>
  );
}
