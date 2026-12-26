import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { createSender } from "../lib/center/sender.mjs";
import { createCenterCore, createSenderCore } from "../lib/center/edge/core.mjs";

class FakeActorStorage {
  constructor() {
    this.map = new Map();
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
    const snapshot = new Map(this.map);
    const txn = {
      get: async (key) => this.map.get(key),
      put: async (key, value) => {
        this.map.set(key, value);
      },
      delete: async (key) => this.map.delete(key),
      list: async (options) => this.list(options),
    };
    try {
      return await fn(txn);
    } catch (error) {
      this.map = snapshot;
      throw error;
    }
  }
}

function quietLogger() {
  return { warn() {}, info() {}, error() {} };
}

function testPlans() {
  return {
    "test.cmd": (state, event) => ({
      changes: event.changes ?? {},
      commands: event.commands ?? [],
    }),
    "test.setCall": (state, event) => ({
      changes: { [`call:${event.callId}`]: event.call },
    }),
    "test.settings": (state, event) => ({
      changes: { settings: { ...(state.settings ?? {}), ...event.patch } },
    }),
    "call.confirmControl": (state, event) => ({
      changes: { events: [...(state.events ?? []), event] },
      result: { ok: true },
    }),
    "call.hangupPossiblyOpen": (state, event) => ({
      changes: {
        events: [...(state.events ?? []), event],
        [`call:${event.callId}`]: {
          ...(state[`call:${event.callId}`] ?? { id: event.callId }),
          hangup_possibly_open: true,
        },
      },
      result: { ok: true },
    }),
  };
}

async function ruleEnv(mode) {
  let now = 10_000;
  if (mode === "local") {
    const store = new MemoryStore({ records: { meta: { schema: 1 } } });
    const center = await openCenter({ store, plans: testPlans(), clock: () => now });
    return {
      advance(ms) {
        now += ms;
      },
      submit: (event) => center.submit(event),
      read: () => center.read(),
      due: (at) => center.due(at),
      async runSender(execute) {
        const sender = createSender({
          center,
          execute,
          clock: () => now,
          timeoutMs: 200,
          logger: quietLogger(),
        });
        return sender.runOnce(now);
      },
    };
  }
  const core = createCenterCore({
    storage: new FakeActorStorage(),
    clock: () => now,
    plans: testPlans(),
    historyStore: null,
  });
  // Mirrors SenderActor's port: read() returns {} in the hosted function.
  const port = {
    due: (at) => core.due(at),
    beginSend: (id, at) => core.beginSend(id, at),
    markResult: (id, outcome, at) => core.markResult(id, outcome, at),
    submit: (event) => core.submit(event),
    work: (at) => core.work(at),
    read: () => ({}),
  };
  return {
    advance(ms) {
      now += ms;
    },
    submit: (event) => core.submit(event),
    read: () => core.read(),
    due: (at) => core.due(at),
    async runSender(execute) {
      const sender = createSenderCore({
        center: port,
        execute,
        clock: () => now,
        timeoutMs: 200,
        logger: quietLogger(),
      });
      return sender.runOnce(now);
    },
  };
}

function command(overrides) {
  return {
    command: overrides.type,
    callId: overrides.callId ?? overrides.sessionId,
    params: overrides,
  };
}

for (const mode of ["local", "hosted"]) {
  test(`shared rules (${mode}): a digit repeats in the same state and is refused after a state change`, async () => {
    const env = await ruleEnv(mode);
    await env.submit({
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
    let modeFirst = "timeout";
    const senderResult = await env.runSender(async (row) => {
      ids.push(row.commandId);
      if (modeFirst === "timeout") {
        modeFirst = "ok";
        throw Object.assign(new Error("no reply"), { code: "TELNYX_TIMEOUT", timeout: true });
      }
      return { dtmf: true };
    });
    assert.equal(senderResult.rows, 1);
    assert.equal(env.read()["cmd:cmd_1"].phase, "due");
    env.advance(250);
    await env.runSender(async (row) => {
      ids.push(row.commandId);
      return { dtmf: true };
    });
    assert.deepEqual(ids, ["cmd_1", "cmd_1"], "same call state repeats the same command id");
    assert.equal((env.read().events ?? []).at(-1)?.ok, true);

    const changed = await ruleEnv(mode);
    await changed.submit({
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
    await changed.runSender(async () => {
      tries += 1;
      throw Object.assign(new Error("no reply"), { code: "TELNYX_TIMEOUT", timeout: true });
    });
    await changed.submit({
      type: "test.setCall",
      callId: "c2",
      call: { id: "c2", state: "held" },
    });
    changed.advance(250);
    await changed.runSender(async () => {
      tries += 1;
      return { dtmf: true };
    });
    assert.equal(tries, 1, "the digit was not repeated after the call changed state");
    assert.equal(changed.read()["cmd:cmd_1"], undefined);
    assert.deepEqual((changed.read().events ?? []).at(-1), {
      type: "call.confirmControl",
      callId: "c2",
      control: "dtmf",
      ok: false,
    });
  });

  test(`shared rules (${mode}): an expired hang-up still marks the call possibly open`, async () => {
    const env = await ruleEnv(mode);
    await env.submit({
      type: "test.cmd",
      changes: { "call:c1": { id: "c1", state: "bridged" } },
      commands: [
        command({
          type: "hangup",
          sessionId: "c1",
          callControlId: "cc-1",
        }),
      ],
    });
    await env.runSender(async () => {
      throw Object.assign(new Error("no reply"), { code: "TELNYX_TIMEOUT", timeout: true });
    });
    assert.equal(env.read()["cmd:cmd_1"].phase, "due");
    env.advance(30_000);
    let laterSends = 0;
    await env.runSender(async () => {
      laterSends += 1;
      return { hungup: true };
    });
    assert.equal(laterSends, 0, "the expired hang-up is not sent again");
    const records = env.read();
    assert.equal(records["cmd:cmd_1"], undefined, "finished hang-up row is pruned");
    assert.equal(records["call:c1"].hangup_possibly_open, true);
    assert.deepEqual(
      (records.events ?? []).filter((event) => event.type === "call.hangupPossiblyOpen"),
      [
        {
          type: "call.hangupPossiblyOpen",
          callId: "c1",
          callControlId: "cc-1",
          callState: null,
          reason: "expired",
        },
      ],
    );
  });

  test(`shared rules (${mode}): dial pacing reads the account id from Center settings`, async () => {
    const env = await ruleEnv(mode);
    const dials = Array.from({ length: 31 }, (_, index) =>
      command({ type: "dial", sessionId: `call-${index}`, role: "customer" }),
    );
    await env.submit({
      type: "test.cmd",
      changes: { settings: { accountId: "acct-a" } },
      commands: dials,
    });
    const executed = [];
    const execute = async (row) => {
      executed.push(row.id);
      return {};
    };
    await env.runSender(execute);
    assert.equal(executed.length, 30, "30 dials leave in the first second for acct-a");
    assert.equal(
      env.read()["cmd:cmd_31"].phase,
      "due",
      "the 31st dial waits in the same account bucket",
    );
    await env.runSender(execute);
    assert.equal(executed.length, 30, "same second and account still waits");
    await env.submit({ type: "test.settings", patch: { accountId: "acct-b" } });
    await env.runSender(execute);
    assert.equal(executed.length, 31, "the 31st dial leaves at once under the second account");
  });
}
