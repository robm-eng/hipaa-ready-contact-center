import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRealActors } from "./helpers/center-actor-harness.mjs";
import { callDeadlines, nextRunAt } from "../lib/center/tick.mjs";
import { senderNextAlarm, DEFER_FIRST_WAIT_MS } from "../lib/center/edge/sender-wiring.mjs";
import { resetLegAskCache } from "../lib/center/watch.mjs";

import {
  EXPECTED_KINDS,
  NOW,
  leftoverWriteRecords,
  overdueRecords,
} from "./helpers/deadline-kind-fixtures.mjs";

function staticSourceKinds() {
  const tick = fs.readFileSync(new URL("../lib/center/tick.mjs", import.meta.url), "utf8");
  const transfers = fs.readFileSync(new URL("../lib/transfers.mjs", import.meta.url), "utf8");
  const kinds = new Set();
  // Every pushDeadline call site must name its kind here (or forward the
  // transfer list's deadline.kind), or a new kind could slip past the guard.
  const calls = [...tick.matchAll(/pushDeadline\(\s*out\b/g)];
  for (const call of calls) {
    const snippet = tick.slice(call.index, call.index + 120);
    const literal = snippet.match(/^pushDeadline\(\s*out,\s*"([a-z_]+)"/);
    if (literal) {
      kinds.add(literal[1]);
      continue;
    }
    assert.match(
      snippet,
      /^pushDeadline\(\s*out,\s*deadline\.kind/,
      `deadline kind is not statically listed in the guard: ${snippet.split("\n")[0]}`,
    );
  }
  for (const match of transfers.matchAll(/centerKind:\s*"([a-z_]+)"/g)) kinds.add(match[1]);
  return [...kinds].sort();
}

test("loop-1 step 8 guard: every deadline kind is listed and covered by an overdue fixture", () => {
  const sourceKinds = staticSourceKinds();
  assert.deepEqual(sourceKinds, EXPECTED_KINDS, "new deadline kind added without listing it in the guard");
  const records = overdueRecords(NOW);
  const prevBusy = process.env.CC_BUSY_LINES;
  const prevCallbacks = process.env.CC_CALLBACKS;
  const prevTransfers = process.env.CC_TRANSFERS;
  const prevCopy = process.env.COPY_OF_LIVE;
  process.env.CC_BUSY_LINES = "1";
  process.env.CC_CALLBACKS = "1";
  process.env.CC_TRANSFERS = "1";
  process.env.COPY_OF_LIVE = "1";
  let emitted;
  try {
    emitted = [...new Set(callDeadlines(records, NOW).map((d) => d.kind))].sort();
  } finally {
    if (prevBusy === undefined) delete process.env.CC_BUSY_LINES;
    else process.env.CC_BUSY_LINES = prevBusy;
    if (prevCallbacks === undefined) delete process.env.CC_CALLBACKS;
    else process.env.CC_CALLBACKS = prevCallbacks;
    if (prevTransfers === undefined) delete process.env.CC_TRANSFERS;
    else process.env.CC_TRANSFERS = prevTransfers;
    if (prevCopy === undefined) delete process.env.COPY_OF_LIVE;
    else process.env.COPY_OF_LIVE = prevCopy;
  }
  assert.deepEqual(emitted, EXPECTED_KINDS, "every listed kind has an overdue fixture record");
});

function successResponse(body) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    async text() {
      return JSON.stringify(body);
    },
  };
}

// A SQL binding with every table missing. The single exception is the first
// call_recordings insert: it returns the row so the recording hook proceeds to
// its next write (the row update), which fails like everything else. Letting
// that insert fail would enter insertRecordingRow's real 250 ms retry sleep
// while the fake clock stays still, stalling this one-fake-hour test.
function missingTablesDb() {
  const missing = (table) => {
    const error = new Error(`no such table: ${table}`);
    error.code = "SQLITE_ERROR";
    return error;
  };
  return {
    prepare(text) {
      const sqlText = String(text);
      const table = /(?:into|from|update)\s+([a-z_]+)/i.exec(sqlText)?.[1] ?? "unknown";
      const statement = {
        bind() {
          return statement;
        },
        async all() {
          if (/^\s*insert\s+into\s+call_recordings\b/i.test(sqlText)) {
            return { results: [{ id: "rec_failed" }], meta: { changes: 1 } };
          }
          throw missing(table);
        },
        async first() {
          throw missing(table);
        },
        async run() {
          throw missing(table);
        },
      };
      return statement;
    },
    async batch() {
      throw missing("history_entries");
    },
  };
}

async function runKindHour(t, { transfers, busyLines, failingWrites = false }) {
  const prevEnv = {
    SOFTPHONE_RELAY_URL: process.env.SOFTPHONE_RELAY_URL,
    CENTER_RELAY_URL: process.env.CENTER_RELAY_URL,
    APP_PUBLIC_URL: process.env.APP_PUBLIC_URL,
  };
  process.env.SOFTPHONE_RELAY_URL = "https://relay.example.test";
  process.env.CENTER_RELAY_URL = "https://relay.example.test";
  process.env.APP_PUBLIC_URL = "https://site.example.test";
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init = {}) => {
    const target = String(url);
    if (target.includes("/v1/rooms/")) {
      const browsers = target.includes("/rooms/lost/") ? [{ user: "agt_maya" }] : [];
      return successResponse({ telnyxConnected: false, browsers });
    }
    if (target.includes("/calls/")) {
      const method = String(init?.method ?? "GET").toUpperCase();
      if (method === "GET") return successResponse({ data: { state: "ended" } });
      return successResponse({ data: { call_control_id: "cc-stub" } });
    }
    if (target.includes("relay.example.test")) {
      return successResponse({ ok: true });
    }
    return successResponse({ data: { ok: true } });
  };
  resetLegAskCache();
  const world = await createRealActors({
    start: NOW,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: transfers, CC_BUSY_LINES: busyLines, CC_CALLBACKS: busyLines },
    extraEnv: failingWrites ? { DB: missingTablesDb() } : {},
  });
  t.after(async () => {
    await world.close();
    globalThis.fetch = realFetch;
    for (const [key, value] of Object.entries(prevEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const records = overdueRecords(world.platform.now);
  if (failingWrites) Object.assign(records, leftoverWriteRecords(world.platform.now));
  await world.centerActor.submit({ type: "app.bootstrap", internal: true, records });
  world.platform.resetCounts();
  world.centerCalls.length = 0;
  world.senderKicks.length = 0;
  world.senderRuns.length = 0;

  await world.platform.runFor(3_600_000, { maxEvents: 2_000_000 });

  const centerAlarms = world.platform.alarmDeliveries.filter((e) => e.actor === "center").length;
  const senderAlarms = world.platform.alarmDeliveries.filter((e) => e.actor === "sender").length;
  const warningCount = (name) =>
    world.warnings.filter((args) => args[0] === name).length;
  return {
    alarms: centerAlarms + senderAlarms,
    centerAlarms,
    senderAlarms,
    kicks: world.senderKicks.length,
    senderRuns: world.senderRuns.length,
    alarmErrors: world.platform.alarmErrors.length,
    historyWriteFailures: warningCount("history_write_failed"),
    recordingWriteFailures: warningCount("recording_row_save_failed"),
    warnings: world.warnings.slice(0, 5),
  };
}

for (const transfers of ["0", "1"]) {
  for (const busyLines of ["0", "1"]) {
    test(`loop-1 step 8 guard: one overdue record of every deadline kind stays under 60 alarms for an hour (transfers=${transfers}, busy=${busyLines})`, async (t) => {
      const result = await runKindHour(t, { transfers, busyLines });
      assert.equal(result.alarmErrors, 0, "alarms do not throw");
      assert.ok(result.centerAlarms > 0, "the Center alarm runs after a restart");
      assert.ok(
        result.alarms <= 60,
        `transfers=${transfers} busy=${busyLines}: ${JSON.stringify(result)}`,
      );
    });
  }
}

// The changeover poll may look once per 15 s for the first hour after Center
// start: at most 240 looks. An alarm may fire up to 400 ms early, find nothing
// due and re-arm for the same moment, so one look can cost two Center alarm
// deliveries. The remaining 60 is the plain guard budget above for every
// overdue deadline kind plus the retries from the history writer and recording
// hook while their writes fail. 240 * 2 + 60 = 540 alarms across both actors.
const FAILING_WRITES_ALARM_LIMIT = 540;

for (const transfers of ["0", "1"]) {
  for (const busyLines of ["0", "1"]) {
    test(`loop-1 step 8 guard: changeover poll, missing tables, failing history and recording writes stay under ${FAILING_WRITES_ALARM_LIMIT} alarms (transfers=${transfers}, busy=${busyLines})`, async (t) => {
      const result = await runKindHour(t, { transfers, busyLines, failingWrites: true });
      assert.equal(result.alarmErrors, 0, "alarms do not throw");
      assert.ok(result.centerAlarms > 0, "the Center alarm runs after a restart");
      assert.ok(result.historyWriteFailures > 0, "history writes were attempted and failed");
      assert.ok(
        result.recordingWriteFailures > 0,
        "recording writes were attempted and failed",
      );
      assert.ok(
        result.alarms <= FAILING_WRITES_ALARM_LIMIT,
        `transfers=${transfers} busy=${busyLines}: ${JSON.stringify(result)}`,
      );
    });
  }
}

// Floor guard: a ceiling alone would pass if a wake-up were dropped. Every
// kind of waiting work names who wakes it after a restart, and the checks
// below make the real arming code show a finite alarm for each waker.
const RESTART_WAKERS = {
  ...Object.fromEntries(
    EXPECTED_KINDS.map((kind) => [
      kind,
      "Center alarm: centerWakeAt -> nextRunAt (stored deadline)",
    ]),
  ),
  changeover_request: "Center alarm: centerWakeAt -> changeover look (now + 1 s)",
  waiting_command: "Center start alarm -> Center kick -> Sender arm (hasCommands)",
  waiting_history: "Center start alarm -> Center kick -> Sender arm (hasHistory)",
  recording_rows: "Sender alarm: senderNextAlarm -> recordingHook nextAt",
  deferred_row: "Sender alarm: senderNextAlarm -> deferred retry nextAt",
  history_retry: "Sender alarm: senderNextAlarm -> historyHook nextAt",
  sender_failure: "Sender alarm: senderNextAlarm -> failureDelayMs",
};

test("loop-1 step 8 guard floor: every kind of waiting work names who wakes it after a restart", () => {
  for (const kind of EXPECTED_KINDS) {
    assert.match(
      RESTART_WAKERS[kind] ?? "",
      /^Center alarm: centerWakeAt -> nextRunAt/,
      `deadline kind ${kind} has no named Center alarm wake after a restart`,
    );
  }
  const nonDeadline = Object.keys(RESTART_WAKERS)
    .filter((kind) => !EXPECTED_KINDS.includes(kind))
    .sort();
  assert.deepEqual(nonDeadline, [
    "changeover_request",
    "deferred_row",
    "history_retry",
    "recording_rows",
    "sender_failure",
    "waiting_command",
    "waiting_history",
  ]);
  // All stored deadline kinds together wake the Center at the 1 s minimum.
  assert.equal(nextRunAt({}, overdueRecords(NOW), NOW), NOW + 1000);
});

function bootWorld(t, options) {
  return createRealActors({
    start: NOW,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" },
    ...options,
  }).then((world) => {
    // Close each world before the next one patches Date.now, so worlds never
    // nest their fake clocks. t.after covers an assertion failure mid-world.
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      await world.close();
    };
    t.after(close);
    return { world, close };
  });
}

test("loop-1 step 8 guard floor: each waiting work waker arms a finite alarm after a restart", async (t) => {
  const switches = { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" };

  // Changeover request: DB binding and nothing else arms the first look.
  {
    const { world, close } = await bootWorld(t, { extraEnv: { DB: missingTablesDb() } });
    assert.equal(
      await world.centerCtx.storage.getAlarm(),
      NOW + 1000,
      RESTART_WAKERS.changeover_request,
    );
    await close();
  }

  // Waiting history row: Center start alarm wakes the unarmed Sender.
  {
    const records = {
      settings: { mode: "demo", softphone: false },
      "history:hist_floor": {
        id: "hist_floor",
        finishedAt: NOW - 60_000,
        call: {
          id: "hist_floor",
          state: "ended",
          direction: "inbound",
          queue_id: "q_intake",
          created_at: new Date(NOW - 120_000).toISOString(),
          ended_at: new Date(NOW - 60_000).toISOString(),
        },
        legs: [],
      },
    };
    const { world, close } = await bootWorld(t, {
      centerRecords: records,
      extraEnv: { DB: missingTablesDb() },
    });
    assert.equal(await world.senderCtx.storage.getAlarm(), null, "Sender starts unarmed");
    assert.equal(
      await world.centerCtx.storage.getAlarm(),
      NOW + 1000,
      RESTART_WAKERS.waiting_history,
    );
    await world.centerActor.alarm();
    await world.platform.settle();
    assert.ok(world.senderKicks.length >= 1, RESTART_WAKERS.waiting_history);
    await close();
  }

  // Waiting command row: Center start alarm wakes the unarmed Sender.
  {
    const records = {
      settings: { mode: "demo", softphone: false },
      "cmd:cmd_floor": {
        id: "cmd_floor",
        seq: 1,
        kind: "command",
        callId: "call_floor",
        command: "hold",
        params: { type: "hold", sessionId: "call_floor", callControlId: "cc-floor" },
        commandId: "cmd_floor",
        atMostOnce: false,
        expiresAt: NOW + 60_000,
        phase: "due",
        attempts: 0,
        leaseUntil: null,
        nextAttemptAt: null,
        result: null,
        turn: 1,
        createdAt: NOW,
        sentAt: null,
      },
    };
    const { world, close } = await bootWorld(t, { centerRecords: records });
    assert.equal(await world.senderCtx.storage.getAlarm(), null, "Sender starts unarmed");
    assert.equal(
      await world.centerCtx.storage.getAlarm(),
      NOW + 1000,
      RESTART_WAKERS.waiting_command,
    );
    await world.centerActor.alarm();
    await world.platform.settle();
    assert.ok(world.senderKicks.length >= 1, RESTART_WAKERS.waiting_command);
    await close();
  }

  // Sender waiting work: senderNextAlarm names a finite moment for each kind.
  assert.equal(
    senderNextAlarm({ now: NOW, work: { hasCommands: true, hasHistory: false } }),
    NOW + 1000,
    "waiting commands wake the Sender 1 s later",
  );
  assert.equal(
    senderNextAlarm({ now: NOW, work: { hasCommands: false, hasHistory: true } }),
    NOW + 1000,
    "waiting history wakes the Sender 1 s later",
  );
  assert.equal(
    senderNextAlarm({
      now: NOW,
      work: { hasCommands: false, hasHistory: false },
      recordingHook: { hasWork: () => true, nextAt: () => NOW + 60_000 },
    }),
    NOW + 60_000,
    RESTART_WAKERS.recording_rows,
  );
  assert.equal(
    senderNextAlarm({
      now: NOW,
      work: { hasCommands: true, hasHistory: false },
      info: {
        deferred: [{ id: "row-1", reason: "TELNYX_API_KEY" }],
        sendable: false,
        deferNextAt: NOW + DEFER_FIRST_WAIT_MS,
      },
    }),
    NOW + DEFER_FIRST_WAIT_MS,
    RESTART_WAKERS.deferred_row,
  );
  assert.equal(
    senderNextAlarm({
      now: NOW,
      work: { hasCommands: false, hasHistory: false },
      historyHook: { hasWork: () => true, nextAt: () => NOW + 5000 },
    }),
    NOW + 5000,
    RESTART_WAKERS.history_retry,
  );
  assert.equal(
    senderNextAlarm({
      now: NOW,
      info: { failureDelayMs: 1000 },
    }),
    NOW + 1000,
    RESTART_WAKERS.sender_failure,
  );
});
