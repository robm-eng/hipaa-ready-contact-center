import { useState } from "react";
import { Box, Figure, State, TableHead, Timer } from "./Kit";
import { WaitingNow } from "./Pictures";
import SupervisorPage from "../supervision/SupervisorPage";
import {
  active,
  label,
  elapsed,
  oldest,
  queueName,
  number,
  valid,
  needsWrap,
  tone,
  when,
  visibleText,
} from "./model.mjs";
import { callOwnerName } from "../../lib/ui-state.mjs";
import { checkStaffPhoneKnown } from "../../lib/staff-phone.mjs";
import WaitingOrder from "../lines/WaitingOrder";
import { RecordingHistory } from "./Recording";
import { waitingOrderView, linesSummaryView } from "../lines/view.mjs";
import { useOpenedCall } from "../reports/opened-call";
import { hasPermission, viewerPermissions } from "../../lib/access.mjs";

function Records({ d, queue = "", filter = "", history = false, callId = "", opened = null, canReadAudit = false }) {
  const listed = d.s;
  const openedCall = opened?.status === "ready" ? opened.call : null;
  const s =
    openedCall && !listed.calls.some((c) => c.id === openedCall.id)
      ? {
          ...listed,
          calls: [openedCall, ...listed.calls],
          legs: [
            ...listed.legs,
            ...(opened.legs || []).filter(
              (leg) => !listed.legs.some((x) => x.id === leg.id),
            ),
          ],
        }
      : listed;
  const [term, setTerm] = useState(""),
    [order, sort] = useState("new"),
    [index, go] = useState(0),
    [status, setStatus] = useState(""),
    [day, date] = useState("");
  const owner = (c) => callOwnerName(s.agents, c);
  const callerName = (c) =>
    visibleText(c.caller_label ?? "", {
      record: c,
      mode: "caller",
      empty: "Unknown caller",
    });
  const shownNumber = (c) =>
    visibleText(number(c), { record: c, empty: "Withheld" });
  const items = s.calls.filter(
    (c) =>
      (!callId || c.id === callId) &&
      (!queue || c.queue_id === queue) &&
      (!day ||
        new Date(c.created_at).toDateString() ===
          new Date(day + "T12:00:00").toDateString()) &&
      (!status || c.direction === status || c.disposition === status) &&
      (filter === "Waiting"
        ? c.state === "queued"
        : filter === "Active"
          ? active(c)
          : filter === "Wrap-up"
            ? needsWrap(c) && c.agent_id
            : true) &&
      [c.id, callerName(c), shownNumber(c), owner(c), queueName(s, c), label(c)]
        .join(" ")
        .toLowerCase()
        .includes(term.trim().toLowerCase()),
  );
  if (filter === "Waiting" || order === "old") items.sort(oldest);
  if (order === "name" && filter !== "Waiting")
    items.sort((a, b) => callerName(a).localeCompare(callerName(b)));
  const last = Math.max(0, Math.ceil(items.length / 10) - 1),
    page = Math.min(index, last);
  function backToReports() {
    const state = window.history.state;
    if (state?.reportsCall) {
      window.history.back();
      return;
    }
    window.location.hash = state?.returnHash || "#reports?period=7d";
  }
  return (
    <Box
      title={callId ? "Call" : history ? "All calls" : (filter || "All") + " calls"}
      action={
        callId ? (
          <button type="button" className="text" onClick={backToReports}>
            Back to reports
          </button>
        ) : (
          <span className="quiet">
            {items.length} {items.length === 1 ? "result" : "results"}
          </span>
        )
      }
    >
      {!callId && (
      <div className="filters">
        <input
          aria-label="Search calls"
          type="search"
          placeholder="Search caller, line, agent or ID"
          value={term}
          onChange={(e) => {
            setTerm(e.target.value);
            go(0);
          }}
        />
        {filter !== "Waiting" && (
          <select
            aria-label="Sort calls"
            value={order}
            onChange={(e) => {
              sort(e.target.value);
              go(0);
            }}
          >
            <option value="new">Newest first</option>
            <option value="old">Oldest first</option>
            <option value="name">Caller name</option>
          </select>
        )}
        {history && (
          <>
            <input
              aria-label="Call date"
              type="date"
              value={day}
              onChange={(e) => {
                date(e.target.value);
                go(0);
              }}
            />
            <select
              aria-label="Direction or outcome"
              value={status}
              onChange={(e) => {
                setStatus(e.target.value);
                go(0);
              }}
            >
              <option value="">Any direction or outcome</option>
              {[
                "inbound",
                "outbound",
                ...new Set(s.calls.map((c) => c.disposition).filter(Boolean)),
              ].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </>
        )}
      </div>
      )}
      {callId && opened?.status === "loading" && (
        <p role="status">Loading call…</p>
      )}
      {callId && opened?.status === "missing" && (
        <p role="alert">This call is no longer kept.</p>
      )}
      {callId && opened?.status === "error" && (
        <div className="notice alert" role="alert">
          Call could not be loaded.
          <button type="button" onClick={opened.retry}>
            Try again
          </button>
        </div>
      )}
      {!callId && !items.length && d.recordsStatus === "loading" && (
        <p role="status">Loading calls…</p>
      )}
      {!callId && !items.length && d.recordsStatus === "error" && (
        <div className="notice alert" role="alert">
          Calls could not be loaded.
          <button onClick={d.retryFinished}>Retry</button>
        </div>
      )}
      {!callId &&
        !items.length &&
        (!d.recordsStatus || d.recordsStatus === "ready") && (
          <p>No matching calls</p>
        )}
      {items.length > 0 && (
        <div className="record-head" aria-hidden="true">
          <span>Started</span>
          <span>Caller</span>
          <span>Line</span>
          <span>Agent</span>
          <span>Status or outcome</span>
          <span className="num">Length</span>
        </div>
      )}
      {items.slice(page * 10, page * 10 + 10).map((c) => (
        <details key={c.id} className="record" open={callId ? true : undefined}>
          <summary>
            <span className="quiet">{when(c.created_at)}</span>
            <strong>{callerName(c)}</strong>
            <span>{queueName(s, c)}</span>
            <span>{owner(c)}</span>
            <State tone={tone(c)}>{label(c)}</State>
            <span className="num">
              {c.connected_at && c.ended_at ? (
                <time>{elapsed(c.connected_at, Date.parse(c.ended_at))}</time>
              ) : active(c) ? (
                <Timer start={c.connected_at || c.created_at} />
              ) : (
                ""
              )}
            </span>
          </summary>
          <dl className="facts">
            <dt>Number</dt>
            <dd>{shownNumber(c)}</dd>
            <dt>Direction</dt>
            <dd>{c.direction === "inbound" ? "Inbound" : "Outbound"}</dd>
            <dt>Timeline</dt>
            <dd>
              Started {new Date(c.created_at).toLocaleString()}
              {c.connected_at &&
                ", connected " + new Date(c.connected_at).toLocaleTimeString()}
              {c.ended_at &&
                ", ended " + new Date(c.ended_at).toLocaleTimeString()}
            </dd>
            {s.legs.some((l) => l.work_item_id === c.id) && (
              <>
                <dt>Call legs</dt>
                <dd>
                  {s.legs
                    .filter((l) => l.work_item_id === c.id)
                    .map((l) => l.leg_role + " " + l.state)
                    .join(", ")}
                </dd>
              </>
            )}
            {c.wrap_notes && (
              <>
                <dt>Notes</dt>
                <dd>{c.wrap_notes}</dd>
              </>
            )}
            {canReadAudit && (
              <>
                <dt>Reference</dt>
                <dd>{c.id}</dd>
              </>
            )}
          </dl>
          <RecordingHistory d={d} callId={c.id} caller={callerName(c)} />
        </details>
      ))}
      {last > 0 && (
        <div className="between">
          <button disabled={!page} onClick={() => go(page - 1)}>
            Previous
          </button>
          Page {page + 1} of {last + 1}
          <button disabled={page === last} onClick={() => go(page + 1)}>
            Next
          </button>
        </div>
      )}
    </Box>
  );
}

const STAFF_NOW = ["Available", "Busy", "Away", "Break", "Offline"];

function StaffNow({ pool }) {
  const rows = STAFF_NOW.map((name) => ({
    name,
    count: pool.filter((a) => a.status === name).length,
  })).filter((row) => !["Break", "Offline"].includes(row.name) || row.count > 0);
  const total = rows.reduce((sum, row) => sum + row.count, 0);
  return (
    <section className="staff-now" aria-labelledby="staff-now-title">
      <h2 id="staff-now-title">Staff now</h2>
      <div className="staff-bar" aria-hidden="true">
        {rows.map((row) =>
          row.count > 0 ? (
            <span
              key={row.name}
              className={"staff-seg " + row.name.toLowerCase()}
              style={{ width: (row.count / total) * 100 + "%" }}
            />
          ) : null,
        )}
      </div>
      <ul className="staff-legend">
        {rows.map((row) => (
          <li key={row.name}>
            <span
              className={"staff-key " + row.name.toLowerCase()}
              aria-hidden="true"
            />
            <strong>{row.count}</strong> {row.name}
          </li>
        ))}
      </ul>
    </section>
  );
}

export default function Operations({ d, history, callId = "" }) {
  const { s, staff, live } = d;
  const canReadAudit =
    typeof d.allowed === "function"
      ? d.allowed("auditRead") !== false
      : hasPermission(viewerPermissions(d.state?.viewer), "audit:read");
  const opened = useOpenedCall(history ? callId : "", d.s.calls);
  const [queue, choose] = useState(""),
    [filter, set] = useState(""),
    [status, presence] = useState("");
  const q = s.queues.find((x) => x.id === queue);
  const pool = staff.filter(
    (a) => !q || a.skills.some((k) => k.skill === q.skill),
  );
  const calls = s.calls.filter((c) => !queue || c.queue_id === queue);
  const waiting = calls.filter((c) => c.state === "queued").sort(oldest);
  const metrics = [
    [
      "Waiting",
      waiting.length,
      waiting.length ? (
        <span>
          oldest <Timer start={waiting[0].created_at} />
        </span>
      ) : (
        "nobody in line"
      ),
    ],
    ["Active", calls.filter(active).length, "ringing, connected or held"],
    [
      "Available",
      pool.filter((a) => a.status === "Available").length,
      "of " + pool.length + " staff",
    ],
    [
      "Wrap-up",
      calls.filter((c) => needsWrap(c) && c.agent_id).length,
      "outcome not saved",
    ],
  ];
  if (history)
    return (
      <Records
        key="history"
        d={d}
        history
        callId={callId}
        opened={opened}
        canReadAudit={canReadAudit}
      />
    );
  const people = pool.filter((a) =>
    filter === "Available"
      ? a.status === "Available"
      : !status || a.status === status,
  );
  const order = waitingOrderView(d.state, d.now);
  return (
    <>
      <div className="board">
        <div className="figures">
          {metrics.map(([name, value, info]) => (
            <button
              key={name}
              data-metric={name}
              aria-pressed={filter === name}
              onClick={() => {
                set(filter === name ? "" : name);
                presence("");
              }}
            >
              <Figure label={name} value={value} note={info} />
            </button>
          ))}
        </div>
        <StaffNow pool={pool} />
      </div>
      <WaitingNow d={d} />
      <div className={"board-cols" + (order.rows.length ? "" : " single")}>
        <WaitingOrder
          waiting={order}
          lines={linesSummaryView(d.state, d.now)}
          onPick={choose}
          picked={queue}
          supervisorLink={false}
          lineColors
          showEmpty={false}
        />
      </div>
      <SupervisorPage d={d} />
      <Box
        title="Staff"
        action={
          <>
            {(queue || filter || status) && (
              <button
                className="text"
                onClick={() => {
                  choose("");
                  set("");
                  presence("");
                }}
              >
                Reset filters
              </button>
            )}
            <select
              aria-label="Staff status"
              value={filter === "Available" ? "Available" : status}
              onChange={(e) => {
                presence(e.target.value);
                if (filter === "Available") set("");
              }}
            >
              <option value="">All statuses</option>
              {["Available", "Busy", "Away", "Break", "Offline"].map((x) => (
                <option key={x}>{x}</option>
              ))}
            </select>
          </>
        }
      >
          {!people.length && <p>No staff match these filters.</p>}
          {people.length > 0 && (
            <table>
              <TableHead
                columns={["Name", "Status", "Current call", "Phone"]}
              />
              <tbody>
                {people.map((a) => {
                  const c = s.calls.find(
                    (c) => c.agent_id === a.id && active(c),
                  );
                  const guard = checkStaffPhoneKnown(a.endpoint_value, {
                    mode: live ? "live" : "demo",
                    testNumbers: d.state.testRun?.numbers,
                  });
                  return (
                    <tr key={a.id} className="staff">
                      <td>
                        {a.display_name}
                        <small>{a.role_label}</small>
                      </td>
                      <td>
                        <State
                          tone={
                            a.status === "Available"
                              ? "live"
                              : a.status === "Busy"
                                ? "alert"
                                : a.status === "Offline"
                                  ? ""
                                  : "held"
                          }
                        >
                          {a.status}
                        </State>
                        {a.pending_status && (
                          <small>then {a.pending_status}</small>
                        )}
                      </td>
                      <td>
                        {c ? (
                          <>
                            {visibleText(c.caller_label ?? "", { record: c, mode: "caller", empty: "Unknown caller" })}
                            <small>
                              {label(c)}{" "}
                              <Timer start={c.connected_at || c.created_at} />
                            </small>
                          </>
                        ) : (
                          <span className="quiet">None</span>
                        )}
                      </td>
                      <td>
                        {!guard.ok ? (
                          <span className="problem">Replace</span>
                        ) : valid(a.endpoint_value, live) ? (
                          "Saved"
                        ) : (
                          <span className="problem">Missing</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          )}
      </Box>
      <Records
        key={queue + filter}
        d={d}
        queue={queue}
        filter={filter === "Available" ? "" : filter}
        canReadAudit={canReadAudit}
      />
    </>
  );
}
