"use client";
import { useEffect, useRef, useState } from "react";
import { useReportFetch } from "./use-report-fetch";
import {
  ReportsList,
  ReportsSummary,
  SummaryState,
} from "./ReportsViews";
import {
  DEFAULT_PERIOD,
  PERIODS,
  callsUrl,
  exportUrl,
  formatAsOf,
  formatDateRange,
  measureLabel,
  normalizePeriod,
  parseReportsHash,
  reportsHash,
  selectionOf,
  summaryUrl,
  zoneLabel,
} from "./view.mjs";
import "./reports.css";

function pageScroll(root) {
  const main = root?.closest("main");
  return { main: main?.scrollTop || 0, window: window.scrollY || 0 };
}

function applyScroll(root, position) {
  const main = root?.closest("main");
  if (main && typeof position?.main === "number") main.scrollTop = position.main;
  if (typeof position?.window === "number") window.scrollTo(0, position.window);
}

function nextRoute(prev, next) {
  if (!prev) {
    return {
      ...next,
      selection: next.selection
        ? {
            ...next.selection,
            label: measureLabel(next.selection.measure),
            scopeName: "",
          }
        : null,
    };
  }
  const sameSelection =
    (!prev.selection && !next.selection) ||
    (prev.selection &&
      next.selection &&
      prev.selection.measure === next.selection.measure &&
      prev.selection.scope === next.selection.scope);
  if (prev.period === next.period && prev.page === next.page && sameSelection)
    return prev;
  return {
    ...next,
    selection: next.selection
      ? sameSelection && prev.selection
        ? {
            ...next.selection,
            label: prev.selection.label,
            scopeName: prev.selection.scopeName,
          }
        : {
            ...next.selection,
            label: measureLabel(next.selection.measure),
            scopeName: "",
          }
      : null,
  };
}

export default function Reports({ canExport = false }) {
  const [route, setRoute] = useState(null);
  const selected = Boolean(route?.selection);
  const summary = useReportFetch(
    route && !selected ? summaryUrl(route.period) : "",
    Boolean(route && !selected),
  );
  const list = useReportFetch(
    route && selected
      ? callsUrl(
          route.period,
          route.selection.measure,
          route.selection.scope,
          route.page,
        )
      : "",
    Boolean(route && selected),
  );
  const rootRef = useRef(null);
  const listHeadingRef = useRef(null);
  const returnFocus = useRef(null);

  useEffect(() => {
    function apply() {
      if (!String(window.location.hash).replace(/^#/, "").startsWith("reports"))
        return;
      const parsed = parseReportsHash(window.location.hash);
      const next = parsed || { period: DEFAULT_PERIOD, selection: null, page: 1 };
      if (next.selection && window.history.state?.returnLabel)
        returnFocus.current = window.history.state.returnLabel;
      setRoute((prev) => nextRoute(prev, next));
    }
    apply();
    window.addEventListener("hashchange", apply);
    window.addEventListener("popstate", apply);
    return () => {
      window.removeEventListener("hashchange", apply);
      window.removeEventListener("popstate", apply);
    };
  }, []);

  useEffect(() => {
    if (route?.selection) listHeadingRef.current?.focus({ preventScroll: true });
  }, [route?.selection?.measure, route?.selection?.scope]);

  useEffect(() => {
    if (!route || route.selection) return;
    if (summary.status !== "ready" || !summary.data) return;
    const label = returnFocus.current;
    if (!label) return;
    returnFocus.current = null;
    const buttons = rootRef.current?.querySelectorAll("button[aria-label]") || [];
    for (const button of buttons) {
      if (button.getAttribute("aria-label") === label) {
        button.focus({ preventScroll: true });
        break;
      }
    }
  }, [route, summary.status, summary.data]);

  useEffect(() => {
    if (!route) return;
    const saved = window.history.state?.reportsScroll;
    if (!route.selection) {
      if (summary.status !== "ready") return;
      if (saved) {
        applyScroll(rootRef.current, saved);
        window.history.replaceState(
          { ...(window.history.state || {}), reportsScroll: null },
          "",
        );
      }
      return;
    }
    if (list.status !== "ready") return;
    if (saved) {
      applyScroll(rootRef.current, saved);
      window.history.replaceState(
        { ...(window.history.state || {}), reportsScroll: null },
        "",
      );
    } else {
      applyScroll(rootRef.current, { main: 0, window: 0 });
    }
  }, [route, summary.status, list.status]);

  function choosePeriod(value) {
    if (!route) return;
    const period = normalizePeriod(value);
    if (period === route.period) return;
    window.history.replaceState(null, "", reportsHash({ period }));
    setRoute({ period, selection: null, page: 1 });
  }

  function openCell(cell) {
    if (!cell?.openable || !route) return;
    const selection = { ...selectionOf(cell) };
    returnFocus.current = cell.ariaLabel;
    const hash = reportsHash({ period: route.period, selection, page: 1 });
    window.history.replaceState(
      {
        ...(window.history.state || {}),
        reportsScroll: pageScroll(rootRef.current),
      },
      "",
    );
    window.history.pushState(
      { reportsList: true, returnLabel: cell.ariaLabel, reportsScroll: null },
      "",
      hash,
    );
    setRoute({ period: route.period, selection, page: 1 });
  }

  function backToSummary() {
    if (!route) return;
    if (window.history.state?.reportsList) {
      window.history.back();
      return;
    }
    window.history.replaceState(null, "", reportsHash({ period: route.period }));
    setRoute({ period: route.period, selection: null, page: 1 });
  }

  function goToListPage(next) {
    if (!route?.selection) return;
    const pages = list.data?.pages || 1;
    const page = Math.max(1, Math.min(next, pages));
    if (page === route.page) return;
    const hash = reportsHash({
      period: route.period,
      selection: route.selection,
      page,
    });
    window.history.replaceState(window.history.state, "", hash);
    setRoute({ ...route, page });
  }

  function openCall(row) {
    if (!row?.callId || !route) return;
    const returnHash = reportsHash({
      period: route.period,
      selection: route.selection,
      page: route.page,
    });
    window.history.replaceState(
      {
        ...(window.history.state || {}),
        reportsScroll: pageScroll(rootRef.current),
      },
      "",
      returnHash,
    );
    window.history.pushState(
      { reportsCall: true, returnHash },
      "",
      row.openHash,
    );
    window.dispatchEvent(new Event("hashchange"));
  }

  if (!route) {
    return (
      <div className="reports" ref={rootRef}>
        <p role="status" className="reports-loading">
          Loading reports…
        </p>
      </div>
    );
  }

  if (route.selection) {
    return (
      <ReportsList
        route={route}
        status={list.status}
        data={list.data}
        rootRef={rootRef}
        headingRef={listHeadingRef}
        onBack={backToSummary}
        onPage={goToListPage}
        onOpenCall={openCall}
        onRetry={list.retry}
      />
    );
  }

  const data = summary.status === "ready" ? summary.data : null;
  const dates = data ? formatDateRange(data.from, data.to) : "";
  const zone = data ? zoneLabel(data.zone) : "";
  const asOf =
    data && route.period === "today" ? formatAsOf(data.asOf, data.zone) : "";
  const empty = summary.status === "ready" && data && !(data.calls > 0);

  return (
    <div className="reports" ref={rootRef}>
      <div className="between reports-toolbar">
        <div className="line">
          {route.period === "today" && summary.status === "ready" && data && (
            <>
              <span className="quiet">
                {asOf ? `Finished calls as of ${asOf}` : "Finished calls"}
              </span>
              <button type="button" onClick={summary.retry}>
                Refresh
              </button>
            </>
          )}
        </div>
        <div className="line">
          {(dates || zone) && (
            <span className="quiet">
              {[dates, zone].filter(Boolean).join(", ")}
            </span>
          )}
          <select
            aria-label="Period"
            value={route.period}
            onChange={(e) => choosePeriod(e.target.value)}
          >
            {PERIODS.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label}
              </option>
            ))}
          </select>
          {canExport && (
            <a className="reports-export" href={exportUrl(route.period)} download>
              Export CSV
            </a>
          )}
        </div>
      </div>

      <SummaryState status={summary.status} onRetry={summary.retry} />
      {empty && (
        <section className="section reports-empty">
          <p>No calls in this period.</p>
        </section>
      )}
      {summary.status === "ready" && data && !empty && (
        <ReportsSummary data={data} period={route.period} onOpen={openCell} />
      )}
    </div>
  );
}
