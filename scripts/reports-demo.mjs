// Fills a local SQLite database with 30 days of made-up call history and shift
// rows through the real SqliteHistoryStore so the Reports screens have
// something realistic to show. Never writes to hosted SQLDB, never touches
// Center records or access data, and only removes its own `demo_` rows.
import path from "node:path";
import { databaseInfo, isEdgeDatabase, sql } from "../lib/db.mjs";
import { SqliteHistoryStore } from "../lib/history/store.mjs";
import { addDays, dayBoundsMs, localDay, REPORT_ZONE } from "../lib/reports/days.mjs";

const DAYS = 30;
const BATCH = 200;
const iso = (ms) => new Date(ms).toISOString();

const LINES = [
  { id: "q_intake", name: "General Support" },
  { id: "q_referral", name: "Billing" },
  { id: "q_triage", name: "Tier 2 Triage" },
];
const PEOPLE = [
  { id: "agt_demo_avery", name: "Avery Quinn" },
  { id: "agt_demo_blake", name: "Blake Rivera" },
  { id: "agt_demo_casey", name: "Casey Nguyen" },
  { id: "agt_demo_devon", name: "Devon Patel" },
  { id: "agt_demo_emery", name: "Emery Brooks" },
  { id: "agt_demo_finley", name: "Finley Ortiz" },
  { id: "agt_demo_grey", name: "Grey Morgan" },
  { id: "agt_demo_harper", name: "Harper Solis" },
];
const CALLERS = [
  "Jordan Alvarez",
  "Taylor Reed",
  "Morgan Patel",
  "Riley Chen",
  "Quinn Taylor",
  "Jamie Soto",
  "Casey Morgan",
  "Avery Brooks",
  "Rowan Ellis",
  "Sasha Kim",
  "Parker Lane",
  "Drew Holloway",
];
const OUTCOMES = ["Resolved", "Referral sent", "Message taken", "Follow-up needed"];
const LINE_WEIGHTS = [50, 30, 20];
const PERSON_WEIGHTS = [10, 9, 8, 7, 6, 5, 4, 3];
const HOUR_WEIGHTS = [9, 11, 12, 11, 9, 4, 3, 2, 1, 1];
const WAIT_RULES = {
  q_intake: { goalPct: 94, tailMin: 31, tailMax: 70 },
  q_referral: { goalPct: 90, tailMin: 31, tailMax: 80 },
  q_triage: { goalPct: 55, tailMin: 31, tailMax: 120 },
};

function parseArgs(argv) {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--help" || arg === "-h") {
      console.log("Usage: node scripts/reports-demo.mjs [--db <path>]");
      console.log("Writes 30 days of made-up calls and shifts to a local SQLite file.");
      console.log("Default file: .data/reports-demo.sqlite (or CC_LOCAL_DB_PATH).");
      process.exit(0);
    }
    if (arg === "--db") {
      const value = argv[index + 1];
      if (!value) throw new Error("--db needs a file path");
      process.env.CC_LOCAL_DB_PATH = value;
      index += 1;
      continue;
    }
    throw new Error(`Unexpected argument: ${arg}`);
  }
}

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function weightedIndex(random, weights) {
  const total = weights.reduce((sum, value) => sum + value, 0);
  let pick = random() * total;
  for (let index = 0; index < weights.length; index += 1) {
    pick -= weights[index];
    if (pick < 0) return index;
  }
  return weights.length - 1;
}

function weightedHour(random) {
  return 8 + weightedIndex(random, HOUR_WEIGHTS);
}

function pickOtherPerson(random, person) {
  for (let attempt = 0; attempt < 7; attempt += 1) {
    const other = PEOPLE[weightedIndex(random, PERSON_WEIGHTS)];
    if (other.id !== person.id) return other;
  }
  return PEOPLE[(PEOPLE.indexOf(person) + 1) % PEOPLE.length];
}

function waitSecondsFor(line, random) {
  const rule = WAIT_RULES[line.id] ?? WAIT_RULES.q_referral;
  if (random() * 100 < rule.goalPct) {
    return 4 + Math.floor(random() * 27);
  }
  return rule.tailMin + Math.floor(random() * (rule.tailMax - rule.tailMin + 1));
}

function wrapSeconds(random) {
  return 20 + Math.floor(random() * 71);
}

function makeCall({ dayIndex, day, index, seq, random }) {
  const bounds = dayBoundsMs(day, REPORT_ZONE);
  const hour = weightedHour(random);
  const minute = Math.floor(random() * 60);
  const second = Math.floor(random() * 60);
  const created = bounds.startMs + hour * 3600 * 1000 + minute * 60 * 1000 + second * 1000;
  const line = LINES[weightedIndex(random, LINE_WEIGHTS)];
  const person = PEOPLE[weightedIndex(random, PERSON_WEIGHTS)];
  const callerName = CALLERS[Math.floor(random() * CALLERS.length)];
  const callerNumber = `+1202555${String(100 + (seq % 100)).padStart(4, "0")}`;
  const id = `demo_${day.replaceAll("-", "")}_${String(index).padStart(3, "0")}`;
  const base = {
    id,
    caller_number: callerNumber,
    caller_label: callerName,
    state: "ended",
    queue_id: line.id,
    queue_entered_at: iso(created),
    created_at: iso(created),
  };

  const roll = random();

  // One in thirty-three: outbound callback call, answered by a person.
  if (roll < 0.03) {
    const connected = created + 2000;
    const ended = connected + (60 + Math.floor(random() * 300)) * 1000;
    const outcome = OUTCOMES[Math.floor(random() * OUTCOMES.length)];
    const recorded = ended + wrapSeconds(random) * 1000;
    return {
      id,
      call: {
        ...base,
        direction: "outbound",
        queue_id: null,
        queue_entered_at: null,
        connected_at: iso(connected),
        ended_at: iso(ended),
        updated_at: iso(recorded),
        disposition: outcome,
        disposition_at: iso(recorded),
        agent_id: person.id,
        agent_name: person.name,
        parts: [
          {
            id: `demopart_${id}_1`,
            agent_id: person.id,
            name: person.name,
            role: "owner",
            started_at: iso(connected),
            ended_at: iso(ended),
            outcome,
            recorded_at: iso(recorded),
          },
        ],
        waits: [],
      },
    };
  }

  // One in sixteen: abandoned while waiting.
  if (roll < 0.09) {
    const ended = created + (8 + Math.floor(random() * 85)) * 1000;
    return {
      id,
      call: {
        ...base,
        direction: "inbound",
        ended_at: iso(ended),
        updated_at: iso(ended),
        disposition: null,
        parts: [],
        waits: [
          {
            line_id: line.id,
            line_name: line.name,
            entered_at: iso(created),
            ended_at: iso(ended),
            how: "abandoned",
          },
        ],
      },
    };
  }

  // One in twenty-five: moved on to another line, then answered there.
  if (roll < 0.13) {
    const firstEnd = created + (5 + Math.floor(random() * 21)) * 1000;
    const other = LINES[(LINES.indexOf(line) + 1) % LINES.length];
    const connected = firstEnd + waitSecondsFor(other, random) * 1000;
    const ended = connected + (45 + Math.floor(random() * 300)) * 1000;
    const outcome = OUTCOMES[Math.floor(random() * OUTCOMES.length)];
    const recorded = ended + wrapSeconds(random) * 1000;
    return {
      id,
      call: {
        ...base,
        direction: "inbound",
        queue_id: other.id,
        connected_at: iso(connected),
        ended_at: iso(ended),
        updated_at: iso(recorded),
        disposition: outcome,
        disposition_at: iso(recorded),
        agent_id: person.id,
        agent_name: person.name,
        parts: [
          {
            id: `demopart_${id}_1`,
            agent_id: person.id,
            name: person.name,
            role: "owner",
            started_at: iso(connected),
            ended_at: iso(ended),
            outcome,
            recorded_at: iso(recorded),
          },
        ],
        waits: [
          {
            line_id: line.id,
            line_name: line.name,
            entered_at: iso(created),
            ended_at: iso(firstEnd),
            how: "moved_on",
          },
          {
            line_id: other.id,
            line_name: other.name,
            entered_at: iso(firstEnd),
            ended_at: iso(connected),
            how: "answered",
          },
        ],
      },
    };
  }

  // One in fifty: caller asked for a callback instead of waiting.
  if (roll < 0.15) {
    const ended = created + (8 + Math.floor(random() * 60)) * 1000;
    return {
      id,
      call: {
        ...base,
        direction: "inbound",
        callback_id: `democb_${id}`,
        ended_at: iso(ended),
        updated_at: iso(ended),
        disposition: "Callback requested",
        parts: [],
        waits: [
          {
            line_id: line.id,
            line_name: line.name,
            entered_at: iso(created),
            ended_at: iso(ended),
            how: "callback_asked",
          },
        ],
      },
    };
  }

  // Answered inbound call: waits, handle, wrap-up, optional transfer or helper.
  const waitSeconds = waitSecondsFor(line, random);
  const connected = created + waitSeconds * 1000;
  const handleSeconds = 45 + Math.floor(random() * 375);
  const ended = connected + handleSeconds * 1000;
  const unrecorded = random() < 0.02;
  const outcome = unrecorded ? null : OUTCOMES[Math.floor(random() * OUTCOMES.length)];
  const recorded = outcome ? ended + wrapSeconds(random) * 1000 : null;
  const waits = [
    {
      line_id: line.id,
      line_name: line.name,
      entered_at: iso(created),
      ended_at: iso(connected),
      how: "answered",
    },
  ];
  const parts = [];
  const modeRoll = random();
  if (!unrecorded && modeRoll < 0.1) {
    // Transfer: first owner ends, a second person takes the call.
    const split = connected + Math.floor(handleSeconds * 400);
    const second = pickOtherPerson(random, person);
    parts.push(
      {
        id: `demopart_${id}_1`,
        agent_id: person.id,
        name: person.name,
        role: "owner",
        started_at: iso(connected),
        ended_at: iso(split),
        outcome: "Transferred",
        recorded_at: iso(split + (20 + Math.floor(random() * 31)) * 1000),
      },
      {
        id: `demopart_${id}_2`,
        agent_id: second.id,
        name: second.name,
        role: "owner",
        started_at: iso(split),
        ended_at: iso(ended),
        outcome,
        recorded_at: iso(recorded),
      },
    );
  } else if (!unrecorded && modeRoll < 0.2) {
    // Helper brought in while the owner stays on the call.
    const helper = pickOtherPerson(random, person);
    parts.push({
      id: `demopart_${id}_1`,
      agent_id: person.id,
      name: person.name,
      role: "owner",
      started_at: iso(connected),
      ended_at: iso(ended),
      outcome,
      recorded_at: iso(recorded),
    });
    parts.push({
      id: `demopart_${id}_2`,
      agent_id: helper.id,
      name: helper.name,
      role: "brought_in",
      started_at: iso(connected + Math.floor(handleSeconds * 150)),
      ended_at: iso(ended),
      outcome,
      recorded_at: iso(recorded),
    });
  } else {
    parts.push({
      id: `demopart_${id}_1`,
      agent_id: person.id,
      name: person.name,
      role: "owner",
      started_at: iso(connected),
      ended_at: iso(ended),
      outcome,
      recorded_at: iso(recorded),
    });
  }
  return {
    id,
    call: {
      ...base,
      direction: "inbound",
      connected_at: iso(connected),
      ended_at: iso(ended),
      updated_at: iso(recorded ?? ended),
      disposition: outcome,
      disposition_at: recorded ? iso(recorded) : null,
      agent_id: person.id,
      agent_name: person.name,
      parts,
      waits,
    },
  };
}

function latestTimestampMs(value, latest = -Infinity) {
  if (Array.isArray(value)) {
    for (const item of value) latest = latestTimestampMs(item, latest);
    return latest;
  }
  if (!value || typeof value !== "object") return latest;
  for (const [key, item] of Object.entries(value)) {
    if (key.endsWith("_at") && typeof item === "string") {
      const ms = Date.parse(item);
      if (Number.isFinite(ms) && ms > latest) latest = ms;
    } else if (item && typeof item === "object") {
      latest = latestTimestampMs(item, latest);
    }
  }
  return latest;
}

function makeShifts(nowMs) {
  const entries = [];
  let seq = 0;
  const today = localDay(nowMs, REPORT_ZONE);
  for (let dayIndex = 0; dayIndex < DAYS; dayIndex += 1) {
    const day = addDays(today, -(DAYS - 1 - dayIndex));
    const bounds = dayBoundsMs(day, REPORT_ZONE);
    const [year, month, date] = day.split("-").map(Number);
    const weekday = new Date(Date.UTC(year, month - 1, date)).getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    const workers = weekend ? PEOPLE.slice(0, 4) : PEOPLE;
    for (const person of workers) {
      const personIndex = PEOPLE.indexOf(person);
      const startHour = 8 + (personIndex % 3);
      const hours = weekend ? 4 : 8;
      for (const working of [true, false]) {
        seq += 1;
        const at = bounds.startMs + (startHour + (working ? 0 : hours)) * 3600 * 1000;
        if (at > nowMs) continue;
        entries.push({
          id: `demo_shift_${seq}`,
          kind: "shift",
          finishedAt: at,
          shift: { agent_id: person.id, at: iso(at), working },
        });
      }
    }
  }
  return entries;
}

async function main() {
  parseArgs(process.argv.slice(2));
  if (isEdgeDatabase(process.env) || process.env.TELNYX_RUNTIME_BINDINGS || process.env.EC_SQLDB_ROUTER_URL) {
    throw new Error("refused: reports-demo writes only a local SQLite file, never hosted SQLDB");
  }
  if (!process.env.CC_LOCAL_DB_PATH && !process.env.CC_ALLOW_MEMORY_DB) {
    process.env.CC_LOCAL_DB_PATH = path.join(".data", "reports-demo.sqlite");
  }
  const info = databaseInfo(process.env);
  if (info.kind !== "sqlite-file") {
    throw new Error("refused: reports-demo needs a local SQLite file, not an in-memory or hosted database");
  }

  await sql("delete from call_history_legs where call_id like 'demo_%'");
  await sql("delete from call_history where call_id like 'demo_%'");
  await sql("delete from shift_log where shift_key like 'demo_shift_%'");

  const store = new SqliteHistoryStore();
  const nowMs = Date.now();
  const today = localDay(nowMs, REPORT_ZONE);
  const random = rng(20261225);
  let seq = 0;
  let totalCalls = 0;
  let minPerDay = Infinity;
  let maxPerDay = 0;
  for (let dayIndex = 0; dayIndex < DAYS; dayIndex += 1) {
    const day = addDays(today, -(DAYS - 1 - dayIndex));
    const [year, month, date] = day.split("-").map(Number);
    const weekday = new Date(Date.UTC(year, month - 1, date)).getUTCDay();
    const weekend = weekday === 0 || weekday === 6;
    const count = weekend ? 36 + Math.floor(random() * 19) : 132 + Math.floor(random() * 25);
    const entries = [];
    for (let index = 0; index < count; index += 1) {
      seq += 1;
      const { id, call } = makeCall({ dayIndex, day, index, seq, random });
      // Never write a call, wait, part, outcome or shift after "now".
      if (latestTimestampMs(call) > nowMs) continue;
      entries.push({ id, call, legs: [], finishedAt: Date.parse(call.ended_at) });
      totalCalls += 1;
    }
    minPerDay = Math.min(minPerDay, entries.length);
    maxPerDay = Math.max(maxPerDay, entries.length);
    for (let index = 0; index < entries.length; index += BATCH) {
      await store.write(entries.slice(index, index + BATCH));
    }
  }

  const shifts = makeShifts(nowMs);
  for (let index = 0; index < shifts.length; index += BATCH) {
    await store.write(shifts.slice(index, index + BATCH));
  }

  console.log(
    `reports-demo: wrote ${totalCalls} calls across ${DAYS} days (${minPerDay}-${maxPerDay}/day), ` +
      `${shifts.length} shift changes, 3 lines, ${PEOPLE.length} people to ${info.path}`,
  );
}

main().catch((error) => {
  console.error(`reports-demo: ${error.message}`);
  process.exit(1);
});
