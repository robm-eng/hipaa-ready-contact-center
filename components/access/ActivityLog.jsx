"use client";
import { useEffect, useRef, useState } from "react";
import { buildAuditQuery } from "./activity-view.mjs";
import "./access.css";

const WHEN_OPTIONS = [
  ["any", "Any time"],
  ["today", "Today"],
  ["7d", "Last 7 days"],
  ["30d", "Last 30 days"],
];

function whenText(at) {
  const date = new Date(at);
  if (!Number.isFinite(date.getTime())) return "";
  return date.toLocaleString(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  });
}

function messageOf(error, fallback) {
  return error instanceof Error && error.message ? error.message : fallback;
}

export default function ActivityLog({ onSignedOut } = {}) {
  const [filters, setFilters] = useState({ person: "", type: "", when: "any" });
  const [entries, setEntries] = useState([]);
  const [people, setPeople] = useState([]);
  const [types, setTypes] = useState([]);
  const [nextCursor, setNextCursor] = useState(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState("");
  const [moreError, setMoreError] = useState("");
  const [reload, setReload] = useState(0);
  const requestSeq = useRef(0);
  const signedOutRef = useRef(onSignedOut);

  useEffect(() => {
    signedOutRef.current = onSignedOut;
  }, [onSignedOut]);

  function noteSignedOut(response, data) {
    if (response.status === 401 && typeof signedOutRef.current === "function") {
      signedOutRef.current(data);
    }
  }

  useEffect(() => {
    const seq = ++requestSeq.current;
    setLoading(true);
    setError("");
    setMoreError("");
    const query = buildAuditQuery(filters);
    const url = "/api/audit" + (query ? `?${query}` : "");
    fetch(url, { headers: { accept: "application/json" } })
      .then(async (response) => {
        const data = await response.json().catch(() => ({}));
        if (seq !== requestSeq.current) return;
        if (!response.ok) {
          noteSignedOut(response, data);
          throw new Error(data.error || "Could not load the activity log. Try again.");
        }
        setEntries(Array.isArray(data.entries) ? data.entries : []);
        setNextCursor(data.nextCursor ?? null);
        if (Array.isArray(data.people)) setPeople(data.people);
        if (Array.isArray(data.types)) setTypes(data.types);
        setLoading(false);
      })
      .catch((failure) => {
        if (seq !== requestSeq.current) return;
        setError(messageOf(failure, "Could not load the activity log. Try again."));
        setLoading(false);
      });
  }, [filters, reload]);

  async function showMore() {
    if (!nextCursor || loadingMore) return;
    const seq = requestSeq.current;
    setLoadingMore(true);
    setMoreError("");
    const query = buildAuditQuery({ ...filters, cursor: nextCursor });
    try {
      const response = await fetch("/api/audit" + (query ? `?${query}` : ""), {
        headers: { accept: "application/json" },
      });
      const data = await response.json().catch(() => ({}));
      if (seq !== requestSeq.current) return;
      if (!response.ok) {
        noteSignedOut(response, data);
        throw new Error(data.error || "Could not load more activity. Try again.");
      }
      setEntries((current) => {
        const seen = new Set(current.map((entry) => String(entry.id)));
        const fresh = (Array.isArray(data.entries) ? data.entries : []).filter(
          (entry) => !seen.has(String(entry.id)),
        );
        return [...current, ...fresh];
      });
      setNextCursor(data.nextCursor ?? null);
      if (Array.isArray(data.types)) setTypes(data.types);
    } catch (failure) {
      if (seq !== requestSeq.current) return;
      setMoreError(messageOf(failure, "Could not load more activity. Try again."));
    } finally {
      if (seq === requestSeq.current) setLoadingMore(false);
    }
  }

  return (
    <section className="section access-activity">
      <div className="between section-head">
        <h2>Activity log</h2>
      </div>
      <div
        className="field-rows access-activity-filters"
        role="group"
        aria-label="Filter activity"
      >
        <label>
          <span>Person</span>
          <select
            name="person"
            value={filters.person}
            onChange={(event) =>
              setFilters({ ...filters, person: event.target.value })
            }
          >
            <option value="">Everyone</option>
            {people.map((person) => (
              <option key={person.id} value={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>What happened</span>
          <select
            name="type"
            value={filters.type}
            onChange={(event) =>
              setFilters({ ...filters, type: event.target.value })
            }
          >
            <option value="">All activity</option>
            {types.map((type) => (
              <option key={type} value={type}>
                {type}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>When</span>
          <select
            name="when"
            value={filters.when}
            onChange={(event) =>
              setFilters({ ...filters, when: event.target.value })
            }
          >
            {WHEN_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </label>
      </div>
      {loading ? (
        <p className="quiet" role="status">
          Loading activity...
        </p>
      ) : error ? (
        <div className="access-load-error">
          <p className="access-error" role="alert">
            {error}
          </p>
          <button type="button" onClick={() => setReload((n) => n + 1)}>
            Try again
          </button>
        </div>
      ) : entries.length === 0 ? (
        <p className="quiet access-activity-empty">
          No activity matches these filters.
        </p>
      ) : (
        <>
          <div className="access-table-wrap">
            <table className="access-activity-table">
              <thead>
                <tr>
                  <th scope="col">When</th>
                  <th scope="col">Person</th>
                  <th scope="col">What happened</th>
                  <th scope="col">Type</th>
                </tr>
              </thead>
              <tbody>
                {entries.map((entry) => (
                  <tr key={entry.id}>
                    <td data-label="When">
                      <time dateTime={entry.at}>{whenText(entry.at)}</time>
                    </td>
                    <td data-label="Person">
                      {entry.personName || entry.personId || "Someone"}
                    </td>
                    <td data-label="What happened">{entry.sentence}</td>
                    <td data-label="Type">{entry.type || "Other"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {moreError ? (
            <p className="access-error" role="alert">
              {moreError}
            </p>
          ) : null}
          {nextCursor ? (
            <div className="access-activity-more">
              <button type="button" onClick={showMore} disabled={loadingMore}>
                {loadingMore ? "Loading more..." : "Show more"}
              </button>
            </div>
          ) : null}
        </>
      )}
    </section>
  );
}
