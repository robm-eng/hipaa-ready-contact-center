"use client";
import { useEffect, useRef, useState } from "react";
import { formatClock } from "./view.mjs";
import { LineTag } from "../workspace/Kit";
import { lineColor } from "../workspace/line-colors.mjs";

const WAIT_LIMIT = 180;

export function WaitCell({ since = null, seconds = null, limit = WAIT_LIMIT }) {
  const [, tick] = useState(0);
  const base = useRef(null);
  useEffect(() => {
    if (since == null && seconds == null) return;
    const t = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, [since, seconds]);
  if (since == null && seconds == null) return <span className="quiet">—</span>;
  const key = `${since ?? ""}|${seconds ?? ""}`;
  const now = Date.now();
  if (!base.current || base.current.key !== key) {
    base.current = { key, seconds, at: now };
  }
  const wait =
    base.current.seconds != null
      ? Math.max(
          0,
          Math.floor(Number(base.current.seconds) || 0) +
            Math.floor((now - base.current.at) / 1000),
        )
      : Math.max(0, Math.floor((now - Date.parse(since)) / 1000));
  const max = Number(limit) > 0 ? Number(limit) : WAIT_LIMIT;
  const level = wait > 120 ? "late" : wait > 45 ? "slow" : "fresh";
  return (
    <span className={"wait " + level}>
      <time>{formatClock(wait)}</time>
      <span className="wait-bar" aria-hidden="true">
        <span style={{ width: Math.min(100, (wait / max) * 100) + "%" }} />
      </span>
      {level === "late" && <span className="sr-only">over 2 min</span>}
    </span>
  );
}

export default function WaitingOrder({
  waiting,
  lines,
  onPick = null,
  picked = "",
  supervisorLink = true,
  lineColors = false,
  showEmpty = true,
}) {
  const showNote = waiting.rows.some((row) => row.note);
  const lineName = (name, lineId) =>
    lineColors ? (
      <LineTag name={name} color={lineColor(lineId, lines.rows)} />
    ) : (
      name
    );
  return (
    <>
      <section className="section">
        <div className="between section-head">
          <h2>Lines</h2>
          {supervisorLink && <a href="#operations">Supervisor</a>}
        </div>
        <div className="lines-table-wrap">
          <table className="lines-table lines-order">
            <thead>
              <tr>
                <th scope="col">Line</th>
                <th scope="col" className="num">
                  Waiting
                </th>
                <th scope="col" className="num">
                  Oldest
                </th>
                <th scope="col" className="num">
                  Longest wait
                </th>
                <th scope="col" className="num">
                  Free staff
                </th>
              </tr>
            </thead>
            <tbody>
              {lines.rows.map((line) => (
                <tr key={line.id}>
                  <td>
                    {onPick ? (
                      <button
                        type="button"
                        className="rowlink"
                        aria-pressed={picked === line.id}
                        onClick={() => onPick(picked === line.id ? "" : line.id)}
                      >
                        {lineName(line.name, line.id)}
                      </button>
                    ) : (
                      lineName(line.name, line.id)
                    )}
                  </td>
                  <td
                    data-label="Waiting"
                    className={"num" + (line.hot ? " hot" : "")}
                  >
                    {line.waiting}
                  </td>
                  <td data-label="Oldest" className="num">
                    <WaitCell
                      since={line.oldestSince}
                      seconds={line.oldestSeconds}
                      limit={line.maxWaitSeconds}
                    />
                  </td>
                  <td data-label="Longest wait" className="num">
                    {line.longestWaitText}
                  </td>
                  <td data-label="Free staff" className="num">
                    {line.freeStaff}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>
      {(showEmpty || waiting.rows.length > 0) && (
        <section className="section">
          <div className="between section-head">
            <h2>Waiting</h2>
            <span className="count">{waiting.count}</span>
          </div>
          {showEmpty && !waiting.rows.length && (
            <p className="quiet">No one is waiting.</p>
          )}
          {waiting.rows.length > 0 && (
            <div className="lines-table-wrap">
              <table className="lines-waiting">
                <thead>
                  <tr>
                    <th scope="col">Caller</th>
                    <th scope="col">Line</th>
                    <th scope="col" className="num">
                      Waiting
                    </th>
                    {showNote && <th scope="col">Note</th>}
                  </tr>
                </thead>
                <tbody>
                  {waiting.rows.map((row) => (
                    <tr key={`${row.kind}:${row.id}`}>
                      <td>
                        <strong>
                          {row.number}. {row.name}
                        </strong>
                      </td>
                      <td>
                        {lineName(row.lineName, row.lineId)}
                        {row.kind === "callback" ? ", call back due" : ""}
                      </td>
                      <td className="num">
                        <time>{row.timeText}</time>
                      </td>
                      {showNote && (
                        <td>
                          {row.overdue && (
                            <span className="quiet lines-overdue">{row.note}</span>
                          )}
                        </td>
                      )}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </section>
      )}
    </>
  );
}
