import test from "node:test";
import assert from "node:assert/strict";
import { sql } from "../lib/db.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { historyPlans } from "../lib/history/plans.mjs";
import { SqliteHistoryStore } from "../lib/history/store.mjs";
import { createHistoryWriter } from "../lib/history/writer.mjs";
import { pendingHistoryRows, readFinishedCalls } from "../lib/history/read.mjs";
import { appendShiftRows } from "../lib/history/shifts.mjs";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();
const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };
const LOGGER = { warn() {}, info() {}, error() {} };

function shiftRows(records) {
  return Object.keys(records)
    .filter((key) => key.startsWith("history:shift:"))
    .sort()
    .map((key) => records[key]);
}

function writerCenter(center) {
  return {
    submit: (event) => center.submit(event),
    ask: async (name) => {
      if (name === "pendingHistory") return pendingHistoryRows(center.read());
      throw new Error(`unexpected question: ${name}`);
    },
  };
}

async function openTest({ now = NOW } = {}) {
  const store = new MemoryStore({ records: seedCallRecords(SEED) });
  const clock = { now };
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...historyPlans() },
    clock: () => clock.now,
  });
  return { center, store, clock };
}

test("shifts: only crossing working (Available, Busy) and not working records a row", async () => {
  const { center, clock } = await openTest();
  const set = (status) =>
    center.submit({ type: "call.setAgentStatus", agentId: "agt_maya", status });

  await set("Available");
  assert.equal(center.read()["agent:agt_maya"].status, "Available");

  await set("Busy");
  await set("Available");
  assert.deepEqual(shiftRows(center.read()), [], "Available <-> Busy saves no shift row");

  clock.now = NOW + 1000;
  await set("Away");
  clock.now = NOW + 2000;
  await set("Break");
  await set("Offline");
  clock.now = NOW + 3000;
  await set("Available");
  clock.now = NOW + 4000;
  await set("Offline");
  clock.now = NOW + 5000;
  await set("Away");

  assert.deepEqual(
    shiftRows(center.read()).map((row) => ({
      id: row.id,
      kind: row.kind,
      finishedAt: row.finishedAt,
      shift: row.shift,
    })),
    [
      {
        id: `shift:agt_maya:${NOW + 1000}`,
        kind: "shift",
        finishedAt: NOW + 1000,
        shift: { agent_id: "agt_maya", at: iso(NOW + 1000), working: false },
      },
      {
        id: `shift:agt_maya:${NOW + 3000}`,
        kind: "shift",
        finishedAt: NOW + 3000,
        shift: { agent_id: "agt_maya", at: iso(NOW + 3000), working: true },
      },
      {
        id: `shift:agt_maya:${NOW + 4000}`,
        kind: "shift",
        finishedAt: NOW + 4000,
        shift: { agent_id: "agt_maya", at: iso(NOW + 4000), working: false },
      },
    ],
  );
});

test("shifts: sign-in and sign-out write shift rows through the same writer", () => {
  const person = { id: "usr_maya", username: "maya", staff_id: "agt_maya", active: true };
  const available = { status: "Available" };
  const before = { "person:usr_maya": person, "agent:agt_maya": available };
  const session = {
    id: "sess_1",
    user_id: "usr_maya",
    created_at: iso(NOW),
    expires_at: iso(NOW + 43200000),
    idle_at: iso(NOW),
    revoked_at: null,
  };
  const afterIn = { ...before, "session:sess_1": session };
  const signIn = appendShiftRows(before, afterIn, ["session:sess_1"], NOW);
  assert.deepEqual(signIn, {
    [`history:shift:agt_maya:${NOW}`]: {
      id: `shift:agt_maya:${NOW}`,
      kind: "shift",
      finishedAt: NOW,
      shift: { agent_id: "agt_maya", at: iso(NOW), working: true },
    },
  });
  // A session touch (idle_at / expires_at only) is not a sign-in.
  const touched = {
    ...afterIn,
    "session:sess_1": { ...session, idle_at: iso(NOW + 1000), expires_at: iso(NOW + 43201000) },
  };
  assert.deepEqual(appendShiftRows(afterIn, touched, ["session:sess_1"], NOW + 1000), {});
  // Signing out while still Available closes the working span at sign-out.
  const outAt = NOW + 8 * 3600000;
  const afterOut = {
    ...touched,
    "session:sess_1": { ...session, idle_at: iso(NOW + 1000), expires_at: iso(NOW + 43201000), revoked_at: iso(outAt) },
  };
  const signOut = appendShiftRows(touched, afterOut, ["session:sess_1"], outAt);
  assert.deepEqual(signOut, {
    [`history:shift:agt_maya:${outAt}`]: {
      id: `shift:agt_maya:${outAt}`,
      kind: "shift",
      finishedAt: outAt,
      shift: { agent_id: "agt_maya", at: iso(outAt), working: false },
    },
  });
  assert.equal(afterOut["agent:agt_maya"].status, "Available");
  // Signing in while Away records a not-working row, so a later Available shift is needed.
  const nextAt = NOW + 24 * 3600000;
  const awayBefore = { ...before, "agent:agt_maya": { status: "Away" } };
  const nextSession = { ...session, id: "sess_2", created_at: iso(nextAt), idle_at: iso(nextAt) };
  const awaySignIn = appendShiftRows(awayBefore, { ...awayBefore, "session:sess_2": nextSession }, ["session:sess_2"], nextAt);
  assert.equal(awaySignIn[`history:shift:agt_maya:${nextAt}`].shift.working, false);
});

test("shifts: answering a call moves Available to Busy without a shift row", async () => {
  const { center, clock } = await openTest();
  await center.submit({
    type: "call.enqueueInbound",
    input: {
      caller_number: "+12028675309",
      destination_number: "+12028675300",
      queue_id: "q_intake",
    },
  });
  const callId = Object.keys(center.read())
    .find((key) => key.startsWith("call:"))
    .slice(5);
  clock.now = NOW + 500;
  await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId });
  assert.equal(center.read()["agent:agt_maya"].status, "Busy");
  assert.deepEqual(shiftRows(center.read()), []);
});

test("shifts: writer stores shift rows exactly once, reads them back and removes the pending row", async () => {
  await sql("delete from shift_log").catch(() => {});
  try {
    const { center, clock } = await openTest();
    await center.submit({ type: "call.setAgentStatus", agentId: "agt_maya", status: "Away" });
    const historyStore = new SqliteHistoryStore();
    const writer = createHistoryWriter({
      center: writerCenter(center),
      store: historyStore,
      logger: LOGGER,
    });
    const first = await writer.runOnce();
    assert.deepEqual(first, { written: 1, removed: 1, failed: 0 });
    assert.deepEqual(shiftRows(center.read()), [], "pending shift row removed after readback");

    const firstId = `shift:agt_maya:${NOW}`;
    assert.equal("shift:seq" in center.read(), false, "no sequence counter is stored");
    const [entry] = await historyStore.read([firstId]);
    assert.equal(entry.kind, "shift");
    assert.equal(entry.id, firstId);
    assert.deepEqual(entry.shift, {
      agent_id: "agt_maya",
      at: iso(NOW),
      working: false,
    });
    assert.deepEqual(await readFinishedCalls({ store: historyStore, records: center.read() }), {
      calls: [],
      legs: [],
    });

    await historyStore.write([entry]);
    const rows = await sql(
      "select shift_key, agent_id, at, working from shift_log where shift_key = ?",
      [firstId],
    );
    assert.equal(rows.length, 1, "a retried write never duplicates the shift row");
    assert.equal(rows[0].agent_id, "agt_maya");
    assert.equal(rows[0].at, iso(NOW));
    assert.equal(Number(rows[0].working), 0);

    clock.now = NOW + 10000;
    await center.submit({ type: "call.setAgentStatus", agentId: "agt_maya", status: "Available" });
    const second = await writer.runOnce();
    assert.deepEqual(second, { written: 1, removed: 1, failed: 0 });
    const keys = await sql("select shift_key from shift_log order by shift_key", []);
    assert.deepEqual(keys.map((row) => row.shift_key), [firstId, `shift:agt_maya:${NOW + 10000}`]);
  } finally {
    await sql("delete from shift_log").catch(() => {});
  }
});
