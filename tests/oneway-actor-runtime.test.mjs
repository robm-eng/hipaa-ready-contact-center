import test from "node:test";
import assert from "node:assert/strict";
import {
  createActorPlatform,
  createRealActors,
  seedRecords,
} from "./helpers/center-actor-harness.mjs";

const NOW = 1_700_000_000_000;
const RELEASE = { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" };

test("runtime harness: alarms fire up to 400 ms early and a re-arm for the same moment waits for it", async () => {
  const platform = createActorPlatform({ start: NOW, alarmEarlyMs: 400 });
  const seen = [];
  let ctx = null;
  const actor = {
    alarm(info) {
      seen.push({ now: platform.now, info });
      if (seen.length === 1) return ctx.storage.setAlarm(NOW + 1000);
    },
  };
  ctx = platform.register("probe", actor).ctx;
  await ctx.storage.setAlarm(NOW + 1000);
  await platform.runFor(1500);
  assert.deepEqual(
    seen.map((entry) => entry.now - NOW),
    [600, 1000],
    "early delivery then exact delivery for the same scheduled moment",
  );
  assert.deepEqual(
    seen.map((entry) => entry.info),
    [
      { retryCount: 0, isRetry: false },
      { retryCount: 0, isRetry: false },
    ],
  );
  assert.equal(await ctx.storage.getAlarm(), null, "the fired alarm is consumed");
  platform.stopTimers();

  // The default early offset is deterministic and never more than 400 ms.
  const plain = createActorPlatform({ start: NOW });
  let firedAt = null;
  plain.register("probe", {
    alarm() {
      firedAt = plain.now;
    },
  });
  await plain.storageFor("probe").setAlarm(NOW + 10_000);
  await plain.runFor(10_000);
  assert.ok(firedAt !== null, "alarm fired");
  const delivery = plain.alarmDeliveries[0];
  assert.ok(delivery.earlyMs >= 0 && delivery.earlyMs <= 400, `earlyMs=${delivery.earlyMs}`);
  assert.equal(firedAt, NOW + 10_000 - delivery.earlyMs);
  plain.stopTimers();
});

test("runtime harness: throwing alarm handler gets 3 redeliveries about 1 s apart, writes aborted, then alarm deleted", async (t) => {
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    evictBetweenCalls: false,
    alarmEarlyMs: 0,
  });
  t.after(() => world.close());

  const attemptTimes = [];
  world.centerActor.alarm = async () => {
    attemptTimes.push(world.platform.now);
    await world.centerCtx.storage.put("throw-key", "discarded");
    throw new Error("boom");
  };
  await world.centerCtx.storage.setAlarm(NOW + 100);
  await world.platform.runFor(6000);

  assert.equal(attemptTimes.length, 4, "initial delivery plus 3 retries");
  for (let i = 1; i < attemptTimes.length; i += 1) {
    assert.equal(attemptTimes[i] - attemptTimes[i - 1], 1000, "retry about one second after failure");
  }
  assert.deepEqual(
    world.platform.alarmDeliveries.map((entry) => entry.retryCount),
    [0, 1, 2, 3],
  );
  assert.equal(world.platform.alarmErrors.length, 4);
  for (const entry of world.platform.alarmErrors) {
    assert.equal(entry.error.message, "boom");
  }
  assert.equal(
    await world.centerCtx.storage.get("throw-key"),
    undefined,
    "a throwing alarm turn commits no writes; absent storage.get is undefined on the platform",
  );
  assert.equal(await world.centerCtx.storage.getAlarm(), null, "alarm deleted after the last retry");
});

test("runtime harness: a method is cut off at 30 s, reports ActorMethodTimeoutError and aborts its writes", async (t) => {
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    evictBetweenCalls: false,
  });
  t.after(() => world.close());

  world.centerActor.work = async () => {
    await world.centerCtx.storage.put("method-timeout-key", "discarded");
    await world.platform.after(60_000);
    return { ok: true };
  };
  const pending = world.centerActor.work().then(
    () => null,
    (error) => error,
  );
  await world.platform.runFor(30_000);
  const error = await pending;
  assert.ok(error, "the method failed");
  assert.equal(error.name, "ActorMethodTimeoutError");
  assert.equal(error.code, undefined, "platform timeout errors carry no code");
  assert.equal(error.actor, undefined);
  assert.equal(error.method, undefined);
  assert.match(error.message, /RPC method work exceeded its 30000ms wall-clock budget/);
  assert.equal(
    await world.centerCtx.storage.get("method-timeout-key"),
    undefined,
    "timed-out turn writes are discarded; absent storage.get is undefined on the platform",
  );
});

test("runtime harness: an alarm gets 15 min, not 30 s, and aborts its writes on timeout", async (t) => {
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    evictBetweenCalls: false,
    alarmEarlyMs: 0,
  });
  t.after(() => world.close());

  world.centerActor.alarm = async () => {
    await world.centerCtx.storage.put("alarm-timeout-key", "discarded");
    await world.platform.after(1_200_000);
  };
  await world.centerCtx.storage.setAlarm(NOW + 1000);
  await world.platform.runFor(902_000, { maxEvents: 5000 });

  assert.equal(world.platform.alarmErrors.length, 1, "the first timeout failed the alarm run");
  const error = world.platform.alarmErrors[0].error;
  assert.equal(error.name, "ActorMethodTimeoutError");
  assert.equal(error.code, undefined);
  assert.match(error.message, /RPC method alarm exceeded its 900000ms wall-clock budget/);
  assert.equal(world.platform.now - NOW, 902_000, "1 s cold start + 15 min alarm budget");
  assert.equal(
    await world.centerCtx.storage.get("alarm-timeout-key"),
    undefined,
    "timed-out alarm writes are discarded; absent storage.get is undefined on the platform",
  );
});

test("runtime harness: answer waits for the flush before the method returns", async (t) => {
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
    evictBetweenCalls: false,
    flushDelayMs: 250,
  });
  t.after(() => world.close());

  await world.centerActor.health();
  world.centerActor.work = async () => {
    await world.centerCtx.storage.put("flush-key", "value");
    return { ok: true };
  };
  const before = world.platform.now;
  const result = await world.centerActor.work();
  assert.deepEqual(result, { ok: true });
  assert.equal(world.platform.now - before, 250, "the answer was held for the 250 ms flush");
  assert.equal(await world.centerCtx.storage.get("flush-key"), "value");
});

test("runtime harness: first activation 1 s, eviction drops memory but keeps storage, actor calls 5-15 ms", async (t) => {
  const world = await createRealActors({
    start: NOW,
    switches: RELEASE,
  });
  t.after(() => world.close());

  const beforeCenter = world.platform.now;
  await world.centerActor.submit({
    type: "app.bootstrap",
    internal: true,
    records: seedRecords({ at: NOW }),
  });
  assert.equal(world.platform.now - beforeCenter, 1000, "Center first activation cold start");
  assert.equal(world.activations[0].actor, "center");
  assert.equal(world.activations[0].first, true);
  assert.equal(world.activations[0].coldStartMs, 1000);

  world.centerActor.core.__memoryOnly = "lost-on-eviction";

  const beforeSender = world.platform.now;
  await world.senderActor.health();
  assert.equal(world.platform.now - beforeSender, 1000, "Sender first activation cold start");
  assert.equal(world.activations[1].actor, "sender");
  assert.equal(world.activations[1].first, true);
  assert.equal(world.activations[1].coldStartMs, 1000);

  const beforeAsk = world.platform.now;
  const full = await world.centerActor.changes(0, "lost-epoch");
  assert.equal(full.records.settings.mode, "demo", "storage survived the Center eviction");
  assert.equal(world.centerActor.core.__memoryOnly, undefined, "instance memory did not survive");
  assert.equal(world.platform.now - beforeAsk, 0, "a later activation has no cold start cost");
  assert.ok(world.evictions > 0, "actors were evicted between calls");
  assert.ok(
    world.activations.some((entry) => entry.first === false && entry.coldStartMs === 0),
    "evicted activations are recorded without a cold start",
  );

  const beforeAlarm = world.platform.now;
  world.callLatencies.length = 0;
  await world.senderActor.alarm();
  const latencies = world.callLatencies;
  assert.ok(latencies.length > 0, "the Sender called the Center through the actor binding");
  for (const entry of latencies) {
    assert.equal(entry.from, "sender");
    assert.equal(entry.to, "center");
    assert.ok(entry.ms >= 5 && entry.ms <= 15, `${entry.method} took ${entry.ms} ms`);
  }
  assert.equal(
    world.platform.now - beforeAlarm,
    latencies.reduce((total, entry) => total + entry.ms, 0),
    "between activations only actor-to-actor latency is charged",
  );
});
