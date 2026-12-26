"use client";
import DataTable from "./DataTable";
import { Figure } from "../workspace/Kit";
import {
  LINE_COLUMNS,
  PERSON_COLUMNS,
  callRows,
  formatCount,
  formatDateRange,
  formatDuration,
  formatPercent,
  lineChart,
  lineRows,
  listColumns,
  listCountLabel,
  listHeading,
  missedCalls,
  outcomeRows,
  periodLabel,
  personRows,
  zoneLabel,
} from "./view.mjs";

const LINE_TABLE_COLUMNS = [
  { key: "name", label: "Line", rowHeader: true },
  ...LINE_COLUMNS.map((col) => ({
    key: col.measure,
    label: col.label,
    num: true,
  })),
];

const PERSON_TABLE_COLUMNS = [
  { key: "name", label: "Name", rowHeader: true },
  ...PERSON_COLUMNS.map((col) => ({
    key: col.measure,
    label: col.label,
    num: true,
  })),
];

const OUTCOME_TABLE_COLUMNS = [
  { key: "name", label: "Outcome", rowHeader: true },
  { key: "calls", label: "Calls", num: true },
];

function NumberCell({ cell, onOpen }) {
  if (!cell.openable)
    return <span className="reports-plain">{cell.text}</span>;
  return (
    <button
      type="button"
      className="rowlink"
      aria-label={cell.ariaLabel}
      onClick={() => onOpen(cell)}
    >
      {cell.text}
    </button>
  );
}

export function SummaryState({ status, onRetry }) {
  if (status === "loading")
    return (
      <p role="status" className="reports-loading">
        Loading reports…
      </p>
    );
  if (status === "forbidden")
    return (
      <p role="alert" className="reports-forbidden">
        You no longer have access to reports.
      </p>
    );
  if (status === "error")
    return (
      <div className="notice alert" role="alert">
        Reports could not be loaded.
        <button type="button" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  return null;
}

export function ReportsSummary({ data, period, onOpen }) {
  const rows = lineRows(data);
  const people = personRows(data);
  const outcomes = outcomeRows(data);
  const dates = formatDateRange(data.from, data.to);
  const zone = zoneLabel(data.zone);
  const scope = [periodLabel(period), dates, zone].filter(Boolean).join(", ");
  const total = data.lineTotal || {};
  const chart = lineChart(data);
  const missed = missedCalls(total);
  const numbers = (a, b) =>
    typeof a === "number" && Number.isFinite(a) &&
    typeof b === "number" && Number.isFinite(b);
  const answeredShare =
    numbers(total.offered, total.answered) && total.offered > 0
      ? `${formatPercent((total.answered / total.offered) * 100)} of offered`
      : null;
  const missedNote =
    typeof total.abandoned === "number" && Number.isFinite(total.abandoned)
      ? `${formatCount(total.abandoned)} abandoned`
      : "not answered";
  const figures = [
    { label: "Offered", value: formatCount(total.offered), note: "all lines" },
    { label: "Answered", value: formatCount(total.answered), note: answeredShare },
    { label: "Missed", value: formatCount(missed), note: missedNote },
    { label: "In 30s", value: formatPercent(total.inGoalPct), note: "of answered" },
    { label: "Average wait", value: formatDuration(total.averageWait), note: "before answer" },
    { label: "Average handle", value: formatDuration(total.averageHandle), note: "per call" },
  ];
  const chartLabel = chart.rows
    .map(
      (row) =>
        `${row.name}: ${formatCount(row.answered)} answered, ${formatCount(row.missed)} missed`,
    )
    .join("; ");
  const tickLeft = (tick) =>
    (chart.max > 0 ? (tick / chart.max) * 100 : 0) + "%";

  const lineTableRows = rows.map((row) => ({
    key: row.scope,
    className: row.total ? "reports-total" : undefined,
    cells: [
      row.name,
      ...row.cells.map((cell) => <NumberCell cell={cell} onOpen={onOpen} />),
    ],
  }));
  const personTableRows = people.map((person) => ({
    key: person.scope,
    cells: [
      person.nameOpen.openable ? (
        <button
          type="button"
          className="rowlink"
          aria-label={person.nameOpen.ariaLabel}
          onClick={() => onOpen(person.nameOpen)}
        >
          {person.name}
        </button>
      ) : (
        person.name
      ),
      ...person.cells.map((cell) => <NumberCell cell={cell} onOpen={onOpen} />),
    ],
  }));
  const outcomeTableRows = outcomes.map((row) => ({
    key: row.measure,
    cells: [row.label, <NumberCell cell={row} onOpen={onOpen} />],
  }));

  return (
    <>
      <div className="board reports-board">
        <div className="figures">
          {figures.map((figure) => (
            <div key={figure.label}>
              <Figure
                label={figure.label}
                value={figure.value}
                note={figure.note}
              />
            </div>
          ))}
        </div>
      </div>

      {chart.rows.length > 0 && (
        <section className="section reports-chart">
          <div className="between section-head">
            <h2>Calls by line</h2>
            <div className="rchart-legend">
              <span>
                <i className="rchart-key answered" aria-hidden="true" />
                Answered
              </span>
              <span>
                <i className="rchart-key missed" aria-hidden="true" />
                Missed
              </span>
            </div>
          </div>
          <div className="rchart" role="img" aria-label={chartLabel}>
            <div className="rchart-head">
              <span className="rchart-head-line">Line</span>
              <div className="rchart-axis">
                <div className="rchart-ticks">
                  {chart.ticks.map((tick) => (
                    <span key={tick} style={{ left: tickLeft(tick) }}>
                      {formatCount(tick)}
                    </span>
                  ))}
                </div>
              </div>
              <span className="rchart-head-num">Answered</span>
              <span className="rchart-head-num">Missed</span>
            </div>
            {chart.rows.map((row) => (
              <div className="rchart-row" key={row.id}>
                <div className="rchart-name">{row.name}</div>
                <div className="rchart-plot">
                  {chart.ticks.map((tick) => (
                    <span
                      key={tick}
                      className="rchart-grid"
                      style={{ left: tickLeft(tick) }}
                    />
                  ))}
                  <span
                    className="rchart-bar"
                    style={{ width: row.offeredPct + "%" }}
                  >
                    {row.answeredWidthPct > 0 && (
                      <span
                        className="answered"
                        style={{ width: row.answeredWidthPct + "%" }}
                      />
                    )}
                    {row.missedWidthPct > 0 && (
                      <span
                        className="missed"
                        style={{ width: row.missedWidthPct + "%" }}
                      />
                    )}
                  </span>
                </div>
                <span className="rchart-num answered">
                  <b>{formatCount(row.answered)}</b>
                  <small> answered</small>
                </span>
                <span className="rchart-num missed">
                  <b>{formatCount(row.missed)}</b>
                  <small> missed</small>
                </span>
              </div>
            ))}
          </div>
          <p className="quiet reports-note">
            Bar length is offered calls. Answered plus missed makes up all
            offered calls.
          </p>
        </section>
      )}

      <section className="section">
        <div className="between section-head">
          <h2>By line</h2>
        </div>
        <DataTable
          label="By line table"
          caption={`By line, ${scope}`}
          columns={LINE_TABLE_COLUMNS}
          rows={lineTableRows}
          className="reports-sticky"
        />
        <p className="quiet reports-note">
          Moved on {formatCount(data.lineTotal?.movedOn)} · Callbacks asked{" "}
          {formatCount(data.lineTotal?.callbacks)}. In 30s counts answered
          callers only; abandoned callers are not included.
        </p>
      </section>

      <div className="halves">
        <section className="section">
          <div className="between section-head">
            <h2>By person</h2>
          </div>
          <DataTable
            label="By person table"
            caption={`By person, ${scope}`}
            columns={PERSON_TABLE_COLUMNS}
            rows={personTableRows}
            className="reports-sticky"
          />
          <p className="quiet reports-note">
            Calls counts different calls; averages are per part.
          </p>
        </section>

        <section className="section">
          <div className="between section-head">
            <h2>Outcomes</h2>
          </div>
          {outcomes.length ? (
            <DataTable
              label="Outcomes table"
              caption={`Outcomes, ${scope}`}
              columns={OUTCOME_TABLE_COLUMNS}
              rows={outcomeTableRows}
              className="reports-outcomes"
            />
          ) : (
            <p className="quiet">No outcomes recorded in this period.</p>
          )}
        </section>
      </div>
    </>
  );
}

export function ReportsList({
  route,
  status,
  data,
  rootRef,
  headingRef,
  onBack,
  onPage,
  onOpenCall,
  onRetry,
}) {
  const selection = route.selection;
  const heading = listHeading(selection, data);
  const count =
    status === "ready" && data ? listCountLabel(data, selection.scope) : "";
  const rows = status === "ready" && data ? callRows(data, selection) : [];
  const columns = listColumns(selection);
  const zone = status === "ready" && data ? zoneLabel(data.zone) : "";
  const person = String(selection.scope ?? "").startsWith("person:");
  const pageInfo =
    data && typeof data.page === "number" && typeof data.pages === "number"
      ? { page: data.page, pages: data.pages }
      : { page: route.page, pages: 1 };
  const scope = [periodLabel(route.period), zone].filter(Boolean).join(", ");
  const tableRows = rows.map((row) => ({
    key: row.key,
    cells: columns.map((col) =>
      col.key === "action" ? (
        <button
          type="button"
          className="text"
          aria-label={row.openLabel}
          onClick={() => onOpenCall(row)}
        >
          Open call
        </button>
      ) : (
        row[col.key]
      ),
    ),
  }));

  return (
    <div className="reports reports-list" ref={rootRef}>
      <h1 ref={headingRef} tabIndex={-1} className="reports-list-title">
        {heading}
      </h1>

      <div className="between reports-toolbar">
        <div className="line">
          <span className="quiet">{periodLabel(route.period)}</span>
        </div>
        <div className="line">
          <button type="button" onClick={onBack}>
            Back to reports
          </button>
        </div>
      </div>

      {status === "loading" && (
        <p role="status" className="reports-loading">
          Loading calls…
        </p>
      )}
      {status === "forbidden" && (
        <p role="alert" className="reports-forbidden">
          You no longer have access to reports.
        </p>
      )}
      {status === "error" && (
        <div className="notice alert" role="alert">
          Calls could not be loaded.
          <button type="button" onClick={onRetry}>
            Try again
          </button>
        </div>
      )}

      {status === "ready" && data && (
        <>
          <div className="between reports-count">
            <strong>{count}</strong>
            <span className="quiet">
              <span className="reports-times">
                {zone ? `Times in ${zone.replace(/ time$/, "")} · ` : ""}
              </span>
              50 rows per page
            </span>
          </div>
          {person && (
            <p className="quiet reports-note">
              Calls counts different calls; averages are per part.
            </p>
          )}
          {rows.length ? (
            <DataTable
              label={`${heading} table`}
              caption={`${heading}, ${scope}`}
              columns={columns}
              rows={tableRows}
            />
          ) : (
            <p className="quiet">No calls in this list.</p>
          )}
          <div className="between reports-pager">
            <button
              type="button"
              disabled={pageInfo.page <= 1}
              onClick={() => onPage(pageInfo.page - 1)}
            >
              Previous
            </button>
            <span className="quiet">
              Page {pageInfo.page} of {pageInfo.pages}
            </span>
            <button
              type="button"
              disabled={pageInfo.page >= pageInfo.pages}
              onClick={() => onPage(pageInfo.page + 1)}
            >
              Next
            </button>
          </div>
        </>
      )}
    </div>
  );
}
