import test from "node:test";
import assert from "node:assert/strict";
import {
  REPORT_GOAL_SECONDS,
  REPORT_ZONE,
  addDays,
  dayBoundsMs,
  localDay,
} from "../lib/reports/days.mjs";
import {
  callsReport,
  summaryReport,
} from "../lib/reports/measures.mjs";
import { finalResult } from "../lib/transfers.mjs";

const iso = (ms) => new Date(ms).toISOString();
const pct = (n, d) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null);

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function slowCount(facts, day, zone, goalSeconds) {
  const bounds = dayBoundsMs(day, zone);
  const inDay = (ms) => ms !== null && localDay(ms, zone) === day;
  const lines = new Map();
  const people = new Map();
  const outcomes = new Map();
  let calls = 0;
  const goalMs = goalSeconds * 1000;
  const lineStat = (id, name) => {
    if (!lines.has(id)) {
      lines.set(id, {
        id,
        name: name ?? id,
        offered: 0,
        answered: 0,
        abandoned: 0,
        movedOn: 0,
        callbacks: 0,
        inGoal: 0,
        waitSum: 0,
        waitCount: 0,
        handles: new Map(),
      });
    }
    const row = lines.get(id);
    if (name) row.name = name;
    return row;
  };
  const personStat = (id, name) => {
    if (!people.has(id)) {
      people.set(id, {
        id,
        name: name ?? id,
        callIds: new Set(),
        parts: 0,
        handleSum: 0,
        handleCount: 0,
        wrapSum: 0,
        wrapCount: 0,
        overlap: 0,
        working: 0,
        hasShift: false,
        activity: [],
      });
    }
    const row = people.get(id);
    if (name) row.name = name;
    return row;
  };
  const partOfMs = (part) => [Date.parse(part.started_at), Date.parse(part.ended_at)];

  for (const fact of facts) {
    const ended = Date.parse(fact.ended_at);
    if (inDay(ended)) {
      calls += 1;
      outcomes.set(fact.final_result, (outcomes.get(fact.final_result) ?? 0) + 1);
      const answeredLines = new Set();
      for (const wait of fact.waits) if (wait.how === "answered") answeredLines.add(wait.line_id);
      const firstLive = fact.live_at ? Date.parse(fact.live_at) : null;
      const handleSeconds = Number.isFinite(firstLive) && ended >= firstLive ? Math.round((ended - firstLive) / 1000) : null;
      for (const lineId of answeredLines) {
        const row = lineStat(lineId, null);
        if (handleSeconds !== null && !row.handles.has(fact.id)) row.handles.set(fact.id, handleSeconds);
      }
      const agents = new Set(fact.parts.map((p) => p.agent_id).filter(Boolean));
      for (const agentId of agents) {
        const name = fact.parts.find((p) => p.agent_id === agentId)?.name ?? null;
        personStat(agentId, name).callIds.add(fact.id);
      }
    }
    for (const wait of fact.waits) {
      const end = Date.parse(wait.ended_at);
      const start = Date.parse(wait.entered_at);
      if (!inDay(end)) continue;
      const row = lineStat(wait.line_id, wait.line_name);
      row.offered += 1;
      if (wait.how === "answered") {
        row.answered += 1;
        row.waitSum += Math.round((end - start) / 1000);
        row.waitCount += 1;
        if (end - start <= goalMs) row.inGoal += 1;
      } else if (wait.how === "abandoned") row.abandoned += 1;
      else if (wait.how === "moved_on") row.movedOn += 1;
      else if (wait.how === "callback_asked") row.callbacks += 1;
    }
    for (const part of fact.parts) {
      if (!part.agent_id) continue;
      const row = personStat(part.agent_id, part.name);
      const start = Date.parse(part.started_at);
      const end = Date.parse(part.ended_at);
      if (inDay(end)) {
        row.parts += 1;
        row.handleSum += Math.round((end - start) / 1000);
        row.handleCount += 1;
        const recorded = part.recorded_at ? Date.parse(part.recorded_at) : null;
        if (part.outcome && recorded !== null) {
          const diff = recorded - end;
          if (diff >= 0 && diff <= 24 * 3600 * 1000) {
            row.wrapSum += Math.round(diff / 1000);
            row.wrapCount += 1;
          }
        }
      }
      const overlap = Math.max(0, Math.min(end, bounds.endMs) - Math.max(start, bounds.startMs));
      row.overlap += Math.round(overlap / 1000);
      const aStart = Math.max(start, bounds.startMs);
      const aEnd = Math.min(end, bounds.endMs);
      if (aEnd > aStart) row.activity.push([aStart, aEnd]);
      const recordedAt = part.recorded_at ? Date.parse(part.recorded_at) : null;
      if (part.outcome && recordedAt !== null && inDay(recordedAt)) row.activity.push([recordedAt, recordedAt]);
    }
  }

  const shifts = globalThis.__shiftsByAgent ?? new Map();
  for (const row of people.values()) {
    const spans = shifts.get(row.id) ?? [];
    const known = spans.length > 0;
    for (const [start, end] of spans) {
      for (const at of [start, end]) {
        if (at >= bounds.startMs && at < bounds.endMs) row.activity.push([at, at]);
      }
    }
    let first = Infinity;
    let last = -Infinity;
    for (const [start, end] of row.activity) {
      if (start < first) first = start;
      if (end > last) last = end;
    }
    let workingMs = 0;
    if (known && Number.isFinite(first) && Number.isFinite(last) && last > first) {
      for (const [start, end] of spans) {
        const lower = Math.max(start, bounds.startMs, first);
        const upper = Math.min(end, bounds.endMs, last);
        if (upper > lower) workingMs += upper - lower;
      }
    }
    row.working = Math.round(workingMs / 1000);
    row.hasShift = known;
  }

  const lineRows = [...lines.values()];
  const total = {
    offered: 0, answered: 0, abandoned: 0, movedOn: 0, callbacks: 0, inGoal: 0,
    waitSum: 0, waitCount: 0, handles: new Map(),
  };
  for (const line of lineRows) {
    total.offered += line.offered;
    total.answered += line.answered;
    total.abandoned += line.abandoned;
    total.movedOn += line.movedOn;
    total.callbacks += line.callbacks;
    total.inGoal += line.inGoal;
    total.waitSum += line.waitSum;
    total.waitCount += line.waitCount;
    for (const [id, seconds] of line.handles) if (!total.handles.has(id)) total.handles.set(id, seconds);
  }
  const lineRow = (line) => {
    let handleSum = 0;
    for (const seconds of line.handles.values()) handleSum += seconds;
    const handleCount = line.handles.size;
    return {
      offered: line.offered,
      answered: line.answered,
      abandoned: line.abandoned,
      movedOn: line.movedOn,
      callbacks: line.callbacks,
      abandonedPct: pct(line.abandoned, line.offered),
      inGoalPct: pct(line.inGoal, line.answered),
      averageWait: line.waitCount > 0 ? Math.round(line.waitSum / line.waitCount) : null,
      averageHandle: handleCount > 0 ? Math.round(handleSum / handleCount) : null,
    };
  };
  return {
    calls,
    lines: new Map(lineRows.map((line) => [line.id, { name: line.name, ...lineRow(line) }])),
    lineTotal: lineRow(total),
    people: new Map([...people.values()].map((person) => {
      const raw = person.hasShift && person.working > 0 ? pct(person.overlap, person.working) : null;
      return [person.id, {
        calls: person.callIds.size,
        parts: person.parts,
        averageHandle: person.handleCount > 0 ? Math.round(person.handleSum / person.handleCount) : null,
        averageWrap: person.wrapCount > 0 ? Math.round(person.wrapSum / person.wrapCount) : null,
        timeOnCallsPct: raw === null ? null : Math.min(100, raw),
      }];
    })),
    outcomes: new Map(outcomes),
  };
}

test("reports property: 300 random days match a slow independent count and every number equals its list", async () => {
  const random = rng(20261225);
  const pick = (list) => list[Math.floor(random() * list.length)];
  const int = (min, max) => min + Math.floor(random() * (max - min + 1));
  const agents = [
    ["maya", "Maya"], ["luis", "Luis"], ["priya", "Priya"], ["owen", "Owen"],
  ];
  const lines = [["intake", "Intake"], ["triage", "Triage"], ["referral", "Referral"]];
  const roles = ["owner", "brought_in", "joined_out_loud"];
  const outcomes = ["Resolved", "Passed to Luis", "Joined to help", "Referral sent", "Not recorded"];
  const startDay = "2026-01-05";

  for (let iteration = 0; iteration < 300; iteration += 1) {
    const day = addDays(startDay, iteration);
    const bounds = dayBoundsMs(day, REPORT_ZONE);
    const span = bounds.endMs - bounds.startMs;
    const timeAt = (fraction) => bounds.startMs + Math.floor(span * fraction / 1000) * 1000;
    const facts = [];
    const callCount = int(0, 6);
    const shiftsByAgent = new Map();
    // Closed working spans; some people have none (time on calls blank).
    for (const [agentId] of agents) {
      if (random() < 0.15) continue;
      const spans = [];
      let startFrac = random() * 0.2;
      const count = random() < 0.25 ? 2 : 1;
      for (let k = 0; k < count; k += 1) {
        const start = timeAt(startFrac);
        const endFrac = Math.min(1, startFrac + 0.15 + random() * 0.35);
        const end = timeAt(endFrac);
        if (end > start) spans.push([start, end]);
        startFrac = Math.min(0.95, endFrac + 0.03 + random() * 0.1);
      }
      if (spans.length > 0) shiftsByAgent.set(agentId, spans);
    }
    globalThis.__shiftsByAgent = shiftsByAgent;
    const shifts = [];
    for (const [agentId, spans] of shiftsByAgent) {
      for (const [start, end] of spans) {
        shifts.push({ agent_id: agentId, at: iso(start), working: true });
        shifts.push({ agent_id: agentId, at: iso(end), working: false });
      }
    }

    for (let c = 0; c < callCount; c += 1) {
      const id = `r${iteration}_c${c}`;
      const parts = [];
      const waits = [];
      let cursor = 0.05 + random() * 0.5;
      let liveAt = null;
      const hasWaits = random() < 0.85;
      if (hasWaits) {
        const line = pick(lines);
        const entered = timeAt(cursor);
        const waitKind = pick(["answered", "answered", "answered", "abandoned", "callback_asked"]);
        const waitEnd = timeAt(Math.min(0.95, cursor + 0.01 + random() * 0.12));
        waits.push({
          line_id: line[0], line_name: line[1],
          entered_at: iso(entered), ended_at: iso(waitEnd),
          how: waitKind,
        });
        if (random() < 0.3) {
          // Overflow: first line moved_on, second line answered.
          waits[0].how = "moved_on";
          const line2 = pick(lines);
          const entered2 = waitEnd;
          const ended2 = timeAt(Math.min(0.97, cursor + 0.05 + random() * 0.15));
          if (ended2 > entered2) {
            waits.push({
              line_id: line2[0], line_name: line2[1],
              entered_at: iso(entered2), ended_at: iso(ended2), how: "answered",
            });
            liveAt = ended2;
            cursor = (ended2 - bounds.startMs) / span;
          }
        } else if (waitKind === "answered") {
          liveAt = waitEnd;
          cursor = (waitEnd - bounds.startMs) / span;
        }
      }
      const partCount = liveAt !== null ? int(1, 3) : 0;
      let partCursor = liveAt;
      const chosen = [];
      if (Math.random() < 0 && false) chosen.push(null);
      for (let p = 0; p < partCount; p += 1) {
        const agent = pick(agents);
        const maxStart = bounds.endMs - 5000;
        const start = p === 0 ? partCursor : Math.min(maxStart, partCursor + int(0, 30) * 1000);
        const end = Math.min(bounds.endMs - 1000, start + int(1, 180) * 1000);
        if (end <= start) break;
        const outcome = random() < 0.2 ? null : pick(outcomes);
        let recorded = null;
        if (outcome) {
          const roll = random();
          if (roll < 0.75) recorded = iso(end + int(0, 60) * 1000);
          else if (roll < 0.9) recorded = iso(end + 25 * 3600 * 1000);
        }
        parts.push({
          id: `${id}_p${p}`,
          agent_id: agent[0],
          name: agent[1],
          role: p === 0 ? "owner" : pick(roles),
          started_at: iso(start),
          ended_at: iso(end),
          outcome,
          recorded_at: recorded,
        });
        chosen.push(agent[0]);
        partCursor = end;
        if (random() < 0.5) break;
      }
      const endedMs = Math.max(
        bounds.startMs + 1000,
        Math.min(bounds.endMs - 1000, partCursor ?? timeAt(0.1 + random() * 0.8)),
      );
      let connectedAt = null;
      if (waits.length > 0 && waits[waits.length - 1].how === "answered") {
        connectedAt = waits[waits.length - 1].ended_at;
      } else if (parts.length > 0) {
        connectedAt = parts[0].started_at;
      }
      const partStarts = parts.map((p) => p.started_at).filter(Boolean).sort();
      const fact = {
        id,
        created_at: iso(Math.max(bounds.startMs, Date.parse(waits[0]?.entered_at ?? iso(endedMs - 1000)) - 1000)),
        connected_at: connectedAt,
        live_at: partStarts[0] ?? connectedAt,
        ended_at: iso(endedMs),
        direction: random() < 0.2 ? "outbound" : "inbound",
        line_id: waits[0]?.line_id ?? null,
        callback_id: waits.some((w) => w.how === "callback_asked") ? `cb_${c}` : null,
        waits,
        parts,
        final_result: "pending",
      };
      fact.final_result = finalResult({ state: "ended", agent_id: parts.find((p) => p.role === "owner")?.agent_id ?? null, parts }) ?? "Not recorded";
      facts.push(fact);
    }

    const now = bounds.endMs - 1000;
    const summary = await summaryReport({
      facts,
      period: "today",
      now,
      zone: REPORT_ZONE,
      goalSeconds: REPORT_GOAL_SECONDS,
      shifts,
    });
    const expected = slowCount(facts, day, REPORT_ZONE, REPORT_GOAL_SECONDS);
    assert.equal(summary.from, day);
    assert.equal(summary.calls, expected.calls, `day ${day} calls`);
    assert.equal(summary.lines.length, expected.lines.size, `day ${day} line count`);
    for (const line of summary.lines) {
      const want = expected.lines.get(line.id);
      assert.ok(want, `day ${day} line ${line.id}`);
      for (const field of ["offered", "answered", "abandoned", "movedOn", "callbacks", "abandonedPct", "inGoalPct", "averageWait", "averageHandle"]) {
        assert.equal(line[field], want[field], `day ${day} line ${line.id} ${field}`);
      }
      assert.equal(line.name, want.name);
    }
    for (const field of ["offered", "answered", "abandoned", "movedOn", "callbacks", "abandonedPct", "inGoalPct", "averageWait", "averageHandle"]) {
      assert.equal(summary.lineTotal[field], expected.lineTotal[field], `day ${day} lineTotal ${field}`);
    }
    assert.equal(summary.people.length, expected.people.size, `day ${day} people count`);
    for (const person of summary.people) {
      const want = expected.people.get(person.id);
      assert.ok(want, `day ${day} person ${person.id}`);
      for (const field of ["calls", "parts", "averageHandle", "averageWrap", "timeOnCallsPct"]) {
        assert.equal(person[field], want[field], `day ${day} person ${person.id} ${field}`);
      }
    }
    const outcomeMap = new Map(summary.outcomes.map((row) => [row.name, row.count]));
    assert.equal(outcomeMap.size, expected.outcomes.size, `day ${day} outcomes size`);
    for (const [name, count] of expected.outcomes) assert.equal(outcomeMap.get(name), count, `day ${day} outcome ${name}`);

    const base = { facts, period: "today", now, zone: REPORT_ZONE, goalSeconds: REPORT_GOAL_SECONDS, shifts };
    const trace = async (measure, scope) => callsReport({ ...base, measure, scope, page: 1 });
    assert.equal((await trace("calls", "all")).value, summary.calls);
    for (const line of summary.lines) {
      for (const [measure, value] of [
        ["offered", line.offered], ["answered", line.answered], ["abandoned", line.abandoned],
        ["movedOn", line.movedOn], ["callbacks", line.callbacks], ["inGoal", line.inGoalPct],
        ["averageWait", line.averageWait], ["averageHandle", line.averageHandle],
      ]) {
        const result = await trace(measure, `line:${line.id}`);
        assert.equal(result.value, value, `day ${day} list line ${line.id} ${measure}`);
        if (value !== null) assert.ok(result.totalRows > 0 || value === 0, `rows exist for ${line.id} ${measure}`);
        if (result.totalRows > 0) assert.ok(result.rows.length <= 50);
      }
    }
    for (const [measure, value] of [
      ["offered", summary.lineTotal.offered], ["answered", summary.lineTotal.answered],
      ["abandoned", summary.lineTotal.abandoned], ["movedOn", summary.lineTotal.movedOn],
      ["callbacks", summary.lineTotal.callbacks], ["inGoal", summary.lineTotal.inGoalPct],
      ["averageWait", summary.lineTotal.averageWait], ["averageHandle", summary.lineTotal.averageHandle],
    ]) {
      const result = await trace(measure, "all");
      assert.equal(result.value, value, `day ${day} list all ${measure}`);
    }
    for (const person of summary.people) {
      for (const [measure, value] of [
        ["calls", person.calls], ["averageHandle", person.averageHandle],
        ["averageWrap", person.averageWrap], ["timeOnCalls", person.timeOnCallsPct],
      ]) {
        const result = await trace(measure, `person:${person.id}`);
        assert.equal(result.value, value, `day ${day} list person ${person.id} ${measure}`);
      }
    }
    for (const row of summary.outcomes) {
      const result = await trace(`outcome:${row.name}`, "all");
      assert.equal(result.value, row.count, `day ${day} outcome list ${row.name}`);
    }
    globalThis.__shiftsByAgent = undefined;
  }
});
