import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

class SpyStore {
  constructor(inner = new MemoryStore()) {
    this.inner = inner;
    this.commits = [];
  }
  load() {
    return this.inner.load();
  }
  async commit(changed, options) {
    this.commits.push({ keys: Object.keys(changed).sort(), changed: clone(changed) });
    return this.inner.commit(changed, options);
  }
}

class FlakyStore {
  constructor(inner = new MemoryStore()) {
    this.inner = inner;
    this.failNext = false;
  }
  load() {
    return this.inner.load();
  }
  async commit(changed, options) {
    if (this.failNext) {
      this.failNext = false;
      throw Object.assign(new Error("storage down"), { code: "STORAGE_DOWN", status: 503 });
    }
    return this.inner.commit(changed, options);
  }
}

function offerPlans() {
  return {
    "offer:create": (state, event) => {
      const offer = {
        id: event.offerId,
        callId: event.callId,
        agent: event.agent ?? null,
        until: event.until,
      };
      return {
        changes: {
          [`offer:${event.offerId}`]: offer,
          [`call:${event.callId}`]: {
            id: event.callId,
            state: "ringing",
            agent_id: null,
            offer_id: event.offerId,
          },
        },
        commands: [
          {
            kind: "relay_control",
            callId: event.callId,
            body: { talk: [], hold: true },
            expiresAt: event.until,
          },
        ],
        result: { ok: true, action: "offered", offerId: event.offerId },
      };
    },
    "offer:answer": (state, event, now) => {
      const offer = state[`offer:${event.offerId}`];
      if (!offer) return { result: { ok: false, reason: "no_offer" } };
      if (offer.agent && offer.agent !== event.agent) {
        return { result: { ok: false, reason: "not_yours" } };
      }
      const call = state[`call:${offer.callId}`];
      if (!call || call.state !== "ringing" || call.agent_id) {
        return { result: { ok: false, reason: "not_open" } };
      }
      if (now >= offer.until) return { result: { ok: false, reason: "expired" } };
      return {
        changes: {
          [`offer:${offer.id}`]: null,
          [`call:${offer.callId}`]: {
            ...call,
            state: "bridged",
            agent_id: event.agent,
            offer_id: null,
            answered_at: now,
          },
        },
        commands: [
          {
            kind: "relay_control",
            callId: offer.callId,
            body: { talk: [event.agent], hold: false },
          },
        ],
        result: {
          ok: true,
          action: "answered",
          callId: offer.callId,
          agent: event.agent,
        },
      };
    },
    "offer:expire": (state, event, now) => {
      const offer = state[`offer:${event.offerId}`];
      if (!offer) return { result: { ok: false, reason: "no_offer" } };
      if (now < offer.until) return { result: { ok: false, reason: "not_due" } };
      return {
        changes: { [`offer:${offer.id}`]: null },
        commands: [],
        result: { ok: true, action: "expired", offerId: offer.id },
      };
    },
  };
}

function touchPlans() {
  return {
    touch: (state) => {
      state["call:c1"] = { id: "c1", state: "touched" };
      return {
        keys: ["call:c1", "agent:a", "call:other"],
        commands: [],
        result: { ok: true, action: "touched" },
      };
    },
  };
}

function throwPlans() {
  return {
    explode: (state) => {
      state["call:c1"] = { id: "c1", state: "broken" };
      throw new Error("feature exploded");
    },
  };
}

async function openTestCenter({ store = new MemoryStore(), clock, plans } = {}) {
  return openCenter({
    store,
    plans: plans ?? offerPlans(),
    clock: clock ? () => clock.now : () => 1000,
    dedupeMs: 60000,
  });
}

test("center: answer and its command save together before the reply, one commit, changed records only", async () => {
  const store = new SpyStore();
  await store.commit(
    {
      "call:other": { id: "other", state: "idle" },
      "agent:a": { id: "a", status: "Available" },
      "callback:cb1": { id: "cb1", state: "pending" },
    },
    { expectedVersion: 0 },
  );
  const commitCountBefore = store.commits.length;
  const clock = { now: 1000 };
  const center = await openTestCenter({ store, clock });

  const created = await center.submit({
    id: "evt-offer",
    type: "offer:create",
    offerId: "o1",
    callId: "c1",
    agent: null,
    until: 26000,
  });
  assert.equal(created.result.ok, true);
  assert.deepEqual(created.commandIds, ["cmd_1"]);
  assert.equal(created.version, 2);
  assert.equal(created.duplicate, false);

  // Offer create: state, offer, command and v, meta, dedupe all in one save.
  assert.equal(store.commits.length, commitCountBefore + 1);
  assert.deepEqual(store.commits.at(-1).keys, [
    "call:c1",
    "cmd:cmd_1",
    "dedupe:evt-offer",
    "meta",
    "offer:o1",
  ]);
  let state = center.read();
  assert.equal(state["call:c1"].relay_version, 1001);
  assert.equal(state["cmd:cmd_1"].v, 1001);
  assert.equal(state["cmd:cmd_1"].body.v, 1001);
  assert.equal(state.meta.relay.c1, 1001);
  assert.equal(state.meta.outboxSeq, 1);
  assert.equal(state["offer:o1"].until, 26000);

  clock.now = 1500;
  const answered = await center.submit({
    id: "evt-answer",
    type: "offer:answer",
    offerId: "o1",
    agent: "agt_1",
  });
  assert.equal(answered.result.ok, true);
  assert.equal(answered.result.action, "answered");
  assert.equal(answered.result.agent, "agt_1");
  assert.deepEqual(answered.commandIds, ["cmd_2"]);
  assert.equal(answered.version, 3);

  // The answer turn saves the call, cleared offer, superseded ring cmd, new
  // answer cmd, meta (outbox + v), and dedupe in one transaction.
  assert.equal(store.commits.length, commitCountBefore + 2);
  assert.deepEqual(store.commits.at(-1).keys, [
    "call:c1",
    "cmd:cmd_1",
    "cmd:cmd_2",
    "dedupe:evt-answer",
    "meta",
    "offer:o1",
  ]);
  assert.equal(store.commits.at(-1).changed["offer:o1"], null);

  state = center.read();
  assert.equal(state["offer:o1"], undefined);
  assert.equal(state["call:c1"].state, "bridged");
  assert.equal(state["call:c1"].agent_id, "agt_1");
  assert.equal(state["cmd:cmd_1"].phase, "superseded");
  assert.equal(state["cmd:cmd_2"].phase, "due");
  assert.equal(state["cmd:cmd_2"].v, 1501);
  assert.equal(state["cmd:cmd_2"].body.v, 1501);
  assert.deepEqual(state["cmd:cmd_2"].body.talk, ["agt_1"]);
  assert.equal(state["cmd:cmd_2"].body.hold, false);
  assert.equal(state["call:c1"].relay_version, 1501);
  assert.equal(state.meta.relay.c1, 1501);
  assert.deepEqual(center.unsentCommands().map((row) => row.id), ["cmd_2"]);

  // Untouched records were never in any changed set.
  for (const commit of store.commits.slice(commitCountBefore)) {
    assert.equal(commit.keys.includes("call:other"), false);
    assert.equal(commit.keys.includes("agent:a"), false);
    assert.equal(commit.keys.includes("callback:cb1"), false);
  }
});

test("center: only records whose value changed are handed to the store", async () => {
  const store = new SpyStore();
  await store.commit(
    {
      "agent:a": { id: "a", status: "Available" },
      "call:other": { id: "other", state: "idle" },
      "call:c1": { id: "c1", state: "queued" },
    },
    { expectedVersion: 0 },
  );
  const center = await openTestCenter({ store, plans: touchPlans() });
  const reply = await center.submit({ id: "evt-touch", type: "touch", callId: "c1" });
  assert.equal(reply.result.ok, true);
  assert.deepEqual(store.commits.at(-1).keys, ["call:c1", "dedupe:evt-touch"]);
  assert.deepEqual(store.commits.at(-1).changed["call:c1"], { id: "c1", state: "touched" });
});

test("center: a failed save changes nothing and makes no command; same event id can retry later", async () => {
  const inner = new MemoryStore();
  const store = new FlakyStore(inner);
  const center = await openTestCenter({ store });
  const before = await inner.load();

  store.failNext = true;
  await assert.rejects(
    center.submit({
      id: "evt-1",
      type: "offer:create",
      offerId: "o1",
      callId: "c1",
      until: 26000,
    }),
    (error) => error.code === "STORAGE_DOWN",
  );

  assert.deepEqual(center.read(), before.records);
  assert.equal(center.version, before.version);
  assert.deepEqual(center.unsentCommands(), []);
  assert.deepEqual(await inner.load(), before);

  const retried = await center.submit({
    id: "evt-1",
    type: "offer:create",
    offerId: "o1",
    callId: "c1",
    until: 26000,
  });
  assert.equal(retried.result.ok, true);
  assert.deepEqual(retried.commandIds, ["cmd_1"]);
  assert.equal(retried.version, 1);
  assert.equal(center.version, 1);
  assert.deepEqual(center.unsentCommands().map((row) => row.id), ["cmd_1"]);
  assert.equal((await inner.load()).version, 1);
  assert.ok((await inner.load()).records["dedupe:evt-1"]);
});

test("center: a throwing feature changes nothing and leaves no command", async () => {
  const store = new SpyStore();
  await store.commit({ "call:c1": { id: "c1", state: "queued" } }, { expectedVersion: 0 });
  const center = await openTestCenter({ store, plans: { ...offerPlans(), ...throwPlans() } });
  const before = await store.inner.load();
  await assert.rejects(
    center.submit({ id: "evt-boom", type: "explode" }),
    /feature exploded/,
  );
  assert.deepEqual(center.read(), before.records);
  assert.deepEqual(center.unsentCommands(), []);
  assert.equal(store.commits.length, 1);
  assert.deepEqual(await store.inner.load(), before);
});

test("center: same event id twice gives the same answer and one command, sequential and concurrent", async () => {
  const store = new SpyStore();
  const center = await openTestCenter({ store });
  const event = {
    id: "evt-same",
    type: "offer:create",
    offerId: "o1",
    callId: "c1",
    until: 26000,
  };
  const first = await center.submit(event);
  const second = await center.submit(clone(event));
  assert.deepEqual(second.result, first.result);
  assert.deepEqual(second.commandIds, ["cmd_1"]);
  assert.equal(second.version, first.version);
  assert.equal(second.duplicate, true);
  assert.equal(store.commits.length, 1);
  assert.equal(center.version, 1);
  assert.deepEqual(center.unsentCommands().map((row) => row.id), ["cmd_1"]);

  const concurrentStore = new SpyStore();
  const concurrent = await openTestCenter({ store: concurrentStore });
  const [a, b] = await Promise.all([
    concurrent.submit(clone(event)),
    concurrent.submit(clone(event)),
  ]);
  assert.deepEqual(a.result, b.result);
  assert.deepEqual(a.commandIds, ["cmd_1"]);
  assert.deepEqual(b.commandIds, ["cmd_1"]);
  assert.equal(a.version, 1);
  assert.equal(b.version, 1);
  assert.equal([a, b].filter((reply) => reply.duplicate === true).length, 1);
  assert.equal(concurrentStore.commits.length, 1);
  assert.equal(concurrent.unsentCommands().length, 1);
});

test("center: restart from the store gives the same state and unsent commands, keeping one v clock", async () => {
  const store = new SpyStore();
  const clock = { now: 1000 };
  const firstCenter = await openTestCenter({ store, clock });
  await firstCenter.submit({
    id: "evt-offer",
    type: "offer:create",
    offerId: "o1",
    callId: "c1",
    until: 26000,
  });
  const savedState = firstCenter.read();
  const savedUnsent = firstCenter.unsentCommands();

  const restarted = await openTestCenter({ store, clock });
  assert.deepEqual(restarted.read(), savedState);
  assert.deepEqual(restarted.unsentCommands(), savedUnsent);
  assert.equal(restarted.version, firstCenter.version);

  // Same millisecond after restart: stored+2 keeps v ahead of the first body.
  const answered = await restarted.submit({
    id: "evt-answer",
    type: "offer:answer",
    offerId: "o1",
    agent: "agt_1",
  });
  assert.equal(answered.result.ok, true);
  assert.deepEqual(answered.commandIds, ["cmd_2"]);
  const state = restarted.read();
  assert.equal(state["cmd:cmd_1"].v, 1001);
  assert.equal(state["cmd:cmd_2"].v, 1003);
  assert.equal(state["cmd:cmd_2"].body.v, 1003);
  assert.equal(state["call:c1"].relay_version, 1003);
  assert.equal(state.meta.outboxSeq, 2);
  assert.equal(state["cmd:cmd_2"].v > state["cmd:cmd_1"].v, true);
});

test("center: two people pressing Answer at once have one winner, one command, one save", async () => {
  const store = new SpyStore();
  const center = await openTestCenter({ store });
  const created = await center.submit({
    id: "evt-offer",
    type: "offer:create",
    offerId: "o1",
    callId: "c1",
    agent: null,
    until: 26000,
  });
  assert.equal(created.result.ok, true);
  const commitsAfterOffer = store.commits.length;

  const [a, b] = await Promise.all([
    center.submit({ id: "evt-a1", type: "offer:answer", offerId: "o1", agent: "agt_1" }),
    center.submit({ id: "evt-a2", type: "offer:answer", offerId: "o1", agent: "agt_2" }),
  ]);
  const winners = [a, b].filter((reply) => reply.result.ok === true);
  const losers = [a, b].filter((reply) => reply.result.ok === false);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  assert.equal(losers[0].result.reason, "no_offer");
  assert.deepEqual(losers[0].commandIds, []);
  assert.equal(losers[0].duplicate, false);

  // Only the winner's turn saved.
  assert.equal(store.commits.length, commitsAfterOffer + 1);
  const winner = winners[0].result.agent;
  const state = center.read();
  assert.equal(state["call:c1"].agent_id, winner);
  assert.equal(state["call:c1"].state, "bridged");
  assert.equal(state["offer:o1"], undefined);
  assert.deepEqual(center.unsentCommands().map((row) => row.id), ["cmd_2"]);
  assert.deepEqual(state["cmd:cmd_2"].body.talk, [winner]);
  assert.equal(center.version, 2);
});

test("center: offer expiring as it is answered gives one outcome whichever turn runs first", async () => {
  // Answer first, then a late expire event: answer wins, expire refuses.
  {
    const store = new SpyStore();
    const clock = { now: 1000 };
    const center = await openTestCenter({ store, clock });
    await center.submit({
      id: "evt-offer",
      type: "offer:create",
      offerId: "o1",
      callId: "c1",
      agent: null,
      until: 2000,
    });
    clock.now = 1500;
    const answer = await center.submit({
      id: "evt-answer",
      type: "offer:answer",
      offerId: "o1",
      agent: "agt_1",
    });
    assert.equal(answer.result.ok, true);
    const commitsAfterAnswer = store.commits.length;
    clock.now = 2500;
    const expire = await center.submit({ id: "evt-expire", type: "offer:expire", offerId: "o1" });
    assert.equal(expire.result.ok, false);
    assert.equal(expire.result.reason, "no_offer");
    assert.equal(store.commits.length, commitsAfterAnswer);
    const state = center.read();
    assert.equal(state["call:c1"].agent_id, "agt_1");
    assert.equal(state["offer:o1"], undefined);
    assert.deepEqual(center.unsentCommands().map((row) => row.id), ["cmd_2"]);
  }

  // Expire first, then a late Answer press: expire wins, answer refuses.
  {
    const store = new SpyStore();
    const clock = { now: 1000 };
    const center = await openTestCenter({ store, clock });
    await center.submit({
      id: "evt-offer",
      type: "offer:create",
      offerId: "o1",
      callId: "c1",
      agent: null,
      until: 2000,
    });
    clock.now = 2500;
    const expire = await center.submit({ id: "evt-expire", type: "offer:expire", offerId: "o1" });
    assert.equal(expire.result.ok, true);
    assert.equal(expire.result.action, "expired");
    const commitsAfterExpire = store.commits.length;
    const answer = await center.submit({
      id: "evt-answer",
      type: "offer:answer",
      offerId: "o1",
      agent: "agt_1",
    });
    assert.equal(answer.result.ok, false);
    assert.equal(answer.result.reason, "no_offer");
    assert.deepEqual(answer.commandIds, []);
    assert.equal(store.commits.length, commitsAfterExpire);
    const state = center.read();
    assert.equal(state["call:c1"].agent_id, null);
    assert.equal(state["call:c1"].state, "ringing");
    assert.equal(state["offer:o1"], undefined);
    assert.deepEqual(center.unsentCommands().map((row) => row.id), ["cmd_1"]);
  }
});

class TimeoutAfterCommitStore {
  constructor(inner = new MemoryStore()) {
    this.inner = inner;
    this.landThenThrow = false;
    this.loadFailures = 0;
  }
  load() {
    if (this.loadFailures > 0) {
      this.loadFailures -= 1;
      throw Object.assign(new Error("load down"), { code: "LOAD_DOWN", status: 503 });
    }
    return this.inner.load();
  }
  async commit(changed, options) {
    const saved = await this.inner.commit(changed, options);
    if (this.landThenThrow) {
      this.landThenThrow = false;
      throw Object.assign(new Error("commit timed out"), { code: "TIMEOUT", status: 504 });
    }
    return saved;
  }
}

test("center: a commit that errored after landing is reloaded before the next turn", async () => {
  const inner = new MemoryStore();
  const store = new TimeoutAfterCommitStore(inner);
  const center = await openTestCenter({ store });
  store.landThenThrow = true;
  await assert.rejects(
    center.submit({ id: "evt-landed", type: "offer:create", offerId: "o1", callId: "c1", until: 26000 }),
    (error) => error.code === "TIMEOUT",
  );
  // The write actually landed; memory reloaded to match the store.
  const landed = await inner.load();
  assert.equal(landed.version, 1);
  assert.equal(center.version, 1);
  assert.deepEqual(center.read(), landed.records);
  assert.deepEqual(center.unsentCommands().map((row) => row.id), ["cmd_1"]);

  // The next turn uses the reloaded version instead of failing forever on it.
  const answered = await center.submit({
    id: "evt-late",
    type: "offer:answer",
    offerId: "o1",
    agent: "agt_1",
  });
  assert.equal(answered.result.ok, true);
  assert.equal(answered.version, 2);
  assert.equal((await inner.load()).version, 2);
});

test("center: when reloading after a failed save also fails, turns are refused until it works", async () => {
  const inner = new MemoryStore();
  const store = new TimeoutAfterCommitStore(inner);
  const center = await openTestCenter({ store });
  store.landThenThrow = true;
  store.loadFailures = 1; // the post-error reload fails too
  await assert.rejects(
    center.submit({ id: "evt-landed", type: "offer:create", offerId: "o1", callId: "c1", until: 26000 }),
    (error) => error.code === "TIMEOUT",
  );

  // Reload still failing: the next turn is refused, not run on stale state.
  store.loadFailures = 1;
  await assert.rejects(
    center.submit({ id: "evt-refused", type: "offer:create", offerId: "o2", callId: "c2", until: 26000 }),
    (error) => error.code === "CENTER_STORE_UNAVAILABLE",
  );
  assert.equal((await inner.load()).records["offer:o2"], undefined);

  // Store is back: the turn reloads first and runs cleanly.
  const answered = await center.submit({
    id: "evt-late",
    type: "offer:answer",
    offerId: "o1",
    agent: "agt_1",
  });
  assert.equal(answered.result.ok, true);
  assert.equal(answered.version, 2);
  assert.equal(center.version, 2);
});

test("center: a stale version never overwrites an external writer; the turn reloads and the next turn keeps both", async () => {
  const store = new SpyStore();
  const center = await openTestCenter({ store });
  // Another writer saves a record while this Center still holds version 0.
  await store.commit({ "call:remote": { id: "remote", state: "external" } }, { expectedVersion: 0 });
  await assert.rejects(
    center.submit({
      id: "evt-conflict",
      type: "offer:create",
      offerId: "o1",
      callId: "c1",
      until: 26000,
    }),
    (error) => error.code === "CENTER_VERSION_CONFLICT" && error.status === 409,
  );
  // Nothing from the rejected turn landed; the Center reloaded the external row.
  const afterConflict = await store.inner.load();
  assert.equal(afterConflict.version, 1);
  assert.deepEqual(afterConflict.records["call:remote"], { id: "remote", state: "external" });
  assert.equal(afterConflict.records["offer:o1"], undefined);
  assert.equal(afterConflict.records["call:c1"], undefined);
  assert.equal(afterConflict.records["dedupe:evt-conflict"], undefined);
  assert.equal(center.version, 1);
  assert.deepEqual(center.read()["call:remote"], { id: "remote", state: "external" });

  const retried = await center.submit({
    id: "evt-conflict",
    type: "offer:create",
    offerId: "o1",
    callId: "c1",
    until: 26000,
  });
  assert.equal(retried.result.ok, true);
  assert.equal(retried.version, 2);
  const saved = await store.inner.load();
  assert.equal(saved.version, 2);
  assert.deepEqual(saved.records["call:remote"], { id: "remote", state: "external" });
  assert.equal(saved.records["call:c1"].state, "ringing");
});

test("center: two different turns at once both save without losing a change", async () => {
  const store = new SpyStore();
  const center = await openTestCenter({ store });
  const [first, second] = await Promise.all([
    center.submit({
      id: "evt-a",
      type: "offer:create",
      offerId: "o1",
      callId: "c1",
      until: 26000,
    }),
    center.submit({
      id: "evt-b",
      type: "offer:create",
      offerId: "o2",
      callId: "c2",
      until: 26000,
    }),
  ]);
  assert.equal(first.result.ok, true);
  assert.equal(second.result.ok, true);
  assert.deepEqual([first.version, second.version].sort(), [1, 2]);
  assert.equal(store.commits.length, 2);
  const saved = await store.inner.load();
  assert.equal(saved.version, 2);
  assert.equal(saved.records["call:c1"].state, "ringing");
  assert.equal(saved.records["call:c2"].state, "ringing");
  assert.equal(center.unsentCommands().length, 2);
});

test("center: expired dedupe and finished command rows are removed inside saving turns", async () => {
  const inner = new MemoryStore();
  const clock = { now: 0 };
  const center = await openCenter({
    store: inner,
    plans: {
      turn: (state, event) => {
        const keys = ["call:c1", `dedupe:stale-${event.n}`];
        for (const [key, row] of Object.entries(state)) {
          if (key.startsWith("cmd:") && row.phase === "due") {
            state[key] = { ...row, phase: "sent", sentAt: event.n };
            keys.push(key);
          }
        }
        const previous = state["call:c1"] ?? { id: "c1", count: 0 };
        state["call:c1"] = { ...previous, count: event.n };
        state[`dedupe:stale-${event.n}`] = {
          at: 0,
          expiresAt: 1,
          result: null,
          commandIds: [],
          version: 1,
        };
        return {
          keys,
          commands: [{ kind: "relay_control", callId: "c1", body: { hold: true } }],
          result: { ok: true, n: event.n },
        };
      },
    },
    clock: () => clock.now,
    dedupeMs: 2000,
  });
  for (let n = 1; n <= 5000; n += 1) {
    clock.now = n * 1000;
    await center.submit({ id: `evt-${n}`, type: "turn", n });
  }
  const state = center.read();
  const keys = Object.keys(state);
  assert.ok(keys.length < 12, `state kept ${keys.length} records: ${keys.join(",")}`);
  assert.equal(state["dedupe:evt-1"], undefined);
  assert.equal(state["dedupe:evt-4998"], undefined);
  assert.ok(state["dedupe:evt-4999"]);
  assert.ok(state["dedupe:evt-5000"]);
  assert.ok(Object.keys(state).filter((key) => key.startsWith("cmd:")).length <= 2);
  const persisted = await inner.load();
  assert.ok(JSON.stringify(persisted.records).length < 8000);
});

test("center: markResult saves the result and its follow-ups in one turn; a refused save leaves neither", async () => {
  const inner = new MemoryStore();
  const store = new FlakyStore(inner);
  let now = 10_000;
  const plans = {
    "test.cmd": (state, event) => ({ commands: event.commands ?? [] }),
    "call.attachControlId": (state, event) => ({
      changes: {
        [`leg:${event.sessionId}:${event.role}`]: { call_control_id: event.callControlId },
      },
      result: { ok: true },
    }),
  };
  const center = await openCenter({ store, plans, clock: () => now });
  await center.submit({
    type: "test.cmd",
    commands: [
      { command: "dial", callId: "c1", params: { type: "dial", sessionId: "c1", role: "agent" } },
    ],
  });
  await center.due(now);
  await center.beginSend("cmd_1", now);
  const outcome = {
    ok: true,
    result: { callControlId: "cc-dial-1" },
    followUps: [
      { type: "call.attachControlId", sessionId: "c1", role: "agent", callControlId: "cc-dial-1" },
    ],
  };
  store.failNext = true;
  await assert.rejects(
    () => center.markResult("cmd_1", outcome, now + 1),
    (error) => error.code === "STORAGE_DOWN",
  );
  let saved = await inner.load();
  assert.equal(saved.records["leg:c1:agent"], undefined);
  assert.equal(saved.records["cmd:cmd_1"].phase, "sending");
  // Restart after the refused save; the same result+follow-up turn saves both.
  const restarted = await openCenter({ store, plans, clock: () => now });
  const sent = await restarted.markResult("cmd_1", outcome, now + 2);
  assert.equal(sent.phase, "sent");
  saved = await inner.load();
  assert.deepEqual(saved.records["leg:c1:agent"], { call_control_id: "cc-dial-1" });
  const fresh = await openCenter({ store, plans, clock: () => now });
  assert.deepEqual(fresh.read()["leg:c1:agent"], { call_control_id: "cc-dial-1" });
  assert.equal(fresh.read()["cmd:cmd_1"], undefined);
});

test("center: plans are dispatched from one table; a plan only saves the records it reports", async () => {
  const store = new SpyStore();
  await store.commit({ "call:other": { id: "other", state: "idle" } }, { expectedVersion: 0 });
  let calls = 0;
  const center = await openCenter({
    store,
    plans: {
      poke: (state) => {
        calls += 1;
        state["call:c1"] = { id: "c1", state: "poked" };
        state["call:unreported"] = { id: "unreported", state: "leaked" };
        state["call:other"] = { id: "other", state: "changed-but-not-reported" };
        return { keys: ["call:c1"], commands: [], result: { ok: true } };
      },
      nothing: () => ({ result: { ok: false } }),
    },
    dedupeMs: 60000,
  });
  const reply = await center.submit({ id: "evt-poke", type: "poke" });
  assert.equal(reply.result.ok, true);
  assert.equal(calls, 1);
  assert.deepEqual(store.commits.at(-1).keys, ["call:c1", "dedupe:evt-poke"]);
  assert.equal(center.read()["call:unreported"], undefined);
  assert.deepEqual(center.read()["call:other"], { id: "other", state: "idle" });

  // Type not in the table is unknown even when another plan returns null.
  await assert.rejects(
    center.submit({ id: "evt-missing", type: "missing" }),
    (error) => error.code === "CENTER_UNKNOWN_EVENT",
  );
  await assert.rejects(openCenter({ store, plans: [] }), /plans/);
});
