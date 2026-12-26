import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { createRealActors } from "./helpers/center-actor-harness.mjs";
import { seedCallRecords } from "../lib/center/calls.mjs";
import { resetLegAskCache } from "../lib/center/watch.mjs";
import { lineRule } from "../lib/lines.mjs";
import { createSqliteBinding } from "../scripts/changeover-db.mjs";
import { createCallEngine } from "../lib/call-engine.mjs";
import { captureEngineRecords } from "../lib/center/engine-turn.mjs";
import {
  RECORD_TRANSFER_FORMAT,
  canonicalJson,
  summarizeRecordSet,
} from "../lib/center/edge/transfer-records.mjs";
import {
  importTransferIdForRequest,
  liveCenterRecords,
} from "../lib/center/changeover-requests.mjs";

const START = 1_700_000_000_000;
const HOUR = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const RELEASE = { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" };

function response(body) {
  return {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    async text() {
      return JSON.stringify(body);
    },
  };
}

function timeoutError() {
  return Object.assign(new Error("timed out"), { name: "TimeoutError" });
}

function liveRecords(now = START, count = 1, overrides = {}) {
  const records = {
    meta: { schema: 1, outboxSeq: 0, relay: {} },
    settings: {
      mode: "live",
      softphone: false,
      connectionId: "conn1",
      autoRing: false,
      fromNumber: "+12028675300",
    },
    "queue:q1": { id: "q1", name: "Intake", skill: "intake", max_wait_seconds: 600 },
    "agent:agt_maya": {
      id: "agt_maya",
      name: "Maya",
      status: "Busy",
      created_at: iso(now - 300_000),
      updated_at: iso(now - 300_000),
    },
  };
  for (let i = 1; i <= count; i += 1) {
    const callId = `c${i}`;
    const legId = `l${i}`;
    records[`call:${callId}`] = {
      id: callId,
      state: "bridged",
      direction: "inbound",
      queue_id: "q1",
      agent_id: "agt_maya",
      offered_agent_id: "agt_maya",
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      created_at: iso(now - 200_000),
      updated_at: iso(now - 100_000),
      connected_at: iso(now - 100_000),
      parts: [],
      staff_audio: "telnyx",
      ...overrides,
    };
    records[`leg:${legId}`] = {
      id: legId,
      work_item_id: callId,
      leg_role: "customer",
      state: "answered",
      call_control_id: `cc-${i}`,
      created_at: iso(now - 200_000),
      updated_at: iso(now - 100_000),
    };
    records[`watch:${legId}`] = {
      legId,
      callId,
      callControlId: `cc-${i}`,
      nextCheckAt: now - 1000,
      attempts: 0,
      lastCheckedAt: null,
      lastOutcome: null,
    };
  }
  return records;
}

function emptyDb() {
  return {
    prepare(text) {
      const stmt = {
        bind() {
          return stmt;
        },
        async all() {
          if (/changeover_requests/i.test(String(text))) {
            throw Object.assign(new Error("no such table: changeover_requests"), {
              code: "SQLITE_ERROR",
            });
          }
          return { results: [] };
        },
        async run() {
          if (/changeover_requests/i.test(String(text))) {
            throw Object.assign(new Error("no such table: changeover_requests"), {
              code: "SQLITE_ERROR",
            });
          }
          return { meta: { changes: 0 } };
        },
      };
      return stmt;
    },
    async batch() {
      return [];
    },
  };
}

function windowStats(world, start, end) {
  const alarms = world.platform.alarmDeliveries.filter((a) => a.now >= start && a.now < end);
  const turns = world.turnLog.filter((t) => t.at >= start && t.at < end);
  const tells = world.tellLog.filter((t) => t.at >= start && t.at < end);
  const kicks = world.kickLog.filter((k) => k.at >= start && k.at < end);
  return {
    centerAlarms: alarms.filter((a) => a.actor === "center").length,
    senderAlarms: alarms.filter((a) => a.actor === "sender").length,
    alarms: alarms.length,
    centerTurns: turns.filter((t) => t.actor === "center").length,
    senderTurns: turns.filter((t) => t.actor === "sender").length,
    turns: turns.length,
    tells: tells.length,
    kicks: kicks.length,
  };
}

function perMinute(world, start, totalMs) {
  const minutes = [];
  for (let m = 0; m < Math.ceil(totalMs / 60_000); m += 1) {
    const from = start + m * 60_000;
    minutes.push({ minute: m, ...windowStats(world, from, from + 60_000) });
  }
  return minutes;
}

function minutePeaks(minutes) {
  const keys = ["centerAlarms", "senderAlarms", "alarms", "centerTurns", "senderTurns", "turns", "tells", "kicks"];
  const peaks = {};
  for (const key of keys) peaks[key] = Math.max(0, ...minutes.map((row) => row[key]));
  return peaks;
}

function sumMinutes(minutes) {
  const keys = ["centerAlarms", "senderAlarms", "alarms", "centerTurns", "senderTurns", "turns", "tells", "kicks"];
  const total = {};
  for (const key of keys) total[key] = minutes.reduce((sum, row) => sum + row[key], 0);
  return total;
}

function stats(world) {
  return windowStats(world, -Infinity, Infinity);
}

async function withFetch(t, impl) {
  const realFetch = globalThis.fetch;
  globalThis.fetch = impl;
  t.after(() => {
    globalThis.fetch = realFetch;
  });
}

function assertBounded(peaks, bounds, label) {
  for (const [key, max] of Object.entries(bounds)) {
    assert.ok(
      peaks[key] <= max,
      `${label}: ${key} peak ${peaks[key]} exceeds bound ${max} (${JSON.stringify(peaks)})`,
    );
  }
}

function assertSettled(world, label) {
  assert.equal(world.platform.alarmErrors.length, 0, `${label}: no alarm errors`);
  assert.equal(world.deadlock, null, `${label}: no deadlock`);
}

function report(name, payload) {
  process.stderr.write(`${name} ${JSON.stringify(payload)}\n`);
}

function liveQueuedRecords() {
  const engine = createCallEngine({
    settings: { mode: "demo", autoRing: false, softphone: false },
  });
  const first = engine.enqueueInbound({
    caller_number: "+12125550100",
    destination_number: "+12028675300",
    queue_id: "q_intake",
  });
  const second = engine.enqueueInbound({
    caller_number: "+12125550101",
    destination_number: "+12028675300",
    queue_id: "q_referral",
  });
  const records = captureEngineRecords(engine);
  records.settings = {
    ...records.settings,
    mode: "demo",
    autoRing: false,
    softphone: false,
  };
  records.meta = { schema: 1, outboxSeq: 0, relay: {} };
  records["agent:agt_maya"] = {
    ...records["agent:agt_maya"],
    endpoint_type: "pstn",
    endpoint_value: "+16175501234",
    pstn_endpoint: "+16175501234",
  };
  records["agent:agt_luis"] = {
    ...records["agent:agt_luis"],
    endpoint_type: "pstn",
    endpoint_value: "+16175501235",
    pstn_endpoint: "+16175501235",
  };
  return { records, callIds: [first.call.id, second.call.id] };
}

function aliveResult(legId = "l1", callId = "c1", callControlId = "cc-1") {
  return {
    legId,
    callId,
    callControlId,
    outcome: "alive",
    callState: "active",
  };
}

function endedResult(legId = "l1", callId = "c1", callControlId = "cc-1") {
  return {
    legId,
    callId,
    callControlId,
    outcome: "ended",
    callState: "ended",
  };
}

function checksPayload(id, watchResults) {
  return {
    checks: {
      id,
      results: {
        relayResults: [],
        watchResults,
        relayLegResults: [],
        watchDeferred: [],
        hasSoftphoneLate: false,
      },
    },
  };
}

function handout(world) {
  return world.centerCtx.storage.data.get("__center_check_handout") ?? null;
}

function recordSnapshot(record) {
  return record === undefined ? undefined : structuredClone(record);
}

async function apiFetch(url, init) {
  const target = String(url);
  const method = String(init?.method ?? "GET").toUpperCase();
  if (method !== "GET") {
    if (target.includes("/actions/join")) return response({ data: { joined: true } });
    if (target.endsWith("/v2/conferences")) return response({ data: { id: "conf-test", conference_id: "conf-test" } });
    if (target.endsWith("/v2/calls")) return response({ data: { call_control_id: "dial-agent-1" } });
    return response({ data: {} });
  }
  return response({ data: { state: "active", is_alive: true } });
}

function refusingDb() {
  const stats = { requests: 0 };
  const busy = () => {
    stats.requests += 1;
    return Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
  };
  const db = {
    stats,
    prepare() {
      stats.requests += 1;
      const stmt = {
        bind() {
          return stmt;
        },
        async all() {
          throw busy();
        },
        async run() {
          throw busy();
        },
        async first() {
          throw busy();
        },
      };
      return stmt;
    },
    async all() {
      throw busy();
    },
    async run() {
      throw busy();
    },
    async first() {
      throw busy();
    },
    async batch() {
      throw busy();
    },
  };
  return db;
}

function slowSqlBinding(binding, { delayMs = 5000, getPlatform }) {
  const stats = { requests: 0, inFlight: 0, stopped: false };
  let releaseStop;
  const stopped = new Promise((resolve) => {
    releaseStop = resolve;
  });
  async function wait() {
    stats.requests += 1;
    stats.inFlight += 1;
    try {
      if (stats.stopped) return;
      await Promise.race([getPlatform().after(delayMs), stopped]);
    } finally {
      stats.inFlight -= 1;
    }
  }
  function wrapStatement(statement) {
    const wrapped = {
      bind(...values) {
        statement.bind(...values);
        return wrapped;
      },
      async all() {
        await wait();
        return await statement.all();
      },
      async run() {
        await wait();
        return await statement.run();
      },
      async first() {
        await wait();
        return await statement.first();
      },
      get __text() {
        return statement.__text;
      },
      get __params() {
        return statement.__params;
      },
      get __owner() {
        return wrapper;
      },
      get __inner() {
        return statement;
      },
    };
    return wrapped;
  }
  const wrapper = {
    stats,
    kind: "sqlite-binding-slow",
    prepare(text) {
      return wrapStatement(binding.prepare(text));
    },
    async batch(statements = []) {
      await wait();
      return binding.batch(statements.map((statement) => statement.__inner ?? statement));
    },
    stop() {
      stats.stopped = true;
      releaseStop();
    },
  };
  return wrapper;
}

const MIGRATION_FILES = [
  "001_init.sql",
  "007_platform.sql",
  "013_center_store.sql",
  "014_call_history.sql",
  "015_audit_history.sql",
  "016_recording.sql",
  "031_changeover_requests.sql",
  "032_changeover_clear.sql",
];

function createTestDb(t) {
  const db = new DatabaseSync(":memory:");
  db.function("now", () => new Date(Date.now()).toISOString());
  for (const file of MIGRATION_FILES) {
    db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), "utf8"));
  }
  t.after(() => db.close());
  return { db, binding: createSqliteBinding(db) };
}

function insertOpenRequest(db, id, kind, at = START) {
  db.prepare(
    "insert into changeover_requests (id, kind, created_at, state) values (?, ?, ?, 'open')",
  ).run(id, kind, iso(at));

}

function selectRequest(db, id) {
  return db
    .prepare("select id, kind, state, count, hash, error, finished_at from changeover_requests where id = ?")
    .get(id);
}

function seedSqlCenterRecords(db, records) {
  db.exec("delete from center_records");
  const insert = db.prepare(
    "insert into center_records (key, value, updated_at) values (?, ?, ?)",
  );
  const stamp = iso(START);
  for (const key of Object.keys(records).sort()) {
    insert.run(key, JSON.stringify(records[key]), stamp);
  }
  db.prepare("update center_version set version = version + 1 where id = 'main'").run();
}

function readSqlCenterRecords(db) {
  const rows = db.prepare("select key, value from center_records order by key").all();
  const records = {};
  for (const row of rows) records[row.key] = JSON.parse(row.value);
  return records;
}

function setRequestManifest(db, id, summary) {
  db.prepare("update changeover_requests set count = ?, hash = ? where id = ?").run(
    summary.count,
    summary.hash,
    id,
  );
}

function importSourceRecords() {
  const source = { settings: { mode: "demo", autoRing: false } };
  for (let i = 0; i < 205; i += 1) {
    const id = `ctc_${String(i).padStart(3, "0")}`;
    source[`contact:${id}`] = { id, name: `Fictional Contact ${i}` };
  }
  return source;
}

function runSummary(world, start, durationMs) {
  const minutes = perMinute(world, start, durationMs);
  const peaks = minutePeaks(minutes);
  const total = sumMinutes(minutes);
  return {
    durationMs,
    peaks,
    total,
    turnsPerMinute: Math.round((total.turns / Math.max(1, durationMs / 60_000)) * 10) / 10,
  };
}

async function advanceUntil(world, predicate, limitMs, stepMs = 250) {
  let waited = 0;
  while (!predicate() && waited < limitMs) {
    await world.platform.runFor(stepMs, { maxEvents: 1_000_000 });
    waited += stepMs;
  }
  return predicate();
}

test("attack 1: nothing happening for 24 hours with an idle DB binding stays small and flat", async (t) => {
  await withFetch(t, async () => response({ data: {} }));
  resetLegAskCache();
  const world = await createRealActors({
    start: START,
    switches: RELEASE,
    extraEnv: { DB: emptyDb() },
  });
  t.after(() => world.close());
  await world.centerActor.submit({ type: "app.bootstrap", internal: true, records: seedCallRecords({ settings: { mode: "demo", softphone: false } }) });
  world.resetStats();
  const start = world.platform.now;
  const hours = [];
  for (let h = 0; h < 24; h += 1) {
    await world.platform.runFor(HOUR, { maxEvents: 2_000_000 });
    hours.push({ hour: h + 1, ...windowStats(world, start + h * HOUR, start + (h + 1) * HOUR) });
  }
  const minutes = perMinute(world, start, 24 * HOUR);
  const peaks = minutePeaks(minutes);
  const total = sumMinutes(minutes);
  report("attack 1", {
    hours: hours.slice(0, 3).concat(hours.slice(-2)),
    peaks,
    total,
    turnsPerMinute: Math.round((total.turns / (24 * 60)) * 10) / 10,
  });
  assertSettled(world, "attack 1");
  assert.equal(hours.length, 24);
  for (const row of hours) {
    assert.ok(row.alarms <= 520, `hour ${row.hour} alarms ${row.alarms}`);
    assert.ok(row.centerAlarms <= 260, `hour ${row.hour} center alarms ${row.centerAlarms}`);
    assert.ok(row.senderAlarms <= 260, `hour ${row.hour} sender alarms ${row.senderAlarms}`);
    assert.ok(row.centerTurns <= 2100, `hour ${row.hour} center turns ${row.centerTurns}`);
    assert.ok(row.senderTurns <= 520, `hour ${row.hour} sender turns ${row.senderTurns}`);
    assert.ok(row.turns <= 2600, `hour ${row.hour} turns ${row.turns}`);
    assert.ok(row.tells <= 300, `hour ${row.hour} tells ${row.tells}`);
    assert.ok(row.kicks <= 300, `hour ${row.hour} kicks ${row.kicks}`);
  }
  const spread = (key) => Math.max(...hours.map((h) => h[key])) - Math.min(...hours.map((h) => h[key]));
  assert.ok(spread("alarms") <= 10, `alarms/hour spread ${spread("alarms")}`);
  assert.ok(spread("centerTurns") <= 60, `center turns/hour spread ${spread("centerTurns")}`);
  assert.ok(spread("senderTurns") <= 10, `sender turns/hour spread ${spread("senderTurns")}`);
  assert.ok(spread("turns") <= 60, `turns/hour spread ${spread("turns")}`);
  assert.ok(spread("tells") <= 6, `tells/hour spread ${spread("tells")}`);
  assert.ok(spread("kicks") <= 6, `kicks/hour spread ${spread("kicks")}`);
  assertBounded(
    peaks,
    { alarms: 16, centerAlarms: 8, senderAlarms: 8, centerTurns: 60, senderTurns: 16, turns: 80, tells: 8, kicks: 8 },
    "attack 1 minute",
  );
});

test("attack 2: 10 live calls with checks due and network always timing out for 1 hour", async (t) => {
  await withFetch(t, async () => {
    throw timeoutError();
  });
  resetLegAskCache();
  const world = await createRealActors({
    start: START,
    switches: RELEASE,
  });
  t.after(() => world.close());
  await world.centerActor.submit({
    type: "app.bootstrap",
    internal: true,
    records: liveRecords(START, 10),
  });
  world.resetStats();
  const start = world.platform.now;
  await world.platform.runFor(HOUR, { maxEvents: 5_000_000 });
  const minutes = perMinute(world, start, HOUR);
  const peaks = minutePeaks(minutes);
  const total = sumMinutes(minutes);
  report("attack 2", { peaks, total, turnsPerMinute: Math.round((total.turns / 60) * 10) / 10 });
  assertSettled(world, "attack 2");
  assertBounded(
    peaks,
    { alarms: 40, centerAlarms: 20, senderAlarms: 20, centerTurns: 120, senderTurns: 40, turns: 150, tells: 16, kicks: 8 },
    "attack 2 minute",
  );
  assert.ok(total.turns <= 3000, `attack 2 total turns ${total.turns}`);
  const after = world.centerActor.core.read();
  for (let i = 1; i <= 10; i += 1) {
    assert.equal(after[`call:c${i}`]?.state, "bridged", `call c${i} stays bridged`);
    assert.ok(after[`watch:l${i}`], `watch l${i} still scheduled`);
  }
});

async function pendingCheckFetch() {
  let startedResolve;
  const started = new Promise((resolve) => {
    startedResolve = resolve;
  });
  let release;
  let count = 0;
  async function impl(url, init) {
    const target = String(url);
    const method = String(init?.method ?? "GET").toUpperCase();
    if (method !== "GET") {
      if (target.includes("/actions/join")) return response({ data: { joined: true } });
      if (target.endsWith("/v2/conferences")) return response({ data: { id: "conf-test", conference_id: "conf-test" } });
      if (target.endsWith("/v2/calls")) return response({ data: { call_control_id: "dial-agent-1" } });
      return response({ data: {} });
    }
    count += 1;
    if (count === 1) {
      startedResolve();
      return await new Promise((resolve) => {
        release = resolve;
      });
    }
    return response({ data: { state: "active", is_alive: true } });
  }
  return {
    impl,
    started,
    release(value) {
      release(value);
    },
    get count() {
      return count;
    },
  };
}

const BY = { personId: null };
const LEGACY_ADMIN = { role: "admin" };

test("attack 5: an old check result never changes a call after customer, staff, hold/resume or pass-on", async (t) => {
  let currentFetch = null;
  await withFetch(t, (...args) => currentFetch(...args));
  const outcomes = [];

  async function scenario(name, { records, switches, mutate, verify, fetchResponse }) {
    const control = await pendingCheckFetch();
    currentFetch = control.impl;
    resetLegAskCache();
    const world = await createRealActors({
      start: START,
      switches,
      centerRecords: records,
    });
    try {
      await world.platform.runFor(4000);
      await control.started;
      const before = await mutate(world);
      control.release(fetchResponse());
      await world.platform.runFor(2000);
      const after = world.centerActor.core.read();
      verify(world, before, after);
      assertSettled(world, `attack 5 ${name}`);
      outcomes.push({ name, fetchCount: control.count });
    } finally {
      world.close();
    }
  }

  const baseSwitches = { ...RELEASE, CC_PERSON_LOGIN: "0" };

  await scenario("caller hangup", {
    records: liveRecords(START, 1),
    switches: baseSwitches,
    async mutate(world) {
      const hung = await world.centerActor.submit({
        type: "call.hangupReceived",
        internal: true,
        callControlId: "cc-1",
        hangupCause: "normal_clearing",
        clientState: { role: "customer", sessionId: "c1" },
      });
      assert.equal(hung?.result?.ok, true, JSON.stringify(hung));
      const snapshot = world.centerActor.core.read();
      assert.equal(snapshot["call:c1"]?.state, "ended", JSON.stringify(snapshot["call:c1"]));
      return {
        call: recordSnapshot(snapshot["call:c1"]),
        agent: recordSnapshot(snapshot["agent:agt_maya"]),
      };
    },
    fetchResponse: () => response({ data: { state: "ended" } }),
    verify(_world, before, after) {
      assert.deepEqual(after["call:c1"], before.call, "hung-up call is unchanged by old result");
      assert.deepEqual(after["agent:agt_maya"], before.agent, "agent is unchanged by old result");
      assert.equal(after["history:c1"], undefined, "no history is created by old result");
    },
  });

  {
    const engine = createCallEngine({
      settings: {
        mode: "live",
        connectionId: "conn1",
        fromNumber: "+12028675300",
        softphone: false,
        autoRing: false,
        requireAcceptance: false,
      },
    });
    const startedCall = engine.enqueueInbound({
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      queue_id: "q_intake",
      call_control_id: "cc-1",
    });
    const callId = startedCall.call.id;
    const records = captureEngineRecords(engine);
    records.meta = { schema: 1, outboxSeq: 0, relay: {} };
    records.settings = {
      ...records.settings,
      mode: "live",
      connectionId: "conn1",
      fromNumber: "+12028675300",
      softphone: false,
      autoRing: false,
      requireAcceptance: false,
    };
    records["call:" + callId] = {
      ...records["call:" + callId],
      offered_agent_id: "agt_maya",
    };
    records["agent:agt_maya"] = {
      ...records["agent:agt_maya"],
      status: "Available",
      endpoint_type: "pstn",
      pstn_endpoint: "+16175501234",
      endpoint_value: "+16175501234",
    };
    const leg = Object.values(records).find(
      (value) => value && value.leg_role === "customer" && value.work_item_id === callId,
    );
    assert.ok(leg, "customer leg exists");
    records[`watch:${leg.id}`] = {
      legId: leg.id,
      callId,
      callControlId: "cc-1",
      nextCheckAt: START - 1000,
      attempts: 0,
      lastCheckedAt: null,
      lastOutcome: null,
    };
    await scenario("staff answers", {
      records,
      switches: baseSwitches,
      async mutate(world) {
        const answered = await world.centerActor.submit({
          type: "call.answerQueued",
          agentId: "agt_maya",
          callId,
          by: BY,
          legacy_viewer: LEGACY_ADMIN,
        });
        assert.equal(answered?.result?.call?.id, callId, JSON.stringify(answered));
        await world.centerActor.submit({
          type: "call.onAgentAnswered",
          internal: true,
          sessionId: callId,
          callControlId: "agent-cc-1",
          options: { requireAcceptance: false },
        });
        await world.centerActor.submit({
          type: "call.onBridged",
          internal: true,
          sessionId: callId,
        });
        const snapshot = world.centerActor.core.read();
        assert.equal(snapshot[`call:${callId}`]?.state, "bridged", JSON.stringify(snapshot[`call:${callId}`]));
        assert.equal(snapshot["agent:agt_maya"]?.status, "Busy", JSON.stringify(snapshot["agent:agt_maya"]));
        return {
          callId,
          call: recordSnapshot(snapshot[`call:${callId}`]),
          agent: recordSnapshot(snapshot["agent:agt_maya"]),
        };
      },
      fetchResponse: () => response({ data: { state: "ended" } }),
      verify(_world, before, after) {
        const call = after[`call:${before.callId}`] ?? after[`history:${before.callId}`]?.call;
        assert.ok(call, "call still exists");
        assert.equal(call.state, "bridged", "answered call stays bridged");
        assert.equal(call.agent_id, "agt_maya", "call is not re-offered or requeued");
        assert.equal(call.offered_agent_id, "agt_maya", "offer stays on Maya");
        assert.deepEqual(after[`call:${before.callId}`], before.call, "call snapshot is unchanged");
        assert.deepEqual(after["agent:agt_maya"], before.agent, "agent stays unchanged and Busy");
      },
    });
  }

  await scenario("hold then resume", {
    records: liveRecords(START, 1),
    switches: baseSwitches,
    async mutate(world) {
      await world.centerActor.submit({
        type: "call.hold",
        callId: "c1",
        by: BY,
        legacy_viewer: LEGACY_ADMIN,
      });
      await world.centerActor.submit({
        type: "call.confirmControl",
        callId: "c1",
        control: "hold",
        ok: true,
        internal: true,
      });
      const afterHold = world.centerActor.core.read()["call:c1"];
      assert.equal(afterHold.state, "held", JSON.stringify(afterHold));
      await world.centerActor.submit({
        type: "call.unhold",
        callId: "c1",
        by: BY,
        legacy_viewer: LEGACY_ADMIN,
      });
      await world.centerActor.submit({
        type: "call.confirmControl",
        callId: "c1",
        control: "unhold",
        ok: true,
        internal: true,
      });
      const snapshot = world.centerActor.core.read();
      assert.equal(snapshot["call:c1"].state, "bridged", JSON.stringify(snapshot["call:c1"]));
      return {
        call: recordSnapshot(snapshot["call:c1"]),
        agent: recordSnapshot(snapshot["agent:agt_maya"]),
      };
    },
    fetchResponse: () => response({ data: { state: "ended" } }),
    verify(_world, before, after) {
      assert.equal(after["call:c1"]?.state, "bridged", "old check must not end the resumed call");
      assert.deepEqual(after["call:c1"], before.call, "resumed call is unchanged");
      assert.deepEqual(after["agent:agt_maya"], before.agent, "agent is unchanged");
    },
  });

  {
    const records = liveRecords(START, 1);
    records["agent:agt_maya"] = {
      ...records["agent:agt_maya"],
      display_name: "Maya Chen",
      role_label: "Intake Coordinator",
      skills: [
        { skill: "intake", proficiency: 9 },
        { skill: "referral", proficiency: 6 },
      ],
      endpoint_type: "pstn",
      pstn_endpoint: "+16175501234",
      endpoint_value: "+16175501234",
    };
    records["agent:agt_luis"] = {
      id: "agt_luis",
      display_name: "Luis Ortega",
      role_label: "Referral Coordinator",
      skills: [
        { skill: "referral", proficiency: 9 },
        { skill: "intake", proficiency: 5 },
      ],
      status: "Available",
      endpoint_type: "pstn",
      pstn_endpoint: "+16175501235",
      endpoint_value: "+16175501235",
      created_at: iso(START - 300_000),
      updated_at: iso(START - 300_000),
    };
    for (const agentId of ["agt_maya", "agt_luis"]) {
      records[`presence:${agentId}`] = {
        tab: `tab-${agentId}`,
        ready: true,
        mic: "granted",
        epoch: `epoch-${agentId}`,
        seq: 1,
        last_seen_ms: START,
        updated_at: iso(START),
      };
    }
    await scenario("pass-on", {
      records,
      switches: { ...baseSwitches, CC_TRANSFERS: "1" },
      async mutate(world) {
        const startedTransfer = await world.centerActor.submit({
          type: "transfer.start",
          callId: "c1",
          agentId: "agt_maya",
          kind: "send_straight",
          target: { kind: "agent", id: "agt_luis", label: "Luis Ortega" },
          by: BY,
          legacy_viewer: LEGACY_ADMIN,
        });
        assert.notEqual(startedTransfer?.result?.ok, false, JSON.stringify(startedTransfer));
        const startedRecord = world.centerActor.core.read()["call:c1"];
        const transferId = startedRecord?.transfer?.id;
        assert.ok(transferId, "transfer started");
        const transferAnswer = await world.centerActor.submit({
          type: "transfer.answer",
          callId: "c1",
          agentId: "agt_luis",
          transferId,
          socketConnected: true,
          by: BY,
          legacy_viewer: LEGACY_ADMIN,
        });
        assert.notEqual(transferAnswer?.result?.ok, false, JSON.stringify(transferAnswer));
        const live = await world.centerActor.submit({
          type: "transfer.userLive",
          callId: "c1",
          agentId: "agt_luis",
          transferId,
          internal: true,
        });
        assert.notEqual(live?.result?.ok, false, JSON.stringify(live));
        const snapshot = world.centerActor.core.read();
        const call = snapshot["call:c1"];
        assert.equal(call.state, "bridged", JSON.stringify(call));
        assert.equal(call.agent_id, "agt_luis", JSON.stringify(call));
        assert.equal(call.parts.length, 2, JSON.stringify(call.parts));
        assert.equal(call.transfer, null, JSON.stringify(call.transfer));
        return {
          call: recordSnapshot(call),
          agents: {
            maya: recordSnapshot(snapshot["agent:agt_maya"]),
            luis: recordSnapshot(snapshot["agent:agt_luis"]),
          },
        };
      },
      fetchResponse: () => response({ data: { state: "ended" } }),
      verify(_world, before, after) {
        assert.equal(after["call:c1"]?.state, "bridged", "passed-on call stays bridged");
        assert.equal(after["call:c1"]?.agent_id, "agt_luis", "passed-on call stays with Luis");
        assert.deepEqual(after["call:c1"], before.call, "passed-on call is unchanged");
        assert.deepEqual(after["agent:agt_maya"], before.agents.maya, "Maya is unchanged");
        assert.deepEqual(after["agent:agt_luis"], before.agents.luis, "Luis is unchanged");
      },
    });
  }

  report("attack 5", { outcomes });
});

test("attack 3: a database refusing every request or taking 5s per request never breaks background work or presses", async (t) => {
  await withFetch(t, apiFetch);
  resetLegAskCache();

  // Refusing every request for one hour with live calls.
  {
    const refusing = refusingDb();
    const world = await createRealActors({
      start: START,
      switches: RELEASE,
      centerRecords: liveRecords(START, 5),
      extraEnv: { DB: refusing },
    });
    try {
      world.resetStats();
      const start = world.platform.now;
      await world.platform.runFor(HOUR, { maxEvents: 5_000_000 });
      const summary = runSummary(world, start, HOUR);
      const after = world.centerActor.core.read();
      report("attack 3a", { ...summary, refusedRequests: refusing.stats.requests });
      assertSettled(world, "attack 3a");
      assert.ok(refusing.stats.requests > 0, "the refusing DB was exercised");
      assertBounded(
        summary.peaks,
        { alarms: 40, centerAlarms: 20, senderAlarms: 20, centerTurns: 120, senderTurns: 40, turns: 150, tells: 16, kicks: 8 },
        "attack 3a minute",
      );
      assert.ok(summary.total.turns <= 3000, `attack 3a total turns ${summary.total.turns}`);
      for (let i = 1; i <= 5; i += 1) {
        assert.equal(after[`call:c${i}`]?.state, "bridged", `call c${i} stays bridged`);
        assert.ok(after[`watch:l${i}`], `watch l${i} still scheduled`);
      }
    } finally {
      world.close();
    }
  }

  // Slow database: 5s per request, open check row, presses arrive during it.
  {
    const { db, binding } = createTestDb(t);
    insertOpenRequest(db, "chg_slow_check", "check");
    const { records, callIds } = liveQueuedRecords();
    let world = null;
    const slow = slowSqlBinding(binding, {
      delayMs: 5000,
      getPlatform: () => world.platform,
    });
    world = await createRealActors({
      start: START,
      switches: { ...RELEASE, CC_PERSON_LOGIN: "0" },
      centerRecords: records,
      extraEnv: { DB: slow },
      evictBetweenCalls: false,
    });
    try {
      world.resetStats();
      const start = world.platform.now;
      let advanced = 0;
      while (slow.stats.inFlight === 0 && advanced < 20_000) {
        await world.platform.runFor(250);
        advanced += 250;
      }
      assert.ok(slow.stats.inFlight > 0, "a slow SQL request is in flight");
      const pressAt = world.platform.now;
      const presses = Promise.all([
        world.centerActor.press({
          viewer: { role: "admin", agentId: "agt_maya" },
          action: "call:own",
          agentId: "agt_maya",
          event: { id: "press-maya-slow", type: "call.answerQueued", agentId: "agt_maya", callId: callIds[0] },
        }),
        world.centerActor.press({
          viewer: { role: "admin", agentId: "agt_luis" },
          action: "call:own",
          agentId: "agt_luis",
          event: { id: "press-luis-slow", type: "call.answerQueued", agentId: "agt_luis", callId: callIds[1] },
        }),
      ]);
      const [first, second] = await presses;
      const pressWaitMs = world.platform.now - pressAt;
      assert.equal(first.ok, true, JSON.stringify(first));
      assert.equal(second.ok, true, JSON.stringify(second));
      assert.ok(pressWaitMs <= 1000, `press waited ${pressWaitMs}ms during slow SQL`);
      assert.equal(world.maxCenterOverlap, 1, "Center runs one turn at a time");
      const afterPress = world.centerActor.core.read();
      assert.equal(afterPress[`call:${callIds[0]}`].agent_id, "agt_maya");
      assert.equal(afterPress[`call:${callIds[1]}`].agent_id, "agt_luis");
      await world.platform.runFor(20_000, { maxEvents: 1_000_000 });
      const row = selectRequest(db, "chg_slow_check");
      assert.equal(row.state, "done", JSON.stringify(row));
      assert.equal(row.error, null, JSON.stringify(row));
      assert.ok(slow.stats.requests >= 2, `slow requests ${slow.stats.requests}`);
      const summary = runSummary(world, start, world.platform.now - start);
      report("attack 3b", { ...summary, pressWaitMs, slowRequests: slow.stats.requests });
      assertSettled(world, "attack 3b");
      assertBounded(
        summary.peaks,
        { alarms: 16, centerAlarms: 8, senderAlarms: 8, centerTurns: 60, senderTurns: 16, turns: 80, tells: 8, kicks: 8 },
        "attack 3b minute",
      );
    } finally {
      slow.stop();
      await world.platform.runFor(1000);
      world.close();
    }
  }
});

test("attack 4: sender or center stops, restarts together, and results arrive twice, late or out of order", async (t) => {
  await withFetch(t, apiFetch);
  const switches = { ...RELEASE, CC_PERSON_LOGIN: "0" };
  async function openWorld() {
    resetLegAskCache();
    return await createRealActors({
      start: START,
      switches,
      centerRecords: liveRecords(START, 1),
      evictBetweenCalls: false,
    });
  }
  function watchOutcome(world) {
    return world.centerActor.core.read()["watch:l1"]?.lastOutcome ?? null;
  }
  function callState(world) {
    return world.centerActor.core.read()["call:c1"]?.state ?? null;
  }

  // Sender silent, then back.
  {
    const world = await openWorld();
    try {
      world.setMuted("sender", true);
      world.resetStats();
      const start = world.platform.now;
      await world.platform.runFor(20_000, { maxEvents: 1_000_000 });
      assert.equal(watchOutcome(world), null, "sender silent: no check result landed");
      assert.equal(handout(world) === null, false, "center still holds a handout while sender is silent");
      world.setMuted("sender", false);
      await world.platform.runFor(30_000, { maxEvents: 1_000_000 });
      assert.equal(watchOutcome(world), "alive", "sender came back and applied the check");
      assert.equal(callState(world), "bridged");
      const summary = runSummary(world, start, world.platform.now - start);
      report("attack 4a", summary);
      assertSettled(world, "attack 4a");
      assertBounded(
        summary.peaks,
        { alarms: 30, centerAlarms: 15, senderAlarms: 15, centerTurns: 80, senderTurns: 30, turns: 100, tells: 16, kicks: 8 },
        "attack 4a minute",
      );
    } finally {
      world.close();
    }
  }

  // Sender takes the checks, then stops without returning a result.
  {
    const world = await openWorld();
    try {
      world.setMuted("sender", true);
      world.resetStats();
      const start = world.platform.now;
      assert.equal(await advanceUntil(world, () => handout(world) !== null, 10_000), true);
      const taken = await world.centerActor.background(world.platform.now);
      assert.ok(taken?.checks?.id, JSON.stringify(taken));
      const takenId = taken.checks.id;
      assert.equal(handout(world)?.taken, true, "handout is marked taken");
      assert.equal(
        await advanceUntil(world, () => handout(world) !== null && handout(world).id !== takenId, 20_000),
        true,
        "center reoffers a fresh handout when the taken one never returns",
      );
      const fresh = handout(world);
      assert.notEqual(fresh.id, takenId);
      assert.equal(fresh.taken, false, "fresh handout is offered");
      world.setMuted("sender", false);
      await world.platform.runFor(30_000, { maxEvents: 1_000_000 });
      assert.equal(watchOutcome(world), "alive", "sender resumed with the fresh handout");
      const stale = await world.centerActor.backgroundResult(
        checksPayload(takenId, [endedResult("l1", "c1", "cc-1")]),
        world.platform.now,
      );
      assert.equal(stale?.staleChecks, true, JSON.stringify(stale));
      assert.equal(callState(world), "bridged", "old stopped-sender result cannot end the call");
      const summary = runSummary(world, start, world.platform.now - start);
      report("attack 4b", summary);
      assertSettled(world, "attack 4b");
      assertBounded(
        summary.peaks,
        { alarms: 30, centerAlarms: 15, senderAlarms: 15, centerTurns: 80, senderTurns: 30, turns: 110, tells: 16, kicks: 8 },
        "attack 4b minute",
      );
    } finally {
      world.close();
    }
  }

  // Center stops after taking the checks and before the result comes back.
  {
    const world = await openWorld();
    try {
      world.setMuted("sender", true);
      world.resetStats();
      const start = world.platform.now;
      assert.equal(await advanceUntil(world, () => handout(world) !== null, 10_000), true);
      const taken = await world.centerActor.background(world.platform.now);
      assert.ok(taken?.checks?.id, JSON.stringify(taken));
      const id = taken.checks.id;
      world.restartActor("center");
      const reply = await world.centerActor.backgroundResult(
        checksPayload(id, [aliveResult()]),
        world.platform.now,
      );
      assert.equal(reply?.ok, true, JSON.stringify(reply));
      assert.equal(reply?.staleChecks ?? false, false, "restarted center accepts its stored handout id");
      assert.equal(watchOutcome(world), "alive");
      assert.equal(callState(world), "bridged");
      assert.equal(handout(world), null, "handout is cleared after the result");
      const summary = runSummary(world, start, world.platform.now - start);
      report("attack 4c", summary);
      assertSettled(world, "attack 4c");
      assertBounded(
        summary.peaks,
        { alarms: 20, centerAlarms: 10, senderAlarms: 10, centerTurns: 40, senderTurns: 20, turns: 60, tells: 8, kicks: 8 },
        "attack 4c minute",
      );
    } finally {
      world.close();
    }
  }

  // Both actors restart together while a taken handout is in flight.
  {
    const world = await openWorld();
    try {
      world.setMuted("sender", true);
      world.resetStats();
      const start = world.platform.now;
      assert.equal(await advanceUntil(world, () => handout(world) !== null, 10_000), true);
      const taken = await world.centerActor.background(world.platform.now);
      const takenId = taken.checks.id;
      world.restartActor("center");
      world.restartActor("sender");
      world.setMuted("sender", false);
      assert.equal(
        await advanceUntil(world, () => watchOutcome(world) === "alive", 30_000),
        true,
        "restarted sender and center complete the check",
      );
      assert.equal(handout(world), null, "the fresh handout was consumed and cleared");
      const stale = await world.centerActor.backgroundResult(
        checksPayload(takenId, [endedResult("l1", "c1", "cc-1")]),
        world.platform.now,
      );
      assert.equal(stale?.staleChecks, true, JSON.stringify(stale));
      assert.equal(callState(world), "bridged");
      const summary = runSummary(world, start, world.platform.now - start);
      report("attack 4d", summary);
      assertSettled(world, "attack 4d");
      assertBounded(
        summary.peaks,
        { alarms: 40, centerAlarms: 20, senderAlarms: 20, centerTurns: 80, senderTurns: 30, turns: 110, tells: 16, kicks: 8 },
        "attack 4d minute",
      );
    } finally {
      world.close();
    }
  }

  // Results twice, late and out of order.
  {
    const world = await openWorld();
    try {
      world.setMuted("sender", true);
      world.resetStats();
      const start = world.platform.now;
      assert.equal(await advanceUntil(world, () => handout(world) !== null, 10_000), true);
      const first = await world.centerActor.background(world.platform.now);
      const idA = first.checks.id;
      const payloadA = checksPayload(idA, [aliveResult()]);
      const appliedA = await world.centerActor.backgroundResult(payloadA, world.platform.now);
      assert.equal(appliedA?.ok, true, JSON.stringify(appliedA));
      assert.equal(appliedA?.staleChecks ?? false, false);
      assert.equal(watchOutcome(world), "alive");
      const watchAfterA = recordSnapshot(world.centerActor.core.read()["watch:l1"]);
      const callAfterA = recordSnapshot(world.centerActor.core.read()["call:c1"]);
      const againA = await world.centerActor.backgroundResult(payloadA, world.platform.now);
      assert.equal(againA?.staleChecks, true, "same result twice is ignored the second time");
      assert.deepEqual(world.centerActor.core.read()["watch:l1"], watchAfterA, "duplicate result does not change the watch");
      assert.deepEqual(world.centerActor.core.read()["call:c1"], callAfterA, "duplicate result does not change the call");

      assert.equal(
        await advanceUntil(world, () => handout(world) !== null, 140_000, 1000),
        true,
        "next watch deadline hands out checks again",
      );
      const second = await world.centerActor.background(world.platform.now);
      const idB = second.checks.id;
      assert.notEqual(idB, idA);
      assert.equal(
        await advanceUntil(
          world,
          () => handout(world) !== null && handout(world).id !== idB && handout(world).taken === false,
          20_000,
        ),
        true,
        "late handout is reoffered with a fresh id",
      );
      const idC = handout(world).id;
      const watchBeforeStale = recordSnapshot(world.centerActor.core.read()["watch:l1"]);
      for (const [label, payload] of [
        ["late first result", payloadA],
        ["late second handout result", checksPayload(idB, [endedResult("l1", "c1", "cc-1")])],
      ]) {
        const stale = await world.centerActor.backgroundResult(payload, world.platform.now);
        assert.equal(stale?.staleChecks, true, `${label} is stale`);
        assert.equal(callState(world), "bridged", `${label} cannot end the call`);
        assert.deepEqual(world.centerActor.core.read()["watch:l1"], watchBeforeStale, `${label} does not change the watch`);
      }
      const payloadC = checksPayload(idC, [aliveResult()]);
      const appliedC = await world.centerActor.backgroundResult(payloadC, world.platform.now);
      assert.equal(appliedC?.ok, true, JSON.stringify(appliedC));
      assert.equal(appliedC?.staleChecks ?? false, false, "current result applies");
      assert.equal(watchOutcome(world), "alive");
      const afterC = await world.centerActor.backgroundResult(payloadC, world.platform.now);
      assert.equal(afterC?.staleChecks, true, "current result twice is stale once");
      const afterOld = await world.centerActor.backgroundResult(
        checksPayload(idB, [aliveResult()]),
        world.platform.now,
      );
      assert.equal(afterOld?.staleChecks, true, "old handout after current result is stale");
      assert.equal(callState(world), "bridged");
      const summary = runSummary(world, start, world.platform.now - start);
      report("attack 4e", summary);
      assertSettled(world, "attack 4e");
      assertBounded(
        summary.peaks,
        { alarms: 40, centerAlarms: 20, senderAlarms: 20, centerTurns: 80, senderTurns: 30, turns: 110, tells: 16, kicks: 8 },
        "attack 4e minute",
      );
    } finally {
      world.close();
    }
  }
});

test("attack 6: alarms firing 5 seconds early every time while two staff sites press at once", async (t) => {
  let getCount = 0;
  let releaseFirst = null;
  await withFetch(t, async (url, init) => {
    const method = String(init?.method ?? "GET").toUpperCase();
    if (method === "GET") {
      getCount += 1;
      if (getCount === 1) {
        return await new Promise((resolve) => {
          releaseFirst = () => resolve(response({ data: { state: "active", is_alive: true } }));
        });
      }
    }
    return apiFetch(url, init);
  });
  resetLegAskCache();
  const records = liveRecords(START, 2);
  records["call:c2"] = { ...records["call:c2"], agent_id: "agt_luis", offered_agent_id: "agt_luis" };
  records["agent:agt_luis"] = {
    id: "agt_luis",
    name: "Luis",
    status: "Busy",
    endpoint_type: "pstn",
    endpoint_value: "+16175501235",
    pstn_endpoint: "+16175501235",
    created_at: iso(START - 300_000),
    updated_at: iso(START - 300_000),
  };
  const world = await createRealActors({
    start: START,
    switches: { ...RELEASE, CC_PERSON_LOGIN: "0" },
    centerRecords: records,
    evictBetweenCalls: false,
    alarmEarlyMs: 5000,
    alarmEarlyCapMs: 5000,
  });
  try {
    world.resetStats();
    const start = world.platform.now;
    let advanced = 0;
    while (getCount === 0 && advanced < 20_000) {
      await world.platform.runFor(250, { maxEvents: 1_000_000 });
      advanced += 250;
    }
    assert.ok(getCount > 0, "first watch check started");
    const pressAt = world.platform.now;
    const [holdMaya, holdLuis] = await Promise.all([
      world.centerActor.press({
        viewer: { role: "admin", agentId: "agt_maya" },
        action: "call:own",
        agentId: "agt_maya",
        event: { id: "press-hold-maya", type: "call.hold", callId: "c1" },
      }),
      world.centerActor.press({
        viewer: { role: "admin", agentId: "agt_luis" },
        action: "call:own",
        agentId: "agt_luis",
        event: { id: "press-hold-luis", type: "call.hold", callId: "c2" },
      }),
    ]);
    assert.equal(holdMaya.ok, true, JSON.stringify(holdMaya));
    assert.equal(holdLuis.ok, true, JSON.stringify(holdLuis));
    assert.ok(world.platform.now - pressAt <= 1000, "concurrent presses did not stall");
    assert.equal(world.maxCenterOverlap, 1, "Center runs one turn at a time");
    const afterPress = world.centerActor.core.read();
    assert.equal(afterPress["call:c1"].agent_id, "agt_maya");
    assert.equal(afterPress["call:c2"].agent_id, "agt_luis");
    assert.equal(afterPress["call:c1"].hold_pending, "hold");
    assert.equal(afterPress["call:c2"].hold_pending, "hold");
    assert.ok(releaseFirst, "first watch request is pending");
    releaseFirst();
    await world.platform.runFor(HOUR, { maxEvents: 5_000_000 });
    const deliveries = world.platform.alarmDeliveries;
    assert.ok(deliveries.length > 0, "alarms fired");
    const earlyMsList = deliveries.map((delivery) => delivery.earlyMs);
    assert.ok(
      earlyMsList.every((earlyMs) => earlyMs <= 5000),
      `every alarm fires at most 5s early: ${JSON.stringify(earlyMsList.slice(0, 20))}`,
    );
    assert.ok(
      earlyMsList.some((earlyMs) => earlyMs >= 4000),
      "some alarms fired about 5 seconds early",
    );
    const after = world.centerActor.core.read();
    assert.equal(after["call:c1"]?.state === "ended", false, "c1 did not end");
    assert.equal(after["call:c2"]?.state === "ended", false, "c2 did not end");
    for (const [legId, callId] of [["l1", "c1"], ["l2", "c2"]]) {
      assert.ok(after[`watch:${legId}`], `watch ${legId} still exists`);
    }
    const summary = runSummary(world, start, HOUR);
    report("attack 6", {
      ...summary,
      deliveries: deliveries.length,
      earlyMax: Math.max(...earlyMsList),
      earlyFiveSecond: earlyMsList.filter((earlyMs) => earlyMs >= 4000).length,
      pressWaitMs: 0,
    });
    assertSettled(world, "attack 6");
    assertBounded(
      summary.peaks,
      { alarms: 40, centerAlarms: 20, senderAlarms: 20, centerTurns: 120, senderTurns: 40, turns: 150, tells: 16, kicks: 8 },
      "attack 6 minute",
    );
    assert.ok(summary.total.turns <= 1500, `attack 6 total turns ${summary.total.turns}`);
  } finally {
    if (releaseFirst) releaseFirst();
    world.close();
  }
});

test("attack 7: changeover export and import run to the end, including after a restart halfway", async (t) => {
  await withFetch(t, apiFetch);
  resetLegAskCache();
  const bounds = {
    alarms: 40,
    centerAlarms: 20,
    senderAlarms: 20,
    centerTurns: 160,
    senderTurns: 40,
    turns: 180,
    tells: 16,
    kicks: 8,
  };

  // Export from a seeded Center through the open request row.
  {
    const { db, binding } = createTestDb(t);
    const id = "chg_export_attack";
    insertOpenRequest(db, id, "export");
    const seed = seedCallRecords({
      settings: { mode: "demo", softphone: false, autoRing: false },
    });
    const seedRecords = liveCenterRecords(seed);
    const world = await createRealActors({
      start: START,
      switches: RELEASE,
      centerRecords: seed,
      extraEnv: { DB: binding },
    });
    try {
      world.resetStats();
      const start = world.platform.now;
      assert.ok(
        await advanceUntil(world, () => selectRequest(db, id).state !== "open", 30_000),
        "export request finished",
      );
      const liveAfter = liveCenterRecords(world.centerActor.core.read());
      const expected = summarizeRecordSet(liveAfter);
      for (const [key, value] of Object.entries(seedRecords)) {
        assert.equal(canonicalJson(liveAfter[key]), canonicalJson(value), `seed record ${key} exported`);
      }
      const row = selectRequest(db, id);
      assert.equal(row.state, "done", JSON.stringify(row));
      assert.equal(row.error, null, JSON.stringify(row));
      assert.equal(row.count, expected.count);
      assert.equal(row.hash, expected.hash);
      const stored = readSqlCenterRecords(db);
      assert.ok(
        !Object.keys(stored).some((key) => key.startsWith("__ct:")),
        "export wrote no staging keys",
      );
      assert.equal(canonicalJson(stored), canonicalJson(liveAfter));
      const elapsed = world.platform.now - start;
      if (elapsed < 60_000) {
        await world.platform.runFor(60_000 - elapsed, { maxEvents: 5_000_000 });
      }
      const summary = runSummary(world, start, Math.max(60_000, world.platform.now - start));
      report("attack 7a export", summary);
      assertSettled(world, "attack 7a");
      assertBounded(summary.peaks, bounds, "attack 7a minute");
      assert.ok(summary.total.turns <= 1500, `attack 7a total turns ${summary.total.turns}`);
    } finally {
      world.close();
    }
  }

  // Import all parts into an empty Center through the request row.
  {
    const { db, binding } = createTestDb(t);
    const id = "chg_import_attack";
    const source = importSourceRecords();
    const sourceRecords = liveCenterRecords(source);
    const expected = summarizeRecordSet(sourceRecords);
    assert.equal(expected.count, 206);
    seedSqlCenterRecords(db, sourceRecords);
    insertOpenRequest(db, id, "import");
    setRequestManifest(db, id, expected);
    const world = await createRealActors({
      start: START,
      switches: RELEASE,
      extraEnv: { DB: binding },
    });
    try {
      world.resetStats();
      const start = world.platform.now;
      assert.ok(
        await advanceUntil(world, () => selectRequest(db, id).state !== "open", 60_000),
        "import request finished",
      );
      const row = selectRequest(db, id);
      assert.equal(row.state, "done", JSON.stringify(row));
      assert.equal(row.error, null, JSON.stringify(row));
      assert.equal(row.count, expected.count);
      assert.equal(row.hash, expected.hash);
      const raw = world.centerActor.core.read();
      assert.ok(
        !Object.keys(raw).some((key) => key.startsWith("__ct:")),
        "staging keys cleared after import",
      );
      const live = liveCenterRecords(raw);
      assert.equal(summarizeRecordSet(live).count, 206);
      assert.equal(canonicalJson(live), canonicalJson(sourceRecords));
      const elapsed = world.platform.now - start;
      if (elapsed < 60_000) {
        await world.platform.runFor(60_000 - elapsed, { maxEvents: 5_000_000 });
      }
      const summary = runSummary(world, start, Math.max(60_000, world.platform.now - start));
      report("attack 7b import", summary);
      assertSettled(world, "attack 7b");
      assertBounded(summary.peaks, bounds, "attack 7b minute");
      assert.ok(summary.total.turns <= 1500, `attack 7b total turns ${summary.total.turns}`);
    } finally {
      world.close();
    }
  }

  // Import after a restart halfway: part 0 is staged in one world, then the
  // staged state boots in a fresh world that finishes through the request row.
  {
    const id = "chg_import_restart_attack";
    const source = importSourceRecords();
    const sourceRecords = liveCenterRecords(source);
    const expected = summarizeRecordSet(sourceRecords);
    const keys = Object.keys(sourceRecords).sort();
    const transferId = importTransferIdForRequest(id);
    const chunk = {};
    for (const key of keys.slice(0, 100)) chunk[key] = sourceRecords[key];
    const world1 = await createRealActors({ start: START, switches: RELEASE });
    let staged;
    try {
      const stagedResponse = await world1.centerActor.submit({
        type: "records.import",
        transferId,
        part: 0,
        parts: 3,
        format: RECORD_TRANSFER_FORMAT,
        records: chunk,
      });
      assert.equal(stagedResponse.result.imported, false, JSON.stringify(stagedResponse.result));
      assert.equal(stagedResponse.result.part, 0);
      staged = world1.centerActor.core.read();
      assert.ok(staged[`__ct:${transferId}:meta`], "import meta staged");
      assert.ok(staged[`__ct:${transferId}:part:0`], "part 0 staged");
      assert.equal(Object.keys(liveCenterRecords(staged)).length, 0);
    } finally {
      world1.close();
    }

    const { db, binding } = createTestDb(t);
    seedSqlCenterRecords(db, sourceRecords);
    insertOpenRequest(db, id, "import");
    setRequestManifest(db, id, expected);
    const world = await createRealActors({
      start: START + 30_000,
      switches: RELEASE,
      centerRecords: staged,
      extraEnv: { DB: binding },
    });
    try {
      world.resetStats();
      const start = world.platform.now;
      assert.ok(
        await advanceUntil(world, () => selectRequest(db, id).state !== "open", 60_000),
        "restarted import finished",
      );
      const row = selectRequest(db, id);
      assert.equal(row.state, "done", JSON.stringify(row));
      assert.equal(row.error, null, JSON.stringify(row));
      assert.equal(row.count, expected.count);
      assert.equal(row.hash, expected.hash);
      const raw = world.centerActor.core.read();
      assert.ok(
        !Object.keys(raw).some((key) => key.startsWith("__ct:")),
        "staging keys cleared after restarted import",
      );
      const live = liveCenterRecords(raw);
      assert.equal(canonicalJson(live), canonicalJson(sourceRecords));
      const elapsed = world.platform.now - start;
      if (elapsed < 60_000) {
        await world.platform.runFor(60_000 - elapsed, { maxEvents: 5_000_000 });
      }
      const summary = runSummary(world, start, Math.max(60_000, world.platform.now - start));
      report("attack 7c import restart", summary);
      assertSettled(world, "attack 7c");
      assertBounded(summary.peaks, bounds, "attack 7c minute");
      assert.ok(summary.total.turns <= 1500, `attack 7c total turns ${summary.total.turns}`);
    } finally {
      world.close();
    }
  }
});

test("attack 8: pending callbacks and an answer deadline add no alarms when busy lines are off", async (t) => {
  await withFetch(t, apiFetch);
  resetLegAskCache();
  const base = seedCallRecords({
    settings: { mode: "demo", softphone: false, autoRing: false },
  });
  base["call:cb_dialing"] = {
    id: "cb_dialing",
    state: "customer_dialing",
    direction: "outbound",
    queue_id: "q_intake",
    caller_number: "+16175550100",
    destination_number: "+16175550101",
    created_at: iso(START - 120_000),
    updated_at: iso(START - 5_000),
    answer_deadline: iso(START - 1_000),
    callback_id: "cb_0",
  };
  const withCallbacks = { ...base };
  for (let i = 0; i < 20; i += 1) {
    const id = `cb_${i}`;
    const row = {
      id,
      status: "pending",
      name: `Fictional Caller ${i}`,
      phone: `+1617555${String(1000 + i).slice(-4)}`,
      reason: "Call back",
      source: "caller",
      line_id: "q_intake",
      queue_id: "q_intake",
      created_at: iso(START - 600_000 - i * 1000),
      updated_at: iso(START - 60_000 - i * 1000),
      waiting_since: iso(START - 600_000 - i * 1000),
      order_since: null,
      scheduled_at: null,
      next_try_at: null,
      attempts: 0,
      asked_count: 1,
      claimed_at: null,
      agent_id: null,
      offered_agent_id: null,
      offer_expires_at: null,
      skipped_agent_ids: [],
      skipped_until: null,
      started_at: null,
      ended_at: null,
    };
    if (i % 4 === 0) {
      row.order_since = null;
      row.scheduled_at = iso(START - 60_000 - i * 1000);
    } else if (i % 4 === 1) {
      row.order_since = iso(START - 300_000);
      row.offered_agent_id = i % 8 === 1 ? "agt_maya" : "agt_luis";
      row.offer_expires_at = iso(START - 5_000 + i * 1000);
    } else if (i % 4 === 2) {
      row.order_since = iso(START - 300_000);
      row.attempts = (i % 3) + 1;
      row.next_try_at = iso(START - 120_000 + i * 1000);
    } else {
      row.order_since = null;
      row.scheduled_at = iso(START + (i - 15) * 1000);
      row.attempts = 2;
      row.next_try_at = iso(START + (i - 10) * 1000);
    }
    withCallbacks[`callback:${id}`] = row;
  }
  assert.equal(Object.keys(withCallbacks).filter((key) => key.startsWith("callback:")).length, 20);
  assert.equal(withCallbacks["call:cb_dialing"].answer_deadline, iso(START - 1_000));

  const runDay = async (records) => {
    const world = await createRealActors({
      start: START,
      switches: RELEASE,
      centerRecords: records,
    });
    try {
      assert.equal(lineRule("callbackOrdering"), false, "busy lines are off");
      await world.platform.runFor(24 * HOUR, { maxEvents: 1_000_000 });
      const summary = windowStats(world, -Infinity, Infinity);
      assert.equal(world.platform.alarmErrors.length, 0, "no alarm errors");
      assert.equal(world.deadlock, null, "no deadlock");
      return summary;
    } finally {
      world.close();
    }
  };

  const baseline = await runDay(base);
  const callbacks = await runDay(withCallbacks);
  report("attack 8", { baseline, callbacks });
  assert.deepEqual(callbacks, baseline);
  assert.equal(callbacks.alarms, 0, "no alarms from callbacks or answer deadline");
  assert.equal(callbacks.tells, 0, "no tells");
  assert.equal(callbacks.kicks, 0, "no kicks");
});
