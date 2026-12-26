import test from "node:test";
import assert from "node:assert/strict";
import { createRealActors, pendingCallback, seedRecords } from "./helpers/center-actor-harness.mjs";

const START = 1_700_000_000_000;
const iso = (ms) => new Date(ms).toISOString();

function entries(world) {
  return world.warnings
    .map((args) => {
      for (const arg of args) {
        if (typeof arg !== "string") continue;
        try {
          const parsed = JSON.parse(arg);
          if (parsed && typeof parsed === "object") return parsed;
        } catch {}
      }
      return { msg: String(args[0] ?? "") };
    })
    .filter(Boolean);
}

function failingError() {
  return Object.assign(new Error("boom"), { status: 503, code: "BACKOFF_TEST" });
}

test("loop-1 step 4: both actor alarm handlers catch, log reason and re-arm with backoff", async (t) => {
  const world = await createRealActors({
    start: START,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" },
    // This test patches in-memory methods on the actor instances.
    evictBetweenCalls: false,
  });
  t.after(() => world.close());

  // Center actor alarm throws twice, then succeeds, then throws again.
  const realCenterAlarm = world.centerActor.core.alarm.bind(world.centerActor.core);
  world.centerActor.core.alarm = async () => {
    throw failingError();
  };
  await world.centerActor.alarm();
  assert.equal(await world.centerCtx.storage.getAlarm(), world.platform.now + 1000, "center first backoff");
  await world.centerActor.alarm();
  assert.equal(await world.centerCtx.storage.getAlarm(), world.platform.now + 2000, "center doubled backoff");
  world.centerActor.core.alarm = realCenterAlarm;
  await world.centerActor.alarm();
  assert.equal(await world.centerCtx.storage.getAlarm(), null, "center success cleared alarm");
  world.centerActor.core.alarm = async () => {
    throw failingError();
  };
  await world.centerActor.alarm();
  assert.equal(await world.centerCtx.storage.getAlarm(), world.platform.now + 1000, "center backoff reset on success");
  world.centerActor.core.alarm = realCenterAlarm;

  // Sender actor alarm throws twice, then succeeds, then throws again.
  world.senderActor.sender = {
    async runOnce() {
      throw failingError();
    },
  };
  await world.senderActor.alarm();
  assert.equal(await world.senderCtx.storage.getAlarm(), world.platform.now + 1000, "sender first backoff");
  await world.senderActor.alarm();
  assert.equal(await world.senderCtx.storage.getAlarm(), world.platform.now + 2000, "sender doubled backoff");
  world.senderActor.sender = null;
  await world.senderActor.alarm();
  assert.equal(await world.senderCtx.storage.getAlarm(), null, "sender success cleared alarm");
  world.senderActor.sender = {
    async runOnce() {
      throw failingError();
    },
  };
  await world.senderActor.alarm();
  assert.equal(await world.senderCtx.storage.getAlarm(), world.platform.now + 1000, "sender backoff reset on success");

  const logged = entries(world);
  for (const msg of ["center_alarm_failed", "sender_alarm_failed"]) {
    const row = logged.find((entry) => entry.msg === msg);
    assert.ok(row, `logged ${msg}`);
    assert.equal(row.message, "boom");
    assert.equal(row.status, 503);
  }
});

test("loop-1 step 4: lost Center alarm is restored by the Sender backstop on real actors", async (t) => {
  const world = await createRealActors({
    start: START,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "1", CC_CALLBACKS: "1" },
    // With eviction on, any Center call re-runs the constructor and re-arms
    // the deleted alarm from storage before the Sender backstop is needed.
    // Keep the Center warm so this test exercises the Sender backstop itself.
    evictBetweenCalls: false,
  });
  t.after(() => world.close());

  const records = seedRecords({ callbacks: [], at: START });
  const cb = pendingCallback("c1", START);
  cb.scheduled_at = iso(START + 10_000);
  records["callback:c1"] = cb;
  await world.centerActor.submit({ type: "app.bootstrap", internal: true, records });
  assert.equal(await world.centerCtx.storage.getAlarm(), START + 10_000, "center alarm armed");
  // Sender backstop alarm exists, then Center's own alarm is lost.
  await world.senderActor.alarm();
  await world.centerCtx.storage.deleteAlarm();
  world.platform.resetCounts();

  await world.platform.runFor(14_000);

  const { records: after } = await world.centerActor.changes(0);
  const row = after["callback:c1"];
  assert.ok(row?.order_since, "sender backstop ran Center due work and ordered the callback");
  assert.ok(world.centerCalls.includes("runDue"), "backstop called the Center runDue port");
});

test("loop-1 step 4: Center alarm wakes Sender only when rows wait and Sender has no alarm", async (t) => {
  const world = await createRealActors({
    start: START,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" },
  });
  t.after(() => world.close());

  const records = {
    settings: { mode: "demo", softphone: false },
    "presence:grace": { until: START + 1000 },
    "cmd:cmd_1": {
      id: "cmd_1",
      seq: 1,
      kind: "command",
      callId: "c1",
      command: "hold",
      params: { type: "hold", sessionId: "c1", callControlId: "cc-1" },
      commandId: "cmd_1",
      atMostOnce: false,
      expiresAt: START + 60_000,
      phase: "due",
      attempts: 0,
      leaseUntil: null,
      nextAttemptAt: null,
      result: null,
      turn: 1,
      createdAt: START,
      sentAt: null,
    },
  };
  await world.centerActor.submit({ type: "app.bootstrap", internal: true, records });
  await world.senderCtx.storage.setAlarm(START + 30_000);
  world.platform.now = START + 1000;
  world.platform.resetCounts();

  await world.centerActor.alarm();
  await world.platform.settle();
  assert.equal(world.senderKicks.length, 0, "sender already armed: Center does not wake it");

  await world.senderCtx.storage.deleteAlarm();
  await world.centerActor.alarm();
  await world.platform.settle();
  assert.equal(world.senderKicks.length, 1, "rows wait and sender has no alarm: Center wakes it");
});
