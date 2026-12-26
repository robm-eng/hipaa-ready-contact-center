import test from "node:test";
import assert from "node:assert/strict";
import { MemoryStore } from "../lib/center/store.mjs";
import { openCenter } from "../lib/center/center.mjs";
import { peoplePlans } from "../lib/center/people.mjs";

const HOUR = 60 * 60 * 1000;

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function recordKeys(records, prefix) {
  return Object.keys(records)
    .filter((key) => key.startsWith(prefix))
    .sort()
    .map((key) => records[key]);
}

function auditRows(records) {
  return Object.keys(records)
    .filter((key) => key.startsWith("history:audit:") || key.startsWith("access:audit:"))
    .sort()
    .map((key) => records[key]?.audit ?? records[key]);
}

const STAFF_RECORDS = {
  "queue:q_intake": { id: "q_intake", name: "General Support", skill: "intake" },
  "queue:q_referral": { id: "q_referral", name: "Billing", skill: "referral" },
  "agent:agt_maya": {
    id: "agt_maya",
    display_name: "Maya Chen",
    status: "Available",
    skills: [{ skill: "intake", proficiency: 9 }],
  },
  "agent:agt_luis": {
    id: "agt_luis",
    display_name: "Luis Ortega",
    status: "Available",
    skills: [{ skill: "referral", proficiency: 9 }],
  },
};

async function openPeopleCenter({ now = 1_700_000_000_000, store, records } = {}) {
  const clock = { now };
  const backing = store ?? new MemoryStore(records ? { records: clone(records) } : undefined);
  const center = await openCenter({
    store: backing,
    plans: peoplePlans(),
    clock: () => clock.now,
  });
  return {
    center,
    store: backing,
    clock,
    advance(ms = 1000) {
      clock.now += ms;
      return clock.now;
    },
  };
}

async function submit(center, event) {
  return center.submit(event);
}

function assertNoSecrets(value, label) {
  const text = typeof value === "string" ? value : JSON.stringify(value ?? "");
  assert.equal(text.includes("password_hash"), false, `${label} leaked password_hash`);
  assert.equal(text.includes("password_salt"), false, `${label} leaked password_salt`);
}

const CRED = { password_hash: "hash-not-a-password", password_salt: "salt-1" };

async function firstAdmin(center, overrides = {}) {
  return submit(center, {
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    ...CRED,
    ...overrides,
  });
}

async function addAdminPerson(center, now) {
  const created = await firstAdmin(center);
  assert.equal(created.result.ok, true);
  return created.result.person;
}

test("people: first admin saves person, session and audit in one turn without leaking secrets", async () => {
  const { center, store, clock } = await openPeopleCenter();
  const turn = await firstAdmin(center);
  assert.equal(turn.result.ok, true);
  assert.equal(turn.result.next, "workspace");
  assert.equal(turn.result.person.username, "avery.admin");
  assert.equal(turn.result.person.role, "admin");
  assert.equal(turn.result.person.active, true);
  assert.equal(turn.result.person.must_change_password, false);
  assert.ok(turn.result.session_id);
  assert.equal(turn.result.expires_at, new Date(clock.now + 12 * HOUR).toISOString());
  assertNoSecrets(turn.result, "first admin result");

  const loaded = await store.load();
  assert.equal(loaded.version, 1);
  const people = recordKeys(loaded.records, "person:");
  const sessions = recordKeys(loaded.records, "session:");
  const audits = auditRows(loaded.records);
  assert.equal(people.length, 1);
  assert.equal(sessions.length, 1);
  assert.equal(audits.length, 1);
  assert.equal(people[0].password_hash, CRED.password_hash);
  assert.equal(people[0].password_salt, CRED.password_salt);
  assert.equal(sessions[0].user_id, people[0].id);
  assert.equal(sessions[0].revoked_at, null);
  assert.equal(audits[0].action, "user.created");
  assert.equal(audits[0].at, new Date(clock.now).toISOString());

  const again = await firstAdmin(center, { username: "second.admin" });
  assert.equal(again.result.ok, false);
  assert.equal(again.result.error, "admin_exists");
  assert.equal(again.version, 1);
});

test("people: first admin validation failures write nothing", async () => {
  const { center, store } = await openPeopleCenter();
  const invalid = await firstAdmin(center, { username: "X" });
  assert.equal(invalid.result.ok, false);
  assert.equal(invalid.result.error, "invalid_username");
  const missingCred = await firstAdmin(center, { password_hash: "", password_salt: "" });
  assert.equal(missingCred.result.ok, false);
  assert.equal(missingCred.result.error, "invalid_credential");
  const loaded = await store.load();
  assert.equal(loaded.version, 0);
  assert.deepEqual(loaded.records, {});
});

test("people: sign-in creates a session, clears only that username's fails and audits login", async () => {
  const { center, store, clock } = await openPeopleCenter();
  await addAdminPerson(center, clock.now);
  const at = clock.now;

  await submit(center, {
    type: "access.signIn",
    username: "luis.ortega",
    ip: "203.0.113.5",
    verified: false,
  });
  let wrong = await submit(center, {
    type: "access.signIn",
    username: "  AVERY.ADMIN ",
    ip: "203.0.113.5",
    verified: false,
  });
  assert.equal(wrong.result.ok, false);
  assert.equal(wrong.result.error, "invalid_credentials");
  let loaded = await store.load();
  assert.equal(recordKeys(loaded.records, "access:fail:").length, 2);
  assert.ok(
    auditRows(loaded.records).some((row) => row.action === "auth.login_failed"),
  );

  const ok = await submit(center, {
    type: "access.signIn",
    username: "avery.admin",
    ip: "203.0.113.5",
    verified: true,
    version: 1,
  });
  assert.equal(ok.result.ok, true);
  assert.equal(ok.result.next, "workspace");
  assert.equal(ok.result.person.username, "avery.admin");
  assert.ok(ok.result.session_id);
  assert.equal(ok.result.expires_at, new Date(at + 12 * HOUR).toISOString());
  assertNoSecrets(ok.result, "sign-in result");
  loaded = await store.load();
  const fails = recordKeys(loaded.records, "access:fail:");
  assert.equal(fails.length, 1);
  assert.equal(fails[0].username, "luis.ortega");
  const sessions = recordKeys(loaded.records, "session:");
  assert.equal(sessions.length, 2);
  assert.equal(
    sessions.filter((row) => row.user_id === "person_avery.admin").length,
    2,
  );
  const audits = auditRows(loaded.records);
  assert.ok(audits.some((row) => row.action === "auth.login" && row.userId === "person_avery.admin"));
});

test("people: sign-in refuses inactive, stale version and throttled without creating a session", async () => {
  const { center, store, clock } = await openPeopleCenter();
  await addAdminPerson(center, clock.now);

  const stale = await submit(center, {
    type: "access.signIn",
    username: "avery.admin",
    verified: true,
    version: 99,
  });
  assert.equal(stale.result.ok, false);
  assert.equal(stale.result.error, "login_stale");
  let loaded = await store.load();
  assert.equal(recordKeys(loaded.records, "session:").length, 1);
  assert.equal(recordKeys(loaded.records, "access:fail:").length, 0);
  assert.ok(
    auditRows(loaded.records).some((row) => row.action === "auth.login_failed"),
  );

  const unknown = await submit(center, {
    type: "access.signIn",
    username: "nobody.here",
    verified: true,
    version: 1,
  });
  assert.equal(unknown.result.ok, false);
  assert.equal(unknown.result.error, "signed_out");
  loaded = await store.load();
  assert.equal(recordKeys(loaded.records, "session:").length, 1);

  for (let i = 0; i < 5; i += 1) {
    await submit(center, {
      type: "access.signIn",
      username: "avery.admin",
      ip: "198.51.100.7",
      verified: false,
    });
  }
  const versionBefore = center.version;
  const throttled = await submit(center, {
    type: "access.signIn",
    username: "avery.admin",
    ip: "198.51.100.7",
    verified: true,
    version: 1,
  });
  assert.equal(throttled.result.ok, false);
  assert.equal(throttled.result.error, "login_throttled");
  assert.equal(throttled.result.locked, true);
  assert.ok(throttled.result.retryAfterSeconds > 0);
  assert.equal(throttled.version, versionBefore);
  loaded = await store.load();
  assert.equal(recordKeys(loaded.records, "session:").length, 1);
});

async function adminSession(center, store, clock) {
  const person = await addAdminPerson(center, clock.now);
  const session = recordKeys((await store.load()).records, "session:")[0];
  return { person, sessionId: session.id };
}

async function addPerson(center, sessionId, event) {
  return submit(center, {
    type: "access.addPerson",
    session_id: sessionId,
    role: "agent",
    ...CRED,
    ...event,
  });
}

function failsFor(records, username) {
  return recordKeys(records, "access:fail:").filter((row) => row.username === username);
}

test("people: add, reset, role, remove and restore plan records, audit and vouch-safe results", async () => {
  const { center, store, clock } = await openPeopleCenter({ records: STAFF_RECORDS });
  const admin = await adminSession(center, store, clock);
  const created = await addPerson(center, admin.sessionId, {
    username: "maya.chen",
    display_name: "Maya Chen",
    staff_id: "agt_maya",
  });
  assert.equal(created.result.ok, true);
  assert.equal(created.result.people.length, 1);
  assert.equal(created.result.people[0].username, "maya.chen");
  assert.equal(created.result.people[0].must_change_password, true);
  assert.ok(created.result.people[0].version === 1);
  assertNoSecrets(created.result, "add result");
  let loaded = await store.load();
  const maya = loaded.records["person:person_maya.chen"];
  assert.equal(maya.password_hash, CRED.password_hash);
  assert.ok(auditRows(loaded.records).some((row) => row.action === "user.created"));

  const mayaSignIn = await submit(center, {
    type: "access.signIn",
    username: "maya.chen",
    verified: true,
    version: 1,
  });
  assert.equal(mayaSignIn.result.ok, true);
  assert.equal(mayaSignIn.result.next, "change_password");
  const mayaSessionId = mayaSignIn.result.session_id;

  for (let i = 0; i < 4; i += 1) {
    await submit(center, {
      type: "access.signIn",
      username: "maya.chen",
      ip: "192.0.2.1",
      verified: false,
    });
  }
  loaded = await store.load();
  assert.equal(failsFor(loaded.records, "maya.chen").length, 4);

  const reset = await submit(center, {
    type: "access.resetPerson",
    session_id: admin.sessionId,
    person_id: "person_maya.chen",
    password_hash: "reset-hash",
    password_salt: "reset-salt",
  });
  assert.equal(reset.result.ok, true);
  assert.deepEqual(reset.result.reset_staff_ids, ["agt_maya"]);
  assert.equal(reset.result.people[0].must_change_password, true);
  assert.equal(reset.result.people[0].version, 2);
  assertNoSecrets(reset.result, "reset result");
  loaded = await store.load();
  assert.equal(failsFor(loaded.records, "maya.chen").length, 0);
  assert.ok(loaded.records[`session:${mayaSessionId}`].revoked_at);
  assert.equal(loaded.records["person:person_maya.chen"].password_hash, "reset-hash");
  assert.ok(auditRows(loaded.records).some((row) => row.action === "user.reset"));

  const luis = await addPerson(center, admin.sessionId, {
    username: "luis.ortega",
    display_name: "Luis Ortega",
    role: "supervisor",
    staff_id: "agt_luis",
  });
  const luisId = luis.result.people[0].id;
  const demoted = await submit(center, {
    type: "access.setRole",
    session_id: admin.sessionId,
    person_id: luisId,
    role: "agent",
  });
  assert.equal(demoted.result.ok, true);
  assert.equal(demoted.result.people[0].role, "agent");
  assert.deepEqual(demoted.result.dropped_supervision_ids, ["agt_luis"]);
  assertNoSecrets(demoted.result, "role result");

  const selfRole = await submit(center, {
    type: "access.setRole",
    session_id: admin.sessionId,
    person_id: admin.person.id,
    role: "agent",
  });
  assert.equal(selfRole.result.ok, false);
  assert.equal(selfRole.result.error, "self_change_forbidden");

  const removed = await submit(center, {
    type: "access.removePerson",
    session_id: admin.sessionId,
    person_id: "person_maya.chen",
  });
  assert.equal(removed.result.ok, true);
  assert.equal(removed.result.people[0].active, false);
  assert.deepEqual(removed.result.removed_staff_ids, ["agt_maya"]);
  loaded = await store.load();
  assert.ok(auditRows(loaded.records).some((row) => row.action === "user.removed"));

  const again = await submit(center, {
    type: "access.removePerson",
    session_id: admin.sessionId,
    person_id: "person_maya.chen",
  });
  assert.equal(again.result.ok, false);
  assert.equal(again.result.error, "already_removed");

  const restored = await submit(center, {
    type: "access.restorePerson",
    session_id: admin.sessionId,
    person_id: "person_maya.chen",
    password_hash: "restore-hash",
    password_salt: "restore-salt",
  });
  assert.equal(restored.result.ok, true);
  assert.equal(restored.result.people[0].active, true);
  assert.equal(restored.result.people[0].must_change_password, true);
  assert.equal(restored.result.people[0].version, 4);
  assertNoSecrets(restored.result, "restore result");
  loaded = await store.load();
  assert.ok(auditRows(loaded.records).some((row) => row.action === "user.restored"));
  assert.equal(loaded.records["person:person_maya.chen"].password_hash, "restore-hash");
});

test("people: unlock records wrong passwords, clears fails and forces an idle touch", async () => {
  const { center, store, clock } = await openPeopleCenter();
  const admin = await adminSession(center, store, clock);
  const signed = await submit(center, {
    type: "access.signIn",
    username: "avery.admin",
    verified: true,
    version: 1,
  });
  const sessionId = signed.result.session_id;
  const idleBefore = (await store.load()).records[`session:${sessionId}`].idle_at;
  clock.now += 5000;

  const wrong = await submit(center, {
    type: "access.unlock",
    session_id: sessionId,
    ip: "192.0.2.9",
    verified: false,
  });
  assert.equal(wrong.result.ok, false);
  assert.equal(wrong.result.error, "invalid_credentials");
  let loaded = await store.load();
  assert.equal(failsFor(loaded.records, "avery.admin").length, 1);
  assert.equal(loaded.records[`session:${sessionId}`].idle_at, idleBefore);
  assert.ok(
    auditRows(loaded.records).some((row) => row.action === "auth.login_failed"),
  );

  const unlocked = await submit(center, {
    type: "access.unlock",
    session_id: sessionId,
    ip: "192.0.2.9",
    verified: true,
  });
  assert.equal(unlocked.result.ok, true);
  assert.equal(unlocked.result.session.idle_at, new Date(clock.now).toISOString());
  loaded = await store.load();
  assert.equal(failsFor(loaded.records, "avery.admin").length, 0);
  assert.equal(loaded.records[`session:${sessionId}`].idle_at, new Date(clock.now).toISOString());

  for (let i = 0; i < 5; i += 1) {
    await submit(center, {
      type: "access.unlock",
      session_id: sessionId,
      ip: "192.0.2.10",
      verified: false,
    });
  }
  const version = center.version;
  const throttled = await submit(center, {
    type: "access.unlock",
    session_id: sessionId,
    ip: "192.0.2.10",
    verified: true,
  });
  assert.equal(throttled.result.ok, false);
  assert.equal(throttled.result.error, "login_throttled");
  assert.equal(throttled.version, version);
  assert.equal(admin.person.id, "person_avery.admin");
});

test("people: change-password saves the new hash, clears must-change, revokes others and touches current", async () => {
  const { center, store, clock } = await openPeopleCenter({ records: STAFF_RECORDS });
  const admin = await adminSession(center, store, clock);
  await addPerson(center, admin.sessionId, {
    username: "maya.chen",
    display_name: "Maya Chen",
    staff_id: "agt_maya",
  });
  const first = await submit(center, {
    type: "access.signIn",
    username: "maya.chen",
    verified: true,
    version: 1,
  });
  const second = await submit(center, {
    type: "access.signIn",
    username: "maya.chen",
    verified: true,
    version: 1,
  });
  const keepId = first.result.session_id;
  const otherId = second.result.session_id;
  clock.now += 5000;
  const changed = await submit(center, {
    type: "access.changePassword",
    session_id: keepId,
    version: 1,
    password_hash: "new-hash",
    password_salt: "new-salt",
  });
  assert.equal(changed.result.ok, true);
  assert.equal(changed.result.next, "workspace");
  assert.equal(changed.result.person.must_change_password, false);
  assert.equal(changed.result.person.version, 2);
  assert.equal(changed.result.expires_at, first.result.expires_at);
  assertNoSecrets(changed.result, "change password result");
  const loaded = await store.load();
  assert.equal(loaded.records["person:person_maya.chen"].password_hash, "new-hash");
  assert.equal(loaded.records[`session:${otherId}`].revoked_at !== null, true);
  assert.equal(loaded.records[`session:${keepId}`].revoked_at, null);
  assert.equal(loaded.records[`session:${keepId}`].idle_at, new Date(clock.now).toISOString());
  assert.ok(
    auditRows(loaded.records).some((row) => row.action === "user.password_changed"),
  );

  const stale = await submit(center, {
    type: "access.changePassword",
    session_id: keepId,
    version: 1,
    password_hash: "again-hash",
    password_salt: "again-salt",
  });
  assert.equal(stale.result.ok, false);
  assert.equal(stale.result.error, "login_stale");
  const third = await store.load();
  assert.equal(third.records["person:person_maya.chen"].password_hash, "new-hash");
});

test("people: session touch saves at most every ten seconds unless forced", async () => {
  const { center, store, clock } = await openPeopleCenter();
  const admin = await adminSession(center, store, clock);
  const signed = await submit(center, {
    type: "access.signIn",
    username: "avery.admin",
    verified: true,
    version: 1,
  });
  const sessionId = signed.result.session_id;
  const startIdle = (await store.load()).records[`session:${sessionId}`].idle_at;

  clock.now += 5 * 1000;
  const early = await submit(center, { type: "access.touchSession", session_id: sessionId });
  assert.equal(early.result.ok, true);
  assert.equal(early.result.changed, false);
  assert.equal(early.result.session.idle_at, startIdle);
  assert.equal(early.version, center.version);

  clock.now += 10 * 1000;
  const due = await submit(center, { type: "access.touchSession", session_id: sessionId });
  assert.equal(due.result.changed, true);
  assert.equal(due.result.session.idle_at, new Date(clock.now).toISOString());
  const loaded = await store.load();
  assert.equal(loaded.records[`session:${sessionId}`].idle_at, new Date(clock.now).toISOString());

  clock.now += 1000;
  const forced = await submit(center, {
    type: "access.touchSession",
    session_id: sessionId,
    force: true,
  });
  assert.equal(forced.result.changed, true);
  assert.equal(forced.result.session.idle_at, new Date(clock.now).toISOString());
  assert.equal(admin.person.id, "person_avery.admin");
});

test("people: sign-out revokes a live session once and audits logout", async () => {
  const { center, store, clock } = await openPeopleCenter();
  const admin = await addAdminPerson(center, clock.now);
  const sessionId = recordKeys((await store.load()).records, "session:")[0].id;
  clock.now += 5000;
  const out = await submit(center, { type: "access.signOut", session_id: sessionId });
  assert.equal(out.result.ok, true);
  assert.equal(out.result.changed, true);
  let loaded = await store.load();
  const session = loaded.records[`session:${sessionId}`];
  assert.equal(session.revoked_at, new Date(clock.now).toISOString());
  assert.ok(
    auditRows(loaded.records).some(
      (row) => row.action === "auth.logout" && row.userId === admin.id,
    ),
  );

  const version = center.version;
  const again = await submit(center, { type: "access.signOut", session_id: sessionId });
  assert.equal(again.result.ok, true);
  assert.equal(again.result.changed, false);
  assert.equal(again.version, version);

  const missing = await submit(center, { type: "access.signOut", session_id: "sess_missing" });
  assert.equal(missing.result.ok, true);
  assert.equal(missing.result.changed, false);
  assert.equal(missing.version, version);
});

test("people: records survive a Center restart from the same store", async () => {
  const store = new MemoryStore({ records: clone(STAFF_RECORDS) });
  const first = await openPeopleCenter({ store });
  const admin = await adminSession(first.center, store, first.clock);
  const created = await addPerson(first.center, admin.sessionId, {
    username: "maya.chen",
    display_name: "Maya Chen",
    staff_id: "agt_maya",
  });
  await submit(first.center, {
    type: "access.signIn",
    username: "maya.chen",
    ip: "192.0.2.3",
    verified: false,
  });
  const versionBefore = first.center.version;

  const reopened = await openCenter({
    store,
    plans: peoplePlans(),
    clock: () => first.clock.now + 1000,
  });
  assert.equal(reopened.version, versionBefore);
  const stale = await reopened.submit({
    type: "access.signIn",
    username: "maya.chen",
    verified: true,
    version: 1,
  });
  assert.equal(stale.result.ok, true);
  assert.equal(stale.result.person.id, created.result.people[0].id);
  const reset = await reopened.submit({
    type: "access.resetPerson",
    session_id: admin.sessionId,
    person_id: created.result.people[0].id,
    password_hash: "after-restart",
    password_salt: "salt-after",
  });
  assert.equal(reset.result.ok, true);
  assert.equal(reset.result.people[0].must_change_password, true);
  const loaded = await store.load();
  assert.equal(failsFor(loaded.records, "maya.chen").length, 0);
  assert.equal(loaded.records["person:person_maya.chen"].password_hash, "after-restart");
});

test("people plans: admin profiles are created, linked once, edited and kept after removal", async () => {
  const { center, store, clock } = await openPeopleCenter({ records: STAFF_RECORDS });
  const first = await submit(center, {
    type: "access.firstAdmin",
    username: "avery.admin",
    display_name: "Avery Admin",
    takes_calls: true,
    line_ids: ["q_intake"],
    ...CRED,
  });
  assert.equal(first.result.ok, true);
  assert.equal(first.result.person.staff_id, "agt_avery_admin");
  let loaded = await store.load();
  const adminProfile = loaded.records["agent:agt_avery_admin"];
  assert.equal(adminProfile.display_name, "Avery Admin");
  assert.equal(adminProfile.status, "Offline");
  assert.deepEqual(adminProfile.skills.map((entry) => entry.skill), ["intake"]);
  const adminSession = first.result.session_id;

  const owen = await addPerson(center, adminSession, {
    username: "owen.blake",
    display_name: "Owen Blake",
    profile: "new",
    line_ids: ["q_intake", "q_referral"],
  });
  assert.equal(owen.result.ok, true);
  assert.equal(owen.result.people[0].staff_id, "agt_owen_blake");
  loaded = await store.load();
  assert.equal(loaded.records["agent:agt_owen_blake"].status, "Offline");
  assert.deepEqual(
    loaded.records["agent:agt_owen_blake"].skills.map((entry) => entry.skill).sort(),
    ["intake", "referral"],
  );

  const noLines = await addPerson(center, adminSession, {
    username: "no.lines",
    display_name: "No Lines",
    profile: "new",
    line_ids: [],
  });
  assert.equal(noLines.result.ok, false);
  assert.equal(noLines.result.error, "lines_required");

  const maya = await addPerson(center, adminSession, {
    username: "maya.chen",
    display_name: "Maya Chen",
    role: "supervisor",
    takes_calls: true,
    profile: "existing",
    staff_id: "agt_maya",
    line_ids: ["q_referral"],
  });
  assert.equal(maya.result.ok, true);
  const mayaId = maya.result.people[0].id;
  assert.equal(maya.result.people[0].staff_id, "agt_maya");
  loaded = await store.load();
  assert.deepEqual(
    loaded.records["agent:agt_maya"].skills.map((entry) => entry.skill),
    ["referral"],
  );

  const duplicate = await addPerson(center, adminSession, {
    username: "second.maya",
    display_name: "Second Maya",
    profile: "existing",
    staff_id: "agt_maya",
    line_ids: ["q_intake"],
  });
  assert.equal(duplicate.result.ok, false);
  assert.equal(duplicate.result.error, "profile_taken");

  const owenId = owen.result.people[0].id;
  const roleTaken = await submit(center, {
    type: "access.setRole",
    session_id: adminSession,
    person_id: owenId,
    role: "agent",
    profile: "existing",
    staff_id: "agt_maya",
    line_ids: ["q_intake"],
  });
  assert.equal(roleTaken.result.ok, false);
  assert.equal(roleTaken.result.error, "profile_taken");

  const edited = await submit(center, {
    type: "access.setRole",
    session_id: adminSession,
    person_id: mayaId,
    line_ids: ["q_intake", "q_referral"],
  });
  assert.equal(edited.result.ok, true);
  loaded = await store.load();
  assert.deepEqual(
    loaded.records["agent:agt_maya"].skills.map((entry) => entry.skill).sort(),
    ["intake", "referral"],
  );
  assert.equal(loaded.records["agent:agt_maya"].status, "Available");

  const removed = await submit(center, {
    type: "access.removePerson",
    session_id: adminSession,
    person_id: mayaId,
  });
  assert.equal(removed.result.ok, true);
  loaded = await store.load();
  assert.ok(loaded.records["agent:agt_maya"]);
  assert.equal(loaded.records["agent:agt_maya"].status, "Offline");

  const restored = await submit(center, {
    type: "access.restorePerson",
    session_id: adminSession,
    person_id: mayaId,
    role: "agent",
    profile: "existing",
    staff_id: "agt_maya",
    line_ids: ["q_triage"],
    ...CRED,
  });
  assert.equal(restored.result.ok, false);
  assert.equal(restored.result.error, "line_not_found");

  const relinked = await submit(center, {
    type: "access.restorePerson",
    session_id: adminSession,
    person_id: mayaId,
    role: "agent",
    profile: "existing",
    staff_id: "agt_maya",
    line_ids: ["q_intake"],
    ...CRED,
  });
  assert.equal(relinked.result.ok, true);
  loaded = await store.load();
  assert.equal(loaded.records["agent:agt_maya"].status, "Offline");
  assert.deepEqual(
    loaded.records["agent:agt_maya"].skills.map((entry) => entry.skill),
    ["intake"],
  );
  assert.equal(relinked.result.people[0].version, 4);
  assert.equal(
    new Date(clock.now).toISOString(),
    loaded.records["agent:agt_maya"].updated_at,
  );

  const owenRemoved = await submit(center, {
    type: "access.removePerson",
    session_id: adminSession,
    person_id: owenId,
  });
  assert.equal(owenRemoved.result.ok, true);
  const restoreTaken = await submit(center, {
    type: "access.restorePerson",
    session_id: adminSession,
    person_id: owenId,
    role: "agent",
    profile: "existing",
    staff_id: "agt_maya",
    line_ids: ["q_intake"],
    ...CRED,
  });
  assert.equal(restoreTaken.result.ok, false);
  assert.equal(restoreTaken.result.error, "profile_taken");
});
