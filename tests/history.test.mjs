import test from "node:test";
import assert from "node:assert/strict";
import { sql } from "../lib/db.mjs";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { callPlans, seedCallRecords } from "../lib/center/calls.mjs";
import { peoplePlans } from "../lib/center/people.mjs";
import { createSender } from "../lib/center/sender.mjs";
import { historyPlans } from "../lib/history/plans.mjs";
import { SqliteHistoryStore } from "../lib/history/store.mjs";
import { createHistoryWriter } from "../lib/history/writer.mjs";
import {
  filterFinishedCalls,
  pendingHistoryRows,
  readFinishedCalls,
  searchFinishedCalls,
} from "../lib/history/read.mjs";
import { getCustomerProfile } from "../lib/customer-profile.mjs";

const SEED = { settings: { autoRing: false, softphone: false, mode: "demo" } };
const LOGGER = { warn() {}, info() {}, error() {} };

function writerCenter(center) {
  return {
    submit: (event) => center.submit(event),
    ask: async (name) => {
      if (name === "pendingHistory") return pendingHistoryRows(center.read());
      throw new Error(`unexpected question: ${name}`);
    },
  };
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function called(ms = 250) {
  return Object.assign(new Error(`not called within ${ms}ms`), {
    code: "TEST_TIMEOUT",
  });
}

async function waitFor(check, ms = 1000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > ms) throw called(ms);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

async function resetHistoryTables() {
  await sql("delete from call_history_legs");
  await sql("delete from call_history");
}

async function openCallCenter() {
  const store = new MemoryStore({ records: seedCallRecords(SEED) });
  let now = 1_700_000_000_000;
  const center = await openCenter({
    store,
    plans: { ...callPlans(), ...historyPlans() },
    clock: () => now,
  });
  return {
    center,
    store,
    clock: () => now,
    advance(ms = 1000) {
      now += ms;
      return now;
    },
  };
}

function pendingHistoryKeys(records) {
  return Object.keys(records).filter((key) => key.startsWith("history:"));
}

async function finishQueuedCall(center, callerNumber) {
  await center.submit({
    type: "call.enqueueInbound",
    input: { caller_number: callerNumber, queue_id: "q_intake" },
  });
  const records = center.read();
  const callId = Object.keys(records)
    .filter((key) => key.startsWith("call:") && records[key]?.caller_number === callerNumber)
    .map((key) => key.slice("call:".length))
    .at(-1);
  assert.ok(callId, "queued call exists");
  await center.submit({ type: "call.hangup", callId });
  return callId;
}

function fakeHistoryStore() {
  const rows = new Map();
  return {
    rows,
    onWrite: null,
    onRead: null,
    async write(entries) {
      if (this.onWrite) await this.onWrite(entries);
      for (const entry of entries) {
        rows.set(entry.id, clone(entry));
      }
    },
    async read(ids) {
      if (this.onRead) return this.onRead(ids);
      return ids.map((id) => clone(rows.get(id))).filter(Boolean);
    },
    async readAll() {
      return [...rows.values()].map(clone);
    },
  };
}

function historyEntry(overrides = {}) {
  const id = overrides.id ?? "call_hist_1";
  return {
    id,
    finishedAt: overrides.finishedAt ?? 1_700_000_000_000,
    call: {
      id,
      direction: "inbound",
      state: "ended",
      queue_id: "q_intake",
      agent_id: "agt_maya",
      caller_number: "+14155550181",
      caller_label: "Jordan Alvarez",
      contact_id: "con_jordan",
      created_at: "2026-12-20T10:00:00.000Z",
      connected_at: "2026-12-20T10:00:10.000Z",
      ended_at: "2026-12-20T10:01:00.000Z",
      disposition: "Resolved",
      notes: "fictional note",
      ...(overrides.call ?? {}),
    },
    legs: overrides.legs ?? [
      {
        id: `leg_${id}`,
        work_item_id: id,
        call_control_id: `cc_${id}`,
        leg_role: "customer",
        state: "ended",
      },
    ],
  };
}

test("history: SQLite write is keyed by call id, read back, and rollback keeps tables clean", async () => {
  await resetHistoryTables();
  try {
    const store = new SqliteHistoryStore();
    const first = historyEntry({ id: "call_sql_1" });
    await store.write([first]);
    await store.write([first]);
    let loaded = await store.read(["call_sql_1"]);
    assert.equal(loaded.length, 1);
    assert.deepEqual(loaded[0].call, first.call);
    assert.deepEqual(loaded[0].legs, first.legs);
    assert.equal(loaded[0].finishedAt, first.finishedAt);

    const changed = historyEntry({
      id: "call_sql_1",
      finishedAt: first.finishedAt + 1,
      call: { ...first.call, disposition: "Follow-up", notes: "changed" },
      legs: [
        ...first.legs,
        {
          id: "leg_call_sql_1_agent",
          work_item_id: "call_sql_1",
          call_control_id: "cc_agent",
          leg_role: "agent",
          state: "ended",
        },
      ],
    });
    await store.write([changed]);
    loaded = await store.read(["call_sql_1"]);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].call.disposition, "Follow-up");
    assert.equal(loaded[0].legs.length, 2);
    const counts = await sql(
      "select (select count(*) from call_history) as calls, (select count(*) from call_history_legs) as legs",
    );
    assert.equal(Number(counts[0].calls), 1);
    assert.equal(Number(counts[0].legs), 2);

    await sql(
      `create trigger if not exists call_history_test_boom
       before insert on call_history_legs
       when new.leg_id = 'leg_boom'
       begin select raise(abort, 'boom'); end`,
    );
    const boom = historyEntry({
      id: "call_sql_boom",
      legs: [
        {
          id: "leg_boom",
          work_item_id: "call_sql_boom",
          call_control_id: "cc_boom",
          leg_role: "customer",
          state: "ended",
        },
      ],
    });
    await assert.rejects(store.write([boom]), /boom/);
    const afterBoom = await store.read(["call_sql_boom"]);
    assert.deepEqual(afterBoom, []);
    await sql("drop trigger if exists call_history_test_boom");
  } finally {
    await sql("drop trigger if exists call_history_test_boom");
    await resetHistoryTables();
  }
});

test("history: writer writes pending rows, verifies readback, then removes them from working state", async () => {
  await resetHistoryTables();
  try {
    const { center } = await openCallCenter();
    const callId = await finishQueuedCall(center, "+14155550181");
    const pending = center.read()[`history:${callId}`];
    assert.ok(pending, "finish turn leaves a pending history row");
    assert.equal(center.read()[`call:${callId}`], undefined);

    const store = new SqliteHistoryStore();
    const writer = createHistoryWriter({ center: writerCenter(center), store, logger: LOGGER });
    const result = await writer.runOnce();
    assert.equal(result.written, 1);
    assert.equal(result.failed, 0);
    assert.equal(result.removed, 1);
    assert.equal(pendingHistoryKeys(center.read()).length, 0);

    const loaded = await store.read([callId]);
    assert.equal(loaded.length, 1);
    assert.equal(loaded[0].call.state, "ended");
    assert.equal(loaded[0].call.caller_number, "+14155550181");
    assert.equal(loaded[0].legs.length, 1);
    assert.equal(loaded[0].finishedAt, pending.finishedAt);

    const read = await readFinishedCalls({ store, records: center.read() });
    assert.deepEqual(read.calls.map((call) => call.id), [callId]);
    assert.equal(read.legs.length, 1);

    // Already-written rows are safe to write again (at least once, keyed by id).
    const again = await writer.runOnce();
    assert.deepEqual(again, { written: 0, failed: 0, removed: 0 });
  } finally {
    await resetHistoryTables();
  }
});

test("history: failed write, failed readback and failed removal leave the pending row for retry", async () => {
  const { center } = await openCallCenter();
  const callId = await finishQueuedCall(center, "+14155550181");
  const pending = center.read()[`history:${callId}`];
  const store = fakeHistoryStore();
  const writer = createHistoryWriter({ center: writerCenter(center), store, logger: LOGGER });

  store.onWrite = async () => {
    throw Object.assign(new Error("history down"), { code: "HISTORY_DOWN" });
  };
  const failedWrite = await writer.runOnce();
  assert.equal(failedWrite.written, 0);
  assert.equal(failedWrite.failed, 1);
  assert.ok(center.read()[`history:${callId}`], "pending row stays when the write fails");
  assert.equal(store.rows.size, 0);

  // A write that stores data but reads back wrong must not remove the row.
  store.onWrite = null;
  store.onRead = async (ids) => {
    const rows = ids.map((id) => clone(store.rows.get(id))).filter(Boolean);
    for (const row of rows) row.call.disposition = "wrong";
    return rows;
  };
  const badReadback = await writer.runOnce();
  assert.equal(badReadback.written, 0);
  assert.equal(badReadback.failed, 1);
  assert.ok(center.read()[`history:${callId}`], "pending row stays after a bad readback");
  assert.ok(store.rows.get(callId), "data is in history tables");

  // Retrying the same id overwrites the one row and removes the pending row.
  store.onRead = null;
  const retried = await writer.runOnce();
  assert.equal(retried.written, 1);
  assert.equal(retried.failed, 0);
  assert.equal(retried.removed, 1);
  assert.equal(store.rows.size, 1);
  assert.equal(store.rows.get(callId).finishedAt, pending.finishedAt);
  assert.equal(pendingHistoryKeys(center.read()).length, 0);

  // Failure to remove the pending row keeps it until a later retry removes it.
  const secondId = await finishQueuedCall(center, "+14155550182");
  const originalSubmit = center.submit.bind(center);
  center.submit = async (event) => {
    if (event?.type === "history.written") {
      throw Object.assign(new Error("save failed"), { code: "SAVE_FAILED" });
    }
    return originalSubmit(event);
  };
  const stuck = await writer.runOnce();
  assert.equal(stuck.written, 1);
  assert.equal(stuck.removed, 0);
  assert.ok(center.read()[`history:${secondId}`], "pending row remains after removal failure");
  assert.ok(store.rows.get(secondId), "history row was written");
  center.submit = originalSubmit;
  const cleaned = await writer.runOnce();
  assert.equal(cleaned.removed, 1);
  assert.equal(center.read()[`history:${secondId}`], undefined);
  assert.equal(store.rows.size, 2);
});

test("history: slow history write never holds a call or its next saved command", async () => {
  const { center, clock } = await openCallCenter();
  const firstId = await finishQueuedCall(center, "+14155550181");
  const store = fakeHistoryStore();
  const blocked = deferred();
  let writeStarted = false;
  store.onWrite = async () => {
    writeStarted = true;
    await blocked.promise;
  };
  const writer = createHistoryWriter({ center: writerCenter(center), store, logger: LOGGER, clock });
  const draining = writer.runOnce();
  await waitFor(() => writeStarted);

  const sent = [];
  const sender = createSender({
    center,
    clock,
    execute: async (row) => {
      sent.push(row);
      return { callControlId: "cc-new-dial" };
    },
    dueHooks: [() => writer.runOnce()],
    logger: LOGGER,
  });
  try {
    sender.start();
    const started = Date.now();
    await center.submit({
      type: "call.enqueueInbound",
      input: { caller_number: "+14155550182", queue_id: "q_intake" },
    });
    const records = center.read();
    const secondId = Object.keys(records)
      .filter((key) => key.startsWith("call:") && records[key]?.caller_number === "+14155550182")
      .map((key) => key.slice("call:".length))[0];
    assert.ok(secondId, "new call was saved while history write is slow");
    await center.submit({ type: "call.answerQueued", agentId: "agt_maya", callId: secondId });
    await waitFor(() => sent.some((row) => row.command === "dial"));
    assert.ok(Date.now() - started < 1000, "new call command left while history write was still slow");
    assert.ok(center.read()[`history:${firstId}`], "slow history row is still pending");

    blocked.resolve();
    const result = await draining;
    assert.equal(result.written, 1);
    assert.equal(result.removed, 1);
    assert.equal(center.read()[`history:${firstId}`], undefined);
  } finally {
    blocked.resolve();
    sender.stop();
  }
});

test("history: plan removes only matching pending rows and refuses stale or unknown notifications", async () => {
  const { center } = await openCallCenter();
  const first = await finishQueuedCall(center, "+14155550181");
  const second = await finishQueuedCall(center, "+14155550182");
  const firstRow = center.read()[`history:${first}`];
  const secondRow = center.read()[`history:${second}`];

  const stale = await center.submit({
    type: "history.written",
    written: [{ id: first, finishedAt: firstRow.finishedAt + 1 }],
  });
  assert.equal(stale.version, center.version);
  assert.ok(center.read()[`history:${first}`]);

  const unknown = await center.submit({
    type: "history.written",
    written: [{ id: "call_missing", finishedAt: 1 }],
  });
  assert.equal(unknown.version, center.version);

  const removed = await center.submit({
    type: "history.written",
    written: [
      { id: first, finishedAt: firstRow.finishedAt },
      { id: second, finishedAt: secondRow.finishedAt },
      { id: "call_missing", finishedAt: 1 },
    ],
  });
  assert.equal(removed.result.removed, 2);
  assert.equal(removed.version, center.version);
  assert.equal(center.read()[`history:${first}`], undefined);
  assert.equal(center.read()[`history:${second}`], undefined);
});

test("history: finished reads merge tables and pending rows once, newest first, with search", async () => {
  const store = fakeHistoryStore();
  const older = historyEntry({
    id: "call_old",
    finishedAt: 1_700_000_000_000,
    call: {
      id: "call_old",
      caller_number: "+14155550181",
      caller_label: "Jordan Alvarez",
      created_at: "2026-12-20T10:00:00.000Z",
      disposition: "Resolved",
    },
  });
  const newer = historyEntry({
    id: "call_new",
    finishedAt: 1_700_000_100_000,
    call: {
      id: "call_new",
      caller_number: "+14155550182",
      caller_label: "Sam Patel",
      contact_id: "con_sam",
      queue_id: "q_referral",
      agent_id: "agt_luis",
      created_at: "2026-12-21T10:00:00.000Z",
      disposition: "Follow-up",
    },
  });
  await store.write([older, newer]);
  const pending = historyEntry({
    id: "call_pending",
    finishedAt: 1_700_000_200_000,
    call: {
      id: "call_pending",
      caller_number: "+14155550181",
      caller_label: "Jordan Alvarez",
      created_at: "2026-12-22T10:00:00.000Z",
      disposition: "Resolved",
    },
  });
  const records = {
    [`history:call_pending`]: pending,
    // A write that landed but whose pending row has not been removed yet.
    [`history:call_old`]: clone(older),
    [`call:call_live`]: { id: "call_live", state: "bridged" },
  };

  const read = await readFinishedCalls({ store, records });
  assert.deepEqual(read.calls.map((call) => call.id), [
    "call_pending",
    "call_new",
    "call_old",
  ]);
  assert.equal(read.legs.length, 3);

  assert.deepEqual(
    (await searchFinishedCalls({ store, records, term: "jordan" })).map((call) => call.id),
    ["call_pending", "call_old"],
  );
  assert.deepEqual(
    (await searchFinishedCalls({ store, records, number: "+1 (415) 555-0182" })).map(
      (call) => call.id,
    ),
    ["call_new"],
  );
  assert.deepEqual(
    (await searchFinishedCalls({ store, records, label: "patel" })).map((call) => call.id),
    ["call_new"],
  );
  assert.deepEqual(
    (await searchFinishedCalls({ store, records, disposition: "Follow-up" })).map(
      (call) => call.id,
    ),
    ["call_new"],
  );
  assert.deepEqual(
    (
      await searchFinishedCalls({
        store,
        records,
        since: "2026-12-21T00:00:00.000Z",
        until: "2026-12-21T23:59:59.999Z",
      })
    ).map((call) => call.id),
    ["call_new"],
  );
  assert.deepEqual(
    filterFinishedCalls([older.call, newer.call, pending.call], { contactId: "con_sam" }).map(
      (call) => call.id,
    ),
    ["call_new"],
  );
});

test("history: SQL store filters and limits finished calls while merging pending rows", async () => {
  await resetHistoryTables();
  try {
    const store = new SqliteHistoryStore();
    const rows = [];
    for (let index = 0; index < 5; index += 1) {
      const id = `call_sql_filter_${index}`;
      rows.push(
        historyEntry({
          id,
          finishedAt: 1_700_000_000_000 + index,
          call: {
            id,
            caller_number: "+14155550181",
            caller_label: "Jordan Alvarez",
            contact_id: index === 4 ? "con_other" : "con_jordan",
            agent_id: "agt_maya",
            created_at: `2026-12-2${index}T10:00:00.000Z`,
            disposition: "Resolved",
          },
        }),
      );
    }
    await store.write(rows);
    const pending = historyEntry({
      id: "call_sql_pending_new",
      finishedAt: 1_700_000_000_100,
      call: {
        id: "call_sql_pending_new",
        caller_number: "+14155550182",
        caller_label: "Sam Patel",
        contact_id: "con_jordan",
        agent_id: "agt_maya",
        created_at: "2026-12-26T10:00:00.000Z",
        disposition: "Resolved",
      },
    });
    const records = { [`history:${pending.id}`]: pending };
    let readAllCalls = 0;
    const originalReadAll = store.readAll.bind(store);
    store.readAll = async () => {
      readAllCalls += 1;
      return originalReadAll();
    };

    const read = await readFinishedCalls({
      store,
      records,
      filters: { contactId: "con_jordan" },
      limit: 3,
    });
    assert.deepEqual(read.calls.map((call) => call.id), [
      "call_sql_pending_new",
      "call_sql_filter_3",
      "call_sql_filter_2",
    ]);
    assert.equal(read.legs.length, 3);
    assert.equal(
      read.legs.some(
        (leg) =>
          leg.work_item_id === "call_sql_filter_0" ||
          leg.work_item_id === "call_sql_filter_4",
      ),
      false,
      "legs only come back for returned calls",
    );
    assert.equal(readAllCalls, 0, "filtered reads stay in SQL");

    const searched = await searchFinishedCalls({
      store,
      records,
      contactId: "con_jordan",
      limit: 1,
    });
    assert.deepEqual(searched.map((call) => call.id), ["call_sql_pending_new"]);
    assert.equal(readAllCalls, 0);
  } finally {
    await resetHistoryTables();
  }
});

test("history: audit rows drain exactly once through the writer across a restart mid-drain", async () => {
  await sql("delete from audit_log where audit_key is not null").catch(() => {});
  try {
    const store = new MemoryStore();
    const center = await openCenter({
      store,
      plans: { ...peoplePlans(), ...historyPlans() },
      clock: () => 1_700_000_000_000,
    });
    const created = await center.submit({
      type: "access.firstAdmin",
      username: "avery.admin",
      display_name: "Avery Admin",
      password_hash: "hash-not-a-password",
      password_salt: "salt-1",
    });
    assert.equal(created.result.ok, true);
    assert.ok(center.read()["history:audit:000001"], "first admin leaves a pending audit row");

    // The database write lands, then the process stops before removing the
    // pending Center row.
    const historyStore = new SqliteHistoryStore();
    const originalSubmit = center.submit.bind(center);
    center.submit = async (event) => {
      if (event?.type === "history.written") throw new Error("restart");
      return originalSubmit(event);
    };
    const firstWriter = createHistoryWriter({
      center: writerCenter(center),
      store: historyStore,
      logger: LOGGER,
    });
    const interrupted = await firstWriter.runOnce();
    assert.equal(interrupted.written, 1);
    assert.equal(interrupted.removed, 0);
    assert.equal(interrupted.failed, 0);
    assert.ok(center.read()["history:audit:000001"], "pending audit row survives the restart");
    assert.deepEqual(await historyStore.readAll(), [], "audit rows are not call history");

    const restarted = await openCenter({
      store,
      plans: { ...peoplePlans(), ...historyPlans() },
      clock: () => 1_700_000_001_000,
    });
    const secondWriter = createHistoryWriter({
      center: writerCenter(restarted),
      store: historyStore,
      logger: LOGGER,
    });
    const resumed = await secondWriter.runOnce();
    assert.equal(resumed.written, 1);
    assert.equal(resumed.removed, 1);
    assert.equal(resumed.failed, 0);
    assert.equal(pendingHistoryKeys(restarted.read()).length, 0);

    const [entry] = await historyStore.read(["audit:000001"]);
    assert.equal(entry.kind, "audit");
    assert.equal(entry.audit.action, "user.created");
    assert.equal(entry.audit.detail, "Created first admin user avery.admin");

    await historyStore.write([entry]);
    const rows = await sql(
      "select audit_key, user_id, role, action, resource, detail, created_at from audit_log where audit_key = ?",
      ["audit:000001"],
    );
    assert.equal(rows.length, 1, "a retried write never duplicates the audit row");
    assert.equal(rows[0].action, "user.created");
    assert.equal(rows[0].created_at, "2023-11-14T22:13:20.000Z");

    const reads = await readFinishedCalls({ store: historyStore, records: restarted.read() });
    assert.deepEqual(reads, { calls: [], legs: [] }, "audit rows stay out of finished calls");
  } finally {
    await sql("delete from audit_log where audit_key is not null").catch(() => {});
  }
});

test("history: customer profile reads the history snapshot without a live engine", async () => {
  const previousProfile = process.env.CC_FEATURE_CUSTOMER_PROFILE;
  process.env.CC_FEATURE_CUSTOMER_PROFILE = "1";
  try {
    const entry = historyEntry({
      id: "call_rep_1",
      call: {
        id: "call_rep_1",
        caller_number: "+14155550181",
        caller_label: "Jordan Alvarez",
        created_at: "2026-12-20T12:00:00.000Z",
        queue_entered_at: "2026-12-20T12:00:00.000Z",
        connected_at: "2026-12-20T12:00:10.000Z",
        ended_at: "2026-12-20T12:01:50.000Z",
        disposition: "Resolved",
        agent_id: "agt_maya",
        queue_id: "q_intake",
        direction: "inbound",
        state: "ended",
      },
    });
    const snapshot = {
      agents: [{ id: "agt_maya" }],
      queues: [{ id: "q_intake", name: "General Support" }],
      callbacks: [],
      calls: [entry.call],
      legs: entry.legs,
    };

    const profile = await getCustomerProfile({
      number: "+14155550181",
      snapshot,
    });
    assert.equal(profile.summary.calls, 1);
    assert.equal(profile.calls[0].id, "call_rep_1");
    assert.equal(profile.calls[0].disposition, "Resolved");
    assert.ok(profile.timeline.some((row) => row.type === "call" && row.id === "call_rep_1"));
  } finally {
    if (previousProfile === undefined) delete process.env.CC_FEATURE_CUSTOMER_PROFILE;
    else process.env.CC_FEATURE_CUSTOMER_PROFILE = previousProfile;
  }
});
