import test from "node:test";
import assert from "node:assert/strict";
import {
  REPORT_GOAL_SECONDS,
  REPORT_ZONE,
  addDays,
  dayBoundsMs,
  localDay,
  periodRange,
} from "../lib/reports/days.mjs";
import { mergeFacts } from "../lib/reports/rows.mjs";
import { partSecondsOnDay, workingSeconds } from "../lib/reports/working.mjs";
import { callsReport, exportReport, summaryReport } from "../lib/reports/measures.mjs";
import { buildDay } from "../lib/reports/api.mjs";
import { finalResult } from "../lib/transfers.mjs";
import { callFacts } from "../lib/history/facts.mjs";

// All local times below are America/New_York on 2026-12-24 (EST, UTC-5).
const utc = (iso) => new Date(iso).toISOString();
const dec24 = (h, m, s = 0) => new Date(Date.UTC(2026, 11, 24, h + 5, m, s)).toISOString();
const dec25 = (h, m, s = 0) => new Date(Date.UTC(2026, 11, 25, h + 5, m, s)).toISOString();

const part = (id, agent_id, name, role, started_at, ended_at, outcome, recorded_at) => ({
  id,
  agent_id,
  name,
  role,
  started_at,
  ended_at,
  outcome: outcome ?? null,
  recorded_at: recorded_at ?? null,
});

const wait = (line_id, line_name, entered_at, ended_at, how) => ({
  line_id,
  line_name,
  entered_at,
  ended_at,
  how,
});

function workedExample() {
  return [
    {
      id: "c1",
      created_at: dec24(9, 0, 0),
      connected_at: dec24(9, 0, 18),
      live_at: dec24(9, 0, 18),
      ended_at: dec24(9, 7, 24),
      direction: "inbound",
      line_id: "intake",
      callback_id: null,
      waits: [wait("intake", "Intake", dec24(9, 0, 0), dec24(9, 0, 18), "answered")],
      parts: [
        part("p_c1_maya", "maya", "Maya", "owner", dec24(9, 0, 18), dec24(9, 3, 24), "Passed to Luis", dec24(9, 3, 40)),
        part("p_c1_luis", "luis", "Luis", "owner", dec24(9, 3, 24), dec24(9, 7, 24), "Resolved", dec24(9, 7, 59)),
      ],
      final_result: "Resolved",
    },
    {
      id: "c2",
      created_at: dec24(10, 0, 0),
      connected_at: dec24(10, 10, 20),
      live_at: dec24(10, 10, 20),
      ended_at: dec24(10, 15, 20),
      direction: "inbound",
      line_id: "triage",
      callback_id: null,
      waits: [
        wait("intake", "Intake", dec24(10, 0, 0), dec24(10, 10, 0), "moved_on"),
        wait("triage", "Triage", dec24(10, 10, 0), dec24(10, 10, 20), "answered"),
      ],
      parts: [
        part("p_c2_priya", "priya", "Priya", "owner", dec24(10, 10, 20), dec24(10, 15, 20), "Referral sent", dec24(10, 15, 50)),
      ],
      final_result: "Referral sent",
    },
    {
      id: "c3",
      created_at: dec24(11, 0, 0),
      connected_at: dec24(11, 5, 14),
      live_at: dec24(11, 5, 14),
      ended_at: dec24(11, 8, 14),
      direction: "outbound",
      line_id: "triage",
      callback_id: "cb3",
      waits: [wait("triage", "Triage", dec24(11, 0, 0), dec24(11, 0, 12), "callback_asked")],
      parts: [
        part("p_c3_priya", "priya", "Priya", "owner", dec24(11, 5, 14), dec24(11, 8, 14), "Resolved", dec24(11, 8, 34)),
      ],
      final_result: "Resolved",
    },
    {
      id: "c4",
      created_at: dec24(13, 0, 0),
      connected_at: dec24(13, 0, 10),
      live_at: dec24(13, 0, 10),
      ended_at: dec24(13, 6, 10),
      direction: "inbound",
      line_id: "intake",
      callback_id: null,
      waits: [wait("intake", "Intake", dec24(13, 0, 0), dec24(13, 0, 10), "answered")],
      parts: [
        part("p_c4_maya", "maya", "Maya", "owner", dec24(13, 0, 10), dec24(13, 6, 10), "Resolved", dec24(13, 6, 45)),
        part("p_c4_luis", "luis", "Luis", "brought_in", dec24(13, 2, 10), dec24(13, 4, 0), "Joined to help", dec24(13, 4, 25)),
        part("p_c4_priya", "priya", "Priya", "joined_out_loud", dec24(13, 3, 0), dec24(13, 4, 30), "Joined to help", dec24(13, 4, 50)),
      ],
      final_result: "Resolved",
    },
    {
      id: "c5",
      created_at: dec24(15, 0, 0),
      connected_at: null,
      live_at: null,
      ended_at: dec24(15, 0, 40),
      direction: "inbound",
      line_id: "triage",
      callback_id: null,
      waits: [wait("triage", "Triage", dec24(15, 0, 0), dec24(15, 0, 40), "abandoned")],
      parts: [],
      final_result: "Not recorded",
    },
  ];
}

const MAYA_DAY = [
  { agent_id: "maya", at: dec24(9, 0, 0), working: true },
  { agent_id: "maya", at: dec24(17, 0, 0), working: false },
];
const DAY = "2026-12-24";
const NOW = dec24(18, 0, 0);

test("reports: worked example C1-C5 lines, people, totals, outcomes", async () => {
  const report = await summaryReport({
    facts: workedExample(),
    period: "today",
    now: NOW,
    zone: REPORT_ZONE,
    goalSeconds: REPORT_GOAL_SECONDS,
    shifts: MAYA_DAY,
  });
  assert.equal(report.period, "today");
  assert.equal(report.from, DAY);
  assert.equal(report.to, DAY);
  assert.equal(report.zone, "America/New_York");
  assert.equal(report.goalSeconds, 30);
  assert.equal(typeof report.asOf, "string");
  assert.equal(report.calls, 5);

  const intake = report.lines.find((line) => line.id === "intake");
  assert.deepEqual(intake, {
    id: "intake",
    name: "Intake",
    offered: 3,
    answered: 2,
    abandoned: 0,
    movedOn: 1,
    callbacks: 0,
    abandonedPct: 0,
    inGoalPct: 100,
    averageWait: 14,
    averageHandle: 393,
  });
  const triage = report.lines.find((line) => line.id === "triage");
  assert.deepEqual(triage, {
    id: "triage",
    name: "Triage",
    offered: 3,
    answered: 1,
    abandoned: 1,
    movedOn: 0,
    callbacks: 1,
    abandonedPct: 33.3,
    inGoalPct: 100,
    averageWait: 20,
    averageHandle: 300,
  });
  assert.deepEqual(report.lineTotal, {
    offered: 6,
    answered: 3,
    abandoned: 1,
    movedOn: 1,
    callbacks: 1,
    abandonedPct: 16.7,
    inGoalPct: 100,
    averageWait: 16,
    averageHandle: 362,
  });

  const maya = report.people.find((person) => person.id === "maya");
  assert.deepEqual(maya, {
    id: "maya",
    name: "Maya",
    calls: 2,
    parts: 2,
    averageHandle: 273,
    averageWrap: 26,
    timeOnCallsPct: 1.9,
  });
  const luis = report.people.find((person) => person.id === "luis");
  assert.deepEqual(luis, {
    id: "luis",
    name: "Luis",
    calls: 2,
    parts: 2,
    averageHandle: 175,
    averageWrap: 30,
    timeOnCallsPct: null,
  });
  const priya = report.people.find((person) => person.id === "priya");
  assert.deepEqual(priya, {
    id: "priya",
    name: "Priya",
    calls: 3,
    parts: 3,
    averageHandle: 190,
    averageWrap: 23,
    timeOnCallsPct: null,
  });

  assert.equal(report.outcomes.find((row) => row.name === "Resolved").count, 3);
  assert.equal(report.outcomes.find((row) => row.name === "Referral sent").count, 1);
  assert.equal(report.outcomes.find((row) => row.name === "Not recorded").count, 1);
});

test("reports: period ranges, local days and DST day bounds", async () => {
  assert.equal(localDay(dec25(0, 30), REPORT_ZONE), "2026-12-25");
  assert.equal(localDay(utc("2026-12-25T04:59:59.000Z"), REPORT_ZONE), "2026-12-24");
  assert.equal(localDay(utc("2026-12-25T05:00:00.000Z"), REPORT_ZONE), "2026-12-25");
  assert.equal(addDays("2026-12-24", 1), "2026-12-25");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  const spring = dayBoundsMs("2026-03-08", "America/New_York");
  assert.equal((spring.endMs - spring.startMs) / 3600000, 23);
  const fall = dayBoundsMs("2026-11-01", "America/New_York");
  assert.equal((fall.endMs - fall.startMs) / 3600000, 25);
  const today = periodRange("today", Date.parse(dec24(12, 0)), REPORT_ZONE);
  assert.deepEqual(today.days, ["2026-12-24"]);
  const week = periodRange("7d", Date.parse(dec24(12, 0)), REPORT_ZONE);
  assert.equal(week.from, "2026-12-18");
  assert.equal(week.to, "2026-12-24");
  assert.equal(week.days.length, 7);
  const month = periodRange("30d", Date.parse(dec24(12, 0)), REPORT_ZONE);
  assert.equal(month.days.length, 30);
  assert.equal(month.from, "2026-11-25");
  assert.throws(() => periodRange("90d", Date.now(), REPORT_ZONE), (error) => error.status === 400);
});

test("reports: finalResult last ended, owner wins tie; same person twice calls 1 parts 2", async () => {
  const parts = [
    part("a", "maya", "Maya", "owner", dec24(9, 0), dec24(9, 1), "First", dec24(9, 1)),
    part("b", "luis", "Luis", "owner", dec24(9, 0), dec24(9, 1), "Second", dec24(9, 1)),
  ];
  assert.equal(finalResult({ state: "ended", agent_id: "maya", parts }), "First");
  assert.equal(finalResult({ state: "ended", agent_id: "luis", parts }), "Second");
  assert.equal(finalResult({ state: "ended", agent_id: "maya", parts: [parts[0], { ...parts[0], ended_at: dec24(9, 2), outcome: null }] }), "Not recorded");
  const fact = {
    i: undefined,
    id: "twice",
    created_at: dec24(9, 0),
    connected_at: dec24(9, 0),
    live_at: dec24(9, 0),
    ended_at: dec24(9, 10),
    direction: "inbound",
    line_id: "intake",
    waits: [wait("intake", "Intake", dec24(9, 0), dec24(9, 0), "answered")],
    parts: [
      part("t1", "maya", "Maya", "owner", dec24(9, 0), dec24(9, 3), "Passed to Luis", dec24(9, 3)),
      part("t2", "maya", "Maya", "brought_in", dec24(9, 4), dec24(9, 10), "Resolved", dec24(9, 10)),
    ],
    final_result: "Resolved",
  };
  const report = await summaryReport({ facts: [fact], period: "today", now: NOW, shifts: MAYA_DAY });
  const maya = report.people.find((row) => row.id === "maya");
  assert.equal(maya.calls, 1);
  assert.equal(maya.parts, 2);
  assert.equal(maya.averageHandle, 270);
  assert.equal(report.calls, 1);
  const trace = await callsReport({
    facts: [fact],
    period: "today",
    now: NOW,
    measure: "calls",
    scope: "person:maya",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(trace.value, 1);
  assert.equal(trace.totalRows, 1);
  assert.equal(trace.totalCalls, 1);
  assert.equal(trace.rows[0].callId, "twice");
  const handles = await callsReport({
    facts: [fact],
    period: "today",
    now: NOW,
    measure: "averageHandle",
    scope: "person:maya",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(handles.value, 270);
  assert.equal(handles.totalRows, 2);
});

test("reports: time on calls splits at midnight and caps working at now", async () => {
  const callAcross = {
    id: "across",
    created_at: utc("2026-12-25T04:50:00.000Z"),
    connected_at: utc("2026-12-25T04:50:00.000Z"),
    live_at: utc("2026-12-25T04:50:00.000Z"),
    ended_at: utc("2026-12-25T05:20:00.000Z"),
    direction: "inbound",
    line_id: "intake",
    waits: [
      wait("intake", "Intake", utc("2026-12-25T04:50:00.000Z"), utc("2026-12-25T04:50:00.000Z"), "answered"),
    ],
    parts: [
      part("p_across", "maya", "Maya", "owner", utc("2026-12-25T04:50:00.000Z"), utc("2026-12-25T05:20:00.000Z"), "Resolved", utc("2026-12-25T05:20:30.000Z")),
    ],
    final_result: "Resolved",
  };
  const shifts = [
    { agent_id: "maya", at: utc("2026-12-25T04:30:00.000Z"), working: true },
    { agent_id: "maya", at: utc("2026-12-25T05:20:00.000Z"), working: false },
  ];
  assert.equal(partSecondsOnDay(callAcross.parts[0], "2026-12-24", REPORT_ZONE), 600);
  assert.equal(partSecondsOnDay(callAcross.parts[0], "2026-12-25", REPORT_ZONE), 1200);
  assert.equal(workingSeconds(shifts, "maya", "2026-12-24", REPORT_ZONE), 1800);
  assert.equal(workingSeconds(shifts, "maya", "2026-12-25", REPORT_ZONE), 1200);

  const day24 = await summaryReport({
    facts: [callAcross],
    period: "today",
    now: utc("2026-12-25T04:45:00.000Z"), // Dec 24 23:45 New York
    shifts,
  });
  assert.equal(day24.from, "2026-12-24");
  assert.equal(day24.calls, 0);
  const maya24 = day24.people.find((row) => row.id === "maya");
  assert.ok(maya24);
  assert.equal(maya24.calls, 0);
  assert.equal(maya24.parts, 0);
  assert.equal(maya24.averageHandle, null);
  assert.equal(maya24.averageWrap, null);
  assert.equal(maya24.timeOnCallsPct, 33.3);

  const day25 = await summaryReport({
    facts: [callAcross],
    period: "today",
    now: utc("2026-12-25T06:00:00.000Z"), // Dec 25 01:00 New York
    shifts,
  });
  assert.equal(day25.from, "2026-12-25");
  assert.equal(day25.calls, 1);
  const maya25 = day25.people.find((row) => row.id === "maya");
  assert.equal(maya25.calls, 1);
  assert.equal(maya25.parts, 1);
  assert.equal(maya25.averageHandle, 1800);
  assert.equal(maya25.averageWrap, 30);
  assert.equal(maya25.timeOnCallsPct, 100);

  // An open working span on today stops at now, not at midnight.
  const open = [{ agent_id: "maya", at: dec24(9, 0, 0), working: true }];
  assert.equal(workingSeconds(open, "maya", DAY, REPORT_ZONE, { capMs: Date.parse(dec24(11, 0, 0)) }), 7200);
  assert.equal(workingSeconds([], "maya", DAY, REPORT_ZONE), null);
});

test("reports: working time overlaps Available spans with each day's first-to-last activity", async () => {
  const callOn = (id, start, end, recorded) => ({
    id,
    created_at: start,
    connected_at: start,
    live_at: start,
    ended_at: end,
    direction: "inbound",
    line_id: "intake",
    waits: [wait("intake", "Intake", start, end, "answered")],
    parts: [part(`p_${id}`, "maya", "Maya", "owner", start, end, "Resolved", recorded)],
    final_result: "Resolved",
  });
  const day24Call = callOn("c24", dec24(9, 10), dec24(10, 0), dec24(10, 0, 30));
  const day25Call = callOn("c25", dec25(9, 10), dec25(10, 0), dec25(10, 0, 30));
  const day28Call = callOn("c28", new Date(Date.UTC(2026, 11, 28, 14, 10)).toISOString(), new Date(Date.UTC(2026, 11, 28, 15, 0)).toISOString(), new Date(Date.UTC(2026, 11, 28, 15, 0, 30)).toISOString());
  // Available sign-out at 17:00 while status stays Available, then sign-in at 09:00 next morning.
  const signedOut = [
    { agent_id: "maya", at: dec24(9, 0), working: true },
    { agent_id: "maya", at: dec24(17, 0), working: false },
    { agent_id: "maya", at: dec25(9, 0), working: true },
  ];
  const facts = [day24Call, day25Call, day28Call];
  const mayaOn = async (day, shifts, now = Date.parse(dec25(12, 0))) =>
    (await buildDay(facts, day, { shifts, now })).people.find((row) => row.id === "maya");
  assert.equal((await mayaOn("2026-12-24", signedOut)).timeOnCallsPct, 10.4);
  assert.equal((await mayaOn("2026-12-25", signedOut)).timeOnCallsPct, 82.6, "open span capped at last activity 10:00:30, not overnight or now");
  // Forgotten sign-out: Available span stays open from Thursday 09:00 through the weekend.
  const forgottenAvailable = [{ agent_id: "maya", at: dec24(9, 0), working: true }];
  assert.equal((await mayaOn("2026-12-26", forgottenAvailable, Date.parse("2026-12-29T17:00:00Z"))).timeOnCallsPct, null);
  assert.equal((await mayaOn("2026-12-27", forgottenAvailable, Date.parse("2026-12-29T17:00:00Z"))).timeOnCallsPct, null);
  assert.equal((await mayaOn("2026-12-25", forgottenAvailable)).timeOnCallsPct, 99, "first-to-last activity 09:10-10:00:30, never midnight-now");
  // Forgotten weekend Away: Friday's Away closes working, Monday counts from its own activity.
  const weekendAway = [
    { agent_id: "maya", at: dec24(9, 0), working: true },
    { agent_id: "maya", at: dec24(17, 0), working: false },
    { agent_id: "maya", at: new Date(Date.UTC(2026, 11, 28, 14, 0)).toISOString(), working: true },
  ];
  assert.equal((await mayaOn("2026-12-26", weekendAway, Date.parse("2026-12-29T17:00:00Z"))).timeOnCallsPct, null);
  assert.equal((await mayaOn("2026-12-27", weekendAway, Date.parse("2026-12-29T17:00:00Z"))).timeOnCallsPct, null);
  const monday = await mayaOn("2026-12-28", weekendAway, Date.parse("2026-12-29T17:00:00Z"));
  assert.equal(monday.parts, 1);
  assert.equal(monday.timeOnCallsPct, 82.6, "Monday 14:00-15:00:30 = 3630 s, part 3000 s");
});

test("reports: late outcome save keeps call end day, marks final result, >24h wrap excluded", async () => {
  const facts = workedExample();
  const c1 = facts[0];
  // Maya saves 26 hours later: final result updates, wrap average excludes her part.
  const late = dec25(11, 3, 24);
  c1.parts = [
    { ...c1.parts[0], recorded_at: late },
    { ...c1.parts[1], recorded_at: late, outcome: "Follow-up needed" },
  ];
  c1.final_result = "Follow-up needed";
  const report = await summaryReport({ facts, period: "today", now: NOW, shifts: MAYA_DAY });
  assert.equal(report.calls, 5);
  assert.equal(report.outcomes.find((row) => row.name === "Follow-up needed").count, 1);
  const ma = report.people.find((row) => row.id === "maya");
  // C1 Maya wrap is >24h so only C4 wrap (35s) is averaged; handle still includes C1.
  assert.equal(ma.averageWrap, 35);
  assert.equal(ma.parts, 2);
  const wrapTrace = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "averageWrap",
    scope: "person:maya",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(wrapTrace.value, 35);
  assert.equal(wrapTrace.totalRows, 1);
  assert.equal(wrapTrace.rows[0].partId, "p_c4_maya");

  // A next-day save within 24h still counts in the wrap average.
  const facts2 = workedExample();
  const c2 = facts2[0];
  c2.parts = [
    { ...c2.parts[0], recorded_at: dec25(0, 30, 0) }, // 15h26m36s after part end
    c2.parts[1],
  ];
  const early = await summaryReport({ facts: facts2, period: "today", now: NOW, shifts: MAYA_DAY });
  assert.equal(early.people.find((row) => row.id === "maya").averageWrap, 27816);
  assert.equal(early.calls, 5);
});

test("reports: trace returns fixed fields, newest first, paginates 50, and never holds caller names by default", async () => {
  const facts = workedExample();
  const answered = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "answered",
    scope: "line:intake",
    page: 1,
    shifts: MAYA_DAY,
    callerNames: { c1: "Jordan Alvarez", c4: "Taylor Reed" },
  });
  assert.equal(answered.measure, "answered");
  assert.equal(answered.scope, "line:intake");
  assert.equal(answered.scopeName, "Intake");
  assert.equal(answered.value, 2);
  assert.equal(answered.totalRows, 2);
  assert.equal(answered.totalCalls, 2);
  assert.equal(answered.pageSize, 50);
  assert.equal(answered.page, 1);
  assert.equal(answered.pages, 1);
  assert.deepEqual(answered.rows.map((row) => row.callId), ["c4", "c1"]);
  assert.deepEqual(answered.rows[0], {
    callId: "c4",
    partId: "p_c4_maya",
    at: dec24(13, 0, 10),
    startedAt: dec24(13, 0, 0),
    callerName: "Taylor Reed",
    lineName: "Intake",
    agentName: "Maya",
    role: "owner",
    waitSeconds: 10,
    handleSeconds: 360,
    wrapSeconds: 35,
    outcome: "Resolved",
    finalResult: "Resolved",
  });
  const noNames = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "answered",
    scope: "line:intake",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(noNames.rows[0].callerName, null);

  const wait = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "averageWait",
    scope: "line:intake",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(wait.value, 14);
  assert.equal(wait.totalRows, 2);
  const goal = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "inGoal",
    scope: "line:intake",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(goal.value, 100);
  assert.deepEqual(goal.rows.map((row) => row.callId), ["c4", "c1"]);
  const handle = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "averageHandle",
    scope: "line:intake",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(handle.value, 393);
  assert.deepEqual(handle.rows.map((row) => [row.callId, row.handleSeconds]), [["c4", 360], ["c1", 426]]);
  const personCalls = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "calls",
    scope: "person:priya",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(personCalls.value, 3);
  assert.deepEqual(personCalls.rows.map((row) => row.callId), ["c4", "c3", "c2"]);
  const personWrap = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "averageWrap",
    scope: "person:maya",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(personWrap.value, 26);
  assert.deepEqual(personWrap.rows.map((row) => row.partId).sort(), ["p_c1_maya", "p_c4_maya"]);
  const time = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "timeOnCalls",
    scope: "person:maya",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(time.value, 1.9);
  assert.equal(time.totalRows, 2);
  const outcome = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "outcome:Resolved",
    scope: "all",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(outcome.value, 3);
  assert.deepEqual(outcome.rows.map((row) => row.callId), ["c4", "c3", "c1"]);
  const allCalls = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "calls",
    scope: "all",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(allCalls.value, 5);
  assert.deepEqual(allCalls.rows.map((row) => row.callId), ["c5", "c4", "c3", "c2", "c1"]);
});

test("reports: trace paginates 50 rows and rejects invalid period, measure, scope and page", async () => {
  const facts = [];
  const base = Date.parse(dec24(9, 0, 0));
  for (let index = 0; index < 55; index += 1) {
    const at = new Date(base + index * 1000).toISOString();
    facts.push({
      id: `bulk_${String(index).padStart(2, "0")}`,
      created_at: at,
      connected_at: at,
      live_at: at,
      ended_at: new Date(base + 600000 + index * 1000).toISOString(),
      direction: "inbound",
      line_id: "intake",
      waits: [wait("intake", "Intake", at, at, "answered")],
      parts: [part(`p_bulk_${index}`, "maya", "Maya", "owner", at, new Date(base + 600000 + index * 1000).toISOString(), "Resolved", new Date(base + 600000 + index * 1000).toISOString())],
      final_result: "Resolved",
    });
  }
  const page1 = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "answered",
    scope: "line:intake",
    page: 1,
  });
  assert.equal(page1.totalRows, 55);
  assert.equal(page1.pages, 2);
  assert.equal(page1.rows.length, 50);
  assert.equal(page1.rows[0].callId, "bulk_54");
  const page2 = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "answered",
    scope: "line:intake",
    page: 2,
  });
  assert.equal(page2.rows.length, 5);
  assert.equal(page2.rows.at(-1).callId, "bulk_00");
  const page3 = await callsReport({
    facts,
    period: "today",
    now: NOW,
    measure: "answered",
    scope: "line:intake",
    page: 3,
  });
  assert.deepEqual(page3.rows, []);

  const bad = (options) =>
    assert.rejects(
      () => callsReport({ facts, period: "today", now: NOW, measure: "answered", scope: "all", page: 1, ...options }),
      (error) => error.status === 400,
    );
  await bad({ period: "90d" });
  await bad({ measure: "nope" });
  await bad({ scope: "team:alpha" });
  await bad({ page: 0 });
  await bad({ page: "abc" });
  await bad({ measure: "outcome:" });
});

test("reports: mergeFacts keeps one row per call with newer winning", async () => {
  const older = { ...workedExample()[0], final_result: "Old" };
  const newer = { ...older, ended_at: dec24(9, 8, 0), final_result: "New" };
  const merged = await mergeFacts([older, newer]);
  assert.equal(merged.length, 1);
  assert.equal(merged[0].final_result, "New");
  const storedNewer = { ...newer, final_result: "StoredNewer" };
  assert.equal((await mergeFacts([older, storedNewer]))[0].final_result, "StoredNewer");
  assert.equal((await mergeFacts([older, workedExample()[1]]))[0].id, "c1");
});

test("reports: answered, sent back to a line and answered again keeps first live for handle time", async () => {
  const fact = callFacts({
    id: "back_to_line",
    direction: "inbound",
    created_at: dec24(9, 0, 0),
    connected_at: dec24(9, 5, 10),
    ended_at: dec24(9, 8, 0),
    queue_id: "intake",
    disposition: "Resolved",
    waits: [
      wait("intake", "Intake", dec24(9, 0, 0), dec24(9, 0, 10), "answered"),
      wait("intake", "Intake", dec24(9, 2, 0), dec24(9, 5, 10), "answered"),
    ],
    parts: [
      part("p_back_1", "maya", "Maya", "owner", dec24(9, 0, 10), dec24(9, 2, 0), "Sent back", dec24(9, 2, 10)),
      part("p_back_2", "luis", "Luis", "owner", dec24(9, 5, 10), dec24(9, 8, 0), "Resolved", dec24(9, 8, 20)),
    ],
  });
  assert.equal(fact.live_at, dec24(9, 0, 10));
  const report = await summaryReport({ facts: [fact], period: "today", now: NOW, shifts: MAYA_DAY });
  const line = report.lines.find((row) => row.id === "intake");
  assert.equal(line.averageHandle, 470);
  const list = await callsReport({
    facts: [fact],
    period: "today",
    now: NOW,
    measure: "averageHandle",
    scope: "line:intake",
    page: 1,
    shifts: MAYA_DAY,
  });
  assert.equal(list.value, 470);
  assert.equal(list.rows[0].handleSeconds, 470);
});

test("reports: names use saved name, then today's name, then Removed line or person; never ids", async () => {
  const named = {
    id: "named",
    created_at: dec24(9, 0, 0),
    connected_at: dec24(9, 0, 10),
    live_at: dec24(9, 0, 10),
    ended_at: dec24(9, 1, 0),
    direction: "inbound",
    line_id: "line_a",
    waits: [wait("line_a", null, dec24(9, 0, 0), dec24(9, 0, 10), "answered")],
    parts: [part("p_named", "agent_x", null, "owner", dec24(9, 0, 10), dec24(9, 1, 0), "Resolved", dec24(9, 1, 10))],
    final_result: "Resolved",
  };
  const saved = {
    ...named,
    id: "saved",
    line_id: "line_b",
    waits: [wait("line_b", "Saved Line", dec24(9, 0, 0), dec24(9, 0, 10), "answered")],
    parts: [part("p_saved", "agent_x", "Saved Person", "owner", dec24(9, 0, 10), dec24(9, 1, 0), "Resolved", dec24(9, 1, 10))],
  };
  const report = await summaryReport({
    facts: [named, saved],
    lines: { line_a: "Today Line" },
    people: { agent_x: "Today Person" },
    period: "today",
    now: NOW,
  });
  assert.equal(report.lines.find((row) => row.id === "line_a").name, "Today Line");
  assert.equal(report.lines.find((row) => row.id === "line_b").name, "Saved Line");
  assert.equal(report.people.find((row) => row.id === "agent_x").name, "Saved Person");
  const namedOnly = await summaryReport({
    facts: [named],
    lines: { line_a: "Today Line" },
    people: { agent_x: "Today Person" },
    period: "today",
    now: NOW,
  });
  assert.equal(namedOnly.people[0].name, "Today Person");
  const list = await callsReport({
    facts: [named],
    lines: {},
    people: {},
    period: "today",
    now: NOW,
    measure: "answered",
    scope: "all",
    page: 1,
  });
  assert.equal(list.rows[0].lineName, "Removed line");
  assert.equal(list.rows[0].agentName, "Removed person");
  assert.equal(list.scopeName, "All calls");
  const lineScope = await callsReport({
    facts: [named],
    period: "today",
    now: NOW,
    measure: "answered",
    scope: "line:line_a",
    page: 1,
  });
  assert.equal(lineScope.scopeName, "Removed line");
  const personScope = await callsReport({
    facts: [named],
    period: "today",
    now: NOW,
    measure: "calls",
    scope: "person:agent_x",
    page: 1,
  });
  assert.equal(personScope.scopeName, "Removed person");
  const unknown = {
    ...named,
    id: "unknown",
    line_id: "line_z",
    waits: [wait("line_z", null, dec24(9, 0, 0), dec24(9, 0, 10), "answered")],
    parts: [part("p_unknown", "agent_z", null, "owner", dec24(9, 0, 10), dec24(9, 1, 0), "Resolved", dec24(9, 1, 10))],
  };
  const csv = await exportReport({
    facts: [named, saved, unknown],
    lines: { line_a: "Today Line" },
    people: { agent_x: "Today Person" },
    period: "today",
    now: NOW,
  });
  assert.ok(csv.includes("Removed line"));
  assert.ok(csv.includes("Removed person"));
  assert.ok(csv.includes("Today Line"));
  assert.ok(csv.includes("Saved Line"));
  assert.ok(csv.includes("Saved Person"));
  const csvToday = await exportReport({
    facts: [named],
    lines: { line_a: "Today Line" },
    people: { agent_x: "Today Person" },
    period: "today",
    now: NOW,
  });
  assert.ok(csvToday.includes("Today Person"));
  assert.equal(csvToday.includes("agent_x"), false);
  assert.equal(csv.includes("line_a"), false);
  assert.equal(csv.includes("line_b"), false);
  assert.equal(csv.includes("line_z"), false);
  assert.equal(csv.includes("agent_x"), false);
  assert.equal(csv.includes("agent_z"), false);
});

test("reports: export CSV has both tables, outcomes, one block per day, no caller names or numbers, formula guard", async () => {
  const facts = workedExample();
  facts[0].parts[0].name = "=CMD()";
  facts[3].parts[0].name = "=CMD()";
  const csv = await exportReport({
    facts,
    period: "today",
    now: NOW,
    zone: REPORT_ZONE,
    goalSeconds: REPORT_GOAL_SECONDS,
    shifts: MAYA_DAY,
  });
  assert.ok(csv.includes("By line"));
  assert.ok(csv.includes("By person"));
  assert.ok(csv.includes("Outcomes"));
  assert.ok(csv.includes("Day 2026-12-24"));
  assert.ok(csv.includes("'=CMD()"), "formula guard prefixes dangerous names");
  assert.ok(csv.includes("Resolved,3"));
  assert.ok(csv.includes("33.3"));
  assert.ok(csv.includes("1.9"));
  assert.equal(/\+1555\d{6}/.test(csv), false);
  assert.equal(csv.includes("Jordan"), false);
  assert.equal(csv.includes("Private notes"), false);

  const tomorrow = { ...workedExample()[1], id: "c_tomorrow", created_at: dec25(9, 0), connected_at: dec25(9, 0, 10), live_at: dec25(9, 0, 10), ended_at: dec25(9, 5, 0), waits: [wait("intake", "Intake", dec25(9, 0), dec25(9, 0, 10), "answered")], parts: [part("p_tomorrow", "maya", "Maya", "owner", dec25(9, 0, 10), dec25(9, 5, 0), "Resolved", dec25(9, 5, 10))], final_result: "Resolved" };
  const week = await exportReport({
    facts: [facts[0], tomorrow],
    period: "7d",
    now: Date.parse(dec25(12, 0)),
    zone: REPORT_ZONE,
    goalSeconds: REPORT_GOAL_SECONDS,
    shifts: MAYA_DAY,
  });
  assert.ok(week.includes("Day 2026-12-24"));
  assert.ok(week.includes("Day 2026-12-25"));
  assert.ok(week.includes("Total"));
});
