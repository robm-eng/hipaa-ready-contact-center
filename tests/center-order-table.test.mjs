// Same-call ordering table for the Center sender. Every pair that must stay
// ordered is listed here; unrelated commands stay parallel; Answer never waits.
import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { createSender } from "../lib/center/sender.mjs";

const FOLLOW_UPS = [
  "call.attachControlId",
  "call.recordConference",
  "call.onBridged",
  "call.confirmControl",
  "call.onStreamStartAccepted",
  "call.dialFailed",
  "call.hangupConfirmed",
  "call.hangupPossiblyOpen",
  "call.relayFailed",
];

function buildPlans() {
  const plans = {
    "test.cmd": (state, event) => ({ commands: event.commands ?? [] }),
  };
  for (const type of new Set(FOLLOW_UPS)) {
    plans[type] = (state, event) => ({
      changes: { events: [...(state.events ?? []), event] },
      result: { ok: true },
    });
  }
  return plans;
}

const QUIET = { info() {}, warn() {}, error() {}, debug() {} };
const T0 = 10_000;

async function openTestCenter() {
  const store = new MemoryStore({ records: { meta: { schema: 1 } } });
  const center = await openCenter({ store, plans: buildPlans(), clock: () => T0 });
  return center;
}

function command(type, callId = "c1") {
  return { command: type, callId, params: { type, sessionId: callId } };
}

function relayPause(callId = "c1") {
  return {
    kind: "relay_control",
    callId,
    body: { v: 1, talk: [], consult: [], listen: [], hold: false, waiting: false, speaking: true, end: false },
  };
}

function makeGate() {
  let release;
  const promise = new Promise((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const tick = () => {
      if (predicate()) return resolve();
      if (Date.now() >= deadline) return reject(new Error("timed out waiting"));
      setTimeout(tick, 5);
    };
    tick();
  });
}

function makeSender(center, execute, timeoutMs = 3000) {
  return createSender({
    center,
    clock: () => T0,
    timeoutMs,
    intervalMs: 60_000,
    logger: QUIET,
    execute,
  });
}

async function submitTurn(center, commands) {
  const result = await center.submit({ id: `turn-${Date.now()}-${Math.random()}`, type: "test.cmd", commands });
  return result.commandIds;
}

test("ordering table: same-call pairs that need order wait; dial/bridge stay parallel", async () => {
  const table = [
    {
      name: "speak after stop",
      commands: [command("stream_stop"), command("speak")],
      held: [0],
      expected: { waits: 1, on: 0 },
    },
    {
      name: "speak after relay pause",
      commands: [relayPause(), command("speak")],
      held: [0],
      expected: { waits: 1, on: 0 },
    },
    {
      name: "speak after stop and relay pause",
      commands: [command("stream_stop"), relayPause(), command("speak")],
      held: [0, 1],
      expected: { waits: 2, on: [0, 1] },
    },
    {
      name: "stream_start after speak",
      commands: [command("speak"), command("stream_start")],
      held: [0],
      expected: { waits: 1, on: 0 },
    },
    {
      name: "gather after speak",
      commands: [command("speak"), command("gather")],
      held: [0],
      expected: { waits: 1, on: 0 },
    },
    {
      name: "hangup after the last speak",
      commands: [command("speak"), command("speak"), command("hangup")],
      held: [0, 1],
      expected: { waits: 2, on: 1 },
    },
    {
      name: "dial and bridge stay parallel",
      commands: [command("dial"), command("bridge")],
      held: [0],
      expected: { parallel: 1 },
    },
  ];

  for (const entry of table) {
    const center = await openTestCenter();
    const ids = await submitTurn(center, entry.commands);
    const gates = new Map(entry.held.map((index) => [ids[index], makeGate()]));
    const started = [];
    const sender = makeSender(center, async (row) => {
      started.push(row.id);
      if (gates.has(row.id)) await gates.get(row.id).promise;
      return { ok: true };
    });
    const run = sender.runOnce(T0);
    await waitFor(() => entry.held.every((index) => started.includes(ids[index])));
    const expected = entry.expected;
    if (expected.parallel !== undefined) {
      await waitFor(() => started.includes(ids[expected.parallel]));
      assert.equal(started.includes(ids[expected.parallel]), true, entry.name);
    } else {
      const targets = Array.isArray(expected.on) ? expected.on : [expected.on];
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(
        started.includes(ids[expected.waits]),
        false,
        `${entry.name}: later row started before earlier row finished`,
      );
      for (const target of targets) {
        if (gates.has(ids[target])) gates.get(ids[target]).release();
      }
    }
    for (const gate of gates.values()) gate.release();
    await run;
    if (expected.waits !== undefined) {
      assert.equal(started.includes(ids[expected.waits]), true, `${entry.name}: later row ran`);
    }
  }
});

test("ordering table: recording commands wait for earlier sound or playback_stop", async () => {
  for (const recordType of ["record_start", "record_pause", "record_resume", "record_stop"]) {
    for (const earlierType of ["relay_control", "playback_stop"]) {
      const center = {
        due: async () => rows.filter((row) => row.phase === "due"),
        beginSend: async (id) => rows.find((row) => row.id === id),
        markResult: async (id) => {
          const row = rows.find((item) => item.id === id);
          row.phase = "sent";
          return { phase: "sent" };
        },
        read: () => ({}),
      };
      const rows = [
        earlierType === "relay_control"
          ? {
              id: "cmd_1",
              seq: 1,
              kind: "relay_control",
              callId: "c1",
              body: { speaking: true, v: 1 },
              command: null,
              params: null,
              commandId: "cmd_1",
              atMostOnce: false,
              phase: "due",
              turn: 1,
              createdAt: T0,
            }
          : {
              id: "cmd_1",
              seq: 1,
              kind: "command",
              callId: "c1",
              command: "playback_stop",
              params: { type: "playback_stop", sessionId: "c1" },
              commandId: "cmd_1",
              atMostOnce: false,
              phase: "due",
              turn: 1,
              createdAt: T0,
            },
        {
          id: "cmd_2",
          seq: 2,
          kind: "command",
          callId: "c1",
          command: recordType,
          params: { type: recordType, sessionId: "c1" },
          commandId: "cmd_2",
          atMostOnce: false,
          phase: "due",
          turn: 1,
          createdAt: T0,
        },
      ];
      const gate = makeGate();
      const started = [];
      const sender = makeSender(center, async (row) => {
        started.push(row.id);
        if (row.id === "cmd_1") await gate.promise;
        return {};
      });
      const run = sender.runOnce(T0);
      await waitFor(() => started.includes("cmd_1"));
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(started.includes("cmd_2"), false, `${recordType} waits for ${earlierType}`);
      gate.release();
      await run;
      assert.equal(started.includes("cmd_2"), true, `${recordType} runs after ${earlierType}`);
    }
  }
});

test("ordering table: speak waits at most 400 ms for a hung stop or pause", async () => {
  const center = await openTestCenter();
  const ids = await submitTurn(center, [
    command("stream_stop"),
    relayPause(),
    command("speak"),
  ]);
  const gates = new Map([ids[0], ids[1]].map((id) => [id, makeGate()]));
  const started = [];
  let speakAt = null;
  const sender = makeSender(center, async (row) => {
    started.push(row.id);
    if (row.id === ids[2]) speakAt = Date.now();
    if (gates.has(row.id)) await gates.get(row.id).promise;
    return { ok: true };
  });
  const began = Date.now();
  const run = sender.runOnce(T0);
  await waitFor(() => started.includes(ids[2]), 1500);
  const elapsed = speakAt - began;
  assert.ok(elapsed >= 300, `speak left too early (${elapsed}ms)`);
  assert.ok(elapsed < 1000, `speak waited too long for a hung pause (${elapsed}ms)`);
  for (const gate of gates.values()) gate.release();
  await run;
});

test("ordering table: a refused pause never holds back speak", async () => {
  const center = await openTestCenter();
  const ids = await submitTurn(center, [relayPause(), command("speak")]);
  const started = [];
  let speakAt = null;
  const sender = makeSender(center, async (row) => {
    started.push(row.id);
    if (row.id === ids[1]) speakAt = Date.now();
    if (row.id === ids[0]) {
      throw Object.assign(new Error("relay refused"), { status: 422, code: "RELAY_REFUSED" });
    }
    return {};
  });
  const began = Date.now();
  await sender.runOnce(T0);
  const elapsed = speakAt - began;
  assert.equal(started.includes(ids[1]), true);
  assert.ok(elapsed < 300, `refused pause held speak for ${elapsed}ms`);
});

test("ordering table: another call or another turn is not held back", async () => {
  {
    const center = await openTestCenter();
    const ids = await submitTurn(center, [command("stream_stop", "c1"), command("speak", "c2")]);
    const gate = makeGate();
    const started = [];
    const sender = makeSender(center, async (row) => {
      started.push(row.id);
      if (row.id === ids[0]) await gate.promise;
      return {};
    });
    const run = sender.runOnce(T0);
    await waitFor(() => started.includes(ids[0]));
    await waitFor(() => started.includes(ids[1]));
    gate.release();
    await run;
  }
  {
    const center = await openTestCenter();
    const first = await submitTurn(center, [command("stream_stop", "c1")]);
    const gate = makeGate();
    const started = [];
    const sender = makeSender(center, async (row) => {
      started.push(row.id);
      if (row.id === first[0]) await gate.promise;
      return {};
    });
    const run1 = sender.runOnce(T0);
    await waitFor(() => started.includes(first[0]));
    const second = await submitTurn(center, [relayPause("c1"), command("speak", "c1")]);
    const run2 = sender.runOnce(T0);
    await waitFor(() => started.includes(second[1]));
    assert.equal(started.includes(second[1]), true, "new turn speak did not wait for old turn stop");
    gate.release();
    await Promise.all([run1, run2]);
  }
});

test("ordering table: Answer starts at once even while earlier same-call rows are held", async () => {
  const center = await openTestCenter();
  const ids = await submitTurn(center, [
    command("stream_stop"),
    relayPause(),
    command("speak"),
    command("answer"),
  ]);
  const gates = new Map([ids[0], ids[1], ids[2]].map((id) => [id, makeGate()]));
  const started = [];
  const sender = makeSender(center, async (row) => {
    started.push(row.id);
    if (gates.has(row.id)) await gates.get(row.id).promise;
    return {};
  });
  const run = sender.runOnce(T0);
  await waitFor(() => started.includes(ids[3]));
  assert.equal(started.includes(ids[3]), true, "Answer must not wait for speech ordering");
  for (const gate of gates.values()) gate.release();
  await run;
});
