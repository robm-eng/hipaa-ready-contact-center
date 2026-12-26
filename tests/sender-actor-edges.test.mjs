import test, { mock } from "node:test";
import assert from "node:assert/strict";
import { SenderActor } from "../lib/center/edge/center-actor.ts";
import { withEnv, memoryStorage, actorCtx, secrets, centerStub } from "./helpers/review8-helpers.mjs";

const NOW = 1_700_000_000_000;

async function flush(count = 60) {
  for (let i = 0; i < count; i += 1) await Promise.resolve();
}

function fakeClock(t, start = NOW) {
  const realNow = Date.now;
  let now = start;
  Date.now = () => now;
  t.after(() => {
    Date.now = realNow;
  });
  return {
    get now() {
      return now;
    },
    set now(value) {
      now = Number(value);
    },
    plus(ms) {
      now += ms;
      return now;
    },
  };
}

function captureWarn(t) {
  const warns = [];
  const original = console.warn;
  console.warn = (...args) => {
    warns.push(args);
  };
  t.after(() => {
    console.warn = original;
  });
  return warns;
}

function stepWarnings(warns, step) {
  return warns.filter(
    (args) =>
      String(args[0] ?? "").includes("sender_housekeeping_step_failed") &&
      args[1] &&
      typeof args[1] === "object" &&
      args[1].step === step,
  );
}

function startActor(t, center, extraEnv = {}) {
  const storage = memoryStorage();
  const box = actorCtx(t, storage);
  const sender = new SenderActor(box.ctx, {
    SECRETS: secrets(),
    CENTER: { idFromName: () => center },
    ...extraEnv,
  });
  return { sender, storage, box };
}

test("sender actor: arm takes the clock when arming after a slow run", async (t) => {
  withEnv(t);
  const clock = fakeClock(t);
  const workAt = [];
  const center = centerStub({
    async due() {
      return [];
    },
    async work(at) {
      workAt.push(at);
      return { hasCommands: true, hasHistory: false, nextAt: null };
    },
  });
  const { sender, storage } = startActor(t, center, { DB: {} });
  await sender.health();
  sender.recordingHook = async () => {
    clock.plus(60_000);
    return { delayed: true };
  };
  await sender.alarm();
  assert.equal(workAt.at(-1), NOW + 60_000, "arming asks the Center at the arming moment");
  assert.equal(
    await storage.getAlarm(),
    NOW + 61_000,
    "a 60 s run must arm from the later clock, not the run start",
  );
});

test("sender actor: a hanging hook times out at 20 s, logs hooks, backs off, arms, and ignores its late answer", async (t) => {
  withEnv(t);
  const clock = fakeClock(t);
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const warns = captureWarn(t);
  const center = centerStub({
    async due() {
      return [];
    },
    async work() {
      return { hasCommands: false, hasHistory: false, nextAt: null };
    },
  });
  const { sender, storage } = startActor(t, center, { DB: {} });
  await sender.health();
  let hookCalls = 0;
  let lateResolve = null;
  sender.recordingHook = () => {
    hookCalls += 1;
    if (hookCalls === 1) {
      return new Promise((resolve) => {
        lateResolve = resolve;
      });
    }
    return Promise.resolve({ ok: true });
  };
  let settled = false;
  let caught = null;
  const run = sender.alarm().then(
    () => {
      settled = true;
    },
    (error) => {
      settled = true;
      caught = error;
    },
  );
  await flush();
  assert.equal(hookCalls, 1, "hook started");
  clock.plus(19_999);
  mock.timers.tick(19_999);
  await flush();
  assert.equal(settled, false, "hook timeout is not earlier than 20 s");
  clock.plus(1);
  mock.timers.tick(1);
  await flush();
  await run;
  assert.equal(caught, null, "timeout is handled, not thrown");
  assert.equal(settled, true, "hanging hook cannot hold the housekeeping run forever");
  assert.equal(
    await storage.getAlarm(),
    NOW + 20_000 + 1000,
    "failed hook counts for backoff and still arms",
  );
  const logged = stepWarnings(warns, "hooks");
  assert.equal(logged.length, 1, "logs which step timed out");
  assert.equal(logged[0][1].timeout, true);
  assert.match(String(logged[0][1].message), /timed out/i);

  lateResolve({ late: true });
  await flush();
  assert.equal(
    await storage.getAlarm(),
    NOW + 20_000 + 1000,
    "late hook answer cannot move the alarm",
  );
  assert.equal(hookCalls, 1, "late hook answer does not start another run");

  clock.now = NOW + 20_000 + 1000;
  await sender.alarm();
  assert.equal(await storage.getAlarm(), null, "a later healthy run clears the alarm");
  assert.equal(stepWarnings(warns, "hooks").length, 1, "health reset does not re-log old failure");
});

test("sender actor: a hanging Center backstop call times out at 10 s, logs backstop, backs off and arms", async (t) => {
  withEnv(t);
  const clock = fakeClock(t);
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const warns = captureWarn(t);
  const workArgs = [];
  const late = [];
  let workCalls = 0;
  const center = centerStub({
    async due() {
      return [];
    },
    work(at) {
      workArgs.push(at);
      workCalls += 1;
      if (workCalls === 1 || workCalls === 3) {
        return new Promise((resolve) => {
          late.push(resolve);
        });
      }
      return Promise.resolve({ hasCommands: false, hasHistory: false, nextAt: null });
    },
  });
  const { sender, storage } = startActor(t, center);
  await sender.health();

  let settled = false;
  const first = sender.alarm().then(() => {
    settled = true;
  });
  await flush();
  clock.plus(9_999);
  mock.timers.tick(9_999);
  await flush();
  assert.equal(settled, false, "Center call timeout is not earlier than 10 s");
  clock.plus(1);
  mock.timers.tick(1);
  await flush();
  await first;
  assert.equal(settled, true, "hanging Center call cannot hold the run forever");
  assert.equal(
    await storage.getAlarm(),
    NOW + 10_000 + 1000,
    "first step failure backoff is 1 s and still arms",
  );
  assert.equal(stepWarnings(warns, "backstop").length, 1, "logs backstop step timeout");
  assert.equal(stepWarnings(warns, "backstop")[0][1].timeout, true);
  assert.equal(workArgs.length, 2, "arm still runs after the backstop timed out");

  late[0]({ hasCommands: true, hasHistory: false, nextAt: null });
  await flush();
  assert.equal(
    await storage.getAlarm(),
    NOW + 10_000 + 1000,
    "late Center answer cannot move the alarm",
  );
  assert.equal(workArgs.length, 2, "late Center answer does not trigger extra work");

  // A second failure doubles the backoff; the late first answer still does nothing.
  clock.now = NOW + 11_000;
  let secondSettled = false;
  const second = sender.alarm().then(() => {
    secondSettled = true;
  });
  await flush();
  clock.plus(10_000);
  mock.timers.tick(10_000);
  await flush();
  await second;
  assert.equal(secondSettled, true);
  assert.equal(
    await storage.getAlarm(),
    NOW + 11_000 + 10_000 + 2000,
    "second consecutive failure waits 2 s",
  );
  late[1]({ hasCommands: false, hasHistory: false, nextAt: null });
  await flush();
  assert.equal(await storage.getAlarm(), NOW + 23_000, "second late answer ignored");
  assert.equal(stepWarnings(warns, "backstop").length, 2);
});

test("sender actor: a hanging Center arming call times out at 10 s, logs arm, arms through fallback and ignores late answer", async (t) => {
  withEnv(t);
  const clock = fakeClock(t);
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const warns = captureWarn(t);
  let workCalls = 0;
  let lateResolve = null;
  const center = centerStub({
    async due() {
      return [];
    },
    work() {
      workCalls += 1;
      if (workCalls === 2) {
        return new Promise((resolve) => {
          lateResolve = resolve;
        });
      }
      return Promise.resolve({ hasCommands: false, hasHistory: false, nextAt: null });
    },
  });
  const { sender, storage } = startActor(t, center);
  await sender.health();
  let settled = false;
  const run = sender.alarm().then(() => {
    settled = true;
  });
  await flush();
  clock.plus(10_000);
  mock.timers.tick(10_000);
  await flush();
  await run;
  assert.equal(settled, true, "hanging arming Center call is bounded");
  assert.equal(workCalls, 2, "arm asked the Center and timed out");
  assert.equal(
    await storage.getAlarm(),
    NOW + 10_000 + 1000,
    "fallback still arms with the failure backoff",
  );
  const logged = stepWarnings(warns, "arm");
  assert.equal(logged.length, 1, "logs the arm step timeout");
  assert.equal(logged[0][1].timeout, true);

  lateResolve({ hasCommands: true, hasHistory: false, nextAt: null });
  await flush();
  assert.equal(await storage.getAlarm(), NOW + 11_000, "late arming answer cannot move alarm");
  assert.equal(workCalls, 2, "late arming answer does not cause extra Center call");

  clock.now = NOW + 11_000;
  await sender.alarm();
  assert.equal(workCalls, 4, "next healthy run asks the Center again in backstop and arm");
  assert.equal(await storage.getAlarm(), null, "healthy run clears the failure alarm");
});
