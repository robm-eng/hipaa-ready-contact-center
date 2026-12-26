import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  DEFAULT_PERIOD,
  PERIODS,
  callsUrl,
  createLatest,
  exportUrl,
  formatAsOf,
  formatCount,
  formatDateRange,
  formatDay,
  formatDayTime,
  callHash,
  callRows,
  formatDuration,
  formatPercent,
  listColumns,
  listCountLabel,
  listHeading,
  measureLabel,
  parseReportsHash,
  reportsHash,
  lineChart,
  lineRows,
  missedCalls,
  normalizePeriod,
  outcomeRows,
  personRows,
  roleLabel,
  selectionOf,
  summaryUrl,
  zoneLabel,
} from "../components/reports/view.mjs";

const ZONE = "America/New_York";

const summary = {
  period: "7d",
  from: "2026-12-18",
  to: "2026-12-24",
  zone: ZONE,
  goalSeconds: 30,
  asOf: "2026-12-24T19:14:00.000Z",
  lines: [
    {
      id: "q_intake",
      name: "General Support",
      offered: 214,
      answered: 203,
      abandoned: 4,
      movedOn: 2,
      callbacks: 3,
      abandonedPct: 1.9,
      inGoalPct: 84.2,
      averageWait: 21,
      averageHandle: 276,
    },
    {
      id: "q_triage",
      name: "Tier 2 Triage",
      offered: 76,
      answered: 0,
      abandoned: 0,
      movedOn: 0,
      callbacks: 0,
      abandonedPct: 0,
      inGoalPct: null,
      averageWait: null,
      averageHandle: null,
    },
  ],
  lineTotal: {
    offered: 290,
    answered: 203,
    abandoned: 4,
    movedOn: 2,
    callbacks: 3,
    abandonedPct: 1.4,
    inGoalPct: 84.2,
    averageWait: 21,
    averageHandle: 276,
  },
  people: [
    {
      id: "agt_maya",
      name: "Maya Chen",
      calls: 148,
      parts: 152,
      averageHandle: 252,
      averageWrap: 48,
      timeOnCallsPct: 71,
    },
    {
      id: "agt_luis",
      name: "Luis Ortega",
      calls: 0,
      parts: 0,
      averageHandle: null,
      averageWrap: null,
      timeOnCallsPct: null,
    },
  ],
  outcomes: [
    { name: "Resolved", count: 3 },
    { name: "Not recorded", count: 1 },
  ],
  calls: 5,
};

test("formats times, percents and counts the way the page reads them", () => {
  assert.equal(formatDuration(0), "00:00");
  assert.equal(formatDuration(18), "00:18");
  assert.equal(formatDuration(276), "04:36");
  assert.equal(formatDuration(393), "06:33");
  assert.equal(formatDuration(3600), "1:00:00");
  assert.equal(formatDuration(3876), "1:04:36");
  assert.equal(formatDuration(276.4), "04:36");
  assert.equal(formatDuration(null), "—");
  assert.equal(formatDuration(undefined), "—");
  assert.equal(formatDuration(Number.NaN), "—");

  assert.equal(formatPercent(0), "0%");
  assert.equal(formatPercent(4), "4%", "abandoned percent has no decimal");
  assert.equal(formatPercent(33.3), "33%");
  assert.equal(formatPercent(84.6), "85%");
  assert.equal(formatPercent(100), "100%");
  assert.equal(formatPercent(null), "—");
  assert.equal(formatPercent(undefined), "—");

  assert.equal(formatCount(0), "0");
  assert.equal(formatCount(203), "203");
  assert.equal(formatCount(null), "—");
  assert.equal(formatCount(undefined), "—");
});

test("formats the period dates, zone name, day and finished-calls time in New York", () => {
  assert.equal(formatDateRange("2026-12-18", "2026-12-24"), "Dec 18 to Dec 24");
  assert.equal(formatDateRange("2026-12-24", "2026-12-24"), "Dec 24");
  assert.equal(formatDateRange("2026-12-01", "2026-12-31"), "Dec 1 to Dec 31");
  assert.equal(formatDateRange("", ""), "");
  assert.equal(formatDateRange("bad", "2026-12-24"), "");
  assert.equal(zoneLabel("America/New_York"), "New York time");
  assert.equal(zoneLabel("America/Los_Angeles"), "Los Angeles time");
  assert.equal(zoneLabel(""), "");
  assert.equal(formatAsOf("2026-12-24T19:14:00.000Z", ZONE), "2:14 PM");
  assert.equal(formatAsOf("2026-12-24T19:05:00.000Z", ZONE), "2:05 PM");
  assert.equal(formatAsOf("2026-12-24T05:00:00.000Z", ZONE), "12:00 AM");
  assert.equal(formatAsOf("bad", ZONE), "");
  assert.equal(formatDay("2026-12-23T15:00:00.000Z", ZONE), "Dec 23");
  assert.equal(formatDay("2026-12-24T03:00:00.000Z", ZONE), "Dec 23");
  assert.equal(formatDay("bad", ZONE), "—");
  assert.equal(formatDayTime("2026-12-25T14:42:00.000Z", ZONE), "Dec 25, 9:42 AM");
  assert.equal(formatDayTime("2026-12-24T03:00:00.000Z", ZONE), "Dec 23, 10:00 PM");
  assert.equal(formatDayTime("bad", ZONE), "—");
});

test("period names, valid periods and default", () => {
  assert.equal(DEFAULT_PERIOD, "7d");
  assert.deepEqual(
    PERIODS.map((p) => [p.value, p.label]),
    [
      ["today", "Today"],
      ["7d", "Last 7 days"],
      ["30d", "Last 30 days"],
    ],
  );
  assert.equal(normalizePeriod("today"), "today");
  assert.equal(normalizePeriod("30d"), "30d");
  assert.equal(normalizePeriod("7d"), "7d");
  assert.equal(normalizePeriod("nonsense"), "7d");
});

test("every line number says what it means and what it opens, All lines first", () => {
  const rows = lineRows(summary);
  assert.equal(rows.length, 3);
  assert.equal(rows[0].name, "All lines");
  assert.equal(rows[0].scope, "all");
  assert.equal(rows[1].name, "General Support");
  assert.equal(rows[1].scope, "line:q_intake");
  assert.equal(rows[2].scope, "line:q_triage");
  assert.deepEqual(
    rows[1].cells.map((c) => c.label),
    ["Offered", "Answered", "Abandoned", "In 30s", "Average wait", "Average handle"],
  );

  const answered = rows[1].cells.find((c) => c.measure === "answered");
  assert.deepEqual(
    {
      measure: answered.measure,
      scope: answered.scope,
      scopeName: answered.scopeName,
      label: answered.label,
      text: answered.text,
      openable: answered.openable,
      ariaLabel: answered.ariaLabel,
    },
    {
      measure: "answered",
      scope: "line:q_intake",
      scopeName: "General Support",
      label: "Answered",
      text: "203",
      openable: true,
      ariaLabel: "Answered, General Support, 203",
    },
  );
  const abandoned = rows[1].cells.find((c) => c.measure === "abandoned");
  assert.equal(abandoned.text, "2%");
  assert.equal(abandoned.ariaLabel, "Abandoned, General Support, 2%");
  assert.equal(abandoned.openable, true);
  const inGoal = rows[1].cells.find((c) => c.measure === "inGoal");
  assert.equal(inGoal.text, "84%");
  assert.equal(inGoal.ariaLabel, "In 30s, General Support, 84%");
  const handle = rows[1].cells.find((c) => c.measure === "averageHandle");
  assert.equal(handle.text, "04:36");
  assert.equal(handle.ariaLabel, "Average handle, General Support, 04:36, 4 minutes 36 seconds");
  const wait = rows[1].cells.find((c) => c.measure === "averageWait");
  assert.equal(wait.text, "00:21");
  assert.equal(wait.ariaLabel, "Average wait, General Support, 00:21, 21 seconds");
  const allAnswered = rows[0].cells.find((c) => c.measure === "answered");
  assert.equal(allAnswered.scope, "all");
  assert.equal(allAnswered.scopeName, "All lines");
  assert.equal(allAnswered.ariaLabel, "Answered, All lines, 203");

  const triage = rows[2].cells;
  assert.equal(triage.find((c) => c.measure === "answered").openable, false);
  assert.equal(triage.find((c) => c.measure === "answered").text, "0");
  assert.equal(triage.find((c) => c.measure === "inGoal").openable, false);
  assert.equal(triage.find((c) => c.measure === "inGoal").text, "—");
  assert.equal(triage.find((c) => c.measure === "averageHandle").openable, false);
  assert.equal(triage.find((c) => c.measure === "averageHandle").text, "—");
  assert.equal(triage.find((c) => c.measure === "offered").openable, true);
});

test("every person number opens that person's calls, and zero or dash is plain text", () => {
  const rows = personRows(summary);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].scope, "person:agt_maya");
  assert.deepEqual(
    rows[0].cells.map((c) => c.label),
    ["Calls", "Average handle", "Average wrap-up", "Time on calls"],
  );
  const calls = rows[0].cells.find((c) => c.measure === "calls");
  assert.equal(calls.text, "148");
  assert.equal(calls.openable, true);
  assert.equal(calls.ariaLabel, "Calls, Maya Chen, 148");
  assert.equal(calls.scope, "person:agt_maya");
  const wrap = rows[0].cells.find((c) => c.measure === "averageWrap");
  assert.equal(wrap.text, "00:48");
  assert.equal(wrap.ariaLabel, "Average wrap-up, Maya Chen, 00:48, 48 seconds");
  const time = rows[0].cells.find((c) => c.measure === "timeOnCalls");
  assert.equal(time.text, "71%");
  assert.equal(time.openable, true);
  assert.equal(time.measure, "timeOnCalls");
  assert.equal(time.scope, "person:agt_maya");
  assert.equal(time.ariaLabel, "Time on calls, Maya Chen, 71%");
  const luisTime = rows[1].cells.find((c) => c.measure === "timeOnCalls");
  assert.equal(luisTime.text, "—");
  assert.equal(luisTime.openable, false);
  assert.equal(rows[0].nameOpen.measure, "calls");
  assert.equal(rows[0].nameOpen.scope, "person:agt_maya");
  assert.equal(rows[0].nameOpen.ariaLabel, "Calls for Maya Chen");

  for (const cell of rows[1].cells) {
    assert.equal(cell.openable, false);
    assert.equal(cell.text === "0" || cell.text === "—", true);
  }
});

test("outcome counts open all calls with that outcome; zero is plain text", () => {
  const rows = outcomeRows({
    outcomes: [
      { name: "Resolved", count: 3 },
      { name: "Referral sent", count: 0 },
    ],
  });
  assert.equal(rows[0].measure, "outcome:Resolved");
  assert.equal(rows[0].scope, "all");
  assert.equal(rows[0].text, "3");
  assert.equal(rows[0].openable, true);
  assert.equal(rows[0].ariaLabel, "Resolved, All calls, 3");
  assert.equal(rows[1].measure, "outcome:Referral sent");
  assert.equal(rows[1].text, "0");
  assert.equal(rows[1].openable, false);
});

test("request addresses and selection hand-off to the list", () => {
  assert.equal(summaryUrl("today"), "/api/reports?period=today");
  assert.equal(exportUrl("30d"), "/api/reports/export?period=30d");
  assert.equal(
    callsUrl("7d", "answered", "line:q_intake", 2),
    "/api/reports/calls?period=7d&measure=answered&scope=line%3Aq_intake&page=2",
  );
  assert.equal(
    callsUrl("today", "outcome:Not recorded", "all", 1),
    "/api/reports/calls?period=today&measure=outcome%3ANot%20recorded&scope=all&page=1",
  );
  const cell = lineRows(summary)[1].cells.find((c) => c.measure === "answered");
  assert.deepEqual(selectionOf(cell), {
    measure: "answered",
    scope: "line:q_intake",
    scopeName: "General Support",
    label: "Answered",
    text: "203",
  });
});

test("last press wins: an older request never overwrites a newer one", () => {
  const latest = createLatest();
  const first = latest.begin();
  const second = latest.begin();
  assert.equal(latest.isCurrent(first), false);
  assert.equal(latest.isCurrent(second), true);
  const third = latest.begin();
  assert.equal(latest.isCurrent(second), false);
  assert.equal(latest.isCurrent(third), true);
  assert.equal(createLatest().isCurrent(1), false);
});

test("roles read Owner, Brought in, Joined", () => {
  assert.equal(roleLabel("owner"), "Owner");
  assert.equal(roleLabel("brought_in"), "Brought in");
  assert.equal(roleLabel("joined_out_loud"), "Joined");
  assert.equal(roleLabel(null), "—");
  assert.equal(roleLabel("other"), "—");
});

test("Workspace menu shows Reports only with reportsView and mounts it only on #reports", () => {
  const workspace = readFileSync("components/workspace/Workspace.jsx", "utf8");
  assert.match(workspace, /reports: "Reports"/);
  assert.match(workspace, /canSeeView\(pagePerms, key\)/);
  assert.match(workspace, /page === "reports" && <Reports canExport=\{allowed\("reportsExport"\)\} \/>/);
  assert.doesNotMatch(workspace, /recordsPage = [^;]*reports/);
});

test("number labels, headings and counts read in plain words", () => {
  assert.equal(measureLabel("answered"), "Answered");
  assert.equal(measureLabel("inGoal"), "In 30s");
  assert.equal(measureLabel("averageWrap"), "Average wrap-up");
  assert.equal(measureLabel("outcome:Resolved"), "Resolved");
  assert.equal(measureLabel("nope"), "Calls");
  assert.equal(
    listHeading({ label: "Answered", scope: "line:q_intake", scopeName: "General Support" }, null),
    "Answered: General Support",
  );
  assert.equal(
    listHeading({ measure: "answered", scope: "line:q_intake" }, { scopeName: "General Support" }),
    "Answered: General Support",
  );
  assert.equal(
    listHeading({ label: "Calls", scope: "person:agt_maya", scopeName: "Maya Chen" }, null),
    "Calls: Maya Chen",
  );
  assert.equal(
    listHeading({ measure: "outcome:Resolved", scope: "all" }, { scopeName: "All calls" }),
    "Resolved: All calls",
  );
  assert.equal(listCountLabel({ totalRows: 203, totalCalls: 203 }, "line:q_intake"), "203 calls");
  assert.equal(listCountLabel({ totalRows: 1, totalCalls: 1 }, "all"), "1 call");
  assert.equal(listCountLabel({ totalRows: 152, totalCalls: 148 }, "person:agt_maya"), "148 calls · 152 parts");
  assert.equal(listCountLabel({ totalRows: 1, totalCalls: 1 }, "person:agt_maya"), "1 call");
  assert.equal(listCountLabel({}, "all"), "");
});

test("list URL keeps period, number and page, and parses back safely", () => {
  assert.equal(reportsHash({ period: "7d" }), "#reports?period=7d");
  assert.equal(
    reportsHash({
      period: "30d",
      selection: { measure: "answered", scope: "line:q_intake" },
      page: 2,
    }),
    "#reports?period=30d&measure=answered&scope=line%3Aq_intake&page=2",
  );
  assert.deepEqual(parseReportsHash("#reports?period=30d&measure=answered&scope=line%3Aq_intake&page=2"), {
    period: "30d",
    selection: { measure: "answered", scope: "line:q_intake" },
    page: 2,
  });
  assert.deepEqual(parseReportsHash("#reports"), { period: "7d", selection: null, page: 1 });
  assert.equal(parseReportsHash("#history"), null);
  assert.deepEqual(parseReportsHash("#reports?period=bogus&measure=answered&scope=all&page=0"), {
    period: "7d",
    selection: { measure: "answered", scope: "all" },
    page: 1,
  });
  assert.deepEqual(parseReportsHash("#reports?period=7d&page=3"), {
    period: "7d",
    selection: null,
    page: 1,
  });
});

test("line and person lists have the design columns and rows as plain strings", () => {
  assert.deepEqual(
    listColumns({ scope: "line:q_intake" }).map((c) => c.label),
    ["Date", "Caller", "Line", "Person", "Wait", "Handle", "Final result", ""],
  );
  assert.deepEqual(
    listColumns({ scope: "person:agt_maya" }).map((c) => c.label),
    ["Date", "Caller", "Line", "Role", "Handle", "Wrap-up", "Outcome", ""],
  );
  assert.deepEqual(
    listColumns({ scope: "all" }).map((c) => c.key),
    listColumns({ scope: "line:q_intake" }).map((c) => c.key),
  );

  const data = {
    zone: "America/New_York",
    rows: [
      {
        callId: "call_1",
        partId: "part_1",
        at: "2026-12-24T04:30:00Z",
        startedAt: "2026-12-24T04:25:00Z",
        callerName: "Jordan Alvarez",
        lineName: "General Support",
        agentName: "Maya Chen",
        role: "owner",
        waitSeconds: 18,
        handleSeconds: 276,
        wrapSeconds: 16,
        outcome: "Resolved",
        finalResult: "Resolved",
      },
      {
        callId: "call_2",
        partId: null,
        at: "2026-12-23T15:00:40Z",
        startedAt: "2026-12-23T14:58:30Z",
        callerName: null,
        lineName: "Tier 2 Triage",
        agentName: null,
        role: null,
        waitSeconds: null,
        handleSeconds: 3724,
        wrapSeconds: null,
        outcome: null,
        finalResult: null,
      },
    ],
  };
  const line = callRows(data, { scope: "line:q_intake" });
  assert.equal(line.length, 2);
  assert.equal(line[0].date, "Dec 23, 11:25 PM");
  assert.equal(line[0].caller, "Jordan Alvarez");
  assert.equal(line[0].person, "Maya Chen");
  assert.equal(line[0].role, "Owner");
  assert.equal(line[0].wait, "00:18");
  assert.equal(line[0].handle, "04:36");
  assert.equal(line[0].wrap, "00:16");
  assert.equal(line[0].finalResult, "Resolved");
  assert.equal(line[0].openHash, "#history?call=call_1");
  assert.equal(line[0].openLabel, "Open call for Jordan Alvarez, Dec 23, 11:25 PM");
  assert.equal(line[1].date, "Dec 23, 9:58 AM");
  assert.equal(line[1].caller, "Unknown caller");
  assert.equal(line[1].person, "—");
  assert.equal(line[1].role, "—");
  assert.equal(line[1].wait, "—");
  assert.equal(line[1].handle, "1:02:04");
  assert.equal(line[1].wrap, "—");
  assert.equal(line[1].outcome, "—");
  assert.equal(line[1].finalResult, "Not recorded");
  assert.equal(callHash("call_1"), "#history?call=call_1");
  assert.equal(callHash("call/2"), "#history?call=call%2F2");
  assert.equal(callHash(null), "#history");
  const person = callRows(data, { scope: "person:agt_maya" });
  assert.equal(person[1].role, "—");
  assert.equal(person[0].role, "Owner");
});

test("missed calls are offered minus answered and never go below zero", () => {
  assert.equal(missedCalls({ offered: 787, answered: 696 }), 91);
  assert.equal(missedCalls({ offered: 10, answered: 10 }), 0);
  assert.equal(missedCalls({ offered: 5, answered: 9 }), 0);
  assert.equal(missedCalls({ offered: 5 }), 5);
  assert.equal(missedCalls({ answered: 3 }), 0);
  assert.equal(missedCalls(null), 0);
  assert.equal(missedCalls({ offered: NaN, answered: -4 }), 0);
});

test("the line chart shares one axis, splits each bar into answered and missed, and keeps the facts", () => {
  const chart = lineChart({
    lines: [
      { id: "q_intake", name: "General Support", offered: 362, answered: 320 },
      { id: "q_referral", name: "Billing", offered: 247, answered: 211 },
      { id: "q_triage", name: "Tier 2 Triage", offered: 178, answered: 165 },
    ],
  });
  assert.equal(chart.max, 400);
  assert.deepEqual(chart.ticks, [0, 100, 200, 300, 400]);
  assert.equal(chart.rows.length, 3);
  const [first, second] = chart.rows;
  assert.equal(first.offered, 362);
  assert.equal(first.answered, 320);
  assert.equal(first.missed, 42);
  assert.equal(first.answered + first.missed, first.offered);
  assert.ok(Math.abs(first.offeredPct - 90.5) < 0.01);
  assert.ok(Math.abs(first.answeredPct - 80) < 0.01);
  assert.ok(Math.abs(first.missedPct - 10.5) < 0.01);
  assert.ok(Math.abs(first.answeredWidthPct + first.missedWidthPct - 100) < 0.001);
  assert.ok(Math.abs(first.answeredWidthPct - (320 / 362) * 100) < 0.001);
  assert.equal(second.missed, 36);
  assert.equal(second.answered + second.missed, second.offered);
});

test("an empty or mostly empty chart stays on a safe axis", () => {
  assert.deepEqual(lineChart(null), { max: 0, ticks: [0], rows: [] });
  const small = lineChart({ lines: [{ id: "a", name: "A", offered: 3, answered: 2 }] });
  assert.deepEqual(small.ticks, [0, 1, 2, 3]);
  assert.equal(small.rows[0].offeredPct, 100);
  const zero = lineChart({ lines: [{ id: "a", name: "A", offered: 0, answered: 0 }] });
  assert.deepEqual(zero.ticks, [0]);
  assert.equal(zero.rows[0].offeredPct, 0);
  assert.equal(zero.rows[0].answeredWidthPct, 0);
  assert.equal(zero.rows[0].missedWidthPct, 0);
  const bad = lineChart({ lines: [{ id: "a", name: "A", offered: 10, answered: 40 }] });
  assert.equal(bad.rows[0].answered, 10);
  assert.equal(bad.rows[0].missed, 0);
  assert.equal(bad.rows[0].missedWidthPct, 0);
  const large = lineChart({ lines: [{ id: "a", name: "A", offered: 1234, answered: 1000 }] });
  assert.ok(large.max >= 1234);
  assert.equal(large.ticks[0], 0);
  assert.ok(large.ticks.every((n) => Number.isInteger(n)));
  assert.ok(large.ticks.length <= 5);
  assert.ok(large.max <= 1500);
});
