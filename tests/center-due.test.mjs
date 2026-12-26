import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { LEASE_MS } from "../lib/center/outbox.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };
const plans = {
  "test.cmd": (state, event) => ({ commands: event.commands ?? [] }),
  "test.noop": () => ({ result: "ok" }),
};

async function openTestCenter() {
  const store = new MemoryStore({ records: { settings: SEED.settings, meta: { schema: 1 } } });
  let now = 10_000;
  const center = await openCenter({ store, plans, clock: () => now });
  return {
    store,
    center,
    now: () => now,
    setNow(value) {
      now = value;
    },
  };
}

test("center due/beginSend/markResult: save-first send lifecycle and subscriber notifications", async () => {
  const { center, store } = await openTestCenter();
  const events = [];
  const unsubscribe = center.subscribe((change) => events.push(change));
  const submitted = await center.submit({
    type: "test.cmd",
    commands: [
      { command: "speak", callId: "c1", params: { type: "speak", sessionId: "c1" } },
    ],
  });
  assert.equal(submitted.version, 1);
  assert.deepEqual(submitted.commandIds, ["cmd_1"]);
  assert.equal(events.at(-1).version, 1);
  assert.equal(events.at(-1).type, "test.cmd");

  // Due returns the unsent row and saves nothing when nothing expired.
  const due = await center.due(11_000);
  assert.deepEqual(due.map((row) => row.id), ["cmd_1"]);
  assert.equal(center.version, 1);
  assert.equal((await store.load()).version, 1);

  // beginSend claims first in one save.
  const claimed = await center.beginSend("cmd_1", 11_000);
  assert.equal(claimed.phase, "sending");
  assert.equal(claimed.attempts, 1);
  assert.equal(claimed.leaseUntil, 11_000 + LEASE_MS);
  assert.equal(center.version, 2);
  assert.equal((await store.load()).records["cmd:cmd_1"].phase, "sending");
  // While leased, due is empty and beginSend refuses.
  assert.deepEqual(await center.due(11_500), []);
  assert.equal(await center.beginSend("cmd_1", 11_500), null);

  // Result marks sent.
  const sent = await center.markResult("cmd_1", { ok: true, result: { spoke: true } }, 11_600);
  assert.equal(sent.phase, "sent");
  assert.deepEqual(sent.result, { spoke: true });
  assert.equal(center.version, 3);
  // Done rows are skipped without a save.
  const again = await center.markResult("cmd_1", { ok: false, unknown: true }, 11_700);
  assert.equal(again.phase, "sent");
  assert.equal(center.version, 3);
  assert.deepEqual(events.map((e) => e.type), [
    "test.cmd",
    "outbox.beginSend",
    "outbox.markResult",
  ]);
  unsubscribe();
});

test("center due: expires old rows, turns a stale at-most-once send unknown and never resends", async () => {
  const { center, store } = await openTestCenter();
  await center.submit({
    type: "test.cmd",
    commands: [
      { command: "dial", callId: "c1", params: { type: "dial", sessionId: "c1" } },
      { command: "dial", callId: "c1", params: { type: "dial", sessionId: "c1" } },
      { command: "speak", callId: "c1", params: { type: "speak", sessionId: "c1" } },
      { command: "bridge", callId: "c2", params: { type: "bridge", sessionId: "c2" } },
    ],
  });
  // Claim both at-most-once dials (never retried).
  const dial = await center.beginSend("cmd_1", 10_000);
  assert.equal(dial.atMostOnce, true);
  const hangup = await center.beginSend("cmd_2", 10_000);
  assert.equal(hangup.atMostOnce, true);

  // After the lease, no other sender may send the dial or the hangup again:
  // due() marks both failed_unknown and returns only the unclaimed bridge.
  const due = await center.due(10_000 + LEASE_MS + 1);
  assert.deepEqual(due.map((row) => row.id), ["cmd_4"]);
  const records = center.read();
  assert.equal(records["cmd:cmd_1"].phase, "failed_unknown");
  assert.equal(records["cmd:cmd_1"].error, "lease_expired");
  assert.equal(records["cmd:cmd_2"].phase, "failed_unknown");
  assert.equal(records["cmd:cmd_3"].phase, "expired");
  // due() saved the change once.
  assert.equal(center.version, 4);
  assert.equal((await store.load()).records["cmd:cmd_1"].phase, "failed_unknown");

  // Calling due again with nothing to expire saves nothing.
  const version = center.version;
  const again = await center.due(10_000 + LEASE_MS + 2);
  assert.deepEqual(again.map((row) => row.id), ["cmd_4"]);
  assert.equal(center.version, version);
});

test("center due: a saving due turn also prunes finished commands and expired dedupe rows", async () => {
  const { store, center, setNow } = await openTestCenter();
  await center.submit({
    id: "evt-1",
    type: "test.cmd",
    commands: [{ command: "speak", callId: "c1", params: { type: "speak" } }],
  });
  await center.beginSend("cmd_1", 10_000);
  await center.markResult("cmd_1", { ok: true }, 10_100);
  // The sent row is still in state until a saving turn prunes it.
  assert.ok(center.read()["cmd:cmd_1"]);
  assert.ok(center.read()["dedupe:evt-1"]);
  // Jump past the dedupe window and make due() save by expiring another row.
  await center.submit({
    type: "test.cmd",
    commands: [{ command: "speak", callId: "c2", params: { type: "speak" } }],
  });
  setNow(10_000 + 10 * 60 * 1000);
  const fresh = new MemoryStore({
    version: center.version,
    records: center.read(),
  });
  const restarted = await openCenter({
    store: fresh,
    plans,
    clock: () => 10_000 + 10 * 60 * 1000,
  });
  await restarted.due(10_000 + 10 * 60 * 1000);
  const records = restarted.read();
  assert.equal(records["cmd:cmd_1"], undefined);
  assert.equal(records["dedupe:evt-1"], undefined);
  assert.equal(records["cmd:cmd_2"].phase, "expired");
  // store passed is a copy; original store untouched on purpose here
  assert.ok(store);
});
