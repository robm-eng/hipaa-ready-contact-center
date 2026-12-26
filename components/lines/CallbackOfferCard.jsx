"use client";
import { useEffect, useRef } from "react";
import { callbackClaimEvent, callbackDeclineEvent } from "./events.mjs";
import { useBandFit } from "../workspace/band-fit.mjs";

// A callback due to this person. Nothing is dialed until Call is pressed.
export default function CallbackOfferCard({ offer, onEvent, allowed }) {
  const bandRef = useRef(null);
  useBandFit(bandRef);
  const mayWork = allowed?.("callbacksWork") !== false;
  const claim = async () => {
    if (!mayWork) return;
    return onEvent(callbackClaimEvent(offer.callbackId, offer.agentId));
  };
  const decline = async () => {
    if (!mayWork) return;
    return onEvent(callbackDeclineEvent(offer.callbackId, offer.agentId));
  };

  useEffect(() => {
    if (!mayWork) return;
    function onKey(e) {
      if (e.key.toLowerCase() !== "c" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (/^(input|textarea|select)$/i.test(e.target?.tagName ?? "")) return;
      e.preventDefault();
      void claim();
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  return (
    <section className="callbar ringing hero callback-offer" aria-label="Call">
      <div className="call-band" ref={bandRef}>
        <div className="bar-state">
          <span role="status">Callback offer</span>
          <span className="sr-only">Wait time </span>
          <time>{offer.timeText}</time>
        </div>
        <div className="bar-big">
          <h2>{offer.heading}</h2>
          <p className="bar-hint">{offer.hint}</p>
        </div>
        <dl className="bar-facts">
          {offer.heading !== offer.phoneText && (
            <div>
              <dt>Phone</dt>
              <dd>{offer.phoneText}</dd>
            </div>
          )}
          <div>
            <dt>Line</dt>
            <dd>{offer.lineName}</dd>
          </div>
          <div>
            <dt>Asked</dt>
            <dd>{offer.askedText}</dd>
          </div>
          <div>
            <dt>Waiting since</dt>
            <dd>{offer.waitingSinceText}</dd>
          </div>
          <div>
            <dt>Reason</dt>
            <dd>{offer.reason}</dd>
          </div>
        </dl>
        {mayWork && (
          <div className="bar-actions">
            <button
              type="button"
              className="answer"
              aria-keyshortcuts="C"
              onClick={claim}
            >
              Call
            </button>
            <button type="button" onClick={decline}>
              Decline
            </button>
          </div>
        )}
      </div>
    </section>
  );
}
