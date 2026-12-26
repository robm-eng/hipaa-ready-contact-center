import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { peoplePlans } from "../lib/center/people.mjs";
import { LOCK_MS, LOGIN_WINDOW_MS } from "../lib/access.mjs";

const MINUTE = 60 * 1000;
const CRED = { password_hash: "hash-not-a-password", password_salt: "salt-1" };

function recordKeys(records, prefix) {
  return Object.keys(records)
    .filter((key) => key.startsWith(prefix))
    .sort()
    .map((key) => records[key]);
}

function auditEntries(records) {
  return Object.keys(records)
    .filter((key) => key.startsWith("history:audit:") || key.startsWith("access:audit:"))
    .sort()
    .map((key) => records[key]?.audit ?? records[key]);
}

async function openPeopleCenter({ now = 1_700_000_000_000, store = new MemoryStore() } = {}) {
  const clock = { now };
  const center = await openCenter({
    store,
    plans: peoplePlans(),
    clock: () => clock.now,
  });
  return {
    center,
    store,
    clock,
    advance(ms = 1000) {
      clock.now += ms;
      return clock.now;
    },
  };
}

async function firstAdmin(center, overrides = {}) {
  return center.submit({
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    ...CRED,
    ...overrides,
  });
}

async function wrongSignIn(center, username, ip = "203.0.113.10") {
  return center.submit({
    type: "access.signIn",
    username,
    ip,
    verified: false,
  });
}

test("people: a new failure deletes fail rows older than the longest login window in the same turn", async () => {
  const { center, store, advance } = await openPeopleCenter();
  await firstAdmin(center);
  await wrongSignIn(center, "old.one", "198.51.100.1");
  await wrongSignIn(center, "old.two", "198.51.100.2");
  let loaded = await store.load();
  assert.equal(recordKeys(loaded.records, "access:fail:").length, 2);

  const versionBefore = center.version;
  advance(Math.max(LOGIN_WINDOW_MS, LOCK_MS) + 1);
  const fresh = await wrongSignIn(center, "new.one", "198.51.100.3");
  assert.equal(fresh.result.error, "invalid_credentials");
  assert.equal(center.version, versionBefore + 1, "prune and add are one saved turn");
  loaded = await store.load();
  const fails = recordKeys(loaded.records, "access:fail:");
  assert.equal(fails.length, 1);
  assert.equal(fails[0].username, "new.one");
  assert.equal(
    Object.keys(loaded.records).some((key) => loaded.records[key]?.username === "old.one"),
    false,
    "stale fail row was dropped",
  );
});

test("people: 1,000 wrong passwords leave a bounded number of rows", async () => {
  const { center, store } = await openPeopleCenter();
  await firstAdmin(center);
  const refused = [];
  for (let i = 0; i < 1000; i += 1) {
    const turn = await wrongSignIn(center, "maya.chen", "203.0.113.9");
    refused.push(turn.result.error);
  }
  assert.equal(refused.slice(0, 5).every((error) => error === "invalid_credentials"), true);
  assert.equal(refused.slice(5).every((error) => error === "login_throttled"), true);

  const loaded = await store.load();
  const fails = recordKeys(loaded.records, "access:fail:");
  assert.equal(fails.length, 5);
  assert.equal(recordKeys(loaded.records, "access:audit:").length, 0);
  const pending = recordKeys(loaded.records, "history:audit:");
  // One audit for the first admin, five failed sign-ins, and one lock-out row
  // written when the fifth failure begins the 15 minute lock.
  assert.equal(pending.length, 7);
  const audits = auditEntries(loaded.records);
  assert.equal(audits.filter((row) => row.action === "auth.login_failed").length, 5);
  assert.equal(audits.filter((row) => row.action === "auth.locked").length, 1);
  assert.equal(
    Object.keys(loaded.records).length <= 20,
    true,
    "1,000 guesses leave only the admin rows, counter, 5 fails and 7 pending audits",
  );
  assert.deepEqual(loaded.records["access:seq"], { fail: 5, audit: 7 });
});

test("people: audit entries move to pending history rows and none is lost across a restart", async () => {
  const store = new MemoryStore({
    records: {
      "queue:q_intake": { id: "q_intake", name: "General Support", skill: "intake" },
      "agent:agt_maya": {
        id: "agt_maya",
        display_name: "Maya Chen",
        status: "Available",
        skills: [{ skill: "intake", proficiency: 9 }],
      },
    },
  });
  const first = await openPeopleCenter({ store });
  const created = await firstAdmin(first.center);
  assert.equal(created.result.ok, true);
  const adminSession = recordKeys((await store.load()).records, "session:")[0].id;
  const added = await first.center.submit({
    type: "access.addPerson",
    session_id: adminSession,
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
    ...CRED,
  });
  assert.equal(added.result.ok, true);
  await wrongSignIn(first.center, "maya.chen", "192.0.2.7");
  await first.center.submit({ type: "access.signOut", session_id: adminSession });

  const before = await store.load();
  assert.equal(recordKeys(before.records, "access:audit:").length, 0);
  const pendingBefore = Object.entries(before.records)
    .filter(([key]) => key.startsWith("history:audit:"))
    .sort(([a], [b]) => a.localeCompare(b));
  assert.equal(pendingBefore.length, 4);
  for (const [key, row] of pendingBefore) {
    assert.equal(key, `history:${row.id}`);
    assert.match(row.id, /^audit:\d{6}$/);
    assert.equal(row.kind, "audit");
    assert.equal(Number.isFinite(row.finishedAt), true);
    assert.equal(typeof row.audit?.action, "string");
    assert.equal(typeof row.audit?.at, "string");
    assert.equal(Number.isFinite(Date.parse(row.audit.at)), true);
  }
  const actionsBefore = pendingBefore.map(([, row]) => row.audit.action);

  const reopened = await openCenter({
    store,
    plans: peoplePlans(),
    clock: () => first.clock.now + 1000,
  });
  const restarted = await store.load();
  const pendingAfter = Object.entries(restarted.records)
    .filter(([key]) => key.startsWith("history:audit:"))
    .sort(([a], [b]) => a.localeCompare(b));
  assert.equal(pendingAfter.length, pendingBefore.length);
  assert.deepEqual(
    pendingAfter.map(([, row]) => row.audit.action),
    actionsBefore,
  );
  assert.deepEqual(restarted.records["access:seq"], { fail: 1, audit: 4 });

  const next = await reopened.submit({
    type: "access.signIn",
    username: "avery.admin",
    verified: true,
    version: 1,
  });
  assert.equal(next.result.ok, true);
  const afterNext = await store.load();
  const allAudits = auditEntries(afterNext.records);
  assert.equal(allAudits.length, 5);
  for (const action of actionsBefore) {
    assert.ok(allAudits.some((row) => row.action === action), `kept ${action}`);
  }
  assert.equal(recordKeys(afterNext.records, "history:audit:").length, 5);
});

test("people: sequence counters start after legacy rows and are used instead of key scans", async () => {
  const store = new MemoryStore({
    records: {
      "access:audit:000007": { action: "legacy.audit", at: new Date(1_700_000_000_000).toISOString() },
      "access:fail:000004": { username: "old", ip: "192.0.2.1", at: new Date(1_700_000_000_000).toISOString() },
    },
    version: 0,
  });
  const { center, store: memory } = await openPeopleCenter({ store });
  const admin = await firstAdmin(center);
  assert.equal(admin.result.ok, true);
  let loaded = await memory.load();
  assert.deepEqual(loaded.records["access:seq"], { fail: 4, audit: 8 });
  assert.ok(loaded.records["history:audit:000008"]);

  await wrongSignIn(center, "maya.chen", "192.0.2.2");
  loaded = await memory.load();
  assert.deepEqual(loaded.records["access:seq"], { fail: 5, audit: 9 });
  assert.ok(loaded.records["access:fail:000005"]);
  assert.ok(loaded.records["history:audit:000009"]);
});
