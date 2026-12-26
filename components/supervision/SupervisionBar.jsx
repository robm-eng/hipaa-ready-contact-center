"use client";
import { useEffect, useRef, useState } from "react";
import {
  barView,
  clockText,
  dropNotice,
  refusalText,
  staffInTalk,
} from "./wire.mjs";
import "./supervision.css";

export default function SupervisionBar({ d }) {
  const { phone } = d;
  const view = barView(d.state || d, {
    allowed: d.allowed,
    viewer: d.viewer,
    now: d.now,
  });
  const [busy, setBusy] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");
  const [target, setTarget] = useState("");
  const [tick, setTick] = useState(() => d.now || Date.now());
  const previous = useRef(null);
  const attached = useRef("");
  const seenSession = useRef("");

  const sessionKey = view ? view.sessionId + ":" + view.callId : "";

  // After a reload the state still has my session: reconnect the sound socket
  // on its own and keep showing the bar.
  useEffect(() => {
    if (!view || !phone || typeof phone.supervisionAttach !== "function") return;
    const key = view.callId + ":" + view.sessionId;
    if (attached.current === key) return;
    if (phone.callId === view.callId && phone.listenOnly) return;
    attached.current = key;
    Promise.resolve(
      phone.supervisionAttach(view.callId, view.sessionId, view.mode, view.socket),
    ).catch(() => {});
  }, [view, phone]);

  // Tell the phone what the snapshot says about my session so a server drop
  // back to listening turns the microphone off at once.
  useEffect(() => {
    if (!phone || typeof phone.supervisionObserve !== "function") return;
    if (view) {
      seenSession.current = view.callId + ":" + view.sessionId;
      phone.supervisionObserve({
        callId: view.callId,
        sessionId: view.sessionId,
        mode: view.mode,
        state: view.state,
        socket: view.socket,
        version: view.version,
      });
      return;
    }
    if (!seenSession.current) return;
    const live = phone.supervision;
    const liveKey = live?.active && live.sessionId ? `${live.callId || ""}:${live.sessionId}` : "";
    if (liveKey && liveKey !== seenSession.current) return;
    phone.supervisionObserve(null);
  }, [
    view ? view.callId : "",
    view ? view.sessionId : "",
    view ? view.mode : "",
    view ? view.state : "",
    view ? view.socket : "",
    view ? view.version : "",
    phone,
  ]);

  useEffect(() => {
    if (!view) return undefined;
    const timer = setInterval(() => setTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [view ? view.sessionId : ""]);

  // Compare the last session I saw with the next one so a server drop from
  // coaching or joining to listening gets a plain notice.
  useEffect(() => {
    if (!view) {
      previous.current = null;
      return;
    }
    const last = previous.current;
    previous.current = {
      sessionId: view.sessionId,
      mode: view.mode,
      targetName: view.targetName,
      targetId: view.targetId,
      staffName: view.staffName,
    };
    if (!last) {
      setNotice("");
      return;
    }
    const dropped = dropNotice(last, previous.current, view.call);
    if (dropped) setNotice(dropped);
  }, [sessionKey, view ? view.mode : ""]);

  const phoneNotice = phone?.supervisionNotice || "";
  const phoneError = phone?.supervisionError || "";
  const lost =
    phone?.supervisionNotice === "Connection lost. Listen again." ||
    phone?.supervisionLost === true;
  const waiting = busy || phone?.supervisionBusy || "";

  const dismissShown = () => {
    setNotice("");
    setError("");
    phone?.supervisionDismissNotice?.();
  };

  if (!view) {
    if (!phoneNotice && !lost) return null;
    return (
      <div className="supervision-notice error" role="alert">
        <span>{lost ? "Connection lost. Listen again." : phoneNotice}</span>
        <button type="button" onClick={dismissShown}>
          Close
        </button>
      </div>
    );
  }

  const talk = staffInTalk(view.snapshot, view.call);
  const needsWho = talk.length > 1;
  const chosenTarget =
    talk.find((person) => person.id === target)?.id ||
    talk.find((person) => person.id === view.targetId)?.id ||
    talk[0]?.id ||
    "";

  const callPhone = async (method, ...args) => {
    if (!phone || typeof phone[method] !== "function") {
      setError("The phone is not ready. Try again.");
      return;
    }
    setError("");
    setNotice("");
    const result = await phone[method](...args);
    if (result && result.ok === false) {
      setError(result.notice || refusalText(result));
      return;
    }
    await d.refresh?.();
  };

  const press = async (label, method, ...args) => {
    if (waiting) return;
    setBusy(label);
    try {
      await callPhone(method, ...args);
    } catch (failure) {
      setError(refusalText(failure));
    } finally {
      setBusy("");
    }
  };

  const shownNotice = notice || phoneNotice;
  const shownError = error || (phoneError && phoneError !== phoneNotice ? phoneError : "");

  return (
    <>
      <section
        className="callbar listen supervision-session-bar"
        aria-label="Supervision"
      >
        <div className="call-band">
          <div className="bar-state">
            <span role="status">{view.label}</span>
            <time>{clockText(view.startedAt, tick)}</time>
          </div>
          <div className="bar-big">
            <h2>
              {view.staffName} with {view.caller}
            </h2>
            <p className="bar-reason">{view.line}</p>
            {view.hint && <p className="bar-hint">{view.hint}</p>}
          </div>
          <div className="bar-actions">
            {view.showMute && (
              <button
                type="button"
                aria-pressed={Boolean(phone?.muted)}
                aria-busy={waiting === "mute" ? "true" : undefined}
                onClick={() => {
                  try {
                    phone?.setMuted?.(!phone?.muted);
                  } catch {}
                }}
              >
                {phone?.muted ? "Unmute" : "Mute"}
              </button>
            )}
            {view.showListen && (
              <button
                type="button"
                aria-pressed={view.pressed === "listen"}
                disabled={Boolean(waiting)}
                onClick={() => press("listen", "supervisionListen")}
              >
                Listen
              </button>
            )}
            {view.showCoach && needsWho && (
              <label className="supervision-target-picker">
                <span className="sr-only">Who to coach</span>
                <select
                  aria-label="Who to coach"
                  value={chosenTarget}
                  onChange={(event) => setTarget(event.target.value)}
                  disabled={Boolean(waiting)}
                >
                  {talk.map((person) => (
                    <option key={person.id} value={person.id}>
                      {person.name}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {view.showCoach && (
              <button
                type="button"
                aria-pressed={view.pressed === "coach"}
                disabled={Boolean(waiting)}
                onClick={() =>
                  press("coach", "supervisionMode", "coach", {
                    targetId: needsWho ? chosenTarget : view.targetId,
                  })
                }
              >
                Coach
              </button>
            )}
            {view.showJoin && (
              <button
                type="button"
                aria-pressed={view.pressed === "join"}
                disabled={Boolean(waiting)}
                onClick={() => press("join", "supervisionMode", "join")}
              >
                Join
              </button>
            )}
            <button
              type="button"
              disabled={Boolean(waiting)}
              onClick={() => press("leave", "supervisionLeave")}
            >
              Leave
            </button>
          </div>
        </div>
      </section>
      {shownNotice && (
        <div className="supervision-notice" role="status">
          <span>{shownNotice}</span>
          <button type="button" onClick={dismissShown}>
            Close
          </button>
        </div>
      )}
      {shownError && (
        <div className="supervision-notice error" role="alert">
          {shownError}
        </div>
      )}
    </>
  );
}
