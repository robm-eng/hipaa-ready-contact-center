import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { createSender } from "../lib/center/sender.mjs";
import { classifyTelnyxError } from "../lib/telnyx-errors.mjs";
import * as dialChecks from "../lib/center/dial-checks.mjs";

const FOLLOW_UPS = [
  "call.attachControlId",
  "call.confirmControl",
  "call.dialFailed",
];

function buildPlans() {
  const plans = {
    "test.cmd": (state, event) => ({
      changes: event.changes ?? {},
      commands: event.commands ?? [],
    }),
  };
  for (const type of FOLLOW_UPS) {
    plans[type] = (state, event) => ({
      changes: { events: [...(state.events ?? []), event] },
      result: { ok: true },
    });
  }
  return plans;
}

function quietLogger() {
  return { warn() {}, info() {}, error() {} };
}

function command(overrides = {}) {
  return {
    command: overrides.type,
    callId: overrides.callId ?? overrides.sessionId ?? "c1",
    params: overrides,
    ...(overrides.expiresAt === undefined ? {} : { expiresAt: overrides.expiresAt }),
  };
}

async function openDialCenter() {
  const store = new MemoryStore({ records: { meta: { schema: 1 } } });
  const center = await openCenter({ store, plans: buildPlans(), clock: () => 10_000 });
  return center;
}

test("dial pacing: 30 dials per second per account in fixed 5 s windows", () => {
  assert.equal(typeof dialChecks.createDialPacer, "function");
  const pacer = dialChecks.createDialPacer();
  let allowed = 0;
  for (let i = 0; i < 30; i += 1) {
    const slot = pacer.take("acct-a", 10_000);
    assert.equal(slot.allowed, true);
    allowed += 1;
  }
  const burst = pacer.take("acct-a", 10_000);
  assert.equal(burst.allowed, false);
  assert.equal(burst.waitMs, 1000);
  // Another account has its own bucket.
  assert.equal(pacer.take("acct-b", 10_000).allowed, true);
  for (let second = 1; second < 5; second += 1) {
    for (let i = 0; i < 30; i += 1) {
      assert.equal(pacer.take("acct-a", 10_000 + second * 1000).allowed, true);
    }
  }
  // 150 dials went in the fixed window starting at 10 000; the next one waits
  // for the next fixed window to begin.
  assert.equal(allowed, 30);
  const windowFull = pacer.take("acct-a", 14_500);
  assert.equal(windowFull.allowed, false);
  assert.equal(windowFull.waitMs, 500);
  assert.equal(pacer.take("acct-a", 15_000).allowed, true);
});

test("dial pacing: a caller's answer and hang-up are sent while extra dials wait their turn", async () => {
  assert.equal(typeof dialChecks.createDialPacer, "function");
  const center = await openDialCenter();
  const dials = Array.from({ length: 31 }, (_, index) =>
    command({ type: "dial", sessionId: `call-${index}`, role: "customer" }),
  );
  await center.submit({
    type: "test.cmd",
    commands: [
      ...dials,
      command({ type: "answer", sessionId: "caller-answer", callControlId: "cc-answer" }),
      command({ type: "hangup", sessionId: "caller-hangup", callControlId: "cc-hangup" }),
    ],
  });
  const executed = [];
  const sender = createSender({
    center,
    execute: async (row) => {
      executed.push(row.params?.type ?? row.kind);
      return {};
    },
    clock: () => 10_000,
    timeoutMs: 500,
    logger: quietLogger(),
  });
  await sender.runOnce(10_000);
  assert.equal(executed.filter((type) => type === "dial").length, 30);
  assert.equal(executed.includes("answer"), true, "answer never waits behind dials");
  assert.equal(executed.includes("hangup"), true, "hang-up never waits behind dials");
  const rows = center.read();
  const waiting = Object.values(rows).find(
    (row) =>
      row?.kind === "command" &&
      row.id?.startsWith("cmd_") &&
      row.command === "dial" &&
      row.phase === "due",
  );
  assert.ok(waiting, "the 31st dial stays saved and due, not failed");
  assert.equal(waiting.phase, "due");
  const second = createSender({
    center,
    execute: async (row) => {
      executed.push(row.params?.type ?? row.kind);
      return {};
    },
    clock: () => 11_000,
    timeoutMs: 500,
    logger: quietLogger(),
  });
  await second.runOnce(11_000);
  assert.equal(executed.filter((type) => type === "dial").length, 31);
});

test("429: the dial waits as Telnyx says, bounded, then tries the same command id", async () => {
  const center = await openDialCenter();
  await center.submit({
    type: "test.cmd",
    commands: [
      command({
        type: "dial",
        sessionId: "c-429",
        role: "customer",
        expiresAt: 200_000,
      }),
    ],
  });
  const ids = [];
  let tries = 0;
  const makeSender = (now) =>
    createSender({
      center,
      execute: async (row) => {
        ids.push(row.commandId);
        tries += 1;
        if (tries === 1) {
          throw Object.assign(new Error("rate limited"), {
            status: 429,
            code: "10011",
            headers: { "retry-after": "2" },
          });
        }
        return {};
      },
      clock: () => now,
      timeoutMs: 500,
      logger: quietLogger(),
    });
  await makeSender(10_000).runOnce(10_000);
  assert.equal(tries, 1);
  const waiting = center.read()["cmd:cmd_1"];
  assert.equal(waiting.phase, "due", "a 429 dial waits instead of failing");
  assert.equal(waiting.nextAttemptAt, 12_000);
  assert.equal(center.read().events, undefined, "no dialFailed while waiting");
  await makeSender(11_000).runOnce(11_000);
  assert.equal(tries, 1, "not tried before the wait ends");
  await makeSender(12_000).runOnce(12_000);
  assert.equal(tries, 2);
  assert.deepEqual(ids, ["cmd_1", "cmd_1"]);
  assert.equal(center.read()["cmd:cmd_1"].phase, "sent");
});

test("429: retry-after is capped and rate-limit headers are read", () => {
  assert.equal(typeof dialChecks.createDialPacer, "function");
  const bounded = classifyTelnyxError(
    Object.assign(new Error("slow down"), {
      status: 429,
      code: "10011",
      headers: { "retry-after": "120" },
    }),
  );
  assert.equal(bounded.action, "wait");
  assert.equal(bounded.waitMs, 30_000);
  assert.equal(bounded.rateLimited, true);
  const dialLimit = classifyTelnyxError(
    Object.assign(new Error("dial limit"), { code: "90103" }),
  );
  assert.equal(dialLimit.action, "wait");
  assert.equal(dialLimit.rateLimited, true);
  assert.equal(dialLimit.waitMs, 1000);
  const reset = classifyTelnyxError(
    Object.assign(new Error("too many"), {
      status: 429,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "3" },
    }),
  );
  assert.ok(reset.waitMs > 0 && reset.waitMs <= 30_000);
});
