import test from "node:test";
import assert from "node:assert/strict";
import {
  FINISH_ACTIONS,
  IDLE_LOCK_MS,
  LOCK_MS,
  LOGIN_MAX_IP,
  LOGIN_MAX_USER,
  LOGIN_WINDOW_MS,
  PERMISSIONS,
  SESSION_TTL_MS,
  SESSION_WARN_MS,
  TOUCH_MIN_MS,
  applyChange,
  checkAccess,
  clearUserFails,
  endSession,
  isLockProtected,
  isLocked,
  loginVerdict,
  mayMintToken,
  publicPerson,
  resolveStaffId,
  roleCan,
  scopeFor,
  startSession,
  touchSession,
} from "../lib/access.mjs";

const NOW = Date.parse("2026-12-24T12:00:00.000Z");
const iso = (ms) => new Date(ms).toISOString();

const EXPECTED_PERMISSIONS = {
  "call:own": [true, true, true],
  "agent:own": [true, true, true],
  "outcome:own": [true, true, true],
  "state:full": [false, true, true],
  "audit:read": [false, false, true],
  "call:transfer": [true, true, true],
  "call:transfer_outside": [true, true, true],
  "call:bring_in": [true, true, true],
  "call:listen": [false, true, true],
  "call:coach": [false, true, true],
  "call:join": [false, true, true],
  "texting:read": [true, true, true],
  "texting:send": [true, true, true],
  "texting:assign": [false, true, true],
  "texting:consent": [false, true, true],
  "recording:control": [true, true, true],
  "recording:listen": [false, true, true],
  "recording:manage": [false, false, true],
  "reports:view": [false, true, true],
  "reports:export": [false, true, true],
  "lines:manage": [false, true, true],
  "callbacks:work": [true, true, true],
  "routing:write": [false, false, true],
  "settings:write": [false, false, true],
  "users:manage": [false, false, true],
  "roles:manage": [false, false, true],
  "clinicians:manage": [false, false, true],
};

const DELETED_NAMES = [
  "supervisor:actions",
  "conference:manage",
  "inbox:read",
  "inbox:reply",
  "inbox:assign",
  "channels:reply",
  "channels:manage",
  "customer:view",
  "ai:handoff",
  "ai:manage",
  "onboarding:view",
  "onboarding:manage",
  "state:scoped",
  "state:light",
  "call:any",
  "agent:any",
  "callback:own",
  "callback:any",
  "audit:write",
];

test("permission table is the complete section 1 matrix for all three roles", () => {
  assert.deepEqual(Object.keys(PERMISSIONS).sort(), Object.keys(EXPECTED_PERMISSIONS).sort());
  for (const [permission, expected] of Object.entries(EXPECTED_PERMISSIONS)) {
    assert.deepEqual(
      [roleCan("agent", permission), roleCan("supervisor", permission), roleCan("admin", permission)],
      expected,
      permission,
    );
    assert.deepEqual(
      [PERMISSIONS[permission].agent, PERMISSIONS[permission].supervisor, PERMISSIONS[permission].admin],
      expected,
      permission,
    );
  }
  assert.equal(roleCan("AGENT", "call:own"), false);
  assert.equal(roleCan("mystery", "call:own"), false);
  assert.equal(roleCan("", "call:own"), false);
  assert.equal(roleCan(null, "call:own"), false);
  assert.equal(roleCan("admin", "unknown:permission"), false);
  // Admin has no wildcard or inheritance for unknown names.
  for (const name of ["state:scoped", "state:light", "call:any", "agent:any", "callback:any", "state:anything", "call:anything", "agent:anything"]) {
    assert.equal(roleCan("admin", name), false, name);
    assert.equal(roleCan("supervisor", name), false, name);
  }
  for (const name of DELETED_NAMES) {
    assert.equal(roleCan("agent", name), false, name);
    assert.equal(roleCan("supervisor", name), false, name);
    assert.equal(roleCan("admin", name), false, name);
  }
  // Session-only actions are not role permissions.
  assert.equal(roleCan("admin", "auth:change_password"), false);
  assert.equal(roleCan("admin", "auth:sign_out"), false);
  assert.deepEqual([...FINISH_ACTIONS].sort(), ["call:own", "outcome:own"]);
  assert.equal(IDLE_LOCK_MS, 15 * 60 * 1000);
  assert.equal(SESSION_TTL_MS, 12 * 60 * 60 * 1000);
  assert.equal(SESSION_WARN_MS, 5 * 60 * 1000);
  // DESIGN: record a touch at most every 10 s so cross-tab idle stays close
  // to real activity while every touch still rewrites the session row at most
  // once per 10 seconds.
  assert.equal(TOUCH_MIN_MS, 10 * 1000);
  assert.equal(LOGIN_MAX_USER, 5);
  assert.equal(LOGIN_MAX_IP, 50);
  assert.equal(LOCK_MS, 15 * 60 * 1000);
});

function person(overrides = {}) {
  return {
    id: "user_maya",
    username: "maya",
    display_name: "Maya Chen",
    role: "agent",
    staff_id: "agt_maya",
    active: true,
    password_hash: "hash-a",
    password_salt: "salt-a",
    must_change_password: false,
    auth_source: "password",
    version: 1,
    created_at: iso(NOW - 10000),
    updated_at: iso(NOW - 10000),
    ...overrides,
  };
}

function session(overrides = {}) {
  return {
    id: "sess_a",
    user_id: "user_maya",
    created_at: iso(NOW - 60000),
    expires_at: iso(NOW + 12 * 60 * 60 * 1000),
    idle_at: iso(NOW),
    revoked_at: null,
    ...overrides,
  };
}

const idleStaff = { status: "Away", offered: false, liveCall: false, wrapUp: false, finishingCall: false };

test("now is required as a number of milliseconds everywhere and missing now throws", () => {
  const active = person();
  const s = session();
  assert.throws(() => isLocked(s, idleStaff), TypeError);
  assert.throws(() => isLocked(s, idleStaff, "2026-12-24T12:00:00.000Z"), TypeError);
  assert.throws(() => checkAccess(active, s, "call:own", undefined, idleStaff), TypeError);
  assert.throws(() => touchSession(s, null), TypeError);
  assert.throws(() => loginVerdict([], "maya", "10.0.0.1"), TypeError);
  assert.throws(() => startSession(active, { version: 1 }), TypeError);
  assert.throws(() => endSession(s), TypeError);
  assert.throws(() => applyChange([], [], { kind: "create" }, { role: "admin" }), TypeError);
  assert.throws(() => mayMintToken(active, s, idleStaff), TypeError);
});

test("checkAccess follows the section 2 order for active, removed, revoked, expired, must-change, locked and role", () => {
  const active = person();
  const live = session();
  assert.deepEqual(checkAccess(active, live, "call:own", NOW, idleStaff), { allow: true });
  assert.deepEqual(checkAccess(active, live, "auth:change_password", NOW, idleStaff), { allow: true });
  assert.deepEqual(checkAccess(active, live, "auth:sign_out", NOW, idleStaff), { allow: true });
  assert.deepEqual(checkAccess(active, live, "state:full", NOW, idleStaff), { allow: false, reason: "role" });

  for (const missing of [null, undefined, person({ active: false })]) {
    assert.deepEqual(checkAccess(missing, live, "call:own", NOW, idleStaff), {
      allow: false,
      reason: "signed_out",
    });
    assert.deepEqual(checkAccess(missing, live, "auth:sign_out", NOW, idleStaff), {
      allow: false,
      reason: "signed_out",
    });
  }
  assert.deepEqual(checkAccess(null, live, "call:own", NOW, { ...idleStaff, finishingCall: true }), {
    allow: false,
    reason: "signed_out",
  });
  assert.deepEqual(checkAccess(person(), null, "call:own", NOW, idleStaff), {
    allow: false,
    reason: "signed_out",
  });

  const revoked = session({ revoked_at: iso(NOW - 1000) });
  assert.deepEqual(checkAccess(active, revoked, "call:own", NOW, idleStaff), {
    allow: false,
    reason: "revoked",
  });
  const expired = session({ expires_at: iso(NOW) });
  assert.deepEqual(checkAccess(active, expired, "call:own", NOW, idleStaff), {
    allow: false,
    reason: "expired",
  });
  assert.deepEqual(checkAccess(active, expired, "auth:change_password", NOW, idleStaff), {
    allow: false,
    reason: "expired",
  });

  const mustChange = person({ must_change_password: true });
  assert.deepEqual(checkAccess(mustChange, live, "auth:change_password", NOW, idleStaff), { allow: true });
  assert.deepEqual(checkAccess(mustChange, live, "auth:sign_out", NOW, idleStaff), { allow: true });
  assert.deepEqual(checkAccess(mustChange, live, "call:own", NOW, idleStaff), {
    allow: false,
    reason: "must_change_password",
  });

  const stale = session({ idle_at: iso(NOW - IDLE_LOCK_MS) });
  assert.deepEqual(checkAccess(active, stale, "call:own", NOW, idleStaff), {
    allow: false,
    reason: "locked",
  });
  assert.deepEqual(checkAccess(active, stale, "auth:change_password", NOW, idleStaff), {
    allow: false,
    reason: "locked",
  });
  assert.deepEqual(checkAccess(active, stale, "call:own", NOW, { ...idleStaff, status: "Available" }), {
    allow: true,
  });

  const unknownRole = person({ role: "mystery" });
  assert.deepEqual(checkAccess(unknownRole, live, "call:own", NOW, idleStaff), {
    allow: false,
    reason: "role",
  });
});

test("checkAccess finish actions survive Reset and expiry only while finishing a call or wrap-up", () => {
  const reset = person({ must_change_password: true });
  const revoked = session({ revoked_at: iso(NOW - 1000) });
  const expired = session({ expires_at: iso(NOW - 1000) });
  const finishing = { status: "Busy", offered: false, liveCall: true, wrapUp: false, finishingCall: true };
  for (const currentSession of [revoked, expired]) {
    for (const action of ["call:own", "outcome:own"]) {
      assert.deepEqual(checkAccess(reset, currentSession, action, NOW, finishing), { allow: true }, action);
    }
    const reason = currentSession.revoked_at ? "revoked" : "expired";
    for (const action of ["call:transfer", "call:transfer_outside", "call:bring_in", "agent:own", "state:full", "call:listen"]) {
      assert.equal(checkAccess(reset, currentSession, action, NOW, finishing).allow, false, action);
      assert.equal(checkAccess(reset, currentSession, action, NOW, finishing).reason, reason, action);
    }
  }
  // Wrap-up counts as finishing too.
  const wrap = { status: "Busy", offered: false, liveCall: false, wrapUp: true, finishingCall: true };
  assert.deepEqual(checkAccess(reset, revoked, "outcome:own", NOW, wrap), { allow: true });
  // Once the call/wrap-up is over only sign-in with the temp password applies.
  const done = { ...finishing, liveCall: false, finishingCall: false };
  assert.deepEqual(checkAccess(reset, revoked, "call:own", NOW, done), {
    allow: false,
    reason: "revoked",
  });
  // Removed people never finish a call.
  assert.deepEqual(checkAccess(person({ active: false }), revoked, "call:own", NOW, finishing), {
    allow: false,
    reason: "signed_out",
  });
});

test("lock helpers protect Available, offers, calls and wrap-up and lock only after 15 idle minutes", () => {
  assert.equal(isLockProtected({ ...idleStaff, status: "Available" }), true);
  assert.equal(isLockProtected({ ...idleStaff, offered: true }), true);
  assert.equal(isLockProtected({ ...idleStaff, liveCall: true }), true);
  assert.equal(isLockProtected({ ...idleStaff, wrapUp: true }), true);
  for (const status of ["Away", "Break", "Offline", "Busy"]) {
    assert.equal(isLockProtected({ ...idleStaff, status }), false, status);
  }
  assert.equal(isLockProtected(null), false);

  const s = session({ idle_at: iso(NOW - IDLE_LOCK_MS) });
  assert.equal(isLocked(s, idleStaff, NOW), true);
  assert.equal(isLocked(session({ idle_at: iso(NOW - IDLE_LOCK_MS + 1) }), idleStaff, NOW), false);
  assert.equal(isLocked(s, { ...idleStaff, status: "Available" }, NOW), false);
  assert.equal(isLocked(s, { ...idleStaff, offered: true }, NOW), false);
  assert.equal(isLocked(s, { ...idleStaff, liveCall: true }, NOW), false);
  assert.equal(isLocked(s, { ...idleStaff, wrapUp: true }, NOW), false);
  assert.equal(isLocked(s, idleStaff, NOW + 12 * 60 * 60 * 1000), false);
  assert.equal(isLocked(session({ revoked_at: iso(NOW - 1000), idle_at: iso(NOW - IDLE_LOCK_MS) }), idleStaff, NOW), false);
  assert.equal(isLocked(session({ idle_at: iso(NOW - IDLE_LOCK_MS), expires_at: iso(NOW) }), idleStaff, NOW), false);
  assert.equal(isLocked(null, idleStaff, NOW), false);
});

test("touchSession returns a new session instead of changing the one given", () => {
  const recent = session({ idle_at: iso(NOW - TOUCH_MIN_MS + 1) });
  const unchanged = touchSession(recent, NOW);
  assert.equal(unchanged.changed, false);
  assert.equal(unchanged.session, recent);
  assert.equal(recent.idle_at, iso(NOW - TOUCH_MIN_MS + 1));

  const fifteen = session({ idle_at: iso(NOW - 15 * 1000) });
  const fifteenMoved = touchSession(fifteen, NOW);
  assert.equal(fifteenMoved.changed, true);
  assert.equal(fifteenMoved.session.idle_at, iso(NOW));
  const old = session({ idle_at: iso(NOW - TOUCH_MIN_MS) });
  const moved = touchSession(old, NOW);
  assert.equal(moved.changed, true);
  assert.notEqual(moved.session, old);
  assert.equal(moved.session.idle_at, iso(NOW));
  assert.equal(old.idle_at, iso(NOW - TOUCH_MIN_MS));

  const fresh = session({ idle_at: iso(NOW - 1000) });
  const forced = touchSession(fresh, NOW, true);
  assert.equal(forced.changed, true);
  assert.equal(forced.session.idle_at, iso(NOW));
  assert.equal(fresh.idle_at, iso(NOW - 1000));
  const forcedLater = touchSession(forced.session, NOW + 5000, true);
  assert.equal(forcedLater.changed, true);
  assert.equal(forcedLater.session.idle_at, iso(NOW + 5000));

  assert.deepEqual(touchSession(null, NOW), { session: null, changed: false });
});

test("loginVerdict locks only the username at 5 fails or the address at 50 fails in 15 minutes", () => {
  const fail = (username, ip, at) => ({ username, ip, at: iso(at) });
  const four = [1, 2, 3, 4].map((i) => fail("maya", `10.0.0.${i}`, NOW - i * 1000));
  assert.equal(loginVerdict(four, "maya", "10.0.0.9", NOW).locked, false);

  const five = [...four, fail("maya", "10.0.0.5", NOW)];
  const verdict = loginVerdict(five, "maya", "10.0.0.9", NOW);
  assert.equal(verdict.locked, true);
  assert.equal(verdict.reason, "username");
  assert.equal(verdict.retryAfterSeconds, LOCK_MS / 1000);
  assert.equal(loginVerdict(five, "MAYA.", "10.0.0.9", NOW).locked, false);
  assert.equal(loginVerdict(five, "colleague", "10.0.0.9", NOW).locked, false);

  // Rows outside the 15-minute window do not count.
  const staleFive = [0, 1, 2, 3, 4].map((i) => fail("maya", "10.0.0.1", NOW - LOGIN_WINDOW_MS - 1000 - i * 1000));
  assert.equal(loginVerdict(staleFive, "maya", "10.0.0.1", NOW).locked, false);

  // 50 failures from one address across many usernames lock that address only.
  const ipFails = Array.from({ length: 50 }, (_, i) => fail(`user${i}`, "203.0.113.7", NOW - 1000));
  const ipVerdict = loginVerdict(ipFails, "maya", "203.0.113.7", NOW);
  assert.equal(ipVerdict.locked, true);
  assert.equal(ipVerdict.reason, "ip");
  assert.equal(loginVerdict(ipFails, "maya", "203.0.113.8", NOW).locked, false);

  const later = loginVerdict(five, "maya", "10.0.0.9", NOW + 60 * 1000);
  assert.equal(later.locked, true);
  assert.equal(later.retryAfterSeconds, LOCK_MS / 1000 - 60);

  const cleared = clearUserFails(five, "maya");
  assert.equal(cleared.length, 0);
  assert.equal(five.length, 5);
  const mixed = [
    fail("maya", "203.0.113.7", NOW - 1000),
    fail("luis", "203.0.113.7", NOW - 2000),
    fail("maya", "203.0.113.8", NOW - 3000),
  ];
  const onlyLuis = clearUserFails(mixed, "maya");
  assert.deepEqual(onlyLuis.map((row) => `${row.username}@${row.ip}`), ["luis@203.0.113.7"]);
  assert.equal(mixed.length, 3);
});

test("startSession creates a 12 h session and refuses stale version or inactive person", () => {
  const active = person({ version: 3 });
  const s = startSession(active, { now: NOW, version: 3 });
  assert.equal(s.user_id, active.id);
  assert.match(s.id, /\S+/);
  assert.equal(s.created_at, iso(NOW));
  assert.equal(s.idle_at, iso(NOW));
  assert.equal(s.expires_at, iso(NOW + SESSION_TTL_MS));
  assert.equal(s.revoked_at, null);

  assert.throws(
    () => startSession(person({ version: 4 }), { now: NOW, version: 3 }),
    (error) => error.status === 409 && error.code === "LOGIN_STALE",
  );
  assert.throws(
    () => startSession(person({ active: false }), { now: NOW, version: 1 }),
    (error) => error.status === 403 && error.code === "SIGNED_OUT",
  );
  assert.throws(
    () => startSession(null, { now: NOW, version: 1 }),
    (error) => error.status === 403 && error.code === "SIGNED_OUT",
  );

  const ended = endSession(s, NOW + 5000);
  assert.equal(ended.revoked_at, iso(NOW + 5000));
  assert.equal(s.revoked_at, null);
  const endedAgain = endSession(ended, NOW + 9000);
  assert.equal(endedAgain.revoked_at, iso(NOW + 5000));
});

function changeFixture() {
  const people = [
    person({ id: "user_admin1", username: "admin1", role: "admin", staff_id: "agt_admin1", version: 2 }),
    person({ id: "user_admin2", username: "admin2", role: "admin", staff_id: "agt_admin2", version: 2 }),
    person({ id: "user_sup", username: "sup", role: "supervisor", staff_id: "agt_sup", version: 2 }),
    person({ id: "user_maya", username: "maya", role: "agent", staff_id: "agt_maya", version: 2 }),
    person({ id: "user_gone", username: "gone", role: "agent", staff_id: "agt_gone", active: false, version: 5 }),
  ];
  const sessions = [
    session({ id: "sess_admin", user_id: "user_admin1" }),
    session({ id: "sess_maya1", user_id: "user_maya" }),
    session({ id: "sess_maya2", user_id: "user_maya", idle_at: iso(NOW - 2000) }),
    session({ id: "sess_sup", user_id: "user_sup" }),
    session({ id: "sess_gone", user_id: "user_gone", revoked_at: iso(NOW - 1000) }),
  ];
  const actor = people[0];
  return { people, sessions, actor };
}

const CRED = { password_hash: "fake-hash-new", password_salt: "fake-salt-new" };

test("publicPerson removes password hash and salt and returns a copy", () => {
  const source = person();
  const safe = publicPerson(source);
  assert.notEqual(safe, source);
  assert.equal("password_hash" in safe, false);
  assert.equal("password_salt" in safe, false);
  assert.equal(JSON.stringify(safe).includes("hash-a"), false);
  assert.equal(JSON.stringify(safe).includes("salt-a"), false);
  assert.equal(source.password_hash, "hash-a");
  assert.equal(source.password_salt, "salt-a");
  assert.equal(safe.username, "maya");
  assert.equal(publicPerson(null), null);
});

test("applyChange create returns only the new person save-first with unique username and staff link", () => {
  const { people, sessions, actor } = changeFixture();
  const before = JSON.stringify([people, sessions]);
  const created = applyChange(
    people,
    sessions,
    {
      kind: "create",
      username: "Luis",
      display_name: "Luis Rivera",
      role: "agent",
      staff_id: "agt_luis",
      ...CRED,
    },
    actor,
    NOW,
  );
  assert.equal(created.ok, true);
  assert.equal(created.people.length, 1);
  assert.deepEqual(created.sessions, []);
  assert.deepEqual(created.removedStaffIds, []);
  assert.deepEqual(created.resetStaffIds, []);
  assert.deepEqual(created.droppedSupervisionIds, []);
  assert.deepEqual(created.events.map((event) => event.action), ["user.created"]);
  assert.equal(created.events[0].userId, "user_admin1");
  const row = created.people[0];
  assert.ok(row);
  assert.equal(row.id, "person_luis");
  assert.equal(row.display_name, "Luis Rivera");
  assert.equal(row.role, "agent");
  assert.equal(row.staff_id, "agt_luis");
  assert.equal(row.active, true);
  assert.equal(row.must_change_password, true);
  assert.equal(row.version, 1);
  assert.equal(row.password_hash, CRED.password_hash);
  assert.equal(row.password_salt, CRED.password_salt);
  assert.equal(row.auth_source, "password");
  assert.equal(row.created_at, iso(NOW));
  assert.equal(row.updated_at, iso(NOW));
  assert.equal(JSON.stringify([people, sessions]), before);

  const byId = applyChange(people, sessions, { kind: "create", id: "person_custom", username: "luis", role: "supervisor", ...CRED }, actor, NOW);
  assert.equal(byId.ok, true);
  assert.equal(byId.people[0].id, "person_custom");

  const cases = [
    [{ kind: "create", username: "maya", role: "agent", staff_id: "agt_x", ...CRED }, "username_taken"],
    [{ kind: "create", username: "gone", role: "agent", staff_id: "agt_x", ...CRED }, "username_taken"],
    [{ kind: "create", username: "new", role: "agent", ...CRED }, "staff_id_required"],
    [{ kind: "create", username: "new", role: "agent", agentId: "agt_x", ...CRED }, "staff_id_required"],
    [{ kind: "create", username: "new", role: "boss", ...CRED }, "invalid_role"],
    [{ kind: "create", username: "bad name!", role: "agent", staff_id: "agt_x", ...CRED }, "invalid_username"],
    [{ kind: "create", username: "new", role: "agent", staff_id: "agt_x" }, "invalid_credential"],
    [{ kind: "create", id: "user_admin2", username: "new", role: "agent", staff_id: "agt_x", ...CRED }, "id_taken"],
  ];
  for (const [change, code] of cases) {
    const result = applyChange(people, sessions, change, actor, NOW);
    assert.equal(result.ok, false, code);
    assert.equal(result.error, code);
  }
  assert.equal(applyChange(people, sessions, { kind: "create", username: "new", role: "agent", staff_id: "agt_x", ...CRED }, people[4], NOW).error, "forbidden");
  assert.equal(applyChange(people, sessions, { kind: "create", username: "new", role: "supervisor", ...CRED }, people[3], NOW).error, "forbidden");
  assert.equal(applyChange(people, sessions, { kind: "create", username: "new", role: "supervisor", ...CRED }, null, NOW).error, "forbidden");
});

test("applyChange first_admin creates the only bootstrap admin with a chosen password", () => {
  const now = NOW;
  const created = applyChange([], [], { kind: "first_admin", username: "Admin.One", display_name: "Admin One", ...CRED }, null, now);
  assert.equal(created.ok, true);
  assert.equal(created.people.length, 1);
  const row = created.people[0];
  assert.equal(row.role, "admin");
  assert.equal(row.active, true);
  assert.equal(row.must_change_password, false);
  assert.equal(row.version, 1);
  assert.equal(row.username, "admin.one");
  assert.equal(row.display_name, "Admin One");
  assert.equal(row.password_hash, CRED.password_hash);
  assert.equal(created.sessions.length, 0);
  assert.equal(created.events[0].action, "user.created");

  const again = applyChange(created.people, [], { kind: "first_admin", username: "second", ...CRED }, null, now);
  assert.equal(again.error, "admin_exists");
  assert.equal(applyChange([], [], { kind: "first_admin", username: "a", ...CRED }, null, now).error, "invalid_username");
  assert.equal(applyChange([], [], { kind: "first_admin", username: "admin", ...CRED }, null, now).ok, true);
  assert.throws(() => applyChange([], [], { kind: "first_admin", username: "admin", ...CRED }), TypeError);
});

test("applyChange reset keeps the person active, revokes only their changed sessions, sets must-change and bumps version", () => {
  const { people, sessions, actor } = changeFixture();
  const before = JSON.stringify([people, sessions]);
  const result = applyChange(
    people,
    sessions,
    { kind: "reset", person_id: "user_maya", ...CRED },
    actor,
    NOW,
  );
  assert.equal(result.ok, true);
  assert.equal(result.people.length, 1);
  const row = result.people[0];
  assert.equal(row.id, "user_maya");
  assert.equal(row.active, true);
  assert.equal(row.must_change_password, true);
  assert.equal(row.version, 3);
  assert.equal(row.password_hash, CRED.password_hash);
  assert.equal(row.password_salt, CRED.password_salt);
  assert.equal(row.updated_at, iso(NOW));
  assert.deepEqual(result.sessions.map((s) => s.id).sort(), ["sess_maya1", "sess_maya2"]);
  for (const s of result.sessions) assert.equal(s.revoked_at, iso(NOW));
  assert.deepEqual(result.resetStaffIds, ["agt_maya"]);
  assert.deepEqual(result.removedStaffIds, []);
  assert.deepEqual(result.droppedSupervisionIds, []);
  assert.equal(result.clearFailsUsername, "maya");
  assert.deepEqual(result.events.map((event) => event.action), ["user.reset"]);
  assert.equal(JSON.stringify([people, sessions]), before);

  assert.equal(applyChange(people, sessions, { kind: "reset", person_id: "user_gone", ...CRED }, actor, NOW).error, "already_removed");
  assert.equal(applyChange(people, sessions, { kind: "reset", personId: "user_maya", ...CRED }, actor, NOW).error, "not_found");
  assert.equal(applyChange(people, sessions, { kind: "reset", person_id: "missing", ...CRED }, actor, NOW).error, "not_found");
  assert.equal(applyChange(people, sessions, { kind: "reset", person_id: "user_maya", hash: "x", salt: "y" }, people[3], NOW).error, "forbidden");
  assert.equal(applyChange(people, sessions, { kind: "reset", person_id: "user_maya" }, actor, NOW).error, "invalid_credential");
});

test("applyChange role bumps version without revoking, refuses self and last admin, and reports dropped supervision", () => {
  const { people, sessions, actor } = changeFixture();
  const before = JSON.stringify([people, sessions]);
  const demoted = applyChange(people, sessions, { kind: "role", person_id: "user_sup", role: "agent" }, actor, NOW);
  assert.equal(demoted.ok, true);
  assert.equal(demoted.people.length, 1);
  const sup = demoted.people[0];
  assert.equal(sup.id, "user_sup");
  assert.equal(sup.role, "agent");
  assert.equal(sup.version, 3);
  assert.equal(sup.updated_at, iso(NOW));
  assert.deepEqual(demoted.sessions, []);
  assert.deepEqual(demoted.droppedSupervisionIds, ["agt_sup"]);
  assert.deepEqual(demoted.removedStaffIds, []);
  assert.equal(demoted.events.map((event) => event.action).join(), "user.role_changed");
  assert.equal(JSON.stringify([people, sessions]), before);

  const promoted = applyChange(people, sessions, { kind: "role", person_id: "user_maya", role: "supervisor" }, actor, NOW);
  assert.equal(promoted.ok, true);
  assert.deepEqual(promoted.droppedSupervisionIds, []);
  assert.equal(promoted.people[0].role, "supervisor");

  const adminToSup = applyChange(people, sessions, { kind: "role", person_id: "user_admin2", role: "supervisor" }, actor, NOW);
  assert.equal(adminToSup.ok, true);
  assert.deepEqual(adminToSup.droppedSupervisionIds, []);

  const adminToAgent = applyChange(people, sessions, { kind: "role", person_id: "user_admin2", role: "agent" }, actor, NOW);
  assert.equal(adminToAgent.ok, true);
  assert.deepEqual(adminToAgent.droppedSupervisionIds, ["agt_admin2"]);

  assert.equal(applyChange(people, sessions, { kind: "role", person_id: "user_admin1", role: "supervisor" }, actor, NOW).error, "self_change_forbidden");
  assert.equal(applyChange(people, sessions, { kind: "role", person_id: "user_gone", role: "agent" }, actor, NOW).error, "already_removed");
  assert.equal(applyChange(people, sessions, { kind: "role", person_id: "user_maya", role: "boss" }, actor, NOW).error, "invalid_role");
  assert.equal(applyChange(people, sessions, { kind: "role", person_id: "user_maya", role: "supervisor" }, people[3], NOW).error, "forbidden");

  const singleAdmin = people.filter((p) => p.id !== "user_admin2");
  assert.equal(applyChange(singleAdmin, sessions, { kind: "role", person_id: "user_admin1", role: "supervisor" }, { ...actor, id: "other" }, NOW).error, "last_admin");
  const otherActor = singleAdmin.find((p) => p.id === "user_sup");
  assert.equal(applyChange(singleAdmin, sessions, { kind: "role", person_id: "user_admin1", role: "supervisor" }, otherActor, NOW).error, "forbidden");
  const secondAdminActor = people[1];
  const lastAdmin = applyChange(singleAdmin, sessions, { kind: "role", person_id: "user_admin1", role: "supervisor" }, secondAdminActor, NOW);
  assert.equal(lastAdmin.error, "last_admin");
});

test("applyChange remove returns the changed person and revoked sessions for call and socket hooks", () => {
  const { people, sessions, actor } = changeFixture();
  const before = JSON.stringify([people, sessions]);
  const result = applyChange(people, sessions, { kind: "remove", person_id: "user_maya" }, actor, NOW);
  assert.equal(result.ok, true);
  assert.equal(result.people.length, 1);
  const row = result.people[0];
  assert.equal(row.id, "user_maya");
  assert.equal(row.active, false);
  assert.equal(row.version, 3);
  assert.equal(row.updated_at, iso(NOW));
  assert.deepEqual(result.sessions.map((s) => s.id).sort(), ["sess_maya1", "sess_maya2"]);
  for (const s of result.sessions) assert.equal(s.revoked_at, iso(NOW));
  assert.deepEqual(result.removedStaffIds, ["agt_maya"]);
  assert.deepEqual(result.resetStaffIds, []);
  assert.deepEqual(result.droppedSupervisionIds, []);
  assert.deepEqual(result.events.map((event) => event.action), ["user.removed"]);
  assert.equal(JSON.stringify([people, sessions]), before);

  // Removing the last active admin is refused; self removal is always refused.
  assert.equal(applyChange(people, sessions, { kind: "remove", person_id: "user_admin1" }, actor, NOW).error, "self_change_forbidden");
  const oneAdmin = people.filter((p) => p.id !== "user_admin2");
  assert.equal(applyChange(oneAdmin, sessions, { kind: "remove", person_id: "user_admin1" }, { ...actor, id: "someone_else", role: "admin" }, NOW).error, "last_admin");
  assert.equal(applyChange(people, sessions, { kind: "remove", person_id: "user_gone" }, actor, NOW).error, "already_removed");
  assert.equal(applyChange(people, sessions, { kind: "remove", person_id: "user_maya" }, people[3], NOW).error, "forbidden");

  const withTwoAdmins = applyChange(people, sessions, { kind: "remove", person_id: "user_admin2" }, actor, NOW);
  assert.equal(withTwoAdmins.ok, true);
  assert.deepEqual(withTwoAdmins.removedStaffIds, ["agt_admin2"]);
});

test("applyChange restore reactivates an inactive row with a new temp credential and dead sessions", () => {
  const { people, sessions, actor } = changeFixture();
  const before = JSON.stringify([people, sessions]);
  const activeGone = [...sessions, session({ id: "sess_gone2", user_id: "user_gone", revoked_at: null })];
  const result = applyChange(
    people,
    activeGone,
    {
      kind: "restore",
      person_id: "user_gone",
      username: "returned",
      display_name: "Returned Person",
      role: "supervisor",
      staff_id: "agt_returned",
      ...CRED,
    },
    actor,
    NOW,
  );
  assert.equal(result.ok, true);
  assert.equal(result.people.length, 1);
  const row = result.people[0];
  assert.equal(row.username, "returned");
  assert.equal(row.display_name, "Returned Person");
  assert.equal(row.role, "supervisor");
  assert.equal(row.staff_id, "agt_returned");
  assert.equal(row.active, true);
  assert.equal(row.must_change_password, true);
  assert.equal(row.version, 6);
  assert.equal(row.password_hash, CRED.password_hash);
  assert.equal(row.password_salt, CRED.password_salt);
  assert.equal(row.updated_at, iso(NOW));
  assert.deepEqual(result.sessions.map((s) => s.id), ["sess_gone2"]);
  assert.equal(result.sessions[0].revoked_at, iso(NOW));
  assert.equal(result.events.map((event) => event.action).join(), "user.restored");
  assert.equal(JSON.stringify([people, sessions]), before);

  assert.equal(applyChange(people, sessions, { kind: "restore", person_id: "user_maya", ...CRED }, actor, NOW).error, "already_active");
  assert.equal(applyChange(people, sessions, { kind: "restore", person_id: "user_gone", username: "maya", ...CRED }, actor, NOW).error, "username_taken");
  assert.equal(applyChange(people, sessions, { kind: "restore", person_id: "user_gone", role: "agent", staff_id: "", ...CRED }, actor, NOW).error, "staff_id_required");
  assert.equal(applyChange(people, sessions, { kind: "restore", person_id: "user_gone" }, actor, NOW).error, "invalid_credential");
  assert.equal(applyChange(people, sessions, { kind: "restore", person_id: "user_gone", ...CRED }, people[3], NOW).error, "forbidden");
});

test("applyChange password_changed is self-only, clears must-change and revokes all other sessions", () => {
  const { people, sessions } = changeFixture();
  const maya = people.find((p) => p.id === "user_maya");
  const changed = applyChange(
    people,
    sessions,
    { kind: "password_changed", person_id: "user_maya", session_id: "sess_maya1", ...CRED },
    { ...maya, must_change_password: true },
    NOW,
  );
  assert.equal(changed.ok, true);
  assert.equal(changed.people.length, 1);
  const row = changed.people[0];
  assert.equal(row.must_change_password, false);
  assert.equal(row.version, 3);
  assert.equal(row.password_hash, CRED.password_hash);
  assert.deepEqual(changed.sessions.map((s) => s.id), ["sess_maya2"]);
  assert.equal(changed.sessions[0].revoked_at, iso(NOW));
  assert.equal(changed.events.map((event) => event.action).join(), "user.password_changed");

  assert.equal(
    applyChange(people, sessions, { kind: "password_changed", person_id: "user_maya", ...CRED }, people[1], NOW).error,
    "forbidden",
  );
  assert.equal(
    applyChange(people, sessions, { kind: "password_changed", person_id: "user_gone", ...CRED }, people[4], NOW).error,
    "signed_out",
  );
  assert.equal(
    applyChange(people, sessions, { kind: "password_changed", person_id: "user_maya" }, maya, NOW).error,
    "invalid_credential",
  );
  assert.equal(applyChange(people, sessions, { kind: "bogus" }, maya, NOW).error, "unknown_change");
});

test("scopeFor mirrors section 3 view: agent own, supervisor all, admin all plus manage", () => {
  assert.deepEqual(scopeFor(person({ role: "agent" })), {
    scope: "own",
    own: true,
    all: false,
    manage: false,
    staffId: "agt_maya",
  });
  assert.deepEqual(scopeFor(person({ role: "supervisor", staff_id: "agt_sup" })), {
    scope: "all",
    own: true,
    all: true,
    manage: false,
    staffId: "agt_sup",
  });
  assert.deepEqual(scopeFor(person({ role: "admin", staff_id: null })), {
    scope: "all",
    own: true,
    all: true,
    manage: true,
    staffId: null,
  });
  assert.deepEqual(scopeFor(person({ role: "mystery" })), {
    scope: "none",
    own: false,
    all: false,
    manage: false,
    staffId: null,
  });
  assert.deepEqual(scopeFor(null), { scope: "none", own: false, all: false, manage: false, staffId: null });
});

test("resolveStaffId uses the signed-in person's own staff link outside demo and refuses others", () => {
  assert.equal(resolveStaffId({ staff_id: "agt_maya" }, null, false), "agt_maya");
  assert.equal(resolveStaffId({ staff_id: "agt_maya" }, "agt_maya", false), "agt_maya");
  for (const requested of ["agt_luis", "agt_other"]) {
    assert.throws(
      () => resolveStaffId({ staff_id: "agt_maya" }, requested, false),
      (error) => error.status === 403 && error.code === "FORBIDDEN",
    );
  }
  for (const identity of [{ staff_id: null }, { agentId: "agt_maya" }, {}, null]) {
    assert.throws(
      () => resolveStaffId(identity, null, false),
      (error) => error.status === 403 && error.code === "STAFF_LINK_REQUIRED",
    );
  }
  // Demo mode may pick any staff member.
  assert.equal(resolveStaffId({ staff_id: "agt_maya" }, "agt_luis", true), "agt_luis");
  assert.equal(resolveStaffId({ staff_id: "agt_maya" }, null, true), "agt_maya");
  assert.equal(resolveStaffId({ staff_id: null }, "agt_luis", true), "agt_luis");
});

test("mayMintToken allows a valid session or an active person finishing a call, never removed or locked", () => {
  const active = person();
  const valid = session();
  assert.equal(mayMintToken(active, valid, idleStaff, NOW), true);

  // Reset/expiry mid-call: token renews only while the call or wrap-up remains.
  const revoked = session({ revoked_at: iso(NOW - 1000) });
  const resetPerson = person({ must_change_password: true });
  const live = { status: "Busy", offered: false, liveCall: true, wrapUp: false, finishingCall: true };
  assert.equal(mayMintToken(resetPerson, revoked, live, NOW), true);
  const wrap = { status: "Busy", offered: false, liveCall: false, wrapUp: true, finishingCall: true };
  assert.equal(mayMintToken(resetPerson, session({ expires_at: iso(NOW - 1000) }), wrap, NOW), true);
  const after = { ...live, liveCall: false, finishingCall: false };
  assert.equal(mayMintToken(resetPerson, revoked, after, NOW), false);

  // Removed is never allowed, even mid-call.
  assert.equal(mayMintToken(person({ active: false }), valid, live, NOW), false);

  // Locked away person with no call/offer/wrap-up gets no token; live call is protected.
  const stale = session({ idle_at: iso(NOW - IDLE_LOCK_MS) });
  assert.equal(mayMintToken(active, stale, idleStaff, NOW), false);
  assert.equal(mayMintToken(active, stale, live, NOW), true);
  assert.equal(mayMintToken(active, session({ expires_at: iso(NOW - 1000) }), idleStaff, NOW), false);
  assert.equal(mayMintToken(active, null, live, NOW), false);
});

test("removed, reset, demoted and locked people during a call produce usable facts", () => {
  const { people, sessions, actor } = changeFixture();
  const maya = people.find((p) => p.id === "user_maya");
  const mayaSessions = sessions.filter((s) => s.user_id === "user_maya");
  const liveStaff = { status: "Busy", offered: false, liveCall: true, wrapUp: false, finishingCall: true };

  // Removed mid-call: all access denied, removed staff id returned for call hooks.
  const removed = applyChange(people, sessions, { kind: "remove", person_id: "user_maya" }, actor, NOW);
  assert.deepEqual(removed.removedStaffIds, ["agt_maya"]);
  const removedPerson = removed.people[0];
  for (const action of ["call:own", "outcome:own", "call:transfer", "call:listen", "auth:sign_out"]) {
    assert.deepEqual(checkAccess(removedPerson, mayaSessions[0], action, NOW, liveStaff), {
      allow: false,
      reason: "signed_out",
    });
  }
  assert.equal(mayMintToken(removedPerson, mayaSessions[0], liveStaff, NOW), false);

  // Reset mid-call: call continues, only finish actions allowed, token still minted for the call.
  const reset = applyChange(people, sessions, { kind: "reset", person_id: "user_maya", ...CRED }, actor, NOW);
  const resetPerson = reset.people[0];
  const resetSession = reset.sessions.find((s) => s.id === "sess_maya1");
  assert.equal(checkAccess(resetPerson, resetSession, "call:own", NOW, liveStaff).allow, true);
  assert.equal(checkAccess(resetPerson, resetSession, "outcome:own", NOW, liveStaff).allow, true);
  for (const action of ["call:transfer", "agent:own", "state:full"]) {
    assert.equal(checkAccess(resetPerson, resetSession, action, NOW, liveStaff).allow, false, action);
  }
  assert.equal(mayMintToken(resetPerson, resetSession, liveStaff, NOW), true);
  const endedStaff = { ...liveStaff, liveCall: false, finishingCall: false };
  assert.equal(checkAccess(resetPerson, resetSession, "call:own", NOW, endedStaff).reason, "revoked");
  assert.equal(mayMintToken(resetPerson, resetSession, endedStaff, NOW), false);

  // Supervisor demoted while listening: dropped fact returned and listen denied.
  const demoted = applyChange(people, sessions, { kind: "role", person_id: "user_sup", role: "agent" }, actor, NOW);
  assert.deepEqual(demoted.droppedSupervisionIds, ["agt_sup"]);
  const demotedSup = demoted.people[0];
  const supSession = sessions.find((s) => s.id === "sess_sup");
  assert.deepEqual(checkAccess(demotedSup, supSession, "call:listen", NOW, liveStaff), {
    allow: false,
    reason: "role",
  });
  assert.equal(checkAccess(demotedSup, supSession, "call:own", NOW, idleStaff).allow, true);

  // Locked while Away: call controls denied; on a live call lock never applies.
  const lockedSession = session({ user_id: maya.id, idle_at: iso(NOW - IDLE_LOCK_MS) });
  assert.deepEqual(checkAccess(maya, lockedSession, "call:own", NOW, idleStaff), {
    allow: false,
    reason: "locked",
  });
  assert.equal(checkAccess(maya, lockedSession, "call:own", NOW, liveStaff).allow, true);
});
