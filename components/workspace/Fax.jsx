import { useState } from "react";
import { request } from "./useDesk";
const FAX_ROUTES = [
  {
    method: "GET",
    path: "/api/faxes",
    purpose: "List inbound and outbound faxes with status",
  },
  {
    method: "POST",
    path: "/api/faxes/outbound",
    purpose: "Send an outbound fax (demo, or live Programmable Fax API)",
  },
  {
    method: "GET",
    path: "/api/faxes/:id/media",
    purpose: "Open stored fax media inside the signed-in app",
  },
  {
    method: "POST",
    path: "/api/faxes/:id",
    purpose: "Assign or review an inbound fax",
  },
  {
    method: "POST",
    path: "/api/telnyx/fax/webhook",
    purpose:
      "Telnyx signed webhook: fax.received, fax.queued, fax.delivered, fax.failed",
  },
];

export default function Fax({ d }) {
  const { state, setError, refresh } = d;
  const agentId = d.agent?.id;
  const api = (path, options) => request(path, JSON.parse(options.body));
  async function run(fn) {
    try {
      await fn();
      await refresh();
    } catch {
      setError("Fax request failed. Check the current status.");
    }
  }
  const [faxPreview, setFaxPreview] = useState("");
  const [faxTo, setFaxTo] = useState("+14155550175");
  const [faxLabel, setFaxLabel] = useState("Sample referral packet");
  const [faxOutcome, setFaxOutcome] = useState("delivered");
  const [faxNotice, setFaxNotice] = useState("");
  return (
    <div className="stack">
      {state.faxSetup?.warning && (
        <div className="banner warn">{state.faxSetup.warning}</div>
      )}
      {faxNotice && <div className="banner warn">{faxNotice}</div>}
      <section className="card stack">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <h2>HIPAA Referral Fax Inbox</h2>
            <p className="subtle">
              Inbound referral faxes arrive by Programmable Fax webhook. Media
              is retrieved by the server and stored encrypted. Nothing is
              emailed.
            </p>
          </div>
          <button
            className="btn"
            onClick={() =>
              run(() =>
                api("/api/faxes", {
                  method: "POST",
                  body: JSON.stringify({ action: "simulate" }),
                }),
              )
            }
          >
            Simulate inbound referral fax
          </button>
        </div>
        {(state.faxes ?? []).map((fax) => {
          const outbound = fax.direction === "outbound";
          return (
            <div key={fax.id} className="fax-item stack">
              <div className="row" style={{ justifyContent: "space-between" }}>
                <strong>
                  {outbound
                    ? `Outbound · ${fax.document_label || "Sample document"}`
                    : fax.fax_id}
                </strong>
                <span
                  className={`pill ${fax.status === "delivered" || fax.status === "received" ? "live" : fax.status === "failed" ? "busy" : "away"}`}
                >
                  {fax.status}
                </span>
              </div>
              <div className="subtle">
                {outbound
                  ? `To ${fax.to_number || "unknown"} · from ${fax.from_number || "fax line"} · ${fax.page_count ?? "—"} pages`
                  : `From ${fax.from_number || "unknown"} · to ${fax.to_number || "referral line"} · ${fax.page_count ?? "—"} pages`}
              </div>
              {outbound && fax.failure_reason && (
                <div className="subtle">
                  Failure reason: {fax.failure_reason}
                </div>
              )}
              <div className="row">
                <span className="pill live">No email transit</span>
                {!outbound && <span className="pill">Encrypted at rest</span>}
                <span className="pill">
                  {outbound ? "Programmable Fax API" : fax.review_status}
                </span>
              </div>
              {!outbound && (
                <div className="row">
                  <button
                    className="btn"
                    disabled={!fax.has_media}
                    onClick={async () => {
                      const response = await fetch(
                        `/api/faxes/${fax.id}/media`,
                      );
                      setFaxPreview(
                        response.ok
                          ? await response.text()
                          : "Unable to open packet.",
                      );
                    }}
                  >
                    Open packet
                  </button>
                  <button
                    className="btn"
                    onClick={() =>
                      run(() =>
                        api(`/api/faxes/${fax.id}`, {
                          method: "POST",
                          body: JSON.stringify({
                            review_status: "in_review",
                            assigned_to: agentId,
                          }),
                        }),
                      )
                    }
                  >
                    Assign to me
                  </button>
                  <button
                    className="btn primary"
                    onClick={() =>
                      run(() =>
                        api(`/api/faxes/${fax.id}`, {
                          method: "POST",
                          body: JSON.stringify({ review_status: "reviewed" }),
                        }),
                      )
                    }
                  >
                    Mark reviewed
                  </button>
                </div>
              )}
            </div>
          );
        })}
        {faxPreview && (
          <pre className="queue-item" style={{ whiteSpace: "pre-wrap" }}>
            {faxPreview}
          </pre>
        )}
      </section>

      <section className="card stack">
        <h2>Send outbound fax</h2>
        <p className="subtle">
          In demo mode this uses fictional 555 numbers only. In live mode the
          server sends through the Telnyx Programmable Fax API when
          TELNYX_API_KEY and TELNYX_FAX_APPLICATION_ID are set. There is no
          email path.
        </p>
        <div className="field">
          <label htmlFor="Fax1">Destination fax number (555 demo range)</label>
          <input
            id="Fax1"
            value={faxTo}
            onChange={(event) => setFaxTo(event.target.value)}
          />
        </div>
        <div className="row">
          {["+14155550175", "+14155550176", "+14155550177"].map((number) => (
            <button
              key={number}
              className="btn"
              onClick={() => setFaxTo(number)}
            >
              {number}
            </button>
          ))}
        </div>
        <div className="field">
          <label htmlFor="Fax2">Document label (fictional)</label>
          <input
            id="Fax2"
            value={faxLabel}
            onChange={(event) => setFaxLabel(event.target.value)}
          />
        </div>
        <div className="field">
          <label htmlFor="Fax3">Demo delivery result</label>
          <select
            id="Fax3"
            value={faxOutcome}
            onChange={(event) => setFaxOutcome(event.target.value)}
          >
            <option value="delivered">Delivered</option>
            <option value="failed">Failed</option>
          </select>
        </div>
        <button
          className="btn primary"
          onClick={async () => {
            setFaxNotice("");
            await run(async () => {
              const result = await api("/api/faxes/outbound", {
                method: "POST",
                body: JSON.stringify({
                  to: faxTo,
                  documentLabel: faxLabel,
                  simulateOutcome: faxOutcome,
                }),
              });
              if (result.warning) setFaxNotice(result.warning);
              if (result.error) setFaxNotice(result.error);
              return result;
            });
          }}
        >
          {d.live ? "Send fax" : "Send demo fax"}
        </button>
      </section>

      <section className="card stack">
        <h2>Fax HTTP routes (API contract for Contact Center apps)</h2>
        <p className="subtle">
          These are the same routes this console calls. They are authenticated
          by the app sign-in and never hand fax media to email.
        </p>
        {FAX_ROUTES.map((route) => (
          <div key={route.path + route.method} className="queue-item">
            <code>
              {route.method} {route.path}
            </code>
            <div className="subtle">{route.purpose}</div>
          </div>
        ))}
      </section>
    </div>
  );
}
