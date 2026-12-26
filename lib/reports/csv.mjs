// CSV and display formatting for call reports. Pure: no storage or Center.
const PERCENT_METRICS = new Set(["abandonedPct", "inGoalPct", "timeOnCallsPct", "inGoal"]);
const DURATION_METRICS = new Set([
  "averageWait",
  "averageHandle",
  "averageWrap",
  "waitSeconds",
  "handleSeconds",
  "wrapSeconds",
]);

export function formatValue(metric, value) {
  if (value === null || value === undefined) return "—";
  if (PERCENT_METRICS.has(metric)) return `${value}%`;
  if (!DURATION_METRICS.has(metric)) return String(value);
  const total = Math.max(0, Math.round(Number(value) || 0));
  const minutes = String(Math.floor(total / 60)).padStart(2, "0");
  const seconds = String(total % 60).padStart(2, "0");
  return `${minutes}:${seconds}`;
}
function csvCell(value) {
  if (value === null || value === undefined) return "";
  let text = String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  if (/[",\n\r]/.test(text)) text = `"${text.replace(/"/g, '""')}"`;
  return text;
}
export const csvRow = (cells) => cells.map(csvCell).join(",");
const lineCols = (row) => [
  row.name,
  row.offered,
  row.answered,
  row.abandoned,
  row.movedOn,
  row.callbacks,
  row.abandonedPct,
  row.inGoalPct,
  row.averageWait,
  row.averageHandle,
];

export async function lineCsvRows(lines, lineTotal, tick) {
  const header = [
    "Line",
    "Offered",
    "Answered",
    "Abandoned",
    "MovedOn",
    "Callbacks",
    "Abandoned %",
    "In 30s %",
    "Average wait seconds",
    "Average handle seconds",
  ];
  const rows = [csvRow(header)];
  for (const line of lines) {
    rows.push(csvRow(lineCols(line)));
    { const pause = tick(); if (pause) await pause; }
  }
  rows.push(csvRow(["Total", ...lineCols(lineTotal).slice(1)]));
  return rows;
}

export async function personCsvRows(people, tick) {
  const header = [
    "Person",
    "Calls",
    "Parts",
    "Average handle seconds",
    "Average wrap seconds",
    "Time on calls %",
  ];
  const rows = [csvRow(header)];
  for (const person of people) {
    rows.push(csvRow([
      person.name,
      person.calls,
      person.parts,
      person.averageHandle,
      person.averageWrap,
      person.timeOnCallsPct,
    ]));
    { const pause = tick(); if (pause) await pause; }
  }
  return rows;
}

export async function outcomeCsvRows(outcomes, tick) {
  const rows = [csvRow(["Outcome", "Count"])];
  for (const outcome of outcomes) {
    rows.push(csvRow([outcome.name, outcome.count]));
    { const pause = tick(); if (pause) await pause; }
  }
  return rows;
}

export async function dayCsvBlock(daySummary, tick) {
  return [
    `Day ${daySummary.day}`,
    "By line",
    ...(await lineCsvRows(daySummary.lines, daySummary.lineTotal, tick)),
    "By person",
    ...(await personCsvRows(daySummary.people, tick)),
    "Outcomes",
    ...(await outcomeCsvRows(daySummary.outcomes, tick)),
  ];
}
