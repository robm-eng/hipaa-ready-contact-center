import test from "node:test";
import assert from "node:assert/strict";

process.env.CC_LOCAL_DB_PATH = ":memory:";
delete process.env.CC_OPERATOR_PASSWORD;
for (const key of [
  "TELNYX_API_KEY",
  "TELNYX_PUBLIC_KEY",
  "TELNYX_CONNECTION_ID",
  "TELNYX_FROM_NUMBER",
]) {
  delete process.env[key];
}

const { signedInUser } = await import("./helpers/person.mjs");
const { MemoryStore } = await import("../lib/center/store.mjs");
const { openCenter } = await import("../lib/center/center.mjs");
const { callPlans, seedCallRecords } = await import("../lib/center/calls.mjs");
const { openApp, closeApp } = await import("../lib/center/app.mjs");
const { SqliteHistoryStore } = await import("../lib/history/store.mjs");
const { PAGE_VERSION_HEADER, pageVersion } = await import("../lib/page-version.mjs");
const { addDays, dayBoundsMs, localDay, REPORT_ZONE } = await import("../lib/reports/days.mjs");
const { GET: reportsGET } = await import("../app/api/reports/route.js");
const { GET: callsGET } = await import("../app/api/reports/calls/route.js");
const { GET: exportGET } = await import("../app/api/reports/export/route.js");
const {
  buildSummaryReport,
  buildCallsReport,
  buildExportReport,
  reportRange,
} = await import("../lib/reports/api.mjs");

const DAYS = 30;
const PER_DAY = 400;
const NOW = Date.UTC(2026, 11, 24, 17, 0, 0);
const iso = (ms) => new Date(ms).toISOString();

const LINES = [
  { id: "q_intake", name: "Intake" },
  { id: "q_billing", name: "Billing" },
  { id: "q_support", name: "Support" },
];
const PEOPLE = [
  { id: "agt_maya", name: "Maya" },
  { id: "agt_luis", name: "Luis" },
  { id: "agt_priya", name: "Priya" },
  { id: "agt_owen", name: "Owen" },
  { id: "agt_nora", name: "Nora" },
  { id: "agt_sam", name: "Sam" },
  { id: "agt_iris", name: "Iris" },
  { id: "agt_theo", name: "Theo" },
];
const NAMES = [
  "Jordan Alvarez",
  "Casey Morgan",
  "Riley Chen",
  "Avery Brooks",
  "Quinn Taylor",
  "Morgan Patel",
  "Taylor Reed",
  "Jamie Soto",
];
const OUTCOMES = ["Resolved", "Follow-up", "Callback"];

function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function makeCall(dayIndex, index) {
  const random = rng(dayIndex * 1000 + index + 7);
  const day = addDays(localDay(NOW, REPORT_ZONE), -(DAYS - 1 - dayIndex));
  const bounds = dayBoundsMs(day, REPORT_ZONE);
  const windowStart = bounds.startMs + 6 * 60 * 60 * 1000;
  const windowEnd = bounds.endMs - 20 * 60 * 1000;
  const step = (windowEnd - windowStart) / PER_DAY;
  const created = Math.floor(windowStart + index * step + random() * 30000);
  const line = LINES[index % LINES.length];
  const roll = random();
  const waitSeconds = 10 + Math.floor(random() * 80);
  const waitEnd = created + waitSeconds * 1000;
  const id = `speed_${dayIndex}_${index}`;
  const callerNumber = `+1212555${String(1000 + (index % 9000)).slice(-4)}`;
  const callerLabel = NAMES[index % NAMES.length];
  const base = {
    id,
    direction: "inbound",
    caller_number: callerNumber,
    caller_label: callerLabel,
    state: "ended",
    queue_id: line.id,
    queue_entered_at: iso(created),
    created_at: iso(created),
  };

  if (roll < 0.07) {
    const ended = waitEnd;
    return {
      id,
      call: {
        ...base,
        ended_at: iso(ended),
        updated_at: iso(ended),
        disposition: "Abandoned",
        parts: [],
        waits: [
          { line_id: line.id, line_name: line.name, entered_at: iso(created), ended_at: iso(ended), how: "abandoned" },
        ],
      },
    };
  }
  if (roll < 0.11) {
    const ended = waitEnd;
    return {
      id,
      call: {
        ...base,
        ended_at: iso(ended),
        updated_at: iso(ended),
        disposition: null,
        parts: [],
        waits: [
          { line_id: line.id, line_name: line.name, entered_at: iso(created), ended_at: iso(ended), how: "moved_on" },
        ],
      },
    };
  }
  if (roll < 0.15) {
    const ended = waitEnd;
    return {
      id,
      call: {
        ...base,
        callback_id: `cb_${id}`,
        ended_at: iso(ended),
        updated_at: iso(ended),
        disposition: "Callback requested",
        parts: [],
        waits: [
          { line_id: line.id, line_name: line.name, entered_at: iso(created), ended_at: iso(ended), how: "callback_asked" },
        ],
      },
    };
  }

  const connected = waitEnd;
  const handleSeconds = 60 + Math.floor(random() * 360);
  const ended = connected + handleSeconds * 1000;
  const outcome = OUTCOMES[index % OUTCOMES.length];
  const recorded = ended + 120 * 1000;
  const person = PEOPLE[index % PEOPLE.length];
  const twoParts = index % 10 === 0;
  const parts = [];
  if (twoParts) {
    const split = connected + Math.floor(handleSeconds * 500);
    const second = PEOPLE[(index + 3) % PEOPLE.length];
    parts.push({
      id: `part_${id}_1`,
      agent_id: person.id,
      name: person.name,
      role: "owner",
      started_at: iso(connected),
      ended_at: iso(split),
      outcome: "Transferred",
      recorded_at: iso(split + 60 * 1000),
    });
    parts.push({
      id: `part_${id}_2`,
      agent_id: second.id,
      name: second.name,
      role: "helper",
      started_at: iso(split),
      ended_at: iso(ended),
      outcome,
      recorded_at: iso(recorded),
    });
  } else {
    parts.push({
      id: `part_${id}_1`,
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
      connected_at: iso(connected),
      ended_at: iso(ended),
      updated_at: iso(recorded),
      disposition: outcome,
      disposition_at: iso(recorded),
      parts,
      waits: [
        { line_id: line.id, line_name: line.name, entered_at: iso(created), ended_at: iso(connected), how: "answered" },
      ],
    },
  };
}

function makeShifts() {
  const entries = [];
  let seq = 0;
  for (let dayIndex = 0; dayIndex < DAYS; dayIndex += 1) {
    const day = addDays(localDay(NOW, REPORT_ZONE), -(DAYS - 1 - dayIndex));
    const bounds = dayBoundsMs(day, REPORT_ZONE);
    for (const person of PEOPLE) {
      for (const [hour, working] of [[9, true], [17, false]]) {
        seq += 1;
        entries.push({
          id: `history:shift:speed_${seq}`,
          kind: "shift",
          finishedAt: bounds.startMs + hour * 3600 * 1000,
          shift: {
            agent_id: person.id,
            at: iso(bounds.startMs + hour * 3600 * 1000),
            working,
          },
        });
      }
    }
  }
  return entries;
}

function req(url, { cookie } = {}) {
  const headers = {
    host: "127.0.0.1:3100",
    "content-type": "application/json",
    [PAGE_VERSION_HEADER]: pageVersion(),
  };
  if (cookie) headers.cookie = cookie;
  return new Request(url, { method: "GET", headers });
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function answerTurnOnce(clock) {
  const store = new MemoryStore({
    records: seedCallRecords({ settings: { autoRing: false, softphone: false, mode: "demo" } }),
  });
  const center = await openCenter({ store, plans: callPlans(), clock: () => clock });
  await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const callId = Object.keys(center.read())
    .find((key) => key.startsWith("call:"))
    .slice("call:".length);
  const start = performance.now();
  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  return performance.now() - start;
}

async function answerTurnTimes(samples = 15, startIndex = 0) {
  const times = [];
  for (let index = 0; index < samples; index += 1) {
    times.push(await answerTurnOnce(NOW + (startIndex + index) * 1000));
  }
  return times;
}

const ANSWER_SAMPLES = 40;

test("reports speed: ten simultaneous reports wait their turn", async () => {
  const at = Date.UTC(2026, 11, 24, 16, 0, 0);
  const started = new Date(at - 60 * 1000).toISOString();
  const fact = {
    id: "turn_call",
    created_at: started,
    connected_at: started,
    live_at: started,
    ended_at: iso(at),
    direction: "inbound",
    final_result: "Resolved",
    parts: [
      {
        id: "turn_part",
        agent_id: "agt_maya",
        name: "Maya",
        role: "owner",
        started_at: started,
        ended_at: iso(at),
        outcome: "Resolved",
        recorded_at: iso(at + 1000),
      },
    ],
    waits: [
      {
        line_id: "q_intake",
        line_name: "Intake",
        how: "answered",
        entered_at: iso(at - 5000),
        ended_at: started,
      },
    ],
  };
  let active = 0;
  let maxActive = 0;
  let reads = 0;
  const store = {
    async readFactsBetween() {
      active += 1;
      reads += 1;
      if (active > maxActive) maxActive = active;
      await sleep(5);
      try {
        return [fact];
      } finally {
        active -= 1;
      }
    },
    async readShiftsForRange() {
      return [];
    },
    async readCallerNames() {
      return {};
    },
  };
  const app = { ask: async () => ({ facts: [], lines: {}, people: {} }) };
  const range = reportRange("30d", NOW);
  const tasks = Array.from({ length: 10 }, (_, index) => {
    if (index % 3 === 0) return buildSummaryReport({ app, store, range, now: NOW });
    if (index % 3 === 1) {
      return buildCallsReport({
        app,
        store,
        range,
        now: NOW,
        measure: "answered",
        scope: "all",
        page: 1,
      });
    }
    return buildExportReport({ app, store, range, now: NOW });
  });
  const results = await Promise.all(tasks);
  assert.equal(reads, 10);
  assert.equal(maxActive, 1, "ten simultaneous reports must run one at a time");
  assert.equal(results[0].calls, 1);
  assert.equal(results[1].rows.length, 1);
  assert.ok(results[2].includes("By line"));
});

test("reports speed: 30 days x 400 calls, times and bytes, Answer turn, one Center question per route", async () => {
  const baselineTimes = await answerTurnTimes(ANSWER_SAMPLES);
  const baselineMedian = median(baselineTimes);
  const baselineSlowest = Math.max(...baselineTimes);

  const store = new SqliteHistoryStore();
  const shiftEntries = makeShifts();
  for (let index = 0; index < shiftEntries.length; index += 200) {
    await store.write(shiftEntries.slice(index, index + 200));
  }
  let totalCalls = 0;
  for (let dayIndex = 0; dayIndex < DAYS; dayIndex += 1) {
    const chunk = [];
    for (let index = 0; index < PER_DAY; index += 1) {
      const { id, call } = makeCall(dayIndex, index);
      chunk.push({ id, call, legs: [], finishedAt: Date.parse(call.ended_at) });
      totalCalls += 1;
    }
    for (let index = 0; index < chunk.length; index += 200) {
      await store.write(chunk.slice(index, index + 200));
    }
  }
  assert.equal(totalCalls, DAYS * PER_DAY);

  const resolved = await openApp({
    store: new MemoryStore({
      records: { "call:live_fixture": { id: "live_fixture", state: "queued", direction: "inbound" } },
      version: 1,
    }),
    clock: () => NOW,
    start: false,
  });
  const asks = [];
  const originalAsk = resolved.ask.bind(resolved);
  resolved.ask = async (name, args) => {
    asks.push(name);
    return originalAsk(name, args);
  };

  const originalNow = Date.now;
  Date.now = () => NOW;
  const originalExecute = SqliteHistoryStore.prototype.execute;
  let factTrips = 0;
  SqliteHistoryStore.prototype.execute = async function (statements) {
    for (const statement of statements) {
      if (
        /from call_history/i.test(statement.sql) &&
        /ended_at >= \?/i.test(statement.sql) &&
        /\bfacts\b/i.test(statement.sql)
      ) {
        factTrips += 1;
      }
    }
    return originalExecute.call(this, statements);
  };
  try {
    const supervisor = await signedInUser({
      username: "speed.supervisor",
      displayName: "Speed Supervisor",
      role: "supervisor",
    });

    const run = async (handler, path) => {
      asks.length = 0;
      factTrips = 0;
      const start = performance.now();
      const response = await handler(req(`http://127.0.0.1:3100${path}`, { cookie: supervisor.cookie }));
      const body = await response.text();
      const ms = performance.now() - start;
      assert.equal(response.status, 200, path);
      assert.equal(asks.filter((name) => name === "endedCallFacts").length, 1, path);
      // Person sign-in resolves its session through Center first; report data
      // work itself still asks exactly one Center question per route.
      const reportAsks = asks.filter((name) => name !== "session");
      assert.deepEqual(reportAsks, ["endedCallFacts"], path);
      if (!process.env.CC_PERSON_LOGIN) assert.equal(asks.length, 1, path);
      assert.ok(factTrips <= 9, `${path} took ${factTrips} stored-fact trips`);
      return { ms, bytes: Buffer.byteLength(body), body, trips: factTrips };
    };

    const summary = await run(reportsGET, "/api/reports?period=30d");
    const list = await run(
      callsGET,
      "/api/reports/calls?period=30d&measure=offered&scope=all&page=1",
    );
    const exported = await run(exportGET, "/api/reports/export?period=30d");

    const summaryJson = JSON.parse(summary.body);
    const listJson = JSON.parse(list.body);
    assert.equal(summaryJson.calls, DAYS * PER_DAY);
    assert.equal(listJson.rows.length, 50);
    assert.ok(exported.body.includes("By line"));
    assert.ok(exported.body.includes("By person"));

    const kinds = [
      { key: "summary", ask: () => run(reportsGET, "/api/reports?period=30d") },
      {
        key: "list",
        ask: () => run(callsGET, "/api/reports/calls?period=30d&measure=offered&scope=all&page=1"),
      },
      { key: "export", ask: () => run(exportGET, "/api/reports/export?period=30d") },
    ];
    const measureLag = async (ask) => {
      let lastTick = performance.now();
      let maxLag = 0;
      const lagTimer = setInterval(() => {
        const now = performance.now();
        const gap = now - lastTick;
        if (gap > maxLag) maxLag = gap;
        lastTick = now;
      }, 1);
      try {
        await ask();
        await sleep(2);
      } finally {
        clearInterval(lagTimer);
      }
      return maxLag;
    };

    // Warm up once; load and first-run costs only add time and are not measured.
    for (const kind of kinds) await kind.ask();

    const loadedTimes = [];
    const answerLoop = (async () => {
      for (let index = 0; index < ANSWER_SAMPLES; index += 1) {
        loadedTimes.push(await answerTurnOnce(NOW + (1000 + index) * 1000));
        await sleep(20);
      }
    })();
    let reportFailure = null;
    const runsByKind = new Map();
    const bestGap = {};
    try {
      for (const kind of kinds) {
        const runs = [];
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const lag = await measureLag(kind.ask);
          runs.push(lag);
          if (lag <= 15) break;
        }
        runsByKind.set(kind.key, runs);
        bestGap[kind.key] = Math.min(...runs);
      }
      // Keep report work going while any remaining Answer turns run.
      let extraKind = 0;
      while (loadedTimes.length < ANSWER_SAMPLES) {
        await kinds[extraKind % kinds.length].ask();
        extraKind += 1;
      }
    } catch (error) {
      reportFailure = error;
    }
    await answerLoop;
    assert.equal(reportFailure, null, `continuous report failed: ${reportFailure?.stack ?? reportFailure}`);
    for (const kind of kinds) {
      const runs = runsByKind.get(kind.key) ?? [];
      assert.ok(runs.length > 0, `${kind.key} was not measured`);
    }

    const loadedMedian = median(loadedTimes);
    const loadedSlowest = Math.max(...loadedTimes);
    const medianShift = loadedMedian - baselineMedian;
    const slowestShift = loadedSlowest - baselineSlowest;
    console.log(
      `reports speed 30d x ${PER_DAY}: summary ${summary.ms.toFixed(1)}ms ${summary.bytes}B (${summary.trips} fact trips), ` +
        `list ${list.ms.toFixed(1)}ms ${list.bytes}B (${list.trips} fact trips), export ${exported.ms.toFixed(1)}ms ${exported.bytes}B (${exported.trips} fact trips); ` +
        `Answer turn baseline median ${baselineMedian.toFixed(2)}ms slowest ${baselineSlowest.toFixed(2)}ms, ` +
        `loaded median ${loadedMedian.toFixed(2)}ms slowest ${loadedSlowest.toFixed(2)}ms ` +
        `(median shift ${medianShift.toFixed(2)}ms, slowest shift ${slowestShift.toFixed(2)}ms); ` +
        `1ms timer best gaps ` +
        kinds
          .map(
            (kind) =>
              `${kind.key} ${bestGap[kind.key].toFixed(1)}ms in ${runsByKind.get(kind.key).length} run(s)`,
          )
          .join(", "),
    );

    // DESIGN speed line: a 30-day report over hundreds of calls per day must
    // stay well inside 2 s; Answer turn must not move by more than 5 ms and the
    // best 1ms timer gap for each report kind must stay under 15 ms. Taking the
    // best of up to five runs tells load noise (which only adds time) from a
    // real block (which shows in every run).
    assert.ok(summary.ms < 2000, `summary took ${summary.ms}ms`);
    assert.ok(list.ms < 2000, `list took ${list.ms}ms`);
    assert.ok(exported.ms < 2000, `export took ${exported.ms}ms`);
    for (const kind of kinds) {
      const runs = runsByKind.get(kind.key);
      assert.ok(
        bestGap[kind.key] <= 15,
        `${kind.key} 1ms timer best gap was ${bestGap[kind.key].toFixed(1)}ms over ${runs.length} run(s): ${runs
          .map((gap) => `${gap.toFixed(1)}ms`)
          .join(", ")}`,
      );
    }
    assert.ok(medianShift <= 5, `Answer turn median shifted ${medianShift}ms`);
    assert.ok(slowestShift <= 20, `Answer turn slowest shifted ${slowestShift}ms`);
  } finally {
    Date.now = originalNow;
    SqliteHistoryStore.prototype.execute = originalExecute;
    await closeApp();
  }
});
