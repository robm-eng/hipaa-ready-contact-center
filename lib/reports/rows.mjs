// Call facts to flat wait, part and call rows, grouped by line, person and day.
import { msOf } from "./days.mjs";
import { NOT_RECORDED } from "../transfers.mjs";
import { createYielder } from "./yield.mjs";
import { textOf } from "./working.mjs";
import { addTo, dayFinder, dayIndexAt, normalizePart, workingDaysFor, intervalOfPart, partHandleSeconds, wrapOf, WRAP_LIMIT_MS } from "./working.mjs";

export const REMOVED_LINE = "Removed line";
export const REMOVED_PERSON = "Removed person";
function secondsBetween(startMs, endMs) {
  return startMs === null || endMs === null || endMs < startMs
    ? null
    : Math.round((endMs - startMs) / 1000);
}
function normalizeWait(raw) {
  raw.line_id = textOf(raw.line_id);
  raw.line_name = textOf(raw.line_name);
  raw.how = textOf(raw.how);
  raw.entered_at = raw.entered_at ?? null;
  raw.ended_at = raw.ended_at ?? null;
  raw.enteredMs = msOf(raw.entered_at);
  raw.endedMs = msOf(raw.ended_at);
  return raw;
}

function normalizeFact(raw) {
  if (!raw || typeof raw !== "object") return null;
  const id = textOf(raw.id);
  if (!id) return null;
  const parts = raw.parts ?? [];
  for (let index = 0; index < parts.length; index += 1) normalizePart(parts[index]);
  const rawWaits = raw.waits ?? [];
  let keptWaits = 0;
  for (let index = 0; index < rawWaits.length; index += 1) {
    const wait = normalizeWait(rawWaits[index]);
    if (wait.line_id) rawWaits[keptWaits++] = wait;
  }
  if (Array.isArray(rawWaits)) rawWaits.length = keptWaits;
  const endedMs = msOf(raw.ended_at);
  const liveMs = msOf(raw.live_at);
  raw.id = id;
  raw.parts = parts;
  raw.waits = rawWaits;
  raw.createdMs = msOf(raw.created_at);
  raw.connectedMs = msOf(raw.connected_at);
  raw.liveMs = liveMs;
  raw.endedMs = endedMs;
  raw.created_at = raw.created_at ?? null;
  raw.connected_at = raw.connected_at ?? null;
  raw.live_at = raw.live_at ?? null;
  raw.ended_at = raw.ended_at ?? null;
  raw.direction = textOf(raw.direction);
  raw.line_id = textOf(raw.line_id);
  raw.callback_id = textOf(raw.callback_id);
  raw.final_result = textOf(raw.final_result) ?? NOT_RECORDED;
  raw.handleSeconds = secondsBetween(liveMs, endedMs);
  return raw;
}

function factRank(fact) {
  if (!fact || typeof fact !== "object") return -Infinity;
  let rank = -Infinity;
  const consider = (ms) => {
    if (typeof ms === "number" && Number.isFinite(ms) && ms > rank) rank = ms;
  };
  for (const ms of [fact.endedMs, fact.connectedMs, fact.createdMs]) consider(ms);
  for (const part of fact.parts ?? []) {
    if (part) consider(part.endedMs), consider(part.recordedMs);
  }
  for (const wait of fact.waits ?? []) if (wait) consider(wait.endedMs);
  return rank;
}

// One merge for stored and waiting facts: normalize once, one row per call, newer wins.
export async function mergeFacts(facts = [], tick = createYielder()) {
  const byId = new Map();
  for (const raw of facts) {
    const fact = normalizeFact(raw);
    if (fact) {
      const existing = byId.get(fact.id);
      if (!existing) byId.set(fact.id, fact);
      else if (factRank(fact) > factRank(existing)) byId.set(fact.id, fact);
    }
    { const pause = tick(); if (pause) await pause; }
  }
  const merged = new Array(byId.size);
  let index = 0;
  for (const fact of byId.values()) merged[index++] = fact;
  return merged;
}
export function todayLineName(lines, lineId) {
  if (!lineId || !lines || !Object.hasOwn(lines, lineId)) return null;
  return textOf(lines[lineId]);
}

export function todayPersonName(people, agentId) {
  if (!agentId || !people || !Object.hasOwn(people, agentId)) return null;
  return textOf(people[agentId]);
}

export function savedLineName(fact) {
  for (const wait of fact.waits) {
    if (wait.line_id === fact.line_id && wait.line_name) return wait.line_name;
  }
  for (let index = fact.waits.length - 1; index >= 0; index -= 1) {
    if (fact.waits[index].line_name) return fact.waits[index].line_name;
  }
  return null;
}

export function lineNameForFact(fact, lines) {
  return savedLineName(fact) ?? todayLineName(lines, fact.line_id) ?? REMOVED_LINE;
}

export function waitLineName(wait, lines) {
  return wait.line_name ?? todayLineName(lines, wait.line_id) ?? REMOVED_LINE;
}

export function partDisplayName(part, people) {
  return part.name ?? todayPersonName(people, part.agent_id) ?? REMOVED_PERSON;
}

export function answererFor(fact, wait) {
  if (!wait || wait.how !== "answered") return null;
  const parts = fact.parts;
  if (parts.length === 0) return null;
  if (wait.endedMs !== null) {
    for (const part of parts) {
      if (part.agent_id && part.startedMs === wait.endedMs) return part;
    }
  }
  if (wait.enteredMs === null || wait.endedMs === null) return null;
  let best = null;
  for (const part of parts) {
    if (
      part.agent_id &&
      part.startedMs !== null &&
      part.startedMs >= wait.enteredMs &&
      part.startedMs <= wait.endedMs &&
      (best === null || part.startedMs > best.startedMs)
    ) {
      best = part;
    }
  }
  return best;
}

export function resultPart(fact) {
  const parts = fact.parts;
  let maxEnd = null;
  for (const part of parts) {
    if (part.endedMs !== null && (maxEnd === null || part.endedMs > maxEnd)) maxEnd = part.endedMs;
  }
  if (maxEnd === null) return parts.at(-1) ?? null;
  let latest = null;
  let match = null;
  for (const part of parts) {
    if (part.endedMs === maxEnd) {
      latest = part;
      if (match === null && textOf(part.outcome) === fact.final_result) match = part;
    }
  }
  return match ?? latest;
}

// One pass builds three flat row lists and groups them by scope once:
// wait rows (line), part rows (person), call rows (both), plus day groups.
export async function buildRows(rawFacts, { zone, days, bounds, tick }) {
  const facts = await mergeFacts(rawFacts, tick);
  const daysSet = new Set(days);
  const maps = {
    facts,
    days,
    daysSet,
    waits: [],
    parts: [],
    calls: [],
    waitsByLine: new Map(),
    waitsByPerson: new Map(),
    partsByPerson: new Map(),
    partsByLine: new Map(),
    callsByPerson: new Map(),
    callsByLine: new Map(),
    waitsByDay: new Map(),
    partsByDay: new Map(),
    callsByDay: new Map(),
    savedLineNames: new Map(),
    savedPersonNames: new Map(),
  };
  const dayAt = dayFinder(days, bounds, zone);
  const addByDay = (map, day, row) => {
    if (day !== null) addTo(map, day, row);
  };
  for (const fact of facts) {
    const agents = [];
    for (const part of fact.parts) {
      if (part.agent_id && !agents.includes(part.agent_id)) agents.push(part.agent_id);
    }
    const waitLineIds = [];
    for (const wait of fact.waits) {
      const day = wait.endedMs === null ? null : dayAt(wait.endedMs);
      const waitMs = wait.enteredMs !== null && wait.endedMs !== null && wait.endedMs >= wait.enteredMs
        ? wait.endedMs - wait.enteredMs
        : null;
      const row = {
        fact,
        wait,
        line_id: wait.line_id,
        line_name: wait.line_name,
        how: wait.how,
        day,
        agents,
        seconds: secondsBetween(wait.enteredMs, wait.endedMs),
        waitMs,
        atMs: wait.endedMs ?? fact.endedMs ?? null,
      };
      if (day !== null && daysSet.has(day) && !waitLineIds.includes(row.line_id)) waitLineIds.push(row.line_id);
      maps.waits.push(row);
      addTo(maps.waitsByLine, wait.line_id, row);
      if (row.line_name && !maps.savedLineNames.has(row.line_id)) {
        maps.savedLineNames.set(row.line_id, row.line_name);
      }
      for (const agentId of agents) addTo(maps.waitsByPerson, agentId, row);
      addByDay(maps.waitsByDay, day, row);
      { const pause = tick(); if (pause) await pause; }
    }
    for (const part of fact.parts) {
      if (!part.agent_id) {
        { const pause = tick(); if (pause) await pause; }
        continue;
      }
      const dayMs = part.endedMs ?? fact.endedMs ?? null;
      const interval = intervalOfPart(part, fact);
      const recordedMs = part.recordedMs !== undefined ? part.recordedMs : msOf(part.recorded_at);
      const wrapEndMs = part.endedMs ?? msOf(part.ended_at) ?? fact.endedMs ?? null;
      let wrapSeconds = null, wrapValid = false;
      if (wrapEndMs !== null && recordedMs !== null && textOf(part.outcome)) {
        const diff = recordedMs - wrapEndMs;
        wrapSeconds = Math.max(0, Math.round(diff / 1000));
        wrapValid = diff >= 0 && diff <= WRAP_LIMIT_MS;
      }
      const row = {
        fact,
        part,
        agent_id: part.agent_id,
        day: dayMs === null ? null : dayAt(dayMs),
        interval,
        handleSeconds: interval ? Math.round((interval[1] - interval[0]) / 1000) : null,
        wrapSeconds,
        wrapValid,
        recordedMs,
        atMs: part.endedMs ?? fact.endedMs ?? null,
      };
      maps.parts.push(row);
      if (row.part.name && !maps.savedPersonNames.has(row.agent_id)) {
        maps.savedPersonNames.set(row.agent_id, row.part.name);
      }
      addTo(maps.partsByPerson, part.agent_id, row);
      for (const lineId of waitLineIds) addTo(maps.partsByLine, lineId, row);
      addByDay(maps.partsByDay, row.day, row);
      if (row.interval && bounds && bounds.length > 0) {
        const firstMs = Math.max(row.interval[0], bounds[0].startMs);
        const lastMs = Math.min(row.interval[1] - 1, bounds[bounds.length - 1].endMs - 1);
        if (lastMs >= firstMs) {
          const firstIndex = dayIndexAt(bounds, firstMs);
          const lastIndex = dayIndexAt(bounds, lastMs);
          for (let index = firstIndex; index >= 0 && index <= lastIndex; index += 1) {
            if (days[index] !== row.day) addByDay(maps.partsByDay, days[index], row);
          }
        }
      }
      { const pause = tick(); if (pause) await pause; }
    }
    const answeredLineIds = [];
    for (const wait of fact.waits) {
      if (wait.how === "answered" && !answeredLineIds.includes(wait.line_id)) answeredLineIds.push(wait.line_id);
    }
    const callRow = {
      fact,
      day: fact.endedMs === null ? null : dayAt(fact.endedMs),
      agents,
      waitLineIds,
      answeredLineIds,
      handleSeconds: fact.handleSeconds,
      atMs: fact.endedMs ?? null,
    };
    maps.calls.push(callRow);
    addByDay(maps.callsByDay, callRow.day, callRow);
    for (const agentId of agents) addTo(maps.callsByPerson, agentId, callRow);
    for (const lineId of waitLineIds) addTo(maps.callsByLine, lineId, callRow);
    for (const lineId of answeredLineIds) {
      if (!waitLineIds.includes(lineId)) addTo(maps.callsByLine, lineId, callRow);
    }
    { const pause = tick(); if (pause) await pause; }
  }
  return maps;
}
export async function reportMaps(facts, range, shifts, tick) {
  const maps = await buildRows(facts, {
    zone: range.zone,
    days: range.days,
    bounds: range.bounds,
    tick,
  });
  const workingDays = await workingDaysFor({
    partsByPerson: maps.partsByPerson,
    shifts,
    days: range.days,
    bounds: range.bounds,
    zone: range.zone,
    nowMs: range.nowMs,
    tick,
  });
  return { maps, workingDays };
}
const normalizeRole = (role) =>
  ["owner", "brought_in", "joined_out_loud"].includes(role) ? role : null;

function callerFor(callerNames, callId) {
  return callerNames && Object.hasOwn(callerNames, callId) ? callerNames[callId] : null;
}

function rowBase(fact, options, { part = null, at = null, lineName = null } = {}) {
  return {
    callId: fact.id,
    partId: part?.id ?? null,
    at: at ?? fact.ended_at ?? null,
    startedAt: fact.created_at ?? fact.connected_at ?? fact.ended_at ?? null,
    callerName: callerFor(options.callerNames, fact.id),
    lineName: lineName ?? lineNameForFact(fact, options.lines),
    agentName: part ? partDisplayName(part, options.people) : null,
    role: normalizeRole(part?.role),
    waitSeconds: null,
    handleSeconds: fact.handleSeconds,
    wrapSeconds: part ? wrapOf(part, fact).seconds : null,
    outcome: part ? textOf(part.outcome) : null,
    finalResult: fact.final_result,
  };
}

export function waitRow(fact, wait, options) {
  const row = rowBase(fact, options, {
    part: answererFor(fact, wait),
    at: wait.ended_at ?? fact.ended_at,
    lineName: waitLineName(wait, options.lines),
  });
  row.waitSeconds = secondsBetween(wait.enteredMs, wait.endedMs);
  return row;
}

export function partRow(fact, part, options) {
  return {
    ...rowBase(fact, options, { part, at: part.ended_at ?? fact.ended_at }),
    handleSeconds: partHandleSeconds(part, fact),
  };
}

export function callRow(fact, options) {
  return rowBase(fact, options, {
    part: resultPart(fact),
    at: fact.ended_at,
  });
}

export function handleWaitFor(fact, scope) {
  return scope.kind === "line"
    ? fact.waits.find((wait) => wait.line_id === scope.id && wait.how === "answered")
    : fact.waits.find((wait) => wait.how === "answered");
}

export function callHandleRow(fact, options) {
  const wait = handleWaitFor(fact, options.scope);
  const answerer = answererFor(fact, wait);
  const row = waitRow(fact, wait, options);
  row.partId = answerer?.id ?? null;
  row.agentName = answerer ? partDisplayName(answerer, options.people) : null;
  row.role = normalizeRole(answerer?.role);
  row.at = fact.ended_at ?? row.at;
  row.wrapSeconds = answerer ? wrapOf(answerer, fact).seconds : null;
  row.outcome = answerer ? textOf(answerer.outcome) : null;
  return row;
}
