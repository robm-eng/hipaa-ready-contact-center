// Report measures: the line and person tables, summary, call list and CSV export.
import { REPORT_ZONE, REPORT_GOAL_SECONDS, reportError, dayBoundsMs, periodRange } from "./days.mjs";
import { csvRow, lineCsvRows, personCsvRows, outcomeCsvRows, dayCsvBlock } from "./csv.mjs";
import { createYielder } from "./yield.mjs";
import { REMOVED_LINE, REMOVED_PERSON, reportMaps, todayLineName, todayPersonName, answererFor, resultPart, handleWaitFor, waitRow, partRow, callRow, callHandleRow } from "./rows.mjs";
import { textOf, dayIn, mean, overlapSeconds, workingDaysFor, baseOptions, parseScope, parseMeasure, parsePage, scopeRows, callInScope, callHandleKeep, waitKeep, savedLineNames, savedPersonNames, dayViewFor } from "./working.mjs";
export const PAGE_SIZE = 50;
const percent = (n, d) => (!d || d <= 0 ? null : Math.round((n / d) * 1000) / 10);
const MEASURES = {
  offered: { from: "waits", keep: waitKeep(null), value: (rows) => rows.length },
  answered: { from: "waits", keep: waitKeep("answered"), value: (rows) => rows.length },
  abandoned: { from: "waits", keep: waitKeep("abandoned"), value: (rows) => rows.length },
  movedOn: { from: "waits", keep: waitKeep("moved_on"), value: (rows) => rows.length },
  callbacks: { from: "waits", keep: waitKeep("callback_asked"), value: (rows) => rows.length },
  inGoal: {
    from: "waits",
    keep: (row, options) =>
      dayIn(row, options) &&
      row.how === "answered" &&
      row.waitMs !== null &&
      row.waitMs <= options.goalMs,
    value: async (rows, options, source, tick) => {
      let answered = 0;
      for (const row of source) {
        if (dayIn(row, options) && row.how === "answered") answered += 1;
        { const pause = tick(); if (pause) await pause; }
      }
      return percent(rows.length, answered);
    },
  },
  averageWait: {
    from: "waits",
    keep: waitKeep("answered"),
    value: async (rows, _options, _source, tick) => mean(rows, "seconds", tick),
  },
  calls: { from: "calls", keep: callInScope, value: (rows) => rows.length },
  averageHandle: {
    from: "calls",
    keep: callHandleKeep,
    value: async (rows, _options, _source, tick) => mean(rows, "handleSeconds", tick),
  },
  personAverageHandle: {
    from: "parts",
    keep: dayIn,
    value: async (rows, _options, _source, tick) => mean(rows, "handleSeconds", tick),
  },
  parts: { from: "parts", keep: dayIn, value: (rows) => rows.length },
  averageWrap: {
    from: "parts",
    keep: (row, options) => dayIn(row, options) && row.wrapValid,
    value: async (rows, _options, _source, tick) => mean(rows, "wrapSeconds", tick),
  },
  timeOnCalls: {
    from: "parts",
    keep: (row, options) =>
      options.scope.kind !== "line" &&
      row.interval !== null &&
      overlapSeconds(row.interval, options.bounds) > 0,
    value: async (rows, options, _source, tick) => {
      if (options.scope.kind === "line") return null;
      const ids = options.scope.kind === "person" ? [options.scope.id] : options.peopleIds;
      let overlap = 0;
      for (const row of rows) {
        overlap += overlapSeconds(row.interval, options.bounds);
        { const pause = tick(); if (pause) await pause; }
      }
      let working = 0;
      let known = false;
      for (const id of ids) {
        const entry = options.workingByAgent.get(id);
        if (entry && entry.known) known = true, working += entry.seconds;
      }
      return !known || working <= 0 ? null : Math.min(100, percent(overlap, working));
    },
  },
};
export function measureDef(name, scope) {
  if (typeof name === "string" && name.startsWith("outcome:")) {
    const outcome = name.slice("outcome:".length);
    return {
      from: "calls",
      keep: (row, options) => callInScope(row, options) && row.fact.final_result === outcome,
      value: (rows) => rows.length,
    };
  }
  if (name === "averageHandle" && scope.kind === "person") return MEASURES.personAverageHandle;
  return MEASURES[name];
}
export async function runMeasure(name, source, options, tick) {
  const def = measureDef(name, options.scope);
  const rows = source[def.from] ?? [];
  const kept = [];
  for (const row of rows) {
    if (def.keep(row, options)) kept.push(row);
    { const pause = tick(); if (pause) await pause; }
  }
  const value = await def.value(kept, options, rows, tick);
  return { def, kept, value };
}
const withScope = (base, kind, id) => ({ ...base, scope: { kind, id } });
async function waitTable(source, options, tick) {
  let offered = 0, answered = 0, abandoned = 0, movedOn = 0, callbacks = 0, inGoal = 0, sum = 0, count = 0;
  for (const row of source) {
    if (dayIn(row, options)) {
      offered += 1;
      if (row.how === "abandoned") abandoned += 1;
      else if (row.how === "moved_on") movedOn += 1;
      else if (row.how === "callback_asked") callbacks += 1;
      if (row.how === "answered") {
        answered += 1;
        if (row.waitMs !== null && row.waitMs <= options.goalMs) inGoal += 1;
        if (typeof row.seconds === "number" && Number.isFinite(row.seconds)) { sum += row.seconds; count += 1; }
      }
    }
    { const pause = tick(); if (pause) await pause; }
  }
  return { offered, answered, abandoned, movedOn, callbacks, inGoalPct: percent(inGoal, answered), averageWait: count ? Math.round(sum / count) : null };
}
async function callHandleStat(source, options, tick) {
  let sum = 0, count = 0;
  for (const row of source) {
    if (callHandleKeep(row, options) && typeof row.handleSeconds === "number" && Number.isFinite(row.handleSeconds)) { sum += row.handleSeconds; count += 1; }
    { const pause = tick(); if (pause) await pause; }
  }
  return count ? Math.round(sum / count) : null;
}
async function personStats(maps, base, id, tick) {
  const options = withScope(base, "person", id);
  const source = scopeRows(maps, options.scope);
  let calls = 0, parts = 0, handleSum = 0, handleCount = 0, wrapSum = 0, wrapCount = 0, overlap = 0;
  for (const row of source.calls) {
    if (callInScope(row, options)) calls += 1;
    { const pause = tick(); if (pause) await pause; }
  }
  for (const row of source.parts) {
    if (dayIn(row, options)) {
      parts += 1;
      if (typeof row.handleSeconds === "number" && Number.isFinite(row.handleSeconds)) { handleSum += row.handleSeconds; handleCount += 1; }
      if (row.wrapValid && typeof row.wrapSeconds === "number" && Number.isFinite(row.wrapSeconds)) { wrapSum += row.wrapSeconds; wrapCount += 1; }
    }
    overlap += overlapSeconds(row.interval, options.bounds);
    { const pause = tick(); if (pause) await pause; }
  }
  const entry = options.workingByAgent.get(id);
  const known = Boolean(entry && entry.known);
  const working = known ? entry.seconds : 0;
  const timeOnCallsPct = !known || working <= 0 ? null : Math.min(100, percent(overlap, working));
  return { calls, parts, averageHandle: handleCount ? Math.round(handleSum / handleCount) : null,
    averageWrap: wrapCount ? Math.round(wrapSum / wrapCount) : null, timeOnCallsPct };
}
export async function summarize(maps, input, tick, workingDays) {
  const base = await baseOptions(maps, input, tick, workingDays);
  const names = savedLineNames(maps);
  const peopleNames = savedPersonNames(maps);
  const lineIds = new Set();
  for (const row of maps.waits) {
    if (row.day !== null && base.daysSet.has(row.day)) lineIds.add(row.line_id);
    { const pause = tick(); if (pause) await pause; }
  }
  for (const row of maps.calls) {
    if (dayIn(row, base)) for (const lineId of row.answeredLineIds) lineIds.add(lineId);
    { const pause = tick(); if (pause) await pause; }
  }
  const lines = [];
  for (const lineId of lineIds) {
    const options = withScope(base, "line", lineId);
    const source = scopeRows(maps, options.scope);
    const stats = await waitTable(source.waits, options, tick);
    const name = names.get(lineId) ?? todayLineName(base.lines, lineId) ?? REMOVED_LINE;
    const averageHandle = await callHandleStat(source.calls, options, tick);
    lines.push({ id: lineId, name, ...stats, abandonedPct: percent(stats.abandoned, stats.offered), averageHandle });
    { const pause = tick(); if (pause) await pause; }
  }
  lines.sort((a, b) => b.offered - a.offered || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const allOptions = withScope(base, "all", null);
  const allWait = await waitTable(maps.waits, allOptions, tick);
  const lineTotal = { ...allWait, abandonedPct: percent(allWait.abandoned, allWait.offered),
    averageHandle: await callHandleStat(maps.calls, allOptions, tick) };
  const people = [];
  for (const personId of maps.partsByPerson.keys()) {
    const name = peopleNames.get(personId) ?? todayPersonName(base.people, personId) ?? REMOVED_PERSON;
    people.push({ id: personId, name, ...(await personStats(maps, base, personId, tick)) });
    { const pause = tick(); if (pause) await pause; }
  }
  people.sort((a, b) => b.calls - a.calls || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  const outcomeCounts = new Map();
  let callsTotal = 0;
  for (const row of maps.calls) {
    if (dayIn(row, base)) {
      callsTotal += 1;
      const key = row.fact.final_result;
      outcomeCounts.set(key, (outcomeCounts.get(key) ?? 0) + 1);
    }
    { const pause = tick(); if (pause) await pause; }
  }
  const outcomes = [...outcomeCounts.entries()]
    .map(([name, count]) => ({ name, count }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  return { calls: callsTotal, lines, lineTotal, people, outcomes };
}
export async function summaryReport({
  facts = [],
  lines = {},
  people = {},
  period = "7d",
  now = Date.now(),
  zone = REPORT_ZONE,
  goalSeconds = REPORT_GOAL_SECONDS,
  shifts = [],
} = {}) {
  const tick = createYielder();
  const range = periodRange(period, now, zone, goalSeconds);
  const { maps, workingDays } = await reportMaps(facts, range, shifts, tick);
  const input = {
    days: range.days,
    bounds: range.bounds,
    zone: range.zone,
    goalSeconds: range.goalSeconds,
    shifts,
    nowMs: range.nowMs,
    lines,
    people,
  };
  const result = await summarize(maps, input, tick, workingDays);
  return {
    period: range.period,
    from: range.from,
    to: range.to,
    zone: range.zone,
    goalSeconds: range.goalSeconds,
    asOf: new Date(range.nowMs).toISOString(),
    lines: result.lines,
    lineTotal: result.lineTotal,
    people: result.people,
    outcomes: result.outcomes,
    calls: result.calls,
  };
}
function displayRow(measureName, def, row, options) {
  if (def.from === "waits") return waitRow(row.fact, row.wait, options);
  if (def.from === "parts") return partRow(row.fact, row.part, options);
  return measureName === "averageHandle" ? callHandleRow(row.fact, options) : callRow(row.fact, options);
}
export function scopeDisplayName(maps, scope, lines, people) {
  if (scope.kind === "line") {
    return savedLineNames(maps).get(scope.id) ?? todayLineName(lines, scope.id) ?? REMOVED_LINE;
  }
  if (scope.kind === "person") {
    return savedPersonNames(maps).get(scope.id) ?? todayPersonName(people, scope.id) ?? REMOVED_PERSON;
  }
  return "All calls";
}
async function sortKept(measureName, def, kept, options, tick) {
  const keyed = new Array(kept.length);
  for (let index = 0; index < kept.length; index += 1) {
    const row = kept[index];
    let partId = "";
    if (def.from === "waits") partId = answererFor(row.fact, row.wait)?.id ?? "";
    else if (def.from === "parts") partId = row.part.id ?? "";
    else if (measureName === "averageHandle") {
      partId = answererFor(row.fact, handleWaitFor(row.fact, options.scope))?.id ?? "";
    } else partId = resultPart(row.fact)?.id ?? "";
    keyed[index] = {
      row,
      atMs: row.atMs ?? 0,
      callId: String(row.fact.id ?? ""),
      partId: String(partId),
    };
    { const pause = tick(); if (pause) await pause; }
  }
  keyed.sort(
    (a, b) =>
      b.atMs - a.atMs ||
      a.callId.localeCompare(b.callId) ||
      a.partId.localeCompare(b.partId),
  );
  return keyed;
}

export async function callsReport({
  facts = [],
  lines = {},
  people = {},
  period = "7d",
  measure: measureInput,
  scope = "all",
  page = 1,
  now = Date.now(),
  zone = REPORT_ZONE,
  goalSeconds = REPORT_GOAL_SECONDS,
  shifts = [],
  callerNames = null,
} = {}) {
  const tick = createYielder();
  const range = periodRange(period, now, zone, goalSeconds);
  const parsedMeasure = parseMeasure(measureInput);
  const parsedScope = parseScope(scope);
  const pageNumber = parsePage(page);
  const { maps, workingDays } = await reportMaps(facts, range, shifts, tick);
  const base = await baseOptions(
    maps,
    {
      days: range.days,
      bounds: range.bounds,
      zone: range.zone,
      goalSeconds: range.goalSeconds,
      shifts,
      nowMs: range.nowMs,
      lines,
      people,
    },
    tick,
    workingDays,
  );
  const options = { ...withScope(base, parsedScope.kind, parsedScope.id), callerNames };
  const result = await runMeasure(parsedMeasure.id, scopeRows(maps, parsedScope), options, tick);
  const kept = await sortKept(parsedMeasure.id, result.def, result.kept, options, tick);
  const totalRows = kept.length;
  const callIds = new Set();
  for (const item of kept) {
    callIds.add(item.row.fact.id);
    { const pause = tick(); if (pause) await pause; }
  }
  const totalCalls = callIds.size;
  const pages = Math.max(1, Math.ceil(totalRows / PAGE_SIZE));
  const start = (pageNumber - 1) * PAGE_SIZE;
  const rows = kept
    .slice(start, start + PAGE_SIZE)
    .map((item) => displayRow(parsedMeasure.id, result.def, item.row, options));
  return {
    measure: parsedMeasure.id,
    scope: String(scope),
    scopeName: scopeDisplayName(maps, parsedScope, lines, people),
    period: range.period,
    from: range.from,
    to: range.to,
    zone: range.zone,
    value: result.value === undefined ? null : result.value,
    totalCalls,
    totalRows,
    page: pageNumber,
    pages,
    pageSize: PAGE_SIZE,
    rows,
  };
}
export async function exportReport({
  facts = [],
  lines = {},
  people = {},
  period = "7d",
  now = Date.now(),
  zone = REPORT_ZONE,
  goalSeconds = REPORT_GOAL_SECONDS,
  shifts = [],
} = {}) {
  const tick = createYielder();
  const range = periodRange(period, now, zone, goalSeconds);
  const { maps, workingDays } = await reportMaps(facts, range, shifts, tick);
  const input = {
    days: range.days,
    bounds: range.bounds,
    zone: range.zone,
    goalSeconds: range.goalSeconds,
    shifts,
    nowMs: range.nowMs,
    lines,
    people,
  };
  const result = await summarize(maps, input, tick, workingDays);
  const out = [
    "Report",
    csvRow(["Period", range.period]),
    csvRow(["From", range.from]),
    csvRow(["To", range.to]),
    csvRow(["Zone", range.zone]),
    csvRow(["Goal seconds", range.goalSeconds]),
    "",
    "By line",
    ...(await lineCsvRows(result.lines, result.lineTotal, tick)),
    "",
    "By person",
    ...(await personCsvRows(result.people, tick)),
    "",
    "Outcomes",
    ...(await outcomeCsvRows(result.outcomes, tick)),
    "",
  ];
  for (const day of range.days) {
    const bounds = [range.bounds[range.days.indexOf(day)] ?? dayBoundsMs(day, range.zone)];
    const dayMaps = await dayViewFor(maps, day, tick);
    const dayResult = await summarize(dayMaps, { ...input, days: [day], bounds }, tick, workingDays);
    out.push(...(await dayCsvBlock({ day, ...dayResult }, tick)), "");
    { const pause = tick(); if (pause) await pause; }
  }
  return `${out.join("\n")}\n`;
}
