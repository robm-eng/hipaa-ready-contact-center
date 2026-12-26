import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createCenterCore } from "../lib/center/edge/core.mjs";
import { personFixture } from "./helpers/person.mjs";

const START = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();
const CHECK_WAIT_MS = 15000;
const SIGN_IN = personFixture({ username: "save3.admin", role: "admin", staffId: "agt_maya" });

class AlarmStorage {
  constructor() {
    this.map = new Map();
    this.alarms = [];
  }
  async get(key) {
    return this.map.get(key);
  }
  async put(key, value) {
    this.map.set(key, value);
  }
  async delete(key) {
    return this.map.delete(key);
  }
  async list({ prefix = "", startAfter, limit = 1000 } = {}) {
    const keys = [...this.map.keys()]
      .filter((key) => key.startsWith(prefix) && (startAfter === undefined || key > startAfter))
      .sort()
      .slice(0, limit);
    return new Map(keys.map((key) => [key, this.map.get(key)]));
  }
  async transaction(fn) {
    return fn({
      get: async (key) => this.map.get(key),
      put: async (key, value) => {
        this.map.set(key, value);
      },
      delete: async (key) => this.map.delete(key),
    });
  }
  async getAlarm() {
    return this.alarms.length ? this.alarms.at(-1) : null;
  }
  async setAlarm(at) {
    this.alarms.push(Number(at));
  }
  async deleteAlarm() {
    this.alarms.push(null);
  }
}

function liveRecords(now = START, count = 3) {
  const records = {
    settings: {
      mode: "live",
      softphone: false,
      connectionId: "conn1",
      autoRing: false,
      fromNumber: "+12028675300",
    },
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
      line_id: "q1",
      agent_id: "agt_maya",
      offered_agent_id: "agt_maya",
      caller_number: "+12125550100",
      destination_number: "+12028675300",
      created_at: iso(now - 200_000),
      updated_at: iso(now - 100_000),
      connected_at: iso(now - 100_000),
      parts: [],
      staff_audio: "telnyx",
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

async function coreAt(storage, nowRef, extra = {}) {
  return createCenterCore({
    storage,
    clock: () => nowRef.now,
    backgroundInline: false,
    env: { CC_TRANSFERS: "0", CC_BUSY_LINES: "0" },
    ...extra,
  });
}

async function seedCore(storage, nowRef, extra = {}) {
  const core = await coreAt(storage, nowRef, extra);
  await core.submit({
    type: "app.bootstrap",
    internal: true,
    records: { ...liveRecords(nowRef.now), ...SIGN_IN.records },
  });
  return core;
}

function endedResult(callId, legId, n = 1) {
  return {
    relayResults: [],
    watchResults: [
      { legId, callId, callControlId: `cc-${n}`, outcome: "ended" },
    ],
    relayLegResults: [],
    watchDeferred: [],
    hasSoftphoneLate: false,
  };
}

test("save-fast 3.1: Sender silent for 10 min with 3 live calls and checks due: at most one Center alarm per 15 s", async () => {
  const now = { now: START };
  const storage = new AlarmStorage();
  await seedCore(storage, now);
  const fired = [];
  let guard = 0;
  for (;;) {
    guard += 1;
    assert.ok(guard < 200, "alarm loop stays bounded");
    const at = await storage.getAlarm();
    if (at === null || at > START + 600_000) break;
    now.now = Math.max(now.now, at);
    fired.push(now.now);
    await coreAt(storage, now).then((core) => core.alarm(now.now));
    // core instance is replaced each cycle to model separate alarm turns.
    if (fired.length > 0 && now.now >= START + 600_000) break;
    // Use the stored next alarm as the next delivery time.
    const next = await storage.getAlarm();
    if (next === null) break;
    now.now = next;
  }
  assert.ok(fired.length > 0, "alarms fired");
  for (let i = 1; i < fired.length; i += 1) {
    assert.ok(
      fired[i] - fired[i - 1] >= CHECK_WAIT_MS - 50,
      `alarm gap ${fired[i] - fired[i - 1]} ms is under 15 s at #${i}`,
    );
  }
  const firstHalf = fired.filter((t) => t < START + 300_000).length;
  const secondHalf = fired.filter((t) => t >= START + 300_000).length;
  assert.ok(Math.abs(firstHalf - secondHalf) <= 2, `flat count ${firstHalf} vs ${secondHalf}`);
});

test("save-fast 3.2: checks taken and lost are offered again after the in-flight deadline", async () => {
  const now = { now: START };
  const storage = new AlarmStorage();
  const core = await seedCore(storage, now);
  const first = await core.alarm(now.now);
  assert.ok(first.nextAt >= now.now + CHECK_WAIT_MS - 5, `next wake ${first.nextAt - now.now}`);
  const taken = await core.background(now.now);
  assert.ok(taken?.checks, "checks handed to Sender");
  const lostAt = now.now + CHECK_WAIT_MS;
  const again = await core.background(lostAt);
  assert.ok(again?.checks, "lost checks offered again after 15 s without restart");
  assert.notEqual(again.checks.id, taken.checks.id, "re-offer gets a new hand-out id");
});

test("save-fast 3.3: an old result is ignored for the current hand-out and checks are offered again", async () => {
  const now = { now: START };
  const storage = new AlarmStorage();
  const core = await seedCore(storage, now);
  await core.alarm(now.now);
  const oldWork = await core.background(now.now);
  assert.ok(oldWork?.checks?.id);
  now.now = START + CHECK_WAIT_MS;
  await core.alarm(now.now);
  const newWork = await core.background(now.now);
  assert.ok(newWork?.checks?.id);
  assert.notEqual(newWork.checks.id, oldWork.checks.id);
  // Old result arrives late with a matching-looking ended answer for c1.
  await core.backgroundResult({
    checks: { id: oldWork.checks.id, results: endedResult("c1", "l1", 1) },
  }, now.now);
  assert.equal((await core.changes(0)).records["call:c1"]?.state, "bridged", "old result must not end c1");
  assert.equal(await core.background(now.now), null, "current hand-out stays in flight");
  const later = now.now + CHECK_WAIT_MS;
  const offered = await core.background(later);
  assert.ok(offered?.checks, "current hand-out is offered again after its deadline");
  assert.notEqual(offered.checks.id, newWork.checks.id);
  await core.backgroundResult({
    checks: { id: offered.checks.id, results: endedResult("c1", "l1", 1) },
  }, later);
  const finalRecs = (await core.changes(0)).records;
  const endedState = finalRecs["call:c1"]?.state ?? finalRecs["history:c1"]?.call?.state;
  assert.equal(endedState, "ended", "current result applies");
});

test("save-fast 3.4: a current-id result is dropped when the call was held or ended while the check ran", async () => {
  const now = { now: START };
  const storage = new AlarmStorage();
  const core = await seedCore(storage, now);
  await core.alarm(now.now);
  const work = await core.background(now.now);
  assert.ok(work?.checks);
  // c1 is held and c2 hangs up while the checks run.
  await core.submit({ type: "call.hold", callId: "c1", ...SIGN_IN.fields });
  await core.submit({ type: "call.hangup", callId: "c2", ...SIGN_IN.fields });
  const before = (await core.changes(0)).records;
  assert.equal(before["call:c1"]?.hold_pending, "hold", "c1 hold in progress while check ran");
  assert.ok(!before["call:c2"] || before["call:c2"].state === "ended", "c2 ended while check ran");
  await core.backgroundResult({
    checks: {
      id: work.checks.id,
      results: {
        relayResults: [],
        watchResults: [
          { legId: "l1", callId: "c1", callControlId: "cc-1", outcome: "ended" },
          { legId: "l2", callId: "c2", callControlId: "cc-2", outcome: "ended" },
        ],
        relayLegResults: [],
        watchDeferred: [],
        hasSoftphoneLate: false,
      },
    },
  }, now.now);
  const after = (await core.changes(0)).records;
  assert.equal(after["call:c1"]?.state, "bridged", "stale ended result did not end the held call");
  assert.equal(after["call:c1"]?.hold_pending, "hold", "c1 hold still in progress");
  assert.ok(!after["call:c1"]?.reconciled_at, "no reconcile on the held call");
});

test("save-fast 3.5: caller hangs up while the check runs (new Center after restart sees checks due again)", async () => {
  const now = { now: START };
  const storage = new AlarmStorage();
  const core = await seedCore(storage, now);
  await core.alarm(now.now);
  const work = await core.background(now.now);
  assert.ok(work?.checks);
  // Center restarts (new memory) between the hand-out and the result.
  now.now = START + 1000;
  const restarted = await coreAt(storage, now);
  const alarm = await restarted.alarm(now.now);
  assert.ok(alarm.nextAt >= now.now + CHECK_WAIT_MS - 5, "restart arms the in-flight deadline");
  const again = await restarted.background(now.now);
  assert.ok(again?.checks, "restart hands the still-due checks out again");
  // Caller hangs up while that check runs.
  await restarted.submit({ type: "call.hangup", callId: "c2", ...SIGN_IN.fields });
  await restarted.backgroundResult({
    checks: { id: again.checks.id, results: endedResult("c2", "l2", 2) },
  }, now.now);
  const recs = (await restarted.changes(0)).records;
  assert.equal(recs["call:c2"].state, "ended");
});

test("save-fast 3.6: changeover look is offered again at nextLookAt after the Sender loses it, active key appears once", async () => {
  const source = readFileSync(new URL("../lib/center/edge/core.mjs", import.meta.url), "utf8");
  const block = source.slice(source.indexOf("function scheduleChangeover"), source.indexOf("function pollDelay"));
  const returns = block.split("return {").slice(1).map((part) => part.slice(0, part.indexOf("};")));
  assert.equal(returns.length, 2, "two return objects");
  for (const obj of returns) assert.equal((obj.match(/\bactive:/g) ?? []).length, 1, "one active key per object");
  const db = {
    prepare() {
      const stmt = {
        bind() {
          return stmt;
        },
        async all() {
          throw Object.assign(new Error("no such table: changeover_requests"), { code: "SQLITE_ERROR" });
        },
        async run() {
          throw Object.assign(new Error("no such table: changeover_requests"), { code: "SQLITE_ERROR" });
        },
      };
      return stmt;
    },
    async batch() {
      throw Object.assign(new Error("no such table: changeover_requests"), { code: "SQLITE_ERROR" });
    },
  };
  const now = { now: START };
  const storage = new AlarmStorage();
  const core = await seedCore(storage, now, {
    env: { DB: db, CC_TRANSFERS: "0", CC_BUSY_LINES: "0", COPY_OF_LIVE: "0" },
  });
  const first = await core.alarm(now.now);
  assert.equal(first.changeover?.pending, true, "first alarm schedules a changeover look");
  const taken = await core.background(now.now);
  assert.equal(taken?.changeover, true, "Sender takes the changeover look");
  // Sender is silent and the result is lost; the next look is due at nextLookAt.
  const nextAt = first.nextAt;
  assert.ok(Number.isFinite(nextAt), "next look is armed");
  now.now = nextAt;
  const second = await core.alarm(now.now);
  assert.equal(second.changeover?.pending, true, "changeover look is pending again at nextLookAt");
  const again = await core.background(now.now);
  assert.equal(again?.changeover, true, "changeover look offered again");
});
