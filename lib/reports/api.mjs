// Shared edge work for the report routes: one saved-history read by period,
// one small Center question for ended calls not yet in history, and caller
// names only for the 50 rows of one list page.
import { REPORT_GOAL_SECONDS, REPORT_ZONE, dayBoundsMs, msOf, periodRange } from "./days.mjs";
import { callsReport, exportReport, summarize, summaryReport } from "./measures.mjs";
import { reportMaps } from "./rows.mjs";
import { createYielder } from "./yield.mjs";

export async function buildDay(
  facts = [],
  day,
  { zone = REPORT_ZONE, goalSeconds = REPORT_GOAL_SECONDS, shifts = [], now = Date.now(), lines = {}, people = {} } = {},
) {
  const tick = createYielder();
  const bounds = [dayBoundsMs(day, zone)];
  const range = { days: [day], bounds, zone, nowMs: msOf(now) };
  const { maps, workingDays } = await reportMaps(facts, range, shifts, tick);
  const result = await summarize(
    maps,
    {
      days: [day],
      bounds,
      zone,
      goalSeconds,
      shifts,
      nowMs: range.nowMs,
      lines,
      people,
    },
    tick,
    workingDays,
  );
  return { day, ...result };
}

const TURN_KEY = Symbol.for("aie.report.turn");

function oneReportAtATime(task) {
  const previous = globalThis[TURN_KEY] ?? Promise.resolve();
  const run = previous.then(task, task);
  globalThis[TURN_KEY] = run.then(() => undefined, () => undefined);
  return run;
}

export function reportPeriod(url) {
  const value = url.searchParams.get("period");
  return value === null ? "7d" : value;
}

export function reportRange(period, now = Date.now()) {
  return periodRange(period, now, REPORT_ZONE, REPORT_GOAL_SECONDS);
}

export async function loadReportFacts({ app, store, range }) {
  const stored = await store.readFactsBetween(range.startMs, range.endMs);
  const pending = await app.ask("endedCallFacts");
  return {
    facts: [...stored, ...pending.facts],
    lines: pending.lines,
    people: pending.people,
  };
}

export function buildSummaryReport({ app, store, range, now }) {
  return oneReportAtATime(async () => {
    const { facts, lines, people } = await loadReportFacts({ app, store, range });
    const shifts = await store.readShiftsForRange(range.startMs, range.endMs);
    return summaryReport({
      facts,
      lines,
      people,
      period: range.period,
      now,
      zone: range.zone,
      goalSeconds: range.goalSeconds,
      shifts,
    });
  });
}

export function buildCallsReport({ app, store, range, now, measure, scope, page }) {
  return oneReportAtATime(async () => {
    const { facts, lines, people } = await loadReportFacts({ app, store, range });
    const shifts = await store.readShiftsForRange(range.startMs, range.endMs);
    const result = await callsReport({
      facts,
      lines,
      people,
      period: range.period,
      now,
      zone: range.zone,
      goalSeconds: range.goalSeconds,
      shifts,
      measure,
      scope,
      page,
    });
    const ids = result.rows.map((row) => row.callId).filter(Boolean);
    const names = await store.readCallerNames(ids);
    result.rows = result.rows.map((row) => ({
      ...row,
      callerName: Object.hasOwn(names, row.callId) ? names[row.callId] : null,
    }));
    return result;
  });
}

export function buildExportReport({ app, store, range, now }) {
  return oneReportAtATime(async () => {
    const { facts, lines, people } = await loadReportFacts({ app, store, range });
    const shifts = await store.readShiftsForRange(range.startMs, range.endMs);
    return exportReport({
      facts,
      lines,
      people,
      period: range.period,
      now,
      zone: range.zone,
      goalSeconds: range.goalSeconds,
      shifts,
    });
  });
}
