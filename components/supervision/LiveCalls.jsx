"use client";
import { useState } from "react";
import { liveCallRows, refusalText } from "./wire.mjs";
import "./supervision.css";

// The Supervisor page's live call list: one row per staffed live call and the
// action that is allowed on it right now.
export default function LiveCalls({ d, onListen }) {
  const [busy, setBusy] = useState("");
  const [problem, setProblem] = useState("");
  const view = liveCallRows(d?.state || d, {
    allowed: d?.allowed,
    viewer: d?.viewer,
    now: d?.now,
  });
  if (!view.visible) return null;

  async function listen(callId) {
    if (busy) return;
    setBusy(callId);
    setProblem("");
    try {
      const result = onListen
        ? await onListen(callId)
        : await d?.phone?.supervisionStart?.(callId);
      if (result && result.ok === false) {
        setProblem(refusalText(result));
        return;
      }
      await d?.refresh?.();
    } catch (error) {
      setProblem(refusalText(error));
    } finally {
      setBusy("");
    }
  }

  return (
    <section
      className="section supervision-live"
      aria-labelledby="supervision-live-title"
    >
      <div className="between section-head">
        <h2 id="supervision-live-title">Live calls</h2>
        <span className="quiet">
          {view.count} {view.count === 1 ? "call" : "calls"}
        </span>
      </div>
      {problem && (
        <div className="notice alert" role="alert">
          {problem}
        </div>
      )}
      {!view.rows.length ? (
        <p className="quiet">No live calls right now.</p>
      ) : (
        <table className="supervision-table">
          <thead>
            <tr>
              <th scope="col">Caller</th>
              <th scope="col">Line</th>
              <th scope="col">Staff</th>
              <th scope="col" className="num">Time</th>
              <th scope="col"><span className="sr-only">Action</span></th>
            </tr>
          </thead>
          <tbody>
            {view.rows.map((row) => {
              const whyId = "sup-why-" + row.callId;
              const working = busy === row.callId;
              return (
                <tr key={row.callId} data-call={row.callId}>
                  <td data-label="Caller">{row.caller}</td>
                  <td data-label="Line">{row.line}</td>
                  <td data-label="Staff">{row.staff}</td>
                  <td data-label="Time" className="num">{row.time}</td>
                  <td data-label="Action" className="sup-action">
                    {row.mine ? (
                      <button type="button" disabled aria-pressed="true">
                        {row.buttonLabel}
                      </button>
                    ) : row.why ? (
                      <>
                        <button
                          type="button"
                          disabled
                          aria-describedby={whyId}
                        >
                          {row.buttonLabel}
                        </button>
                        <span className="quiet sup-why" id={whyId}>
                          {row.why}
                        </span>
                      </>
                    ) : (
                      <button
                        type="button"
                        onClick={() => listen(row.callId)}
                        disabled={Boolean(busy)}
                        aria-busy={working ? "true" : undefined}
                      >
                        {working ? "Starting…" : row.buttonLabel}
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
