"use client";
import { useState } from "react";
import CallBar from "../workspace/CallBar";
import { OUTCOMES } from "../workspace/model.mjs";

// Shown when a reset or the 12 h deadline arrived during a live call or
// wrap-up: only the call controls and the outcome remain, then sign-in.
export default function FinishingWorkspace({ d }) {
  const { wrap } = d;
  const [outcome, setOutcome] = useState("");
  async function finish(e) {
    e.preventDefault();
    if (!wrap || !outcome) return;
    const saved = await d.post(
      "calls/" + encodeURIComponent(wrap.id),
      { action: "dispose", disposition: outcome, notes: "" },
      "Updating call",
    );
    if (saved) setOutcome("");
  }
  return (
    <div className="finishing-card">
      <h1 className="sr-only">Finish this call</h1>
      <p className="notice access-finishing" role="status">
        Sign in again after this call
      </p>
      <CallBar d={d} page="work" />
      {wrap && (
        <form className="notes" onSubmit={finish}>
          <fieldset className="outcomes">
            <legend>Outcome (required)</legend>
            {OUTCOMES.map((x) => (
              <label className="pick" key={x}>
                <input
                  type="radio"
                  name="outcome"
                  required
                  checked={outcome === x}
                  onChange={() => setOutcome(x)}
                />
                <span>{x}</span>
              </label>
            ))}
          </fieldset>
          <button className="primary" disabled={d.disabled || !outcome}>
            Finish wrap-up
          </button>
        </form>
      )}
      {d.error && (
        <p className="call-error" role="alert">
          {d.error}
        </p>
      )}
    </div>
  );
}
