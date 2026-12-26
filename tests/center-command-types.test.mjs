import test from "node:test";
import assert from "node:assert/strict";
import { addCommands } from "../lib/center/outbox.mjs";
import { executeSavedCommand } from "../lib/center/execute.mjs";
import { dispatchTelnyxCommand } from "../lib/center/telnyx-commands.mjs";
import { createSender } from "../lib/center/sender.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { subscribe } from "../lib/events.mjs";

function commandRow(params, overrides = {}) {
  const commandId = overrides.commandId ?? "cmd_1";
  return {
    id: commandId,
    seq: 1,
    kind: "command",
    callId: params.sessionId ?? null,
    command: params.type,
    params,
    commandId,
    v: null,
    atMostOnce: false,
    expiresAt: 9_999_999,
    phase: "due",
    attempts: 0,
    leaseUntil: null,
    nextAttemptAt: null,
    result: null,
    createdAt: 1_000,
    sentAt: null,
    ...overrides,
  };
}

function captureConsoleError() {
  const calls = [];
  const original = console.error;
  console.error = (line) => calls.push(String(line));
  return {
    calls,
    restore() {
      console.error = original;
    },
  };
}

test("unknown command types reject at enqueue, execute and dispatch, log, and never return ignored", async () => {
  const capture = captureConsoleError();
  try {
    const state = { meta: { outboxSeq: 0 } };
    assert.throws(
      () =>
        addCommands(
          state,
          [
            {
              command: "closeBrowserSocket",
              callId: "call_1",
              params: { type: "closeBrowserSocket", staffId: "agt_1" },
            },
          ],
          1_000,
        ),
      (error) =>
        error.code === "CENTER_UNKNOWN_COMMAND" &&
        error.status === 500 &&
        error.terminal === true,
    );
    assert.deepEqual(state, { meta: { outboxSeq: 0 } });

    await assert.rejects(
      () =>
        executeSavedCommand(
          commandRow({ type: "closeBrowserSocket", staffId: "agt_1" }),
          { client: {}, settings: {} },
        ),
      (error) =>
        error.code === "CENTER_UNKNOWN_COMMAND" &&
        error.status === 500 &&
        error.terminal === true,
    );

    await assert.rejects(
      () =>
        dispatchTelnyxCommand(
          { type: "something_else" },
          { client: {}, settings: {}, mode: "demo" },
        ),
      (error) =>
        error.code === "CENTER_UNKNOWN_COMMAND" &&
        error.status === 500 &&
        error.terminal === true,
    );

    await assert.rejects(
      () =>
        dispatchTelnyxCommand(
          { type: "pushAccess" },
          { client: {}, settings: {}, mode: "demo" },
        ),
      (error) =>
        error.code === "CENTER_WRONG_COMMAND_HANDLER" &&
        error.status === 500 &&
        error.terminal === true,
    );

    const logs = capture.calls.map((line) => JSON.parse(line));
    assert.ok(
      logs.some(
        (entry) => entry.msg === "unknown_command_type" && entry.type === "closeBrowserSocket",
      ),
    );
    assert.ok(
      logs.some((entry) => entry.msg === "unknown_command_type" && entry.source === "dispatch"),
    );
    assert.ok(
      logs.some(
        (entry) =>
          entry.msg === "wrong_command_handler" &&
          entry.type === "pushAccess" &&
          entry.expected === "local",
      ),
    );
  } finally {
    capture.restore();
  }
});

test("pushAccess is local: publishes a page push even with no live client", async () => {
  const events = [];
  const unsubscribe = subscribe((event) => events.push(event));
  try {
    const outcome = await executeSavedCommand(
      commandRow({
        type: "pushAccess",
        version: 7,
        changed: ["person_1"],
        sessions: ["session_1"],
      }),
      {},
    );
    assert.equal(outcome.pushed, true);
    assert.equal(outcome.command, "pushAccess");
    assert.equal(outcome.version, 7);
    assert.deepEqual(outcome.changed, ["person_1"]);
    assert.deepEqual(outcome.sessions, ["session_1"]);
    assert.equal(events.length, 1);
    assert.equal(events[0].type, "state");
    assert.equal(events[0].reason, "access");
    assert.equal(events[0].version, 7);
    assert.deepEqual(events[0].changed, ["person_1"]);
    assert.deepEqual(events[0].sessions, ["session_1"]);
  } finally {
    unsubscribe();
  }
});

test("sender fails an unknown command row on the first attempt without retrying", async () => {
  const capture = captureConsoleError();
  try {
    const store = new MemoryStore({ records: { meta: { schema: 1 } } });
    const center = await openCenter({
      store,
      plans: {
        "test.cmd": (state, event) => ({ commands: event.commands ?? [] }),
      },
      clock: () => 10_000,
    });
    await center.submit({
      type: "test.cmd",
      commands: [
        {
          command: "answer",
          callId: "call_1",
          params: { type: "answer", sessionId: "call_1", callControlId: "cc_1" },
        },
      ],
    });
    let executes = 0;
    const sender = createSender({
      center,
      clock: () => 10_000,
      logger: { warn() {}, info() {}, error() {} },
      execute: async (row) => {
        executes += 1;
        return executeSavedCommand(
          {
            ...row,
            command: "something_else",
            params: { ...row.params, type: "something_else" },
          },
          { client: {}, settings: {} },
        );
      },
    });
    const result = await sender.runOnce(10_000);
    assert.equal(executes, 1);
    assert.equal(result.results.length, 1);
    assert.equal(result.results[0].phase, "failed");
    assert.equal(result.results[0].error, "CENTER_UNKNOWN_COMMAND");
    const row = center.read()["cmd:cmd_1"];
    assert.equal(row.phase, "failed");
    assert.equal(row.error, "CENTER_UNKNOWN_COMMAND");
    const again = await sender.runOnce(20_000);
    assert.equal(again.rows, 0);
    assert.equal(executes, 1);
    const logs = capture.calls.map((line) => JSON.parse(line));
    assert.ok(
      logs.some(
        (entry) =>
          entry.msg === "unknown_command_type" &&
          entry.source === "execute" &&
          entry.type === "something_else",
      ),
    );
  } finally {
    capture.restore();
  }
});
