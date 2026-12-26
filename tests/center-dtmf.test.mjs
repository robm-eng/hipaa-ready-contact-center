import test from "node:test";
import assert from "node:assert/strict";
import { createCallEngine } from "../lib/call-engine.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { createSender } from "../lib/center/sender.mjs";
import { offerWaiting } from "./helpers/offer.mjs";

function buildPlans() {
  return {
    "test.cmd": (state, event) => ({
      changes: event.changes ?? {},
      commands: event.commands ?? [],
    }),
    "test.setCall": (state, event) => ({
      changes: { [`call:${event.callId}`]: event.call },
    }),
    "call.confirmControl": (state, event) => ({
      changes: { events: [...(state.events ?? []), event] },
      result: { ok: true },
    }),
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

async function openDtmfCenter() {
  const store = new MemoryStore({ records: { meta: { schema: 1 } } });
  let now = 10_000;
  const center = await openCenter({ store, plans: buildPlans(), clock: () => now });
  return { center, advance: (ms) => (now += ms), now: () => now };
}

test("dtmf: after a 4xx refusal it is never repeated and the control failure is shown", async () => {
  const { center, advance } = await openDtmfCenter();
  await center.submit({
    type: "test.cmd",
    commands: [
      command({
        type: "dtmf",
        sessionId: "c1",
        customerCallControlId: "cc-1",
        digits: "5",
        callState: "bridged",
      }),
    ],
  });
  let calls = 0;
  const sender = createSender({
    center,
    execute: async () => {
      calls += 1;
      throw Object.assign(new Error("digit refused"), { status: 422, code: "10009" });
    },
    clock: () => 10_000,
    timeoutMs: 200,
    logger: quietLogger(),
  });
  await sender.runOnce(10_000);
  advance(5_000);
  await sender.runOnce(15_000);
  assert.equal(calls, 1, "a 4xx digit is never repeated");
  const events = center.read().events ?? [];
  assert.deepEqual(events, [
    { type: "call.confirmControl", callId: "c1", control: "dtmf", ok: false },
  ]);
});

test("dtmf: a repeat after no reply uses the same id only while the call is in the same state", async () => {
  const { center, advance } = await openDtmfCenter();
  await center.submit({
    type: "test.cmd",
    changes: { "call:c1": { id: "c1", state: "bridged" } },
    commands: [
      command({
        type: "dtmf",
        sessionId: "c1",
        customerCallControlId: "cc-1",
        digits: "5",
        callState: "bridged",
      }),
    ],
  });
  const ids = [];
  let mode = "timeout";
  const sender = createSender({
    center,
    execute: async (row) => {
      ids.push(row.commandId);
      if (mode === "timeout") {
        mode = "ok";
        throw Object.assign(new Error("no reply"), { code: "TELNYX_TIMEOUT", timeout: true });
      }
      return { dtmf: true };
    },
    clock: () => 10_000,
    timeoutMs: 200,
    logger: quietLogger(),
  });
  await sender.runOnce(10_000);
  advance(250);
  await sender.runOnce(10_250);
  assert.deepEqual(ids, ["cmd_1", "cmd_1"], "repair repeats the same command id");
  assert.equal((center.read().events ?? []).at(-1)?.ok, true);

  const changed = await openDtmfCenter();
  await changed.center.submit({
    type: "test.cmd",
    changes: { "call:c2": { id: "c2", state: "bridged" } },
    commands: [
      command({
        type: "dtmf",
        sessionId: "c2",
        customerCallControlId: "cc-2",
        digits: "7",
        callState: "bridged",
      }),
    ],
  });
  let tries = 0;
  const firstSender = createSender({
    center: changed.center,
    execute: async () => {
      tries += 1;
      throw Object.assign(new Error("no reply"), { code: "TELNYX_TIMEOUT", timeout: true });
    },
    clock: () => 10_000,
    timeoutMs: 200,
    logger: quietLogger(),
  });
  await firstSender.runOnce(10_000);
  await changed.center.submit({
    type: "test.setCall",
    callId: "c2",
    call: { id: "c2", state: "held" },
  });
  changed.advance(250);
  const secondSender = createSender({
    center: changed.center,
    execute: async () => {
      tries += 1;
      return { dtmf: true };
    },
    clock: () => 10_250,
    timeoutMs: 200,
    logger: quietLogger(),
  });
  await secondSender.runOnce(10_250);
  assert.equal(tries, 1, "the digit was not repeated after the call changed state");
  const last = (changed.center.read().events ?? []).at(-1);
  assert.deepEqual(last, {
    type: "call.confirmControl",
    callId: "c2",
    control: "dtmf",
    ok: false,
  });
});

test("dtmf: pressed digits keep their order across a repeat", async () => {
  const { center, advance } = await openDtmfCenter();
  await center.submit({
    type: "test.cmd",
    changes: { "call:c1": { id: "c1", state: "bridged" } },
    commands: [
      command({
        type: "dtmf",
        sessionId: "c1",
        customerCallControlId: "cc-1",
        digits: "1",
        callState: "bridged",
      }),
      command({
        type: "dtmf",
        sessionId: "c1",
        customerCallControlId: "cc-1",
        digits: "2",
        callState: "bridged",
      }),
    ],
  });
  const sent = [];
  let firstTries = 0;
  const makeSender = (now) =>
    createSender({
      center,
      execute: async (row) => {
        sent.push(`${row.commandId}:${row.params.digits}`);
        if (row.params.digits === "1" && firstTries === 0) {
          firstTries += 1;
          throw Object.assign(new Error("no reply"), { code: "TELNYX_TIMEOUT", timeout: true });
        }
        return { dtmf: true };
      },
      clock: () => now,
      timeoutMs: 200,
      logger: quietLogger(),
    });
  const first = await makeSender(10_000).runOnce(10_000);
  assert.equal(first.rows, 1, "the second digit waits behind the first");
  advance(250);
  const second = await makeSender(10_250).runOnce(10_250);
  assert.equal(second.rows, 1, "only the first digit retries");
  const third = await makeSender(10_250).runOnce(10_250);
  assert.equal(third.rows, 1, "then the second digit goes");
  assert.deepEqual(sent, ["cmd_1:1", "cmd_1:1", "cmd_2:2"]);
});

test("dtmf: the engine saves the call state with each press for repeat checks", () => {
  const engine = createCallEngine();
  const queued = engine.enqueueInbound({
    queue_id: "q_triage",
    caller_label: "Sam Brooks",
    caller_number: "+14155550183",
    call_control_id: "cust-dtmf-state",
  });
  engine.answerQueued("agt_priya", queued.call.id);
  engine.attachControlId(queued.call.id, "agent", "agent-dtmf-state");
  engine.onAgentAnswered(queued.call.id, "agent-dtmf-state");
  engine.onBridged(queued.call.id);
  offerWaiting(engine, Date.now());
  const pressed = engine.sendDtmf(queued.call.id, "9");
  assert.equal(pressed.commands[0].type, "dtmf");
  assert.equal(pressed.commands[0].callState, "bridged");
});
