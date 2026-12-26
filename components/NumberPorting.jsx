"use client";

import { useEffect, useMemo, useState } from "react";

async function api(path, options) {
  const response = await fetch(path, {
    ...options,
    headers: { "Content-Type": "application/json", ...(options?.headers || {}) },
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(data.error || "Request failed");
  return data;
}

const FILTERS = [
  { id: "all", label: "All" },
  { id: "fax", label: "Fax" },
  { id: "voice", label: "Voice" },
  { id: "sms", label: "SMS" },
];

function usePill(use) {
  if (use === "fax") return "pill busy";
  if (use === "voice") return "pill live";
  return "pill away";
}

export default function NumberPorting() {
  const [numbers, setNumbers] = useState([]);
  const [summary, setSummary] = useState(null);
  const [checklistItems, setChecklistItems] = useState([]);
  const [warning, setWarning] = useState("");
  const [page, setPage] = useState(0);
  const [filter, setFilter] = useState("all");
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState("");
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  async function load() {
    const data = await api("/api/numbers");
    setNumbers(data.numbers ?? []);
    setSummary(data.summary ?? null);
    setChecklistItems(data.checklistItems ?? []);
    setWarning(data.warning ?? "");
  }

  useEffect(() => {
    load().catch((err) => setError(err.message));
  }, []);

  const filtered = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return numbers.filter((row) => {
      if (filter !== "all" && row.use !== filter) return false;
      if (!needle) return true;
      return (
        row.phone_number.toLowerCase().includes(needle) ||
        row.current_carrier.toLowerCase().includes(needle) ||
        row.target_application.toLowerCase().includes(needle)
      );
    });
  }, [numbers, filter, search]);

  const selected = numbers.find((row) => row.id === selectedId) ?? null;

  async function updateChecklist(numberId, itemKey, checked) {
    setNotice("");
    setError("");
    try {
      const data = await api("/api/numbers", {
        method: "POST",
        body: JSON.stringify({
          action: "update-checklist",
          numberId,
          item: itemKey,
          checked,
        }),
      });
      setNumbers((current) =>
        current.map((row) => (row.id === data.number.id ? data.number : row)),
      );
      setSummary(data.summary ?? summary);
      if (data.warning) setWarning(data.warning);
      setNotice(
        `Demo checklist saved for ${data.number.phone_number}. Ticking a box never contacts a carrier or Telnyx.`,
      );
    } catch (err) {
      setError(err.message);
    }
  }

  return (
    <div className="stack">
      <div className="banner ok">
        Porting tracker only. This app never calls a Telnyx porting API and has no control that sends a live port order. Every number below is a fictional 555 sample.
      </div>
      {warning && <div className="banner warn">{warning}</div>}
      {notice && <div className="banner ok">{notice}</div>}
      {error && <div className="banner warn">{error}</div>}

      <section className="card stack">
        <h2>Number inventory and porting tracker</h2>
        <p className="subtle">
          Sample inventory of about 1,000 numbers moving off RingCentral and SRFax, including exactly 37 dedicated fax lines. Fax lines are assigned to the Telnyx fax application, never to email.
        </p>
        {summary && (
          <div className="row">
            <span className="pill live">{summary.total} total numbers</span>
            <span className="pill busy">{summary.fax} fax lines</span>
            <span className="pill">{summary.voice} voice lines</span>
            <span className="pill">{summary.sms} SMS lines</span>
            <span className="pill">{summary.checklist_complete} fully checked</span>
          </div>
        )}
        <div className="row">
          {FILTERS.map((item) => (
            <button
              key={item.id}
              className={`btn ${filter === item.id ? "primary" : ""}`}
              onClick={() => { setFilter(item.id); setPage(0); }}
            >
              {item.label}
            </button>
          ))}
          <input
            placeholder="Filter by number, carrier, or target application"
            value={search}
            aria-label="Search inventory"
            onChange={(event) => { setSearch(event.target.value); setPage(0); }}

          />
        </div>
        <div className="subtle">
          Found {filtered.length} of {numbers.length} sample numbers.
          {filtered.length > 25 && <div className="line">
            <button disabled={!page} onClick={() => setPage(page-1)}>Previous</button>
            Page {page+1} of {Math.ceil(filtered.length/25)}
            <button disabled={(page+1)*25>=filtered.length} onClick={()=>setPage(page+1)}>Next</button>
          </div>}
        </div>
      </section>

      {selected && (
        <section className="card stack">
          <div className="row" style={{ justifyContent: "space-between" }}>
            <div>
              <h2>Port checklist · {selected.phone_number}</h2>
              <div className="subtle">
                {selected.current_carrier} → {selected.target_application}
              </div>
            </div>
            <button className="btn" onClick={() => setSelectedId("")}>
              Close checklist
            </button>
          </div>
          <p className="subtle">
            Demo checklist only, saved on this fictional row. No checkbox submits a port order or contacts a carrier.
          </p>
          {checklistItems.map((item) => (
            <label key={item.key} className="row" style={{ cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={Boolean(selected.checklist?.[item.key])}
                onChange={(event) =>
                  updateChecklist(selected.id, item.key, event.target.checked)
                }
              />
              <span>{item.label}</span>
            </label>
          ))}
        </section>
      )}

      <section className="card stack">
        <div style={{ overflowX: "auto" }}>
          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: 13 }}>
            <thead>
              <tr>
                <th align="left">Number</th>
                <th align="left">Current carrier</th>
                <th align="left">Use</th>
                <th align="left">Target Telnyx application</th>
                <th align="left">Checklist</th>
                <th align="left"></th>
              </tr>
            </thead>
            <tbody>
              {filtered.slice(page*25,page*25+25).map((row) => (
                <tr key={row.id} style={{ borderTop: "1px solid var(--line)" }}>
                  <td style={{ padding: "6px 8px 6px 0" }}>{row.phone_number}</td>
                  <td>{row.current_carrier}</td>
                  <td>
                    <span className={usePill(row.use)}>{row.use}</span>
                  </td>
                  <td>
                    {row.target_application}
                    {row.use === "fax" && (
                      <span className="pill busy" style={{ marginLeft: 6 }}>
                        Fax application · not email
                      </span>
                    )}
                  </td>
                  <td>
                    {row.checklist_completed}/{row.checklist_total}
                  </td>
                  <td>
                    <button
                      className="btn"
                      onClick={() => setSelectedId(row.id)}
                    >
                      Checklist
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
    </div>
  );
}
