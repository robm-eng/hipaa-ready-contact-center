// Pure formatting and table descriptions for the Reports page. No React or
// browser access here so the rules can be tested on their own.

export const PERIODS = Object.freeze([
  { value: "today", label: "Today" },
  { value: "7d", label: "Last 7 days" },
  { value: "30d", label: "Last 30 days" },
]);
export const DEFAULT_PERIOD = "7d";

export function normalizePeriod(value) {
  return PERIODS.some((p) => p.value === value) ? value : DEFAULT_PERIOD;
}

export function periodLabel(value) {
  return PERIODS.find((p) => p.value === value)?.label || "";
}

export function summaryUrl(period) {
  return `/api/reports?period=${encodeURIComponent(normalizePeriod(period))}`;
}

export function exportUrl(period) {
  return `/api/reports/export?period=${encodeURIComponent(normalizePeriod(period))}`;
}

export function callsUrl(period, measure, scope, page = 1) {
  return (
    `/api/reports/calls?period=${encodeURIComponent(normalizePeriod(period))}` +
    `&measure=${encodeURIComponent(String(measure ?? ""))}` +
    `&scope=${encodeURIComponent(String(scope ?? ""))}` +
    `&page=${encodeURIComponent(String(page))}`
  );
}

// A slow answer must never replace a newer request's screen.
export function createLatest() {
  let current = 0;
  return {
    begin() {
      current += 1;
      return current;
    },
    isCurrent(token) {
      return token === current;
    },
  };
}

function pad2(n) {
  return String(n).padStart(2, "0");
}

export function formatDuration(seconds) {
  if (typeof seconds !== "number" || !Number.isFinite(seconds)) return "—";
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
}

function formatSpokenDuration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const parts = [];
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) parts.push(`${h} ${h === 1 ? "hour" : "hours"}`);
  if (m) parts.push(`${m} ${m === 1 ? "minute" : "minutes"}`);
  if (s || parts.length === 0) parts.push(`${s} ${s === 1 ? "second" : "seconds"}`);
  return parts.join(" ");
}

export function formatPercent(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return `${Math.round(value)}%`;
}

export function formatCount(value) {
  if (typeof value !== "number" || !Number.isFinite(value)) return "—";
  return String(value);
}

function monthNames() {
  return [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
}

function parseDay(day) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(day ?? ""));
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const date = Number(m[3]);
  if (month < 1 || month > 12 || date < 1 || date > 31) return null;
  const check = new Date(Date.UTC(year, month - 1, date));
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== date
  )
    return null;
  return { year, month, date };
}

function formatDayParts(day) {
  return `${monthNames()[day.month - 1]} ${day.date}`;
}

export function formatDateRange(from, to) {
  const a = parseDay(from);
  const b = parseDay(to);
  if (!a || !b) return "";
  const left = formatDayParts(a);
  const right = formatDayParts(b);
  if (from === to) return left;
  if (a.year !== b.year) return `${left}, ${a.year} to ${right}, ${b.year}`;
  return `${left} to ${right}`;
}

export function zoneLabel(zone) {
  const name = String(zone ?? "").trim();
  if (!name) return "";
  const tail = name.split("/").pop().replace(/_/g, " ");
  return `${tail} time`;
}

function cleanSpaces(text) {
  return String(text).replace(/\s+/g, " ").trim();
}

export function formatAsOf(asOf, zone = "America/New_York") {
  const ms = Date.parse(String(asOf ?? ""));
  if (!Number.isFinite(ms)) return "";
  try {
    return cleanSpaces(
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
      }).format(new Date(ms)),
    );
  } catch {
    return "";
  }
}

export function formatDay(at, zone = "America/New_York") {
  const ms = Date.parse(String(at ?? ""));
  if (!Number.isFinite(ms)) return "—";
  try {
    return cleanSpaces(
      new Intl.DateTimeFormat("en-US", {
        timeZone: zone,
        month: "short",
        day: "numeric",
      }).format(new Date(ms)),
    );
  } catch {
    return "—";
  }
}

export function formatDayTime(at, zone = "America/New_York") {
  const day = formatDay(at, zone);
  if (day === "—") return day;
  const time = formatAsOf(at, zone);
  return time ? `${day}, ${time}` : day;
}

export function roleLabel(role) {
  if (role === "owner") return "Owner";
  if (role === "brought_in") return "Brought in";
  if (role === "joined_out_loud") return "Joined";
  return "—";
}

function openableValue(raw) {
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0;
}

function makeCell({ measure, scope, scopeName, label, raw, displayRaw, kind, openable: forcedOpenable }) {
  let text;
  let spoken;
  let nameText;
  if (kind === "duration") {
    text = formatDuration(displayRaw);
    spoken =
      typeof displayRaw === "number" && Number.isFinite(displayRaw)
        ? formatSpokenDuration(displayRaw)
        : "—";
    // Include the shown digits in the accessible name so voice-control users
    // can say what they see (WCAG 2.5.3) and screen readers hear the words.
    nameText = `${text}, ${spoken}`;
  } else if (kind === "percent") {
    text = formatPercent(displayRaw);
    spoken = text;
  } else {
    text = formatCount(displayRaw);
    spoken = text;
  }
  return {
    measure,
    scope,
    scopeName,
    label,
    raw,
    text,
    openable:
      typeof forcedOpenable === "boolean" ? forcedOpenable : openableValue(raw),
    ariaLabel: `${label}, ${scopeName}, ${nameText ?? spoken}`,
  };
}

// Display field and formatting for each line column. "Abandoned" shows the
// percentage as the design does; its list is the abandoned calls.
export const LINE_COLUMNS = [
  { measure: "offered", label: "Offered", field: "offered", kind: "count" },
  { measure: "answered", label: "Answered", field: "answered", kind: "count" },
  { measure: "abandoned", label: "Abandoned", field: "abandonedPct", kind: "percent" },
  { measure: "inGoal", label: "In 30s", field: "inGoalPct", kind: "percent" },
  { measure: "averageWait", label: "Average wait", field: "averageWait", kind: "duration" },
  { measure: "averageHandle", label: "Average handle", field: "averageHandle", kind: "duration" },
];

export const PERSON_COLUMNS = [
  { measure: "calls", label: "Calls", field: "calls", kind: "count" },
  { measure: "averageHandle", label: "Average handle", field: "averageHandle", kind: "duration" },
  { measure: "averageWrap", label: "Average wrap-up", field: "averageWrap", kind: "duration" },
  { measure: "timeOnCalls", label: "Time on calls", field: "timeOnCallsPct", kind: "percent" },
];

function lineCells(row, scope, scopeName) {
  return LINE_COLUMNS.map((col) => {
    // Abandoned opens the abandoned calls; the column itself shows the rate.
    // In 30s has no count field in the summary, so its rate is the raw value.
    const raw =
      col.measure === "abandoned"
        ? (row?.abandoned ?? null)
        : col.measure === "inGoal"
          ? (row?.inGoalPct ?? null)
          : (row?.[col.measure] ?? null);
    return makeCell({
      measure: col.measure,
      scope,
      scopeName,
      label: col.label,
      raw,
      displayRaw: row?.[col.field] ?? null,
      kind: col.kind,
    });
  });
}

export function lineRows(data) {
  const total = data?.lineTotal || {};
  const rows = [
    {
      name: "All lines",
      scope: "all",
      total: true,
      cells: lineCells(total, "all", "All lines"),
    },
  ];
  for (const line of data?.lines || []) {
    rows.push({
      id: line.id,
      name: line.name,
      scope: `line:${line.id}`,
      total: false,
      cells: lineCells(line, `line:${line.id}`, line.name),
    });
  }
  return rows;
}

function personCells(person) {
  const scope = `person:${person.id}`;
  const scopeName = person.name;
  const cells = PERSON_COLUMNS.map((col) => {
    const timeOnCalls = col.measure === "timeOnCalls";
    const raw = timeOnCalls
      ? (person?.timeOnCallsPct ?? null)
      : (person?.[col.measure] ?? null);
    return makeCell({
      measure: col.measure,
      scope,
      scopeName,
      label: col.label,
      raw,
      displayRaw: person?.[col.field] ?? null,
      kind: col.kind,
      ...(timeOnCalls ? { openable: person?.timeOnCallsPct != null } : {}),
    });
  });
  const calls = cells[0];
  return {
    ...person,
    scope,
    cells,
    nameOpen: {
      measure: "calls",
      scope,
      scopeName,
      label: "Calls",
      text: calls.text,
      openable: calls.openable,
      ariaLabel: `Calls for ${scopeName}`,
    },
  };
}

export function personRows(data) {
  return (data?.people || []).map(personCells);
}

export function outcomeRows(data) {
  return (data?.outcomes || []).map((outcome) => {
    const text = formatCount(outcome.count);
    const row = {
      measure: `outcome:${outcome.name}`,
      scope: "all",
      scopeName: "All calls",
      label: outcome.name,
      raw: outcome.count,
      text,
      openable: typeof outcome.count === "number" && outcome.count > 0,
      ariaLabel: `${outcome.name}, All calls, ${text}`,
    };
    return row;
  });
}

// Calls that were offered but not answered (abandoned or moved on).
export function missedCalls(total) {
  const offered =
    typeof total?.offered === "number" && Number.isFinite(total.offered)
      ? Math.max(0, total.offered)
      : 0;
  const answered =
    typeof total?.answered === "number" && Number.isFinite(total.answered)
      ? Math.max(0, total.answered)
      : 0;
  return Math.max(0, offered - answered);
}

function axisFor(top) {
  if (!(top > 0)) return { max: 0, ticks: [0] };
  if (top <= 4) {
    const ticks = [];
    for (let t = 0; t <= top; t += 1) ticks.push(t);
    return { max: top, ticks };
  }
  const raw = top / 4;
  const power = 10 ** Math.floor(Math.log10(raw));
  const frac = raw / power;
  const nice = frac <= 1 ? 1 : frac <= 2 ? 2 : frac <= 5 ? 5 : 10;
  const step = nice * power;
  const max = Math.ceil(top / step) * step;
  const ticks = [];
  for (let t = 0; t <= max; t += step) ticks.push(t);
  return { max, ticks };
}

// One bar per line on a shared axis: answered plus missed (offered minus
// answered) makes up the whole offered bar. Same facts live in the By line
// table, which is also the chart's text alternative.
export function lineChart(data) {
  const lines = (Array.isArray(data?.lines) ? data.lines : []).map((line) => {
    const offered =
      typeof line?.offered === "number" && Number.isFinite(line.offered)
        ? Math.max(0, line.offered)
        : 0;
    const answered =
      typeof line?.answered === "number" && Number.isFinite(line.answered)
        ? Math.min(offered, Math.max(0, line.answered))
        : 0;
    return {
      id: line.id,
      name: line.name,
      offered,
      answered,
      missed: offered - answered,
    };
  });
  const top = Math.max(0, ...lines.map((line) => line.offered));
  const axis = axisFor(top);
  const pct = (value) => (axis.max > 0 ? (value / axis.max) * 100 : 0);
  const share = (value, offered) =>
    offered > 0 ? (value / offered) * 100 : 0;
  return {
    max: axis.max,
    ticks: axis.ticks,
    rows: lines.map((line) => ({
      ...line,
      offeredPct: pct(line.offered),
      answeredPct: pct(line.answered),
      missedPct: pct(line.missed),
      answeredWidthPct: share(line.answered, line.offered),
      missedWidthPct: share(line.missed, line.offered),
    })),
  };
}

// What a pressed number carries to the calls list.
export function selectionOf(cell) {
  return {
    measure: cell.measure,
    scope: cell.scope,
    scopeName: cell.scopeName,
    label: cell.label,
    text: cell.text,
  };
}

const MEASURE_LABELS = Object.freeze({
  offered: "Offered",
  answered: "Answered",
  abandoned: "Abandoned",
  movedOn: "Moved on",
  callbacks: "Callbacks asked",
  inGoal: "In 30s",
  averageWait: "Average wait",
  averageHandle: "Average handle",
  calls: "Calls",
  averageWrap: "Average wrap-up",
  timeOnCalls: "Time on calls",
});

export function measureLabel(measure) {
  const name = String(measure ?? "");
  if (name.startsWith("outcome:")) return name.slice(8) || "Outcome";
  return MEASURE_LABELS[name] || "Calls";
}

export function reportsHash({ period = DEFAULT_PERIOD, selection = null, page = 1 } = {}) {
  const params = [`period=${encodeURIComponent(normalizePeriod(period))}`];
  if (selection?.measure && selection?.scope) {
    params.push(`measure=${encodeURIComponent(selection.measure)}`);
    params.push(`scope=${encodeURIComponent(selection.scope)}`);
    if (Number.isInteger(page) && page > 1) params.push(`page=${page}`);
  }
  return "#reports?" + params.join("&");
}

export function parseReportsHash(hash) {
  const raw = String(hash ?? "").replace(/^#/, "");
  const cut = raw.indexOf("?");
  const key = cut >= 0 ? raw.slice(0, cut) : raw;
  if (key !== "reports") return null;
  const params = new URLSearchParams(cut >= 0 ? raw.slice(cut + 1) : "");
  const period = normalizePeriod(params.get("period"));
  const measure = params.get("measure") || "";
  const scope = params.get("scope") || "";
  const rawPage = Number(params.get("page"));
  const page = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;
  const selection = measure && scope ? { measure, scope } : null;
  return { period, selection, page: selection ? page : 1 };
}

export function listHeading(selection, data) {
  const scope = selection?.scope ?? "";
  const label = selection?.label || measureLabel(data?.measure ?? selection?.measure);
  const scopeName =
    data?.scopeName || selection?.scopeName || (scope === "all" ? "All lines" : "");
  return scopeName ? `${label}: ${scopeName}` : label;
}

export function listCountLabel(data, scope) {
  const rows = data?.totalRows;
  if (typeof rows !== "number" || !Number.isFinite(rows)) return "";
  const calls =
    typeof data?.totalCalls === "number" && Number.isFinite(data.totalCalls)
      ? data.totalCalls
      : rows;
  if (String(scope ?? "").startsWith("person:")) {
    const head = `${formatCount(calls)} ${calls === 1 ? "call" : "calls"}`;
    return rows !== calls ? `${head} · ${formatCount(rows)} parts` : head;
  }
  return `${formatCount(rows)} ${rows === 1 ? "call" : "calls"}`;
}

const LIST_LINE_COLUMNS = [
  { key: "date", label: "Date" },
  { key: "caller", label: "Caller" },
  { key: "line", label: "Line" },
  { key: "person", label: "Person" },
  { key: "wait", label: "Wait", num: true },
  { key: "handle", label: "Handle", num: true },
  { key: "finalResult", label: "Final result" },
  { key: "action", label: "" },
];

const LIST_PERSON_COLUMNS = [
  { key: "date", label: "Date" },
  { key: "caller", label: "Caller" },
  { key: "line", label: "Line" },
  { key: "role", label: "Role" },
  { key: "handle", label: "Handle", num: true },
  { key: "wrap", label: "Wrap-up", num: true },
  { key: "outcome", label: "Outcome" },
  { key: "action", label: "" },
];

export function listColumns(selection) {
  return String(selection?.scope ?? "").startsWith("person:")
    ? LIST_PERSON_COLUMNS
    : LIST_LINE_COLUMNS;
}

export function callHash(callId) {
  const id = String(callId ?? "");
  return id ? `#history?call=${encodeURIComponent(id)}` : "#history";
}

export function callRows(data, selection) {
  const zone = data?.zone || "America/New_York";
  const rows = data?.rows || [];
  return rows.map((row, index) => {
    const caller = row?.callerName || "Unknown caller";
    const date = formatDayTime(row?.startedAt ?? row?.at, zone);
    return {
      key: `${row?.callId ?? ""}:${row?.partId ?? ""}:${index}`,
      callId: row?.callId ?? "",
      partId: row?.partId ?? null,
      date,
      caller,
      line: row?.lineName || "—",
      person: row?.agentName || "—",
      role: roleLabel(row?.role),
      wait: formatDuration(row?.waitSeconds),
      handle: formatDuration(row?.handleSeconds),
      wrap: formatDuration(row?.wrapSeconds),
      outcome: row?.outcome || "—",
      finalResult: row?.finalResult || "Not recorded",
      openHash: callHash(row?.callId),
      openLabel: `Open call for ${caller}, ${date}`,
    };
  });
}
