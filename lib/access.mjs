// Pure login and role rules (LOGINS AND ROLES section 1-3).
// No storage, network or scrypt here: password hashing lives in lib/auth.mjs
// and is called by the page/runtime before applyChange. This file is also
// bundled for the browser, so the only crypto use is a random id from the
// platform when a session starts on the server.
// Callers pass now as a number of milliseconds; stored times are ISO strings.

import { defaultEnv } from "./env-default.mjs";

export const PERSON_LOGIN_ENV = "CC_PERSON_LOGIN";
export const TRANSFERS_ENV = "CC_TRANSFERS";
export const BUSY_LINES_ENV = "CC_BUSY_LINES";
export const SUPERVISION_ENV = "CC_SUPERVISION";
export const CALLBACKS_ENV = "CC_CALLBACKS";

export function personLoginEnabled(env = defaultEnv()) {
  return String(env?.[PERSON_LOGIN_ENV] ?? "").trim() === "1";
}

// Off by default, like live today. Exact "1" turns each feature on.
export function transfersEnabled(env = defaultEnv()) {
  return String(env?.[TRANSFERS_ENV] ?? "").trim() === "1";
}

export function busyLinesEnabled(env = defaultEnv()) {
  return String(env?.[BUSY_LINES_ENV] ?? "").trim() === "1";
}

export function supervisionEnabled(env = defaultEnv()) {
  return String(env?.[SUPERVISION_ENV] ?? "").trim() === "1";
}

export function callbacksEnabled(env = defaultEnv()) {
  return String(env?.[CALLBACKS_ENV] ?? "").trim() === "1";
}

// The five runtime switches a site and a hosted Center must agree on.
export const FEATURE_SWITCHES = Object.freeze([
  { key: "personLogin", env: PERSON_LOGIN_ENV, label: "person sign-in" },
  { key: "transfers", env: TRANSFERS_ENV, label: "transfers" },
  { key: "busyLines", env: BUSY_LINES_ENV, label: "busy lines" },
  { key: "supervision", env: SUPERVISION_ENV, label: "supervision" },
  { key: "callbacks", env: CALLBACKS_ENV, label: "call backs" },
]);

export function featureSwitches(env = defaultEnv()) {
  return {
    personLogin: personLoginEnabled(env),
    transfers: transfersEnabled(env),
    busyLines: busyLinesEnabled(env),
    supervision: supervisionEnabled(env),
    callbacks: callbacksEnabled(env),
  };
}

export function switchesPresent(value) {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      FEATURE_SWITCHES.every(({ key }) => typeof value[key] === "boolean"),
  );
}

export function switchDifferences(site, center) {
  const left = site && typeof site === "object" ? site : {};
  const right = center && typeof center === "object" ? center : {};
  return FEATURE_SWITCHES.filter(
    ({ key }) => Boolean(left[key]) !== Boolean(right[key]),
  ).map(({ key, env, label }) => ({
    key,
    env,
    label,
    siteOn: Boolean(left[key]),
    centerOn: Boolean(right[key]),
  }));
}

export const SWITCHES_MISSING_MESSAGE =
  "This page cannot tell which features the call service has turned on. Pressing is paused until it answers with the same settings as this page.";

export function switchMismatchMessage(diffs) {
  const list = Array.isArray(diffs) ? diffs : [];
  const parts = list.map((diff) => {
    const label = diff?.label || diff?.key || "a feature";
    return `${label} is ${diff?.siteOn ? "on" : "off"} on this page and ${diff?.centerOn ? "on" : "off"} in the call service`;
  });
  return `This page and the call service are set up differently: ${parts.join("; ")}. Pressing is paused until both have the same features turned on.`;
}

function newId(prefix) {
  const random =
    globalThis.crypto?.randomUUID?.() ||
    `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${prefix}_${random}`;
}

export const IDLE_LOCK_MS = 15 * 60 * 1000;
export const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
export const SESSION_WARN_MS = 5 * 60 * 1000;
export const TOUCH_MIN_MS = 10 * 1000;
export const LOGIN_MAX_USER = 5;
export const LOGIN_MAX_IP = 50;
// Telnyx Edge does not expose a usable caller address, so address counting
// only runs when a trusted platform header is configured. A global slow-down
// replaces the address limit for username spraying without locking everyone.
export const LOGIN_MAX_GLOBAL = 50;
export const LOGIN_SLOWDOWN_MS = 1000;
export const LOGIN_WINDOW_MS = 15 * 60 * 1000;
export const LOCK_MS = 15 * 60 * 1000;
export const PASSWORD_MIN = 8;

export const FINISH_ACTIONS = new Set(["call:own", "outcome:own"]);

import {
  BUTTON_PERMISSION_MAP,
  PERMISSIONS,
  hasPermission,
  roleRecordsFrom,
  mayDo,
  permissionsForPerson,
  viewerPermissions,
  ownOnlyPermissions,
  roleNeedsStaff,
  roleTakesCalls,
  isKnownPermission,
  PERMISSION_CHOICES,
  STARTING_ROLES,
  STARTING_ROLE_IDS,
  ADMIN_ONLY_PERMISSIONS,
  CHOICE_PERMISSIONS,
  NON_CHOICE_PERMISSIONS,
  roleCan,
  lostSupervisionActions,
  roleRecord,
  roleName,
  roleNameToken,
  permissionsForRole,
  canUseButton,
  canSeeView,
  canOpenSetup,
  pagePermissions,
  firstPage,
  viewerScope as viewerScopeRule,
  readVisibility,
  canViewAllPermissions,
} from "./roles.mjs";

export {
  BUTTON_PERMISSION_MAP as BUTTON_PERMISSIONS,
  PERMISSIONS,
  PERMISSION_CHOICES,
  STARTING_ROLES,
  STARTING_ROLE_IDS,
  ADMIN_ONLY_PERMISSIONS,
  CHOICE_PERMISSIONS,
  NON_CHOICE_PERMISSIONS,
  roleCan,
  roleRecord,
  roleName,
  permissionsForRole,
  permissionsForPerson,
  viewerPermissions,
  ownOnlyPermissions,
  roleNeedsStaff,
  roleTakesCalls,
  hasPermission,
  isKnownPermission,
  roleRecordsFrom,
  mayDo,
  canViewAllPermissions,
  canUseButton,
  canSeeView,
  canOpenSetup,
  pagePermissions,
  firstPage,
  readVisibility,
};

const ROLES = ["agent", "supervisor", "admin"];
export const ROLE_LABELS = Object.freeze({
  agent: "Agent",
  supervisor: "Supervisor",
  admin: "Admin",
});
export function roleLabel(role) {
  return typeof role === "string" && Object.hasOwn(ROLE_LABELS, role)
    ? ROLE_LABELS[role]
    : "";
}
export function signedInIdentity(person, roleName = "") {
  if (!person) return null;
  const name =
    String(person.display_name ?? "").trim() ||
    String(person.username ?? "").trim() ||
    "Signed in";
  const label = typeof roleName === "string" && roleName.trim() ? roleName.trim() : roleLabel(person.role);
  return { name, role: label };
}
const SESSION_ONLY_ACTIONS = new Set(["auth:change_password", "auth:sign_out"]);

function requireNow(now) {
  if (typeof now !== "number" || !Number.isFinite(now)) {
    throw new TypeError("now is required and must be a number of milliseconds");
  }
  return now;
}

// One parser for stored ISO times.
function parseTime(iso) {
  if (typeof iso !== "string" || iso.length === 0) return NaN;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : NaN;
}

function isoAt(now) {
  return new Date(now).toISOString();
}

function normalizeUsername(value) {
  return String(value ?? "").trim().toLowerCase();
}

function normalizeRole(value, roles = []) {
  const role = String(value ?? "").trim().toLowerCase();
  if (STARTING_ROLE_IDS.includes(role)) return role;
  const record = roleRecord(roles, role);
  return record && record.id === role ? role : null;
}

function normalizeStaffId(value) {
  const staffId = String(value ?? "").trim();
  return staffId || null;
}

function fail(error, message = null) {
  return message ? { ok: false, error, message } : { ok: false, error };
}

function denied(status, code, message) {
  return Object.assign(new Error(message || code), { status, code });
}

export function isLockProtected(staff) {
  if (!staff) return false;
  if (staff.status === "Available") return true;
  return Boolean(staff.offered) || Boolean(staff.liveCall) || Boolean(staff.wrapUp);
}

export function isLocked(session, staff, now) {
  requireNow(now);
  if (!session) return false;
  if (session.revoked_at) return false;
  const expires = parseTime(session.expires_at);
  if (!Number.isFinite(expires) || !(now < expires)) return false;
  const idle = parseTime(session.idle_at);
  if (!Number.isFinite(idle)) return false;
  if (now - idle < IDLE_LOCK_MS) return false;
  return !isLockProtected(staff);
}

export function checkAccess(person, session, action, now, staff, accessSource = null) {
  requireNow(now);
  if (!person || !person.active) return { allow: false, reason: "signed_out" };
  if (session && staff && staff.finishingCall && FINISH_ACTIONS.has(action)) {
    return { allow: true };
  }
  if (!session) return { allow: false, reason: "signed_out" };
  if (session.revoked_at) return { allow: false, reason: "revoked" };
  const expires = parseTime(session.expires_at);
  if (!Number.isFinite(expires) || expires <= now) return { allow: false, reason: "expired" };
  if (person.must_change_password) {
    if (SESSION_ONLY_ACTIONS.has(action)) return { allow: true };
    return { allow: false, reason: "must_change_password" };
  }
  if (isLocked(session, staff, now)) return { allow: false, reason: "locked" };
  if (SESSION_ONLY_ACTIONS.has(action)) return { allow: true };
  const allowed = Array.isArray(accessSource)
    ? accessSource.every((item) => typeof item === "string")
      ? accessSource.includes(action)
      : mayDo(accessSource, person, action)
    : permissionsForPerson([], person).includes(action);
  if (allowed) return { allow: true };
  return { allow: false, reason: "role" };
}

// Returns a new session when idle_at moves; never changes the one given.
export function touchSession(session, now, force = false) {
  requireNow(now);
  if (!session) return { session: null, changed: false };
  const idle = parseTime(session.idle_at);
  const due = !Number.isFinite(idle) || now - idle >= TOUCH_MIN_MS;
  if (!force && !due) return { session, changed: false };
  return { session: { ...session, idle_at: isoAt(now) }, changed: true };
}

function knownLoginIp(value) {
  const raw = String(value ?? "").trim();
  if (!raw || raw === "unknown" || raw === "local") return null;
  return raw;
}

export function loginVerdict(fails, username, ip, now) {
  requireNow(now);
  const rows = Array.isArray(fails) ? fails : [];
  const targetUser = normalizeUsername(username);
  const targetIp = knownLoginIp(ip);
  const windowStart = now - LOGIN_WINDOW_MS;
  const recent = rows
    .map((row) => ({ row, at: parseTime(row?.at) }))
    .filter(({ at }) => Number.isFinite(at) && at > windowStart && at <= now);

  const verdictFor = (matching, reason) => {
    if (matching.length === 0) return null;
    const latest = matching.reduce((max, item) => (item.at > max ? item.at : max), -Infinity);
    const unlockAt = latest + LOCK_MS;
    const retryAfterSeconds = Math.ceil((unlockAt - now) / 1000);
    if (retryAfterSeconds <= 0) return null;
    return { locked: true, reason, retryAfterSeconds, slowdownMs: 0 };
  };

  const userRows = recent.filter(({ row }) => normalizeUsername(row.username) === targetUser && targetUser);
  if (userRows.length >= LOGIN_MAX_USER) {
    const lockedUser = verdictFor(userRows, "username");
    if (lockedUser) return lockedUser;
  }

  // Only a trusted address is counted; rows with no usable address never
  // combine into an address lock.
  if (targetIp) {
    const ipRows = recent.filter(({ row }) => knownLoginIp(row.ip) === targetIp);
    if (ipRows.length >= LOGIN_MAX_IP) {
      const lockedIp = verdictFor(ipRows, "ip");
      if (lockedIp) return lockedIp;
    }
  }

  const slowdownMs = recent.length >= LOGIN_MAX_GLOBAL ? LOGIN_SLOWDOWN_MS : 0;
  return { locked: false, reason: null, retryAfterSeconds: 0, slowdownMs };
}

export function clearUserFails(fails, username) {
  const rows = Array.isArray(fails) ? fails : [];
  const targetUser = normalizeUsername(username);
  return rows.filter((row) => normalizeUsername(row?.username) !== targetUser);
}

export function startSession(person, options) {
  const now = requireNow(options?.now);
  const version = options?.version;
  if (!person || !person.active) throw denied(403, "SIGNED_OUT", "Person is not active");
  if (person.version !== version) throw denied(409, "LOGIN_STALE", "Sign in again");
  const at = isoAt(now);
  return {
    id: newId("sess"),
    user_id: person.id,
    created_at: at,
    expires_at: isoAt(now + SESSION_TTL_MS),
    idle_at: at,
    revoked_at: null,
  };
}

export function endSession(session, now) {
  requireNow(now);
  if (!session) return null;
  return { ...session, revoked_at: session.revoked_at || isoAt(now) };
}

// The only shape a page may see: no password hash or salt.
export function publicPerson(person) {
  if (!person) return null;
  const { password_hash: _hash, password_salt: _salt, ...safe } = person;
  return { ...safe };
}

function credentialFrom(change) {
  const hash = change?.password_hash;
  const salt = change?.password_salt;
  if (typeof hash !== "string" || hash.length === 0) return null;
  if (typeof salt !== "string" || salt.length === 0) return null;
  return { hash, salt };
}

function actorEvent(actor, action, resource, detail) {
  return {
    userId: actor?.id ?? null,
    role: actor?.role ?? null,
    action,
    resource,
    detail,
  };
}

function ok({
  people,
  sessions = [],
  events,
  removedStaffIds = [],
  resetStaffIds = [],
  droppedSupervisionIds = [],
  clearFailsUsername = null,
}) {
  return {
    ok: true,
    people,
    sessions,
    events,
    removedStaffIds,
    resetStaffIds,
    droppedSupervisionIds,
    clearFailsUsername,
  };
}

function findTarget(people, change) {
  if (!change?.person_id) return null;
  return people.find((person) => person.id === change.person_id) ?? null;
}

function activeAdminCount(people) {
  return people.filter((person) => person.active && person.role === "admin").length;
}

function nextVersion(person) {
  return (Number(person?.version) || 0) + 1;
}

function changedPerson(people, target, patch, nowIso) {
  return people
    .filter((person) => person.id === target.id)
    .map((person) => ({
      ...person,
      ...patch,
      version: nextVersion(person),
      updated_at: nowIso,
    }));
}

function revokeChangedSessions(sessions, userId, nowIso, keepSessionId = null) {
  const changed = [];
  for (const session of sessions) {
    if (session.user_id !== userId) continue;
    if (keepSessionId && session.id === keepSessionId) continue;
    if (session.revoked_at) continue;
    changed.push({ ...session, revoked_at: nowIso });
  }
  return changed;
}

function createdRow({ id, change, username, role, staffId, displayName, cred, nowIso, mustChange }) {
  return {
    id,
    username,
    display_name: displayName,
    role,
    staff_id: staffId,
    active: true,
    password_hash: cred.hash,
    password_salt: cred.salt,
    must_change_password: mustChange,
    auth_source: "password",
    version: 1,
    created_at: nowIso,
    updated_at: nowIso,
  };
}

function validUsername(username) {
  return /^[a-z0-9._-]{2,40}$/.test(username);
}

// One active login per staff profile. Removed logins do not block reuse.
function profileTakenByActive(people, staffId, excludeId = null) {
  if (!staffId) return false;
  return people.some(
    (person) =>
      person.active !== false &&
      person.id !== excludeId &&
      normalizeStaffId(person.staff_id) === staffId,
  );
}

function createHandler({ people, change, actor, nowIso, roles }) {
  const username = normalizeUsername(change.username);
  if (!validUsername(username)) return fail("invalid_username");
  const role = normalizeRole(change.role ?? "agent", roles);
  if (!role) return fail("invalid_role");
  if (people.some((person) => normalizeUsername(person.username) === username)) {
    return fail("username_taken");
  }
  const id = change.id ? String(change.id) : `person_${username}`;
  if (people.some((person) => person.id === id)) return fail("id_taken");
  const staffId = normalizeStaffId(change.staff_id);
  if ((roleNeedsStaff(roleRecord(roles, role)) || change.takes_calls === true) && !staffId) {
    return fail("staff_id_required");
  }
  if (profileTakenByActive(people, staffId)) return fail("profile_taken");
  const cred = credentialFrom(change);
  if (!cred) return fail("invalid_credential");
  const displayName =
    String(change.display_name ?? username).trim() || username;
  const row = createdRow({
    id,
    change,
    username,
    role,
    staffId,
    displayName,
    cred,
    nowIso,
    mustChange: true,
  });
  const roleDisplay = roleName(roles, role) || roleLabel(role) || role;
  return ok({
    people: [row],
    events: [
      actorEvent(
        actor,
        "user.created",
        id,
        `Created ${roleNameToken(roleDisplay)} user ${username}`,
      ),
    ],
  });
}

function firstAdminHandler({ people, change, nowIso }) {
  if (activeAdminCount(people) > 0) return fail("admin_exists");
  const username = normalizeUsername(change.username);
  if (!validUsername(username)) return fail("invalid_username");
  if (people.some((person) => normalizeUsername(person.username) === username)) {
    return fail("username_taken");
  }
  const id = change.id ? String(change.id) : `person_${username}`;
  if (people.some((person) => person.id === id)) return fail("id_taken");
  const staffId = normalizeStaffId(change.staff_id);
  const cred = credentialFrom(change);
  if (!cred) return fail("invalid_credential");
  const displayName =
    String(change.display_name ?? username).trim() || username;
  const row = createdRow({
    id,
    change,
    username,
    role: "admin",
    staffId,
    displayName,
    cred,
    nowIso,
    mustChange: false,
  });
  return ok({
    people: [row],
    events: [
      actorEvent({ id, role: "admin" }, "user.created", id, `Created first admin user ${username}`),
    ],
  });
}

function resetHandler({ people, sessions, change, actor, nowIso }) {
  const target = findTarget(people, change);
  if (!target) return fail("not_found");
  if (!target.active) return fail("already_removed");
  const cred = credentialFrom(change);
  if (!cred) return fail("invalid_credential");
  const changed = changedPerson(
    people,
    target,
    {
      password_hash: cred.hash,
      password_salt: cred.salt,
      must_change_password: true,
      updated_at: nowIso,
    },
    nowIso,
  );
  return ok({
    people: changed,
    sessions: revokeChangedSessions(sessions, target.id, nowIso),
    events: [
      actorEvent(
        actor,
        "user.reset",
        target.id,
        `Reset password and revoked sessions for ${target.username}`,
      ),
    ],
    resetStaffIds: target.staff_id ? [target.staff_id] : [],
    clearFailsUsername: target.username,
  });
}

function roleHandler({ people, change, actor, nowIso, roles }) {
  const target = findTarget(people, change);
  if (!target) return fail("not_found");
  if (!target.active) return fail("already_removed");
  const newRole = normalizeRole(change.role, roles);
  if (!newRole) return fail("invalid_role");
  if (actor?.id === target.id) return fail("self_change_forbidden");
  if (target.role === "admin" && newRole !== "admin" && activeAdminCount(people) <= 1) {
    return fail("last_admin");
  }
  const oldRecord = roleRecord(roles, target.role);
  const newRecord = roleRecord(roles, newRole);
  const staffId =
    change.staff_id !== undefined
      ? normalizeStaffId(change.staff_id)
      : normalizeStaffId(target.staff_id);
  if ((roleNeedsStaff(newRecord) || change.takes_calls === true) && !staffId) {
    return fail("staff_id_required");
  }
  if (profileTakenByActive(people, staffId, target.id)) return fail("profile_taken");
  const patch = { role: newRole };
  if (change.staff_id !== undefined) patch.staff_id = staffId;
  const lostSupervision = lostSupervisionActions(oldRecord, newRecord).length > 0;
  const dropped = lostSupervision && target.staff_id ? [target.staff_id] : [];
  const oldDisplay = roleName(roles, target.role) || roleLabel(target.role) || target.role;
  const newDisplay = roleName(roles, newRole) || roleLabel(newRole) || newRole;
  return ok({
    people: changedPerson(people, target, patch, nowIso),
    sessions: [],
    events: [
      actorEvent(
        actor,
        "user.role_changed",
        target.id,
        `Changed role from ${roleNameToken(oldDisplay)} to ${roleNameToken(newDisplay)} for ${target.username}`,
      ),
    ],
    droppedSupervisionIds: dropped,
  });
}

function removeHandler({ people, sessions, change, actor, nowIso }) {
  const target = findTarget(people, change);
  if (!target) return fail("not_found");
  if (!target.active) return fail("already_removed");
  if (actor?.id === target.id) return fail("self_change_forbidden");
  if (target.role === "admin" && activeAdminCount(people) <= 1) return fail("last_admin");
  return ok({
    people: changedPerson(people, target, { active: false }, nowIso),
    sessions: revokeChangedSessions(sessions, target.id, nowIso),
    events: [
      actorEvent(
        actor,
        "user.removed",
        target.id,
        `Removed ${target.username}; sessions revoked`,
      ),
    ],
    removedStaffIds: target.staff_id ? [target.staff_id] : [],
  });
}

function restoreHandler({ people, sessions, change, actor, nowIso, roles }) {
  const target = findTarget(people, change);
  if (!target) return fail("not_found");
  if (target.active) return fail("already_active");
  const username =
    change.username !== undefined ? normalizeUsername(change.username) : target.username;
  if (!validUsername(username)) return fail("invalid_username");
  if (
    people.some(
      (person) => person.id !== target.id && normalizeUsername(person.username) === username,
    )
  ) {
    return fail("username_taken");
  }
  const role =
    change.role !== undefined
      ? normalizeRole(change.role, roles)
      : normalizeRole(target.role, roles);
  if (!role) {
    return fail(change.role === undefined && !roleRecord(roles, target.role) ? "role_required" : "invalid_role");
  }
  const staffId =
    change.staff_id !== undefined
      ? normalizeStaffId(change.staff_id)
      : normalizeStaffId(target.staff_id);
  if ((roleNeedsStaff(roleRecord(roles, role)) || change.takes_calls === true) && !staffId) {
    return fail("staff_id_required");
  }
  if (profileTakenByActive(people, staffId, target.id)) return fail("profile_taken");
  const cred = credentialFrom(change);
  if (!cred) return fail("invalid_credential");
  const displayName =
    change.display_name !== undefined
      ? String(change.display_name ?? "").trim() || username
      : target.display_name || username;
  const roleDisplay = roleName(roles, role) || roleLabel(role) || role;
  return ok({
    people: changedPerson(
      people,
      target,
      {
        username,
        display_name: displayName,
        role,
        staff_id: staffId,
        active: true,
        password_hash: cred.hash,
        password_salt: cred.salt,
        must_change_password: true,
        auth_source: target.auth_source || "password",
      },
      nowIso,
    ),
    sessions: revokeChangedSessions(sessions, target.id, nowIso),
    events: [
      actorEvent(
        actor,
        "user.restored",
        target.id,
        `Restored ${username} as ${roleNameToken(roleDisplay)}`,
      ),
    ],
  });
}

function renameHandler({ people, change, actor, nowIso }) {
  const target = findTarget(people, change);
  if (!target) return fail("not_found");
  if (!target.active) return fail("already_removed");
  const username =
    change.username !== undefined ? normalizeUsername(change.username) : target.username;
  if (!validUsername(username)) return fail("invalid_username");
  if (
    people.some(
      (person) => person.id !== target.id && normalizeUsername(person.username) === username,
    )
  ) {
    return fail("username_taken");
  }
  const displayName =
    change.display_name !== undefined
      ? String(change.display_name ?? "").trim() || username
      : target.display_name || username;
  const oldDisplayName = String(target.display_name || target.username);
  return ok({
    people: changedPerson(
      people,
      target,
      { username, display_name: displayName },
      nowIso,
    ),
    sessions: [],
    events: [
      actorEvent(
        actor,
        "user.renamed",
        target.id,
        `Renamed ${JSON.stringify(oldDisplayName)} to ${JSON.stringify(displayName)}; username ${JSON.stringify(target.username)} to ${JSON.stringify(username)}`,
      ),
    ],
  });
}

function passwordChangedHandler({ people, sessions, change, actor, nowIso }) {
  const target = findTarget(people, change);
  if (!target) return fail("not_found");
  if (!actor || actor.id !== target.id) return fail("forbidden");
  if (!target.active) return fail("signed_out");
  const cred = credentialFrom(change);
  if (!cred) return fail("invalid_credential");
  const keepSessionId = change.session_id ?? null;
  return ok({
    people: changedPerson(
      people,
      target,
      {
        password_hash: cred.hash,
        password_salt: cred.salt,
        must_change_password: false,
      },
      nowIso,
    ),
    sessions: revokeChangedSessions(sessions, target.id, nowIso, keepSessionId),
    events: [actorEvent(actor, "user.password_changed", target.id, "Changed own password")],
  });
}

// One small function per change kind; routes translate their input at the edge.
const CHANGE_KINDS = {
  create: { manager: true, run: createHandler },
  first_admin: { manager: false, run: firstAdminHandler },
  reset: { manager: true, run: resetHandler },
  role: { manager: true, run: roleHandler },
  remove: { manager: true, run: removeHandler },
  restore: { manager: true, run: restoreHandler },
  rename: { manager: true, run: renameHandler },
  password_changed: { manager: false, run: passwordChangedHandler },
};

export function applyChange(people, sessions, change, actor, now, roles = []) {
  requireNow(now);
  const entry = change?.kind && Object.hasOwn(CHANGE_KINDS, change.kind)
    ? CHANGE_KINDS[change.kind]
    : null;
  if (!entry) return fail("unknown_change");
  const roleList = Array.isArray(roles) ? roles : roleRecordsFrom(roles);
  if (entry.manager && !(actor && mayDo(roleList, actor, "users:manage"))) {
    return fail("forbidden");
  }
  const peopleList = Array.isArray(people) ? people : [];
  const sessionsList = Array.isArray(sessions) ? sessions : [];
  const nowIso = isoAt(now);
  return entry.run({
    people: peopleList,
    sessions: sessionsList,
    change,
    actor,
    now,
    nowIso,
    roles: roleList,
  });
}

export function scopeFor(person, roleRecordArg = null) {
  const staffId = person?.staff_id ?? null;
  if (!person) return { scope: "none", own: false, all: false, manage: false, staffId: null };
  const record = roleRecordArg ?? roleRecord([], person.role);
  if (!record) return { scope: "none", own: false, all: false, manage: false, staffId: null };
  const own = roleCan(record, "call:own");
  const all = roleCan(record, "state:full");
  const manage = roleCan(record, "users:manage");
  if (all) return { scope: "all", own, all: true, manage, staffId };
  if (own) return { scope: "own", own: true, all: false, manage, staffId };
  return { scope: "none", own: false, all: false, manage, staffId: null };
}

export function resolveStaffId(identity, requestedStaffId, demo) {
  const own = normalizeStaffId(identity?.staff_id);
  const requested = normalizeStaffId(requestedStaffId);
  if (demo) {
    const chosen = requested ?? own;
    if (!chosen) throw denied(403, "STAFF_LINK_REQUIRED", "Choose a staff member");
    return chosen;
  }
  if (!own) throw denied(403, "STAFF_LINK_REQUIRED", "This sign-in has no staff link");
  if (requested && requested !== own) {
    throw denied(403, "FORBIDDEN", "Cannot act as another staff member");
  }
  return own;
}

export function mayMintToken(person, session, staff, now) {
  requireNow(now);
  if (!person || !person.active || !session) return false;
  if (isLocked(session, staff, now)) return false;
  if (checkAccess(person, session, "call:own", now, staff).allow) return true;
  if (staff && (staff.liveCall || staff.wrapUp || staff.finishingCall)) return true;
  return false;
}

// Viewer scope for pages and API reads: what one signed-in viewer may see.
export function viewerScope(viewer) {
  return viewerScopeRule(viewer);
}
