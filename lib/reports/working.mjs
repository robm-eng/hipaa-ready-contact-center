// Working time, delays around call parts, scope grouping and query parsing for reports.
import { REPORT_ZONE, reportError, msOf, localDay, dayBoundsMs } from "./days.mjs";

export const WRAP_LIMIT_MS = 24 * 3600 * 1000;
export const textOf = (value) => (typeof value === "string" && value !== "" ? value : null);
export const dayIn = (row, options) => row.day !== null && options.daysSet.has(row.day);
export function normalizePart(raw) {
  raw.id = textOf(raw.id);
  raw.agent_id = textOf(raw.agent_id);
  raw.name = textOf(raw.name);
  raw.role = textOf(raw.role);
  raw.outcome = textOf(raw.outcome);
  raw.recorded_at = raw.recorded_at ?? null;
  raw.started_at = raw.started_at ?? null;
  raw.ended_at = raw.ended_at ?? null;
  raw.startedMs = msOf(raw.started_at);
  raw.endedMs = msOf(raw.ended_at);
  raw.recordedMs = msOf(raw.recorded_at);
  return raw;
}
export const MEASURE_NAMES = new Set([
  "offered",
  "answered",
  "abandoned",
  "movedOn",
  "callbacks",
  "inGoal",
  "averageWait",
  "averageHandle",
  "calls",
  "averageWrap",
  "timeOnCalls",
]);
export function addTo(map, key, value) {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}
export function dayIndexAt(bounds, ms) {
  if (!bounds || bounds.length === 0 || ms < bounds[0].startMs || ms >= bounds[bounds.length - 1].endMs) {
    return -1;
  }
  let low = 0;
  let high = bounds.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    if (ms < bounds[middle].startMs) high = middle - 1;
    else if (ms >= bounds[middle].endMs) low = middle + 1;
    else return middle;
  }
  return -1;
}

export function dayFinder(days, bounds, zone) {
  return (ms) => {
    if (ms === null || ms === undefined) return null;
    const index = dayIndexAt(bounds, ms);
    return index >= 0 ? days[index] : localDay(ms, zone);
  };
}
export async function mean(rows, field, tick) {
  let sum = 0;
  let count = 0;
  for (const row of rows) {
    if (typeof row[field] === "number" && Number.isFinite(row[field])) {
      sum += row[field];
      count += 1;
    }
    { const pause = tick(); if (pause) await pause; }
  }
  return count > 0 ? Math.round(sum / count) : null;
}
export function intervalOfPart(part, fact = null) {
  const startMs = part.startedMs ?? msOf(part.started_at);
  const endMs = part.endedMs ?? msOf(part.ended_at) ?? fact?.endedMs ?? null;
  return startMs === null || endMs === null || endMs <= startMs ? null : [startMs, endMs];
}

export function partHandleSeconds(part, fact = null) {
  const interval = intervalOfPart(part, fact);
  return interval ? Math.round((interval[1] - interval[0]) / 1000) : null;
}

export function partSecondsOnDay(part, day, zone = REPORT_ZONE) {
  const normalized = part && part.startedMs !== undefined ? part : normalizePart(part);
  const interval = intervalOfPart(normalized ?? {});
  if (!interval) return 0;
  const bounds = dayBoundsMs(day, zone);
  const overlap = Math.min(interval[1], bounds.endMs) - Math.max(interval[0], bounds.startMs);
  return Math.round(Math.max(0, overlap) / 1000);
}

export function wrapOf(part, fact = null) {
  const endedMs = part.endedMs ?? msOf(part.ended_at) ?? fact?.endedMs ?? null;
  const recordedMs = part.recordedMs !== undefined ? part.recordedMs : msOf(part.recorded_at);
  if (endedMs === null || recordedMs === null || !textOf(part.outcome)) {
    return { seconds: null, valid: false };
  }
  const diff = recordedMs - endedMs;
  return { seconds: Math.max(0, Math.round(diff / 1000)), valid: diff >= 0 && diff <= WRAP_LIMIT_MS };
}

function agentShiftRows(shifts, agentId) {
  const rows = [];
  for (const [index, row] of shifts.entries()) {
    if (!row || row.agent_id !== agentId) continue;
    const atMs = msOf(row.at);
    if (atMs !== null) rows.push({ atMs, index, working: row.working === true || row.working === 1 });
  }
  rows.sort((a, b) => a.atMs - b.atMs || a.index - b.index);
  return rows;
}

function workingIntervals(rows) {
  if (rows.length === 0) return null;
  const intervals = [];
  let open = null;
  for (const row of rows) {
    if (row.working) open ??= row.atMs;
    else if (open !== null) {
      if (row.atMs > open) intervals.push([open, row.atMs]);
      open = null;
    }
  }
  if (open !== null) intervals.push([open, Infinity]);
  return intervals;
}

function workingFromIntervals(intervals, bounds, capMs, activity) {
  if (intervals === null) return null;
  const capCandidate = capMs !== null && capMs !== undefined && Number.isFinite(Number(capMs));
  const cap = capCandidate ? Number(capMs) : bounds.endMs;
  let lower = bounds.startMs;
  let upper = bounds.endMs;
  if (Array.isArray(activity)) {
    if (activity.length === 0) return 0;
    let first = Infinity;
    let last = -Infinity;
    for (const item of activity) {
      const start = Array.isArray(item) ? item[0] : item?.startMs;
      const end = Array.isArray(item) ? item[1] : item?.endMs;
      if (!Number.isFinite(start) || !Number.isFinite(end)) continue;
      if (start < first) first = start;
      if (end > last) last = end;
    }
    if (!Number.isFinite(first) || !Number.isFinite(last) || last <= first) return 0;
    lower = Math.max(lower, first);
    upper = Math.min(upper, last);
  }
  let totalMs = 0;
  for (const [start, end] of intervals) {
    const rawEnd = Number.isFinite(end) ? end : Math.min(cap, bounds.endMs);
    const clippedEnd = Math.min(rawEnd, upper);
    totalMs += Math.max(0, clippedEnd - Math.max(start, lower));
  }
  return Math.round(totalMs / 1000);
}

export function workingSeconds(
  shifts,
  agentId,
  day,
  zone = REPORT_ZONE,
  { capMs = null, activity = null } = {},
) {
  const shiftRows = agentShiftRows(shifts, agentId);
  const intervals = workingIntervals(shiftRows);
  if (intervals === null) return null;
  const bounds = dayBoundsMs(day, zone);
  return workingFromIntervals(intervals, bounds, capMs, activity);
}

export async function workingDaysFor({ partsByPerson, shifts, days, bounds, zone, nowMs, tick }) {
  const workingDays = new Map();
  const dayBoundsList = days.map((day, index) => bounds[index] ?? dayBoundsMs(day, zone));
  const firstMs = dayBoundsList[0]?.startMs ?? 0;
  const lastMs = dayBoundsList[dayBoundsList.length - 1]?.endMs ?? 0;
  const dayCount = days.length;
  for (const [id, partRows] of partsByPerson.entries()) {
    const shiftRows = agentShiftRows(shifts, id);
    const intervals = workingIntervals(shiftRows);
    const byDay = new Map();
    if (intervals === null) {
      for (const day of days) byDay.set(day, null);
    } else {
      const starts = new Array(dayCount).fill(Infinity), ends = new Array(dayCount).fill(-Infinity);
      const touch = (index, start, end) => {
        if (start < starts[index]) starts[index] = start;
        if (end > ends[index]) ends[index] = end;
      };
      for (const row of shiftRows) {
        const index = dayIndexAt(dayBoundsList, row.atMs);
        if (index >= 0) touch(index, row.atMs, row.atMs);
      }
      for (const row of partRows) {
        if (row.interval) {
          const from = row.interval[0] < firstMs ? 0 : dayIndexAt(dayBoundsList, row.interval[0]);
          const to = row.interval[1] > lastMs ? dayCount - 1 : dayIndexAt(dayBoundsList, row.interval[1] - 1);
          for (let index = from; from >= 0 && index <= to; index += 1) {
            const dayBounds = dayBoundsList[index];
            const start = Math.max(row.interval[0], dayBounds.startMs);
            const end = Math.min(row.interval[1], dayBounds.endMs);
            if (end > start) touch(index, start, end);
          }
        }
        const recordedMs = row.recordedMs;
        if (recordedMs !== null && recordedMs !== undefined && textOf(row.part?.outcome)) {
          const index = dayIndexAt(dayBoundsList, recordedMs);
          if (index >= 0) touch(index, recordedMs, recordedMs);
        }
        { const pause = tick(); if (pause) await pause; }
      }
      for (let index = 0; index < dayCount; index += 1) {
        const activity = starts[index] === Infinity ? [] : [[starts[index], ends[index]]];
        byDay.set(days[index], workingFromIntervals(intervals, dayBoundsList[index], nowMs, activity));
        { const pause = tick(); if (pause) await pause; }
      }
    }
    workingDays.set(id, byDay);
    { const pause = tick(); if (pause) await pause; }
  }
  return workingDays;
}

export function overlapSeconds(interval, bounds) {
  if (!interval) return 0;
  const [start, end] = interval;
  if (end <= start || !bounds || bounds.length === 0) return 0;
  const firstMs = bounds[0].startMs;
  const lastMs = bounds[bounds.length - 1].endMs;
  if (end <= firstMs || start >= lastMs) return 0;
  const from = start < firstMs ? 0 : dayIndexAt(bounds, start);
  const to = end > lastMs ? bounds.length - 1 : dayIndexAt(bounds, end - 1);
  if (from < 0 || to < from) return 0;
  let total = 0;
  for (let index = from; index <= to; index += 1) {
    const dayBound = bounds[index];
    const overlap = Math.max(0, Math.min(end, dayBound.endMs) - Math.max(start, dayBound.startMs));
    if (overlap > 0) total += Math.round(overlap / 1000);
  }
  return total;
}
export function scopeRows(maps, scope) {
  if (scope.kind === "line") {
    return {
      waits: maps.waitsByLine.get(scope.id) ?? [],
      parts: maps.partsByLine.get(scope.id) ?? [],
      calls: maps.callsByLine.get(scope.id) ?? [],
    };
  }
  if (scope.kind === "person") {
    return {
      waits: maps.waitsByPerson.get(scope.id) ?? [],
      parts: maps.partsByPerson.get(scope.id) ?? [],
      calls: maps.callsByPerson.get(scope.id) ?? [],
    };
  }
  return { waits: maps.waits, parts: maps.parts, calls: maps.calls };
}

export function callInScope(row, options) {
  const scope = options.scope;
  if (scope.kind === "line") return row.waitLineIds.includes(scope.id);
  if (scope.kind === "person") return dayIn(row, options) && row.agents.includes(scope.id);
  return dayIn(row, options);
}

export function callHandleKeep(row, options) {
  if (!dayIn(row, options)) return false;
  return options.scope.kind === "line"
    ? row.answeredLineIds.includes(options.scope.id)
    : row.answeredLineIds.length > 0;
}

export const waitKeep = (how) => (row, options) =>
  dayIn(row, options) && (how === null || row.how === how);

export function savedLineNames(maps) {
  if (maps.savedLineNames) return maps.savedLineNames;
  const names = new Map();
  for (const row of maps.waits) if (row.line_name && !names.has(row.line_id)) {
    names.set(row.line_id, row.line_name);
  }
  return names;
}

export function savedPersonNames(maps) {
  if (maps.savedPersonNames) return maps.savedPersonNames;
  const names = new Map();
  for (const row of maps.parts) if (row.part.name && !names.has(row.agent_id)) {
    names.set(row.agent_id, row.part.name);
  }
  return names;
}
export async function baseOptions(maps, input, tick, workingDays) {
  const { days, lines, people, goalSeconds } = input;
  const peopleIds = [...maps.partsByPerson.keys()];
  const workingByAgent = new Map();
  for (const id of peopleIds) {
    let seconds = 0;
    let known = false;
    const byDay = workingDays.get(id);
    for (const day of days) {
      const working = byDay ? (byDay.get(day) ?? null) : null;
      if (working !== null) known = true, seconds += working;
      { const pause = tick(); if (pause) await pause; }
    }
    workingByAgent.set(id, { known, seconds });
  }
  return {
    daysSet: new Set(days),
    bounds: input.bounds,
    zone: input.zone,
    goalMs: goalSeconds * 1000,
    peopleIds,
    workingByAgent,
    lines,
    people,
  };
}
export function parseScope(scope) {
  const raw = String(scope ?? "");
  if (raw === "all") return { kind: "all", id: null };
  if (raw.startsWith("line:") && raw.length > 5) return { kind: "line", id: raw.slice(5) };
  if (raw.startsWith("person:") && raw.length > 7) return { kind: "person", id: raw.slice(7) };
  throw reportError("INVALID_SCOPE", "scope must be all, line:<id> or person:<id>");
}

export function parseMeasure(value) {
  const raw = String(value ?? "");
  if (raw.startsWith("outcome:")) {
    if (raw.length <= "outcome:".length) {
      throw reportError("INVALID_MEASURE", "outcome measure needs a name");
    }
    return { id: raw, kind: "outcome", outcome: raw.slice("outcome:".length) };
  }
  if (!MEASURE_NAMES.has(raw)) throw reportError("INVALID_MEASURE", "unknown report measure");
  return { id: raw, kind: raw, outcome: null };
}

export function parsePage(value) {
  if (value === null || value === undefined || value === "") return 1;
  const page = Number(value);
  if (!Number.isInteger(page) || page < 1) {
    throw reportError("INVALID_PAGE", "page must be a whole number from 1");
  }
  return page;
}

export function parseCallsQuery({ measure, scope, page } = {}) {
  parseScope(scope ?? "all");
  return { measure: parseMeasure(measure).id, scope: String(scope ?? "all"), page: parsePage(page) };
}
export async function dayViewFor(maps, day, tick) {
  const dayWaits = maps.waitsByDay.get(day) ?? [];
  const dayParts = maps.partsByDay.get(day) ?? [];
  const dayCalls = maps.callsByDay.get(day) ?? [];
  const waitsByLine = new Map();
  const partsByPerson = new Map();
  const callsByPerson = new Map();
  const callsByLine = new Map();
  for (const id of maps.partsByPerson.keys()) partsByPerson.set(id, []);
  for (const row of dayWaits) {
    addTo(waitsByLine, row.line_id, row);
    { const pause = tick(); if (pause) await pause; }
  }
  for (const row of dayParts) {
    const list = partsByPerson.get(row.agent_id);
    if (list) list.push(row);
    else partsByPerson.set(row.agent_id, [row]);
    { const pause = tick(); if (pause) await pause; }
  }
  for (const row of dayCalls) {
    for (const agentId of row.agents) addTo(callsByPerson, agentId, row);
    for (const lineId of row.waitLineIds) addTo(callsByLine, lineId, row);
    for (const lineId of row.answeredLineIds) {
      if (!row.waitLineIds.includes(lineId)) addTo(callsByLine, lineId, row);
    }
    { const pause = tick(); if (pause) await pause; }
  }
  return {
    facts: maps.facts,
    days: [day],
    daysSet: new Set([day]),
    waits: dayWaits,
    parts: dayParts,
    calls: dayCalls,
    waitsByLine,
    waitsByPerson: new Map(),
    partsByPerson,
    partsByLine: maps.partsByLine,
    callsByPerson,
    callsByLine,
    savedLineNames: maps.savedLineNames,
    savedPersonNames: maps.savedPersonNames,
  };
}
