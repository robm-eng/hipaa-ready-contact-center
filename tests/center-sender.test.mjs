import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { createSender, classifySendFailure, commandFollowUps } from "../lib/center/sender.mjs";
import { LEASE_MS } from "../lib/center/outbox.mjs";

const FOLLOW_UPS = [
  "call.attachControlId",
  "call.recordConference",
  "call.onBridged",
  "call.confirmControl",
  "call.onStreamStartAccepted",
  "call.dialFailed",
  "call.hangupConfirmed",
  "call.hangupPossiblyOpen",
];

function buildPlans() {
  const plans = {
    "test.cmd": (state, event) => ({ commands: event.commands ?? [] }),
  };
  for (const type of FOLLOW_UPS) {
    plans[type] = (state, event) => ({
      changes: { events: [...(state.events ?? []), event] },
      result: { ok: true },
    });
  }
  return plans;
}

async function openSenderCenter() {
  const store = new MemoryStore({ records: { meta: { schema: 1 } } });
  let now = 10_000;
  const center = await openCenter({ store, plans: buildPlans(), clock: () => now });
  return {
    store,
    center,
    clock: () => now,
    advance(ms) {
      now += ms;
      return now;
    },
  };
}

function quietLogger() {
  return { warn() {}, info() {}, error() {} };
}

function command(overrides = {}) {
  return {
    command: overrides.type,
    callId: overrides.callId ?? overrides.sessionId ?? "c1",
    params: overrides,
  };
}

test("sender: sends due rows in parallel, marks them sent and saves follow-up facts", async () => {
  const { center } = await openSenderCenter();
  await center.submit({
    type: "test.cmd",
    commands: [
      command({ type: "dial", sessionId: "c1", role: "agent" }),
      command({ type: "bridge", sessionId: "c1", agentCallControlId: "a", customerCallControlId: "b" }),
      command({ type: "hold", sessionId: "c1", customerCallControlId: "b" }),
      command({ type: "dtmf", sessionId: "c1", digits: "5" }),
      command({ type: "stream_start", sessionId: "c1", callControlId: "b", commandId: "engine-stream-1" }),
    ],
  });
  const active = new Set();
  let maxParallel = 0;
  const execute = async (row) => {
    active.add(row.id);
    maxParallel = Math.max(maxParallel, active.size);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active.delete(row.id);
    if (row.command === "dial") return { callControlId: "cc-dial-1" };
    if (row.command === "bridge") {
      return { bridged: true, conferenceId: "conf-1", conferenceParticipants: ["a", "b"] };
    }
    if (row.command === "hold") {
      return { conference: "hold", conferenceId: "conf-1", conferenceParticipants: ["a", "b"] };
    }
    if (row.command === "dtmf") return { sent: true };
    if (row.command === "stream_start") {
      return { streamStarted: true, commandId: row.commandId, streamId: "stream-1" };
    }
    return {};
  };
  const sender = createSender({
    center,
    execute,
    clock: () => 10_000,
    timeoutMs: 500,
    logger: quietLogger(),
  });
  const result = await sender.runOnce(10_000);
  assert.equal(result.rows, 5);
  assert.equal(maxParallel, 5);
  assert.equal(result.results.every((item) => item.ok), true);
  assert.equal(result.results.every((item) => item.phase === "sent"), true);
  // Follow-up turns saved, and finished command rows were pruned by them.
  const records = center.read();
  for (const key of Object.keys(records)) {
    assert.equal(key.startsWith("cmd:"), false, `finished row ${key} was not pruned`);
  }
  const events = records.events;
  assert.equal(events.length, 7);
  const byType = (type) => events.filter((event) => event.type === type);
  assert.deepEqual(byType("call.attachControlId"), [
    {
      type: "call.attachControlId",
      sessionId: "c1",
      role: "agent",
      callControlId: "cc-dial-1",
    },
  ]);
  const conferences = byType("call.recordConference");
  assert.equal(conferences.length, 2);
  for (const event of conferences) {
    assert.equal(event.conferenceId, "conf-1");
    assert.deepEqual(event.participants, ["a", "b"]);
  }
  assert.deepEqual(byType("call.onBridged"), [{ type: "call.onBridged", sessionId: "c1" }]);
  assert.deepEqual(
    byType("call.confirmControl")
      .map((event) => [event.control, event.ok])
      .sort(),
    [
      ["dtmf", true],
      ["hold", true],
    ],
  );
  // Center rewrites the engine stream id to the saved row id (cmd_5), which
  // is also the Telnyx command_id, so the follow-up carries that saved id.
  assert.deepEqual(byType("call.onStreamStartAccepted"), [
    {
      type: "call.onStreamStartAccepted",
      callId: "c1",
      commandId: "cmd_5",
      streamId: "stream-1",
    },
  ]);
});

test("sender: clear refusal is failed, timeout and network errors are unknown for at-most-once", async () => {
  const { center } = await openSenderCenter();
  await center.submit({
    type: "test.cmd",
    commands: [
      command({ type: "dial", sessionId: "c1", role: "agent" }),
      command({ type: "dial", sessionId: "c2", role: "agent" }),
      command({ type: "dial", sessionId: "c3", role: "agent" }),
    ],
  });
  const sender = createSender({
    center,
    timeoutMs: 40,
    clock: () => 10_000,
    logger: quietLogger(),
    execute: async (row) => {
      if (row.callId === "c1") {
        throw Object.assign(new Error("bad number"), { status: 422, code: "INVALID_DESTINATION" });
      }
      if (row.callId === "c2") {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return { callControlId: "too-late" };
      }
      throw new TypeError("fetch failed");
    },
  });
  const result = await sender.runOnce(10_000);
  assert.deepEqual(
    result.results.map((item) => [item.ok, item.unknown]).sort(),
    [
      [false, false],
      [false, true],
      [false, true],
    ].sort(),
  );
  const phases = Object.fromEntries(result.results.map((item) => [item.id, item.phase]));
  assert.equal(phases.cmd_1, "failed");
  assert.equal(phases.cmd_2, "failed_unknown");
  assert.equal(phases.cmd_3, "failed_unknown");
  // A dial failure saves its call.dialFailed follow-up and prunes the finished row.
  assert.equal(center.read()["cmd:cmd_1"], undefined);
  assert.equal(
    (center.read().events ?? []).filter((event) => event.type === "call.dialFailed").length,
    3,
  );
  // Unknown at-most-once rows are never picked up again.
  const again = await center.due(20_000);
  assert.deepEqual(again, []);
  // Give the slow execute time to settle; its late result never lands.
  await new Promise((resolve) => setTimeout(resolve, 90));
  assert.equal(center.read()["cmd:cmd_2"], undefined);
  assert.equal(
    (center.read().events ?? []).filter((event) => event.type === "call.dialFailed").length,
    3,
  );
});

test("sender: a slow row does not hold up the others", async () => {
  const { center } = await openSenderCenter();
  await center.submit({
    type: "test.cmd",
    commands: [
      command({ type: "speak", sessionId: "c1" }),
      command({ type: "hangup", sessionId: "c2" }),
    ],
  });
  const started = Date.now();
  const sender = createSender({
    center,
    timeoutMs: 60,
    clock: () => 10_000,
    logger: quietLogger(),
    execute: async (row) => {
      if (row.command === "speak") await new Promise((resolve) => setTimeout(resolve, 300));
      return { hungup: row.command === "hangup" };
    },
  });
  const result = await sender.runOnce(10_000);
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 240, `slow row held up the batch (${elapsed}ms)`);
  const hangup = result.results.find((item) => item.id === "cmd_2");
  const speak = result.results.find((item) => item.id === "cmd_1");
  assert.equal(hangup.ok, true);
  assert.equal(speak.ok, false);
  assert.equal(speak.unknown, true);
  // A non-at-most-once timeout goes back to due with backoff.
  const row = center.read()["cmd:cmd_1"];
  assert.equal(row.phase, "due");
  assert.equal(row.nextAttemptAt, 10_000 + 250);
});

test("sender: a control failure confirms only when the row is done", async () => {
  const { center } = await openSenderCenter();
  await center.submit({
    type: "test.cmd",
    commands: [
      command({ type: "hold", sessionId: "c1" }),
      command({ type: "unmute", sessionId: "c2" }),
    ],
  });
  const sender = createSender({
    center,
    timeoutMs: 500,
    clock: () => 10_000,
    logger: quietLogger(),
    execute: async (row) => {
      if (row.command === "hold") {
        throw Object.assign(new Error("no conference"), { status: 409 });
      }
      return {};
    },
  });
  await sender.runOnce(10_000);
  // Hold is still due for a retry so no failure fact is saved; the unmute
  // that succeeded confirmed right away.
  assert.equal(center.read()["cmd:cmd_1"].phase, "due");
  assert.deepEqual(
    (center.read().events ?? []).map((event) => [event.type, event.control, event.ok]),
    [["call.confirmControl", "unmute", true]],
  );

  // Retry the hold until attempts run out; only then confirmControl ok:false lands.
  const failing = createSender({
    center,
    timeoutMs: 500,
    clock: () => 10_000,
    logger: quietLogger(),
    execute: async () => {
      throw new Error("network down");
    },
  });
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const row = center.read()["cmd:cmd_1"];
    if (!row || row.phase !== "due") break;
    await failing.runOnce(row.nextAttemptAt ?? 10_000);
  }
  assert.equal(center.read()["cmd:cmd_1"], undefined);
  const holdEvents = (center.read().events ?? []).filter(
    (event) => event.type === "call.confirmControl" && event.control === "hold",
  );
  assert.equal(holdEvents.length, 1);
  assert.equal(holdEvents[0].ok, false);
});

test("sender: a failed or unknown dial emits call.dialFailed with its role and error", async () => {
  const { center } = await openSenderCenter();
  await center.submit({
    type: "test.cmd",
    commands: [
      command({ type: "dial", sessionId: "c1", role: "agent" }),
      command({ type: "dial", sessionId: "c2", role: "customer" }),
    ],
  });
  const sender = createSender({
    center,
    clock: () => 10_000,
    timeoutMs: 200,
    logger: quietLogger(),
    execute: async (row) => {
      if (row.callId === "c1") {
        throw Object.assign(new Error("bad destination"), {
          status: 422,
          code: "INVALID_DESTINATION",
        });
      }
      throw new TypeError("fetch failed");
    },
  });
  await sender.runOnce(10_000);
  const failed = (center.read().events ?? []).filter((event) => event.type === "call.dialFailed");
  assert.deepEqual(failed, [
    {
      type: "call.dialFailed",
      callId: "c1",
      role: "agent",
      error: "INVALID_DESTINATION",
    },
    {
      type: "call.dialFailed",
      callId: "c2",
      role: "customer",
      error: "fetch failed",
    },
  ]);
});

test("sender: classifier keeps clear refusals apart from unknown outcomes", () => {
  assert.deepEqual(classifySendFailure({ status: 400, code: "BAD" }), {
    unknown: false,
    error: "BAD",
  });
  assert.equal(classifySendFailure({ status: 500 }).unknown, false);
  assert.equal(classifySendFailure({ code: "TELNYX_TIMEOUT", status: 504 }).unknown, true);
  assert.equal(classifySendFailure(new TypeError("fetch failed")).unknown, true);
  assert.equal(classifySendFailure(null, true).unknown, true);
});

test("sender: runs due hooks and the overdue tick backstop, and the alarm wakes itself", async () => {
  const { center } = await openSenderCenter();
  const hookCalls = [];
  const tickCalls = [];
  let dueAt = 10_000;
  const sender = createSender({
    center,
    execute: async () => ({}),
    clock: () => 10_000,
    timeoutMs: 200,
    logger: quietLogger(),
    dueHooks: [
      (now) => hookCalls.push(now),
      () => {
        throw new Error("hook broke");
      },
    ],
    tick: {
      dueAt: () => dueAt,
      run: (now) => tickCalls.push(now),
    },
    tickOverdueMs: 2000,
  });
  await sender.runOnce(11_000);
  assert.deepEqual(hookCalls, [11_000]);
  assert.deepEqual(tickCalls, []);
  await sender.runOnce(12_500);
  assert.deepEqual(tickCalls, [12_500]);

  // Alarm: a due row with no due hooks/tick wakes and sends itself.
  const plain = await openSenderCenter();
  const alarm = createSender({
    center: plain.center,
    execute: async (row) => ({ spoken: row.command }),
    clock: () => 10_000,
    timeoutMs: 200,
    intervalMs: 15,
    logger: quietLogger(),
  });
  assert.equal(alarm.hasWork(10_000), false);
  await plain.center.submit({
    type: "test.cmd",
    commands: [command({ type: "speak", sessionId: "c1" })],
  });
  assert.equal(alarm.hasWork(10_000), true);
  alarm.start();
  const deadline = Date.now() + 1000;
  while (plain.center.read()["cmd:cmd_1"].phase !== "sent" && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.equal(plain.center.read()["cmd:cmd_1"].phase, "sent");
  alarm.stop();
  assert.equal(alarm.running, false);
});

test("sender: a stale sending row is never resent by another sender", async () => {
  const { center } = await openSenderCenter();
  await center.submit({
    type: "test.cmd",
    commands: [command({ type: "dial", sessionId: "c1", role: "agent" })],
  });
  // First sender claims the dial and dies before markResult.
  await center.due(10_000);
  await center.beginSend("cmd_1", 10_000);
  let sends = 0;
  const sender = createSender({
    center,
    timeoutMs: 200,
    clock: () => 10_000 + LEASE_MS + 1,
    logger: quietLogger(),
    execute: async () => {
      sends += 1;
      return { callControlId: "cc" };
    },
  });
  const result = await sender.runOnce(10_000 + LEASE_MS + 1);
  assert.equal(sends, 0);
  assert.equal(result.rows, 0);
  assert.equal(center.read()["cmd:cmd_1"].phase, "failed_unknown");
});

test("sender: Answer leaves after the turn save with no beginSend save", async () => {
  class CountingStore extends MemoryStore {
    constructor(options) {
      super(options);
      this.commits = [];
    }
    async commit(changed, options) {
      this.commits.push(Object.keys(changed));
      return super.commit(changed, options);
    }
  }
  const store = new CountingStore({ records: { meta: { schema: 1 } } });
  const center = await openCenter({ store, plans: buildPlans(), clock: () => 10_000 });
  const changes = [];
  center.subscribe((change) => changes.push(change.type));
  await center.submit({
    type: "test.cmd",
    commands: [
      command({
        type: "answer",
        sessionId: "c1",
        callControlId: "cc-1",
      }),
    ],
  });
  assert.equal(store.commits.length, 1);
  let commitsAtExecute = null;
  let phaseAtExecute = null;
  let changesAtExecute = null;
  const sender = createSender({
    center,
    timeoutMs: 500,
    clock: () => 10_000,
    logger: quietLogger(),
    execute: async (row) => {
      commitsAtExecute = store.commits.length;
      phaseAtExecute = center.read()[`cmd:${row.id}`].phase;
      changesAtExecute = [...changes];
      return { answered: true };
    },
  });
  await sender.runOnce(10_000);
  // Turn start -> Answer request leaving: only the turn's own save, no claim save.
  assert.equal(commitsAtExecute, 1);
  assert.equal(phaseAtExecute, "due");
  assert.deepEqual(changesAtExecute, ["test.cmd"]);
  assert.equal(center.read()["cmd:cmd_1"].phase, "sent");
  assert.deepEqual(changes, ["test.cmd", "outbox.markResult"]);
  assert.equal(store.commits.length, 2);
});

test("sender: beginSend is only used for commands that must never go twice", async () => {
  const { center } = await openSenderCenter();
  const changes = [];
  center.subscribe((change) => changes.push(change.type));
  await center.submit({
    type: "test.cmd",
    commands: [
      command({ type: "dial", sessionId: "c1", role: "agent" }),
      command({ type: "dial", sessionId: "c2", role: "agent" }),
      command({ type: "hangup", sessionId: "c3", callControlId: "cc-3" }),
      command({ type: "answer", sessionId: "c4", callControlId: "cc-4" }),
      command({ type: "speak", sessionId: "c5", callControlId: "cc-5" }),
      {
        kind: "relay_control",
        callId: "c6",
        body: { talk: [], hold: true, end: false },
      },
    ],
  });
  const seen = new Map();
  const sender = createSender({
    center,
    timeoutMs: 500,
    clock: () => 10_000,
    logger: quietLogger(),
    execute: async (row) => {
      seen.set(row.callId, {
        phase: center.read()[`cmd:${row.id}`].phase,
        atMostOnce: center.read()[`cmd:${row.id}`].atMostOnce,
        changes: [...changes],
      });
      return row.command === "dial" ? { callControlId: "cc-dial" } : {};
    },
  });
  await sender.runOnce(10_000);
  for (const callId of ["c1", "c2"]) {
    const entry = seen.get(callId);
    assert.equal(entry.atMostOnce, true, `${callId} dial must be at-most-once`);
    assert.equal(entry.phase, "sending", `${callId} dial must be claimed before sending`);
    assert.equal(entry.changes.includes("outbox.beginSend"), true);
  }
  for (const callId of ["c3", "c4", "c5", "c6"]) {
    const entry = seen.get(callId);
    assert.equal(entry.atMostOnce, false, `${callId} may repeat and must not be claimed`);
    assert.equal(entry.phase, "due", `${callId} must send straight from the saved turn`);
    assert.equal(entry.changes.includes("outbox.beginSend"), false);
  }
  // All six rows went out side by side; one beginSend save per at-most-once row.
  assert.equal(changes.filter((type) => type === "outbox.beginSend").length, 2);
});

test("sender: wake while a slow send is running starts a new command at once on the hand-moved clock", async () => {
  const { center } = await openSenderCenter();
  let now = 10_000;
  const started = [];
  let releaseSlow = null;
  let slowStartedResolve = null;
  const slowStarted = new Promise((resolve) => {
    slowStartedResolve = resolve;
  });
  const sender = createSender({
    center,
    clock: () => now,
    timeoutMs: 60_000,
    intervalMs: 60_000,
    logger: quietLogger(),
    execute: async (row) => {
      started.push(row.command);
      if (row.command === "speak") {
        slowStartedResolve();
        await new Promise((resolve) => {
          releaseSlow = resolve;
        });
        return { spoke: true };
      }
      return { answered: true };
    },
  });
  await center.submit({
    type: "test.cmd",
    commands: [command({ type: "speak", sessionId: "c1", callControlId: "cc-1" })],
  });
  sender.start();
  try {
    await slowStarted;
    now += 1;
    const before = Date.now();
    await center.submit({
      type: "test.cmd",
      commands: [command({ type: "answer", sessionId: "c2", callControlId: "cc-2" })],
    });
    const deadline = Date.now() + 500;
    while (!started.includes("answer") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(started.includes("answer"), true, "new command waited for the slow send");
    assert.ok(Date.now() - before < 500, "new command waited for the 1 s timer");
    const sentDeadline = Date.now() + 500;
    while (center.read()["cmd:cmd_2"]?.phase !== "sent" && Date.now() < sentDeadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal(center.read()["cmd:cmd_2"]?.phase, "sent");
    // The slow first send is still running; its row is still due but active.
    const due = await center.due(now + 60_000);
    assert.equal(due.some((row) => row.command === "answer"), false);
  } finally {
    releaseSlow?.({});
    sender.stop();
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
});

test("sender: a command ordered by a follow-up event starts at once without the timer", async () => {
  const store = new MemoryStore({ records: { meta: { schema: 1 } } });
  const plans = buildPlans();
  plans["call.attachControlId"] = (state, event) => ({
    changes: { events: [...(state.events ?? []), event] },
    commands: [
      {
        command: "bridge",
        callId: "c1",
        params: { type: "bridge", sessionId: "c1", agentCallControlId: "a", customerCallControlId: "b" },
      },
    ],
    result: { ok: true },
  });
  const center = await openCenter({ store, plans, clock: () => 10_000 });
  const started = [];
  let now = 10_000;
  const sender = createSender({
    center,
    clock: () => now,
    timeoutMs: 60_000,
    intervalMs: 60_000,
    logger: quietLogger(),
    execute: async (row) => {
      started.push(row.command);
      if (row.command === "dial") return { callControlId: "cc-dial-1" };
      return { bridged: true, conferenceId: "conf-1" };
    },
  });
  await center.submit({
    type: "test.cmd",
    commands: [command({ type: "dial", sessionId: "c1", role: "agent" })],
  });
  sender.start();
  try {
    const deadline = Date.now() + 500;
    while (!started.includes("bridge") && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.deepEqual(started, ["dial", "bridge"]);
    const factDeadline = Date.now() + 500;
    while (
      !(center.read().events ?? []).some((event) => event.type === "call.onBridged") &&
      Date.now() < factDeadline
    ) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    now += 1;
    assert.equal(
      (center.read().events ?? []).some((event) => event.type === "call.onBridged"),
      true,
    );
  } finally {
    sender.stop();
  }
});

test("sender: a refused result save is retried with its follow-ups and survives restart", async () => {
  class RefuseFirstStore {
    constructor(inner = new MemoryStore()) {
      this.inner = inner;
      this.refuse = false;
      this.commits = [];
    }
    load() {
      return this.inner.load();
    }
    async commit(changed, options) {
      this.commits.push(Object.keys(changed).sort());
      if (this.refuse) {
        this.refuse = false;
        throw Object.assign(new Error("storage down"), { code: "STORAGE_DOWN", status: 503 });
      }
      return this.inner.commit(changed, options);
    }
  }
  const inner = new MemoryStore({ records: { meta: { schema: 1 } } });
  const store = new RefuseFirstStore(inner);
  const center = await openCenter({ store, plans: buildPlans(), clock: () => 10_000 });
  await center.submit({
    type: "test.cmd",
    commands: [command({ type: "dial", sessionId: "c1", role: "agent" })],
  });
  const sender = createSender({
    center,
    clock: () => 10_000,
    timeoutMs: 500,
    logger: quietLogger(),
    execute: async () => {
      store.refuse = true;
      return { callControlId: "cc-dial-1" };
    },
  });
  const result = await sender.runOnce(10_000);
  assert.equal(result.results[0].ok, true);
  assert.equal(result.results[0].phase, "sent");
  const restarted = await openCenter({ store, plans: buildPlans(), clock: () => 10_000 });
  assert.deepEqual(restarted.read().events, [
    { type: "call.attachControlId", sessionId: "c1", role: "agent", callControlId: "cc-dial-1" },
  ]);
});

test("commandFollowUps ignores relay rows and dials without a control id", () => {
  assert.deepEqual(
    commandFollowUps({ kind: "relay_control", callId: "c1", body: {} }, { relay: true }),
    [],
  );
  assert.deepEqual(
    commandFollowUps({ kind: "command", command: "dial", callId: "c1", params: { type: "dial", sessionId: "c1" } }, {}),
    [],
  );
  assert.deepEqual(
    commandFollowUps(
      { kind: "relay_control", callId: "c1", body: {}, control: "hold" },
      { relay: true, version: 12 },
    ),
    [{ type: "call.confirmControl", callId: "c1", control: "hold", ok: true }],
  );
});

test("sender: hold relay rows confirm the control and a final failure clears it", async () => {
  const { center } = await openSenderCenter();
  await center.submit({
    type: "test.cmd",
    commands: [
      {
        kind: "relay_control",
        callId: "c1",
        body: { v: 0, talk: [], consult: [], listen: [], hold: true, end: false },
        control: "hold",
      },
    ],
  });
  const sentSender = createSender({
    center,
    execute: async () => ({ relay: true, version: 1 }),
    clock: () => 10_000,
    timeoutMs: 200,
    logger: quietLogger(),
  });
  await sentSender.runOnce(10_000);
  let events = center.read().events;
  assert.deepEqual(events.at(-1), {
    type: "call.confirmControl",
    callId: "c1",
    control: "hold",
    ok: true,
  });

  const failedCenter = await openSenderCenter();
  await failedCenter.center.submit({
    type: "test.cmd",
    commands: [
      {
        kind: "relay_control",
        callId: "c2",
        body: { v: 0, talk: [], consult: [], listen: [], hold: false, end: false },
        control: "unhold",
      },
    ],
  });
  let now = 10_000;
  const failedSender = createSender({
    center: failedCenter.center,
    execute: async () => {
      throw Object.assign(new Error("relay down"), { status: 502 });
    },
    clock: () => now,
    timeoutMs: 200,
    logger: quietLogger(),
  });
  const phases = [];
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const result = await failedSender.runOnce(now);
    phases.push(result.results[0]?.phase ?? null);
    const records = failedCenter.center.read();
    if (records.events?.length) break;
    const row = records["cmd:cmd_1"];
    assert.ok(row && row.nextAttemptAt, "row should be waiting to retry");
    now = row.nextAttemptAt;
  }
  assert.equal(phases.at(-1), "failed");
  assert.equal(phases.length, 6);
  events = failedCenter.center.read().events;
  assert.equal(events.length, 1);
  // The failure carries the row's version so the engine restores state only
  // when the failed change is still the latest for that call.
  assert.deepEqual(events[0], {
    type: "call.confirmControl",
    callId: "c2",
    control: "unhold",
    ok: false,
    v: 10001,
  });
  assert.equal(failedCenter.center.read()["cmd:cmd_1"], undefined);
});

test("sender: a restart after sending hangup or a digit repeats the same id and the fake Telnyx acts once", async () => {
  const store = new MemoryStore({ records: { meta: { schema: 1 } } });
  let now = 10_000;
  const center = await openCenter({ store, plans: buildPlans(), clock: () => now });
  await center.submit({
    type: "test.cmd",
    commands: [
      command({ type: "hangup", sessionId: "c1", callControlId: "cc-1" }),
      command({ type: "dtmf", sessionId: "c2", customerCallControlId: "cc-2", digits: "5" }),
    ],
  });
  const acted = new Map();
  const ids = [];
  const execute = async (row) => {
    ids.push(row.commandId);
    acted.set(row.commandId, (acted.get(row.commandId) ?? 0) + 1);
    // The first attempt reached Telnyx but the reply was lost.
    if (acted.get(row.commandId) === 1) throw new TypeError("fetch failed");
    return { ok: true, deduped: true };
  };
  const first = createSender({ center, execute, clock: () => now, timeoutMs: 200, logger: quietLogger() });
  await first.runOnce(now);
  // Both non-at-most-once rows stay due for a retry after the lost reply.
  assert.equal(center.read()["cmd:cmd_1"].phase, "due");
  assert.equal(center.read()["cmd:cmd_2"].phase, "due");
  now += 250;
  const restartedCenter = await openCenter({ store, plans: buildPlans(), clock: () => now });
  const restarted = createSender({
    center: restartedCenter,
    execute,
    clock: () => now,
    timeoutMs: 200,
    logger: quietLogger(),
  });
  await restarted.runOnce(now);
  assert.equal(acted.get("cmd_1"), 2, "hangup repeated within its window");
  assert.equal(acted.get("cmd_2"), 2, "digit repeated within its window");
  assert.deepEqual(ids, ["cmd_1", "cmd_2", "cmd_1", "cmd_2"]);
  assert.equal(restartedCenter.read()["cmd:cmd_1"], undefined);
  assert.equal(restartedCenter.read()["cmd:cmd_2"], undefined);
  assert.equal(restartedCenter.read().events.filter((event) => event.type === "call.confirmControl").length, 1);

  // A digit that never gets a reply is given up after its 1 s window, never repeated.
  const lateStore = new MemoryStore({ records: { meta: { schema: 1 } } });
  const lateCenter = await openCenter({ store: lateStore, plans: buildPlans(), clock: () => now });
  await lateCenter.submit({
    type: "test.cmd",
    commands: [command({ type: "dtmf", sessionId: "c3", customerCallControlId: "cc-3", digits: "7" })],
  });
  let attempts = 0;
  const lateSender = createSender({
    center: lateCenter,
    execute: async () => {
      attempts += 1;
      throw new TypeError("fetch failed");
    },
    clock: () => now,
    timeoutMs: 200,
    logger: quietLogger(),
  });
  await lateSender.runOnce(now);
  assert.equal(attempts, 1);
  const late = await lateCenter.due(now + 1_000);
  assert.equal(late.some((row) => row.command === "dtmf"), false);
  const lateAgain = createSender({
    center: lateCenter,
    execute: async () => {
      attempts += 1;
      return {};
    },
    clock: () => now + 1_000,
    timeoutMs: 200,
    logger: quietLogger(),
  });
  await lateAgain.runOnce(now + 1_000);
  assert.equal(attempts, 1, "expired digit was never repeated");
});
