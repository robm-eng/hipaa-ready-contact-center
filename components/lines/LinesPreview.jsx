"use client";
import { useRef, useState } from "react";
import { useSearchParams } from "next/navigation";
import { visibleText } from "../workspace/model.mjs";
import CallbackOfferCard from "./CallbackOfferCard";
import CallbacksList from "./CallbacksList";
import CallbackNotice from "./CallbackNotice";
import WaitingOrder from "./WaitingOrder";
import LineLimitsForm from "./LineLimitsForm";
import {
  makePreviewState,
  PREVIEW_AGENT_ID,
  PREVIEW_LINE_ID,
  PREVIEW_NOW,
} from "./fixtures.mjs";
import {
  callbackOfferView,
  callbacksView,
  callbackNoticeForCall,
  waitingOrderView,
  linesSummaryView,
  formatClock,
  secondsSince,
} from "./view.mjs";
import { LINE_EVENTS } from "./events.mjs";
import {
  claimCallback,
  declineCallbackOffer,
  reopenFailed,
  closeCallback,
  requestCallback,
} from "../../lib/lines.mjs";
import "../workspace/ui.css";
import "../workspace/workspace.css";
import "./lines.css";

// Hidden preview for the lines screens. LINES_PREVIEW=1 is required by the
// page, so these screens never show in the app until the owner of live state
// connects the events in ./events.mjs.

const SCREENS = [
  ["callback-offer", "Callback offer"],
  ["callbacks", "Callbacks"],
  ["waiting-order", "Waiting order"],
  ["line-limits", "Line limits"],
];

function initialStateFor(screen) {
  if (screen === "callback-offer") {
    return makePreviewState({ mayaStatus: "Available", offerMaya: true });
  }
  if (screen === "callbacks") return makePreviewState({ liveCall: true });
  if (screen === "waiting-order") return makePreviewState({ mayaStatus: "Busy" });
  return makePreviewState();
}

export default function LinesPreview() {
  const params = useSearchParams();
  const requested = params.get("screen") || "callback-offer";
  const screen = SCREENS.some(([key]) => key === requested) ? requested : "callback-offer";
  const theme = params.get("theme") === "dark" ? "dark" : "light";
  const clean = params.get("clean") === "1";
  const requestedLine = params.get("line") || PREVIEW_LINE_ID;

  const [state, setState] = useState(() => initialStateFor(screen));
  const stateRef = useRef(state);
  const clockRef = useRef(PREVIEW_NOW);
  const [now, setNow] = useState(PREVIEW_NOW);
  const [lineId, setLineId] = useState(() =>
    state.lines.some((line) => line.id === requestedLine) ? requestedLine : PREVIEW_LINE_ID,
  );
  const [log, setLog] = useState([]);
  const [problem, setProblem] = useState("");

  function finish(next, nowMs) {
    clockRef.current = nowMs;
    stateRef.current = next;
    setState(next);
    setNow(nowMs);
  }

  function handleEvent(event) {
    const nowMs = clockRef.current + 1000;
    const current = stateRef.current;
    let next = current;
    let outcome = { ok: true };
    let detail = "";

    if (event.type === LINE_EVENTS.callbackClaim) {
      const result = claimCallback(current, {
        callbackId: event.callbackId,
        agentId: event.agentId,
        now: nowMs,
      });
      if (!result.ok) {
        outcome = { ok: false, error: result.error || "Could not call back." };
      } else {
        next = result.state;
        detail = (result.commands ?? []).map((command) => command.type).join(", ");
      }
    } else if (event.type === LINE_EVENTS.callbackDecline) {
      const result = declineCallbackOffer(current, {
        callbackId: event.callbackId,
        agentId: event.agentId,
        now: nowMs,
      });
      next = result.state;
    } else if (event.type === LINE_EVENTS.callbackReopen) {
      const result = reopenFailed(current, { callbackId: event.callbackId, now: nowMs });
      next = result.state;
    } else if (event.type === LINE_EVENTS.callbackRetry) {
      const reopened = reopenFailed(current, { callbackId: event.callbackId, now: nowMs });
      const claimed = claimCallback(reopened.state, {
        callbackId: event.callbackId,
        agentId: event.agentId,
        now: nowMs,
      });
      if (!claimed.ok) {
        outcome = { ok: false, error: claimed.error || "Could not call back." };
      } else {
        next = claimed.state;
        detail = (claimed.commands ?? []).map((command) => command.type).join(", ");
      }
    } else if (event.type === LINE_EVENTS.callbackClose) {
      const result = closeCallback(current, {
        callbackId: event.callbackId,
        reason: event.reason,
        now: nowMs,
      });
      if (result.ok === false) {
        outcome = { ok: false, error: result.error || "Could not close the callback." };
      } else {
        next = result.state;
      }
    } else if (event.type === LINE_EVENTS.callbackCreate) {
      if (!current.lines.some((line) => line.id === event.lineId)) {
        outcome = { ok: false, error: "Choose a line." };
      } else {
        const result = requestCallback(current, {
          phone: event.phone,
          name: event.name,
          reason: event.reason,
          lineId: event.lineId,
          source: "staff",
          now: nowMs,
        });
        if (result.refused === "no_number") {
          outcome = { ok: false, error: "Enter a phone number with country code." };
        } else if (result.refused === "not_normal_us") {
          outcome = { ok: false, error: "Enter a normal US phone number." };
        } else {
          next = result.state;
        }
      }
    } else if (event.type === LINE_EVENTS.lineSave) {
      next = {
        ...current,
        lines: current.lines.map((line) =>
          line.id === event.lineId ? { ...line, ...event.settings } : line,
        ),
      };
    } else {
      outcome = { ok: false, error: "Unknown event." };
    }

    if (outcome.ok) finish(next, nowMs);
    setProblem(outcome.ok ? "" : outcome.error || "");
    setLog((entries) => [
      ...entries,
      {
        type: event.type,
        ok: outcome.ok,
        detail: outcome.ok
          ? detail || (event.lineId ?? event.callbackId ?? "")
          : outcome.error,
      },
    ]);
    return outcome;
  }

  function hangUpLiveCall() {
    const nowMs = clockRef.current + 1000;
    const endedAt = new Date(nowMs).toISOString();
    const next = {
      ...stateRef.current,
      calls: stateRef.current.calls.map((call) =>
        call.id === "call_live_sam"
          ? { ...call, state: "ended", ended_at: endedAt, updated_at: endedAt }
          : call,
      ),
    };
    finish(next, nowMs);
    setProblem("");
    setLog((entries) => [
      ...entries,
      { type: "preview:hangup", ok: true, detail: "call_live_sam" },
    ]);
  }

  function pickLine(id) {
    setLineId(id);
    if (typeof window !== "undefined") {
      const query = new URLSearchParams(window.location.search);
      query.set("screen", "line-limits");
      query.set("line", id);
      query.set("theme", theme);
      window.history.replaceState(null, "", `/lines-preview?${query.toString()}`);
    }
  }

  function screenHref(name) {
    const query = new URLSearchParams();
    query.set("screen", name);
    query.set("theme", theme);
    if (name === "line-limits") query.set("line", lineId);
    return `/lines-preview?${query.toString()}`;
  }

  function themeHref() {
    const query = new URLSearchParams();
    query.set("screen", screen);
    if (screen === "line-limits") query.set("line", lineId);
    query.set("theme", theme === "dark" ? "light" : "dark");
    return `/lines-preview?${query.toString()}`;
  }

  let body;
  if (screen === "callback-offer") {
    const offer = callbackOfferView(state, PREVIEW_AGENT_ID, now);
    body = (
      <div className="sheet">
        {offer ? (
          <header>
            <CallbackOfferCard offer={offer} onEvent={handleEvent} />
          </header>
        ) : (
          <div className="lines-empty">
            <p>No callback offer is due to this person.</p>
            <p className="quiet">Reload the preview to show the sample offer again.</p>
          </div>
        )}
      </div>
    );
  } else if (screen === "callbacks") {
    const liveCall =
      (state.calls ?? []).find((call) => call.id === "call_live_sam" && call.state !== "ended") ??
      null;
    const liveLine =
      state.lines.find((line) => line.id === liveCall?.queue_id) ?? state.lines[0];
    const notice = callbackNoticeForCall(state, liveCall);
    body = (
      <div className="pair">
        <div className="sidewrap">
          <div className="worklist">
            <CallbacksList
              view={callbacksView(state, { now })}
              agentId={PREVIEW_AGENT_ID}
              onEvent={handleEvent}
              live={false}
            />
          </div>
        </div>
        <div className="beside">
          <div className="sheet">
            {liveCall ? (
              <header>
                <section className="callbar live" aria-label="Call">
                  <div className="bar-row">
                    <div className="bar-state">
                      <span>Connected</span>
                      <time>
                        {formatClock(
                          secondsSince(liveCall.connected_at ?? liveCall.agent_answered_at, now),
                        )}
                      </time>
                    </div>
                    <div className="bar-who">
                      <strong>{visibleText(liveCall.caller_label ?? "", { record: liveCall, mode: "caller", empty: "Unknown caller" })}</strong>
                      <span>{liveLine?.name ?? "General Support"}</span>
                    </div>
                    <div className="bar-actions">
                      <button type="button" className="hangup" onClick={hangUpLiveCall}>
                        Hang up
                      </button>
                    </div>
                  </div>
                </section>
                <CallbackNotice notice={notice} onEvent={handleEvent} />
              </header>
            ) : (
              <div className="lines-empty">
                <p>No live call.</p>
              </div>
            )}
          </div>
        </div>
      </div>
    );
  } else if (screen === "waiting-order") {
    body = (
      <div className="sheet">
        <main>
          <WaitingOrder
            waiting={waitingOrderView(state, now)}
            lines={linesSummaryView(state, now)}
          />
        </main>
      </div>
    );
  } else {
    body = (
      <div className="sheet">
        <main>
          <LineLimitsForm key={lineId} state={state} lineId={lineId} onEvent={handleEvent} />
        </main>
      </div>
    );
  }

  return (
    <div className="cc lines-preview" data-theme={theme}>
      {!clean && (
        <div className="lines-preview-bar">
          <nav aria-label="Preview screens">
            {SCREENS.map(([key, label]) => (
              <a
                key={key}
                href={screenHref(key)}
                aria-current={key === screen ? "page" : undefined}
              >
                {label}
              </a>
            ))}
          </nav>
          {screen === "line-limits" && (
            <label className="lines-preview-line">
              Line
              <select value={lineId} onChange={(e) => pickLine(e.target.value)}>
                {state.lines.map((line) => (
                  <option key={line.id} value={line.id}>
                    {line.name}
                  </option>
                ))}
              </select>
            </label>
          )}
          <a className="lines-preview-theme" href={themeHref()}>
            {theme === "dark" ? "Light" : "Dark"}
          </a>
        </div>
      )}
      <div className={`lines-stage lines-stage-${screen}`}>
        {problem && (
          <p className="problem lines-preview-error" role="alert">
            {problem}
          </p>
        )}
        {body}
      </div>
      {!clean && (
        <details className="lines-event-log">
          <summary>Events ({log.length})</summary>
          {log.length ? (
            <ol>
              {log.map((entry, index) => (
                <li key={index}>
                  <code>{entry.type}</code> {entry.ok ? "ok" : "refused"}
                  {entry.detail ? ` — ${entry.detail}` : ""}
                </li>
              ))}
            </ol>
          ) : (
            <p className="quiet">
              Act on the screen to see the event this preview sends.
            </p>
          )}
        </details>
      )}
    </div>
  );
}
