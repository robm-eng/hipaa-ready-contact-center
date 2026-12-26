"use client";
import { useEffect, useState } from "react";
import {
  lineStaffUpdates,
  lineStaffWarnings,
  toggleStaffLine,
} from "../../lib/line-staff.mjs";
import "./lines.css";

export default function LineStaffForm({ onSignedOut }) {
  const [before, setBefore] = useState([]);
  const [draft, setDraft] = useState([]);
  const [lines, setLines] = useState([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState("");
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const [pendingWarnings, setPendingWarnings] = useState([]);
  const [busy, setBusy] = useState(false);

  function applyData(data) {
    const nextLines = Array.isArray(data?.lines) ? data.lines : [];
    const nextPeople = Array.isArray(data?.people)
      ? data.people.map((person) => ({
          key: String(person.key ?? ""),
          name: String(person.name ?? "Staff"),
          line_ids: Array.isArray(person.line_ids) ? person.line_ids.map(String) : [],
        }))
      : [];
    setLines(nextLines);
    setBefore(nextPeople);
    setDraft(nextPeople);
  }

  async function loadStaff() {
    setLoading(true);
    setLoadError("");
    try {
      const response = await fetch("/api/lines/staff");
      let data = {};
      try {
        data = await response.json();
      } catch {
        data = {};
      }
      if (!response.ok) {
        if (response.status === 401 && typeof onSignedOut === "function") onSignedOut(data);
        setLoadError(data.error || "Could not load who answers which line. Try again.");
        return;
      }
      applyData(data);
    } catch {
      setLoadError("Could not load who answers which line. Try again.");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    loadStaff();
    // Load once when the section opens.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function toggle(key, lineId) {
    setDraft((current) => toggleStaffLine(current, key, lineId));
    setError("");
    setStatus("");
    setPendingWarnings([]);
  }

  async function save(event) {
    event.preventDefault();
    setError("");
    setStatus("");
    const updates = lineStaffUpdates(before, draft);
    if (updates.length === 0) {
      setPendingWarnings([]);
      setStatus("No changes to save.");
      return;
    }
    const warnings = lineStaffWarnings(before, draft, lines);
    if (warnings.length > 0 && pendingWarnings.length === 0) {
      setPendingWarnings(warnings);
      return;
    }
    setBusy(true);
    try {
      const response = await fetch("/api/lines/staff", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ updates }),
      });
      let data = {};
      try {
        data = await response.json();
      } catch {
        data = {};
      }
      if (!response.ok) {
        if (response.status === 401 && typeof onSignedOut === "function") onSignedOut(data);
        setPendingWarnings([]);
        setError(data.error || "Could not save who answers which line. Try again.");
        return;
      }
      applyData(data);
      setPendingWarnings([]);
      setStatus("Saved. Used on the next call. A call in progress is not changed.");
    } catch {
      setPendingWarnings([]);
      setError("Could not save who answers which line. Try again.");
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <section className="section line-staff" aria-label="Who answers which line">
        <p className="quiet">Loading who answers which line...</p>
      </section>
    );
  }

  if (loadError) {
    return (
      <section className="section line-staff" aria-label="Who answers which line">
        <p className="problem" role="alert">
          {loadError}
        </p>
        <button type="button" onClick={loadStaff}>
          Try again
        </button>
      </section>
    );
  }

  return (
    <section className="section line-staff">
      <div className="between section-head">
        <h2>Who answers which line</h2>
      </div>
      <p className="quiet">
        Tick the lines each person answers. Applies to the next call; a call in
        progress keeps the staff it started with. Ask an admin to add or remove
        people.
      </p>
      {lines.length === 0 || draft.length === 0 ? (
        <p className="quiet">No people or lines to show yet.</p>
      ) : (
        <form className="stackform" onSubmit={save}>
          <div className="line-staff-wrap">
            <table className="line-staff-table">
              <thead>
                <tr>
                  <th scope="col">Person</th>
                  {lines.map((line) => (
                    <th scope="col" key={line.id}>
                      {line.name}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {draft.map((person) => (
                  <tr key={person.key}>
                    <th scope="row">{person.name}</th>
                    {lines.map((line) => (
                      <td key={line.id}>
                        <label className="line-staff-tick">
                          <input
                            type="checkbox"
                            checked={person.line_ids.includes(line.id)}
                            onChange={() => toggle(person.key, line.id)}
                            aria-label={`${person.name} answers ${line.name}`}
                          />
                        </label>
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {pendingWarnings.length > 0 ? (
            <p className="problem" role="alert">
              {pendingWarnings.join(". ")}. Save anyway?
            </p>
          ) : null}
          {error ? (
            <p className="problem" role="alert">
              {error}
            </p>
          ) : null}
          {status ? (
            <p className="lines-saved" role="status">
              {status}
            </p>
          ) : null}
          <div className="line">
            <button className="primary" type="submit" disabled={busy}>
              {busy ? "Saving..." : pendingWarnings.length > 0 ? "Save anyway" : "Save who answers"}
            </button>
            {pendingWarnings.length > 0 ? (
              <button
                type="button"
                onClick={() => {
                  setPendingWarnings([]);
                  setStatus("");
                }}
                disabled={busy}
              >
                Go back
              </button>
            ) : null}
          </div>
        </form>
      )}
    </section>
  );
}
