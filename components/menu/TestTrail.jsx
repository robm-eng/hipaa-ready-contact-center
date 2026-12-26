"use client";
import { Fragment } from "react";
import { callerStepLabel, endingSummary } from "./model.mjs";

export default function TestTrail({ trail = [], lines = [], failure = "" }) {
  if (failure) {
    return (
      <p className="menu-problem" role="alert">
        {failure}
      </p>
    );
  }
  // The menu message is already on the left. Start at the first press so the
  // trail only shows what the keypad did and what the caller hears next.
  const start = trail.findIndex((step) => step?.who === "caller");
  if (start < 0) return null;
  const steps = trail.slice(start);
  return (
    <>
      {steps.map((step, index) => {
        if (step?.who === "end") {
          if (step.ending?.kind === "message") {
            const text = String(step.ending?.text ?? "").trim();
            return (
              <Fragment key={`end-${index}`}>
                <div className="item">
                  <strong>Caller hears</strong>
                  <p>{text || "No message yet"}</p>
                </div>
                <div className="item">
                  <strong>Ends</strong>
                  <p>Hangs up</p>
                </div>
              </Fragment>
            );
          }
          return (
            <div className="item" key={`end-${index}`}>
              <strong>Ends</strong>
              <p>{endingSummary(step.ending, lines)}</p>
            </div>
          );
        }
        if (step?.who === "caller") {
          return (
            <div className="item" key={`caller-${index}`}>
              <strong>{callerStepLabel(step.text)}</strong>
            </div>
          );
        }
        const repeated = index > 0 && steps[index - 1]?.who === "caller";
        return (
          <div className="item" key={`menu-${index}`}>
            <strong>{repeated ? "Caller hears again" : "Caller hears"}</strong>
            <p>{step?.text ?? ""}</p>
          </div>
        );
      })}
    </>
  );
}
