import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { createSender } from "../lib/center/sender.mjs";
import { createRealActors } from "./helpers/center-actor-harness.mjs";

const START = 1_700_000_000_000;

function buildPlans() {
  return {
    "test.cmd": (state, event) => ({ commands: event.commands ?? [] }),
    "outbox.markResult": (state, event) => ({ result: { ok: true, removed: 1 } }),
  };
}

function quietLogger() {
  return { warn() {}, info() {}, error() {} };
}

function command(type, callId) {
  return { command: type, callId, params: { type, sessionId: callId, callControlId: `cc-${callId}` } };
}

test("loop-1 step 5: Center alarm does not wake Sender for a deadline with no rows", async (t) => {
  const world = await createRealActors({
    start: START,
    switches: { CC_PERSON_LOGIN: "1", CC_TRANSFERS: "0", CC_BUSY_LINES: "0" },
  });
  t.after(() => world.close());
  await world.centerActor.submit({
    type: "app.bootstrap",
    internal: true,
    records: {
      settings: { mode: "demo", softphone: false },
      "presence:grace": { until: START + 1000 },
    },
  });
  await world.senderCtx.storage.deleteAlarm();
  world.platform.now = START + 1000;
  world.platform.resetCounts();

  await world.centerActor.alarm();
  await world.platform.settle();
  assert.equal(world.senderKicks.length, 0, "no commands or history: no sender wake");
});

test("loop-1 step 5: Sender housekeeping runs one at a time with one queued rerun, new rows send meanwhile", async (t) => {
  const store = new MemoryStore({ records: { meta: { schema: 1 } } });
  const center = await openCenter({ store, plans: buildPlans(), clock: () => 10_000 });
  let hookActive = 0;
  let maxHook = 0;
  let hookCalls = 0;
  let releaseHook = null;
  let hookEnteredResolve = null;
  const hookEntered = new Promise((resolve) => {
    hookEnteredResolve = resolve;
  });
  let armActive = 0;
  let maxArm = 0;
  const armCalls = [];
  const started = [];
  const sender = createSender({
    center,
    clock: () => 10_000,
    timeoutMs: 500,
    logger: quietLogger(),
    dueHooks: [
      async () => {
        hookActive += 1;
        hookCalls += 1;
        maxHook = Math.max(maxHook, hookActive);
        try {
          if (hookCalls === 1) {
            hookEnteredResolve();
            await new Promise((resolve) => {
              releaseHook = resolve;
            });
          }
        } finally {
          hookActive -= 1;
        }
      },
    ],
    arm: async () => {
      armActive += 1;
      maxArm = Math.max(maxArm, armActive);
      try {
        armCalls.push(10_000);
        await Promise.resolve();
      } finally {
        armActive -= 1;
      }
    },
    execute: async (row) => {
      started.push(row.command);
      return {};
    },
  });
  t.after(() => releaseHook?.());
  await center.submit({ type: "test.cmd", commands: [command("speak", "c1")] });
  const first = sender.runOnce(10_000);
  await hookEntered;
  assert.equal(maxHook, 1, "first housekeeping run entered");

  await center.submit({ type: "test.cmd", commands: [command("answer", "c2")] });
  const second = sender.runOnce(10_000);
  const third = sender.runOnce(10_000);
  for (let i = 0; i < 50 && !started.includes("answer"); i += 1) await Promise.resolve();
  assert.equal(started.includes("answer"), true, "new row sends while housekeeping is busy");
  assert.equal(maxHook, 1, "housekeeping never overlaps");
  assert.equal(armCalls.length, 0, "arming waits for the busy housekeeping run");

  releaseHook();
  await Promise.all([first, second, third]);
  assert.equal(maxHook, 1, "still no overlap");
  assert.equal(hookCalls, 2, "one more housekeeping run for requests that arrived meanwhile");
  assert.equal(maxArm, 1, "arming never overlaps");
  assert.equal(armCalls.length >= 2, true, "arming ran after the busy run and the rerun");
});
