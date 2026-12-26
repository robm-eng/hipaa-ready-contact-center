// Pure Center plans for people, sessions, login failures and access audit.
// No storage, network, crypto or Date.now() here; Center stamps time through now.
import {
  LOCK_MS,
  LOGIN_WINDOW_MS,
  applyChange,
  checkAccess,
  endSession,
  loginVerdict,
  personLoginEnabled,
  publicPerson,
  startSession,
  touchSession,
  roleRecordsFrom,
  roleRecord,
  permissionsForRole,
  viewerPermissions,
  ownOnlyPermissions,
  roleNeedsStaff,
  roleTakesCalls,
  roleName,
  hasPermission,
} from "../access.mjs";
import {
  FAIL_PREFIX,
  appendAudit,
  appendAuditEvents,
  nextSeq,
  seqKey,
} from "./audit.mjs";
import { applyStaffRemoval, applySupervisionDrop } from "./access-removal.mjs";
import { applyOfferDrop, ROLE_ACCESS_RULES, rolesPlans } from "./roles.mjs";
import { offerWaitingCalls, runEnginePlan } from "./lines.mjs";
import { agentHasSkill } from "../lines.mjs";
import { transferInvolved } from "../transfers.mjs";

const PERSON_PREFIX = "person:";
const SESSION_PREFIX = "session:";
// loginVerdict only looks at rows inside these windows.
const FAIL_RETENTION_MS = Math.max(LOGIN_WINDOW_MS, LOCK_MS);

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value));
}

function isoAt(now) {
  return new Date(now).toISOString();
}

function normalizeUsername(value) {
  return String(value ?? "").trim().toLowerCase();
}

function normalizeStaffId(value) {
  const staffId = String(value ?? "").trim();
  return staffId || null;
}

function recordsWithPrefix(state, prefix) {
  const out = [];
  for (const [key, value] of Object.entries(state)) {
    if (!key.startsWith(prefix) || !value || typeof value !== "object") continue;
    out.push({ key, value });
  }
  return out;
}

function peopleFrom(state) {
  return recordsWithPrefix(state, PERSON_PREFIX).map((entry) => entry.value);
}

// Permissions and display name for the person's role record as of this turn.
function roleAccessFields(state, person) {
  const roles = roleRecordsFrom(state);
  const record = roleRecord(roles, person?.role);
  return {
    permissions: permissionsForRole(roles, person?.role),
    role_name: record?.name ?? "",
  };
}

function failRowsFrom(state) {
  return recordsWithPrefix(state, FAIL_PREFIX).map((entry) => entry.value);
}

function parseAt(value) {
  const ms = Date.parse(String(value ?? ""));
  return Number.isFinite(ms) ? ms : NaN;
}

function pruneOldFails(state, changes, keys, now) {
  for (const { key, value } of recordsWithPrefix(state, FAIL_PREFIX)) {
    if (Object.prototype.hasOwnProperty.call(changes, key)) continue;
    const at = parseAt(value?.at);
    if (Number.isFinite(at) && now - at <= FAIL_RETENTION_MS) continue;
    changes[key] = null;
    keys.push(key);
  }
}

function appendFailure(state, changes, keys, row, now) {
  pruneOldFails(state, changes, keys, now);
  const key = seqKey(FAIL_PREFIX, nextSeq(state, changes, keys, "fail"));
  changes[key] = {
    username: normalizeUsername(row.username),
    ip: String(row.ip ?? "").trim() || "unknown",
    at: isoAt(now),
  };
  keys.push(key);
  return key;
}

// Record one wrong-password row and, when that failure makes a lock begin,
// write one auth.locked audit row. While the lock is in force no new failure
// row is written, so every lock is logged exactly once when it starts.
function appendWrongPassword(state, changes, keys, { username, ip, person }, now) {
  appendFailure(state, changes, keys, { username, ip }, now);
  const added = {
    username: normalizeUsername(username),
    ip: String(ip ?? "").trim() || "unknown",
    at: isoAt(now),
  };
  const verdict = loginVerdict([...failRowsFrom(state), added], username, ip, now);
  if (!verdict.locked) return;
  appendAudit(
    state,
    changes,
    keys,
    {
      userId: person?.id ?? null,
      role: person?.role ?? null,
      action: "auth.locked",
      resource: person?.id ?? null,
      detail: "Locked out after too many wrong passwords",
    },
    now,
  );
}

function eventIp(event) {
  return String(event?.ip ?? "").trim() || "unknown";
}

function clearUsernameFails(state, changes, keys, username) {
  const target = normalizeUsername(username);
  for (const { key, value } of recordsWithPrefix(state, FAIL_PREFIX)) {
    if (normalizeUsername(value.username) !== target) continue;
    if (Object.prototype.hasOwnProperty.call(changes, key)) continue;
    changes[key] = null;
    keys.push(key);
  }
}

function putPerson(changes, keys, person) {
  const key = `${PERSON_PREFIX}${person.id}`;
  changes[key] = person;
  keys.push(key);
}

function putSession(changes, keys, session) {
  const key = `${SESSION_PREFIX}${session.id}`;
  changes[key] = session;
  keys.push(key);
}

function refusal(error, extra = {}) {
  return {
    changes: {},
    keys: [],
    commands: [],
    result: { ok: false, error, ...extra },
  };
}

function roleTitle(state, role) {
  return roleName(roleRecordsFrom(state), role) || "Agent";
}

function staffSlug(value) {
  const slug = String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || "staff";
}

function nextStaffId(state, username) {
  const base = `agt_${staffSlug(username)}`;
  let id = base;
  let suffix = 2;
  while (Object.prototype.hasOwnProperty.call(state, `agent:${id}`)) {
    id = `${base}_${suffix}`;
    suffix += 1;
  }
  return id;
}

function parseLineIds(state, raw) {
  if (raw === undefined) return { supplied: false, ok: true, items: [] };
  if (!Array.isArray(raw)) return { supplied: true, ok: false, error: "lines_required", items: [] };
  const seen = new Set();
  const items = [];
  for (const value of raw) {
    const id = String(value ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const line = state[`queue:${id}`];
    if (!line || typeof line !== "object") {
      return { supplied: true, ok: false, error: "line_not_found", items: [] };
    }
    items.push({ id, skill: line.skill ?? id });
  }
  return { supplied: true, ok: true, items };
}

function skillsFromLines(items) {
  return (items ?? []).map((item) => ({ skill: item.skill, proficiency: 5 }));
}

function planProfileChange(state, change, { kind, target }) {
  const role = String(
    kind === "lines"
      ? target?.role ?? "agent"
      : change.role ?? (kind === "create" ? "agent" : target?.role ?? "agent"),
  )
    .trim()
    .toLowerCase();
  const roles = roleRecordsFrom(state);
  const roleEntry = roleRecord(roles, role);
  const needsStaff = roleNeedsStaff(roleEntry);
  const canTakeCalls = roleTakesCalls(roleEntry);
  const rawMode = change.profile;
  const mode =
    typeof rawMode === "string" && rawMode.trim() ? rawMode.trim().toLowerCase() : null;
  const currentStaff = target ? normalizeStaffId(target.staff_id) : null;
  const explicit =
    change.staff_id !== undefined ? normalizeStaffId(change.staff_id) : undefined;
  let staffId = kind === "create" ? null : currentStaff;
  let createNew = false;
  if (mode === "none") staffId = null;
  else if (mode === "new") createNew = true;
  else if (mode === "existing") staffId = explicit !== undefined ? explicit : currentStaff;
  else if (explicit !== undefined) staffId = explicit;
  else if (kind === "create") {
    if (change.takes_calls === true || needsStaff) createNew = true;
    else staffId = null;
  }
  let takesCalls;
  if (kind === "lines") takesCalls = Boolean(staffId) || createNew;
  else if (change.takes_calls !== undefined) {
    takesCalls = canTakeCalls && Boolean(change.takes_calls);
  } else if (mode === "new" || mode === "existing") takesCalls = canTakeCalls;
  else takesCalls = Boolean(staffId) || createNew || needsStaff;
  if (!takesCalls && !needsStaff && kind !== "lines") {
    staffId = null;
    createNew = false;
  }
  if (createNew) {
    staffId = nextStaffId(state, change.username ?? target?.username ?? "staff");
  }
  return { staffId: staffId || null, createNew, mode, role, takesCalls };
}

function buildProfileWrite(state, change, descriptor, { kind, target, now }) {
  const nowIso = isoAt(now);
  const needsProfile = Boolean(descriptor.staffId) || descriptor.createNew;
  const lineCheck = needsProfile ? parseLineIds(state, change.line_ids) : { ok: true, supplied: false, items: [] };
  if (!lineCheck.ok) return { ok: false, error: lineCheck.error };
  if (kind === "lines" && !needsProfile) return { ok: false, error: "profile_required" };
  if (needsProfile) {
    if (descriptor.createNew) {
      if (!lineCheck.supplied || lineCheck.items.length === 0) {
        return { ok: false, error: "lines_required" };
      }
    } else if (lineCheck.supplied && lineCheck.items.length === 0) {
      return { ok: false, error: "lines_required" };
    } else if (kind === "lines" && !lineCheck.supplied) {
      return { ok: false, error: "lines_required" };
    }
  }
  if (!needsProfile) return { ok: true, profile: null };
  const currentStaff = target ? normalizeStaffId(target.staff_id) : null;
  const existing = descriptor.createNew ? null : state[`agent:${descriptor.staffId}`] ?? null;
  if (!descriptor.createNew) {
    if (!existing || typeof existing !== "object" || existing.kind === "clinician") {
      return { ok: false, error: "profile_not_found" };
    }
  }
  const nextSkills = lineCheck.supplied
    ? skillsFromLines(lineCheck.items)
    : Array.isArray(existing?.skills)
      ? existing.skills
      : [];
  let profile;
  if (descriptor.createNew) {
    const displayName =
      String(change.display_name ?? target?.display_name ?? change.username ?? target?.username ?? "").trim() ||
      "Staff";
    profile = {
      id: descriptor.staffId,
      display_name: displayName,
      role_label: roleTitle(state, descriptor.role),
      skills: nextSkills,
      status: "Offline",
      endpoint_type: "",
      pstn_endpoint: "",
      sip_endpoint: "",
      endpoint_value: "",
      softphone_notice: null,
      updated_at: nowIso,
    };
  } else if (kind === "lines") {
    profile = { ...existing, skills: nextSkills, updated_at: nowIso };
  } else if (kind === "restore") {
    profile = {
      ...existing,
      skills: nextSkills,
      status: "Offline",
      pending_status: null,
      updated_at: nowIso,
    };
  } else if (kind === "role" && target && descriptor.staffId === currentStaff) {
    profile = { ...existing, skills: nextSkills, updated_at: nowIso };
  } else {
    profile = {
      ...existing,
      skills: nextSkills,
      pending_status: existing.pending_status ?? null,
      updated_at: nowIso,
    };
  }
  return { ok: true, profile, removeStaffId: null };
}

function firstAdminPlan(state, event, now) {
  const people = peopleFrom(state);
  let staffId = event.staff_id;
  let profile = null;
  if (event.takes_calls === true) {
    const descriptor = planProfileChange(
      state,
      {
        username: event.username,
        display_name: event.display_name,
        role: "admin",
        profile: "new",
        takes_calls: true,
        line_ids: event.line_ids,
      },
      { kind: "create", target: null },
    );
    const built = buildProfileWrite(
      state,
      { display_name: event.display_name, line_ids: event.line_ids },
      descriptor,
      { kind: "create", target: null, now },
    );
    if (!built.ok) return refusal(built.error);
    staffId = descriptor.staffId;
    profile = built.profile;
  }
  const change = {
    kind: "first_admin",
    username: event.username,
    display_name: event.display_name,
    ...(staffId !== undefined ? { staff_id: staffId } : {}),
    password_hash: event.password_hash,
    password_salt: event.password_salt,
    ...(event.id !== undefined ? { id: event.id } : {}),
  };
  const outcome = applyChange(people, [], change, null, now, roleRecordsFrom(state));
  if (!outcome.ok) return refusal(outcome.error);
  const person = outcome.people[0];
  const session = startSession(person, { now, version: person.version });
  const changes = {};
  const keys = [];
  putPerson(changes, keys, person);
  putSession(changes, keys, session);
  if (profile) {
    const key = `agent:${profile.id}`;
    changes[key] = profile;
    keys.push(key);
  }
  appendAuditEvents(state, changes, keys, outcome.events, now);
  return {
    changes,
    keys,
    commands: [],
    result: {
      ok: true,
      next: "workspace",
      person: publicPerson(person),
      session_id: session.id,
      expires_at: session.expires_at,
      ...roleAccessFields(state, person),
    },
  };
}

function signInPlan(state, event, now) {
  const username = normalizeUsername(event.username);
  const ip = eventIp(event);
  const verdict = loginVerdict(failRowsFrom(state), username, ip, now);
  if (verdict.locked) {
    return refusal("login_throttled", {
      locked: true,
      reason: verdict.reason,
      retryAfterSeconds: verdict.retryAfterSeconds,
    });
  }
  const slowdownMs = verdict.slowdownMs ?? 0;
  const people = peopleFrom(state);
  const person =
    people.find((item) => normalizeUsername(item.username) === username) ?? null;
  const changes = {};
  const keys = [];
  if (event.verified !== true) {
    appendWrongPassword(state, changes, keys, { username, ip, person }, now);
    appendAudit(
      state,
      changes,
      keys,
      {
        userId: person?.id ?? null,
        role: person?.role ?? null,
        action: "auth.login_failed",
        resource: person?.id ?? null,
        detail: "Wrong username or password",
      },
      now,
    );
    return {
      changes,
      keys,
      commands: [],
      result: { ok: false, error: "invalid_credentials", slowdownMs },
    };
  }
  if (!person || !person.active) {
    appendAudit(
      state,
      changes,
      keys,
      {
        userId: person?.id ?? null,
        role: person?.role ?? null,
        action: "auth.login_failed",
        resource: person?.id ?? null,
        detail: "Sign-in refused",
      },
      now,
    );
    return {
      changes,
      keys,
      commands: [],
      result: { ok: false, error: "signed_out", slowdownMs },
    };
  }
  if (
    !Number.isFinite(Number(event.version)) ||
    Number(event.version) !== Number(person.version)
  ) {
    appendAudit(
      state,
      changes,
      keys,
      {
        userId: person.id,
        role: person.role,
        action: "auth.login_failed",
        resource: person.id,
        detail: "Sign-in version changed",
      },
      now,
    );
    return {
      changes,
      keys,
      commands: [],
      result: { ok: false, error: "login_stale", slowdownMs },
    };
  }
  const session = startSession(person, { now, version: event.version });
  putSession(changes, keys, session);
  clearUsernameFails(state, changes, keys, username);
  appendAudit(
    state,
    changes,
    keys,
    {
      userId: person.id,
      role: person.role,
      action: "auth.login",
      resource: person.id,
      detail: "Signed in",
    },
    now,
  );
  return {
    changes,
    keys,
    commands: [],
    result: {
      ok: true,
      next: person.must_change_password ? "change_password" : "workspace",
      person: publicPerson(person),
      session_id: session.id,
      expires_at: session.expires_at,
      slowdownMs,
      ...roleAccessFields(state, person),
    },
  };
}

// First-admin shared-password attempts share the login-fails store and audit
// trail with sign-in. A fixed username key holds the setup failures, and the
// same per-username lock, address rule and global slow-down apply.
const SETUP_FAIL_USERNAME = "__first_admin__";

function setupAttemptPlan(state, event, now) {
  const ip = eventIp(event);
  const username = SETUP_FAIL_USERNAME;
  const verdict = loginVerdict(failRowsFrom(state), username, ip, now);
  if (verdict.locked) {
    return refusal("login_throttled", {
      locked: true,
      reason: verdict.reason,
      retryAfterSeconds: verdict.retryAfterSeconds,
    });
  }
  const slowdownMs = verdict.slowdownMs ?? 0;
  const changes = {};
  const keys = [];
  if (event.verified !== true) {
    appendWrongPassword(state, changes, keys, { username, ip, person: null }, now);
    appendAudit(
      state,
      changes,
      keys,
      {
        userId: null,
        role: null,
        action: "auth.login_failed",
        resource: "first_admin",
        detail: "Wrong shared password",
      },
      now,
    );
    return {
      changes,
      keys,
      commands: [],
      result: { ok: false, error: "invalid_setup_password", slowdownMs },
    };
  }
  clearUsernameFails(state, changes, keys, username);
  return {
    changes,
    keys,
    commands: [],
    result: { ok: true, slowdownMs },
  };
}

function signOutPlan(state, event, now) {
  const sessionId = String(event.session_id ?? "");
  const key = `${SESSION_PREFIX}${sessionId}`;
  const session = sessionId ? state[key] : null;
  if (!session || session.revoked_at) {
    return {
      changes: {},
      keys: [],
      commands: [],
      result: { ok: true, changed: false },
    };
  }
  const person = state[`${PERSON_PREFIX}${session.user_id}`] ?? null;
  const ended = endSession(session, now);
  const changes = { [key]: ended };
  const keys = [key];
  appendAudit(
    state,
    changes,
    keys,
    {
      userId: session.user_id,
      role: person?.role ?? null,
      action: "auth.logout",
      resource: session.user_id,
      detail: "Signed out",
    },
    now,
  );
  const commands = [];
  let droppedSupervisionIds = [];
  const staffId = normalizeStaffId(person?.staff_id);
  if (staffId) {
    const dropped = applySupervisionDrop(state, { staffId, now, reason: "left" });
    mergeChanged(changes, keys, dropped);
    appendRemovalLog(state, changes, keys, dropped, now);
    commands.push(...dropped.commands);
    droppedSupervisionIds = dropped.affectedCallIds?.length ? [staffId] : [];
  }
  return {
    changes,
    keys,
    commands,
    result: {
      ok: true,
      changed: true,
      session: clone(ended),
      dropped_supervision_ids: droppedSupervisionIds,
    },
  };
}

function actorFor(state, sessionId) {
  const session = sessionId ? state[`${SESSION_PREFIX}${sessionId}`] ?? null : null;
  if (!session) return { session: null, actor: null };
  const actor = state[`${PERSON_PREFIX}${session.user_id}`] ?? null;
  return { session, actor };
}

function persistOutcome(state, outcome, changes, keys, now) {
  for (const person of outcome.people) putPerson(changes, keys, person);
  for (const session of outcome.sessions) putSession(changes, keys, session);
  appendAuditEvents(state, changes, keys, outcome.events, now);
  if (outcome.clearFailsUsername) {
    clearUsernameFails(state, changes, keys, outcome.clearFailsUsername);
  }
}

function managerFailure(outcome) {
  return refusal(outcome.error, outcome.extra ?? {});
}

function publicList(people) {
  return (people ?? []).map(publicPerson);
}

function applyManagerChange(state, event, now, change) {
  const { actor } = actorFor(state, event.session_id);
  const people = peopleFrom(state);
  const sessions = recordsWithPrefix(state, SESSION_PREFIX).map((entry) => entry.value);
  return { outcome: applyChange(people, sessions, change, actor, now, roleRecordsFrom(state)), actor };
}

function unlockPlan(state, event, now) {
  const sessionId = String(event.session_id ?? "");
  const key = `${SESSION_PREFIX}${sessionId}`;
  const session = sessionId ? state[key] ?? null : null;
  if (!session || session.revoked_at) return refusal("signed_out");
  const person = state[`${PERSON_PREFIX}${session.user_id}`] ?? null;
  if (!person || !person.active) return refusal("signed_out");
  const username = normalizeUsername(person.username);
  const ip = eventIp(event);
  const verdict = loginVerdict(failRowsFrom(state), username, ip, now);
  if (verdict.locked) {
    return refusal("login_throttled", {
      locked: true,
      reason: verdict.reason,
      retryAfterSeconds: verdict.retryAfterSeconds,
    });
  }
  const slowdownMs = verdict.slowdownMs ?? 0;
  const changes = {};
  const keys = [];
  if (event.verified !== true) {
    appendWrongPassword(state, changes, keys, { username, ip, person }, now);
    appendAudit(
      state,
      changes,
      keys,
      {
        userId: person.id,
        role: person.role,
        action: "auth.login_failed",
        resource: person.id,
        detail: "Wrong password",
      },
      now,
    );
    return {
      changes,
      keys,
      commands: [],
      result: { ok: false, error: "invalid_credentials", slowdownMs },
    };
  }
  const touched = touchSession(session, now, true);
  putSession(changes, keys, touched.session);
  clearUsernameFails(state, changes, keys, username);
  return {
    changes,
    keys,
    commands: [],
    result: {
      ok: true,
      changed: touched.changed,
      session: clone(touched.session),
      person: publicPerson(person),
      slowdownMs,
      ...roleAccessFields(state, person),
    },
  };
}

function changePasswordPlan(state, event, now) {
  const { session, actor } = actorFor(state, event.session_id);
  if (!session || !actor) return refusal("signed_out");
  if (!actor.active) return refusal("signed_out");
  if (!Number.isFinite(Number(event.version)) || Number(event.version) !== Number(actor.version)) {
    return refusal("login_stale");
  }
  const changes = {};
  const keys = [];
  let slowdownMs = 0;
  const username = normalizeUsername(actor.username);
  // A temporary first-sign-in password needs no current password. Later
  // changes verify it with the same wrong-password count and lock as sign-in.
  if (!actor.must_change_password) {
    const ip = eventIp(event);
    const verdict = loginVerdict(failRowsFrom(state), username, ip, now);
    if (verdict.locked) {
      return refusal("login_throttled", {
        locked: true,
        reason: verdict.reason,
        retryAfterSeconds: verdict.retryAfterSeconds,
      });
    }
    slowdownMs = verdict.slowdownMs ?? 0;
    if (event.verified !== true) {
      appendWrongPassword(state, changes, keys, { username, ip, person: actor }, now);
      appendAudit(
        state,
        changes,
        keys,
        {
          userId: actor.id,
          role: actor.role,
          action: "auth.login_failed",
          resource: actor.id,
          detail: "Wrong current password",
        },
        now,
      );
      return {
        changes,
        keys,
        commands: [],
        result: { ok: false, error: "invalid_credentials", slowdownMs },
      };
    }
    clearUsernameFails(state, changes, keys, username);
  }
  const outcome = applyChange(
    peopleFrom(state),
    recordsWithPrefix(state, SESSION_PREFIX).map((entry) => entry.value),
    {
      kind: "password_changed",
      person_id: actor.id,
      session_id: session.id,
      password_hash: event.password_hash,
      password_salt: event.password_salt,
    },
    actor,
    now,
    roleRecordsFrom(state),
  );
  if (!outcome.ok) return managerFailure(outcome);
  persistOutcome(state, outcome, changes, keys, now);
  const touched = touchSession(session, now, true);
  if (touched.changed) putSession(changes, keys, touched.session);
  const changed = outcome.people.find((person) => person.id === actor.id) ?? actor;
  return {
    changes,
    keys,
    commands: [],
    result: {
      ok: true,
      next: "workspace",
      person: publicPerson(changed),
      expires_at: touched.session.expires_at,
      session_id: touched.session.id,
      ...roleAccessFields(state, changed),
      slowdownMs,
    },
  };
}

function mergeChanged(changes, keys, found) {
  for (const [key, value] of Object.entries(found.changes ?? {})) {
    changes[key] = value;
    keys.push(key);
  }
  for (const key of found.keys ?? []) {
    if (!keys.includes(key)) keys.push(key);
  }
}

function appendRemovalLog(state, changes, keys, found, now) {
  for (const row of found.log ?? []) appendAudit(state, changes, keys, row, now);
}

function pushAccessCommand(person, outcome) {
  return {
    kind: "command",
    command: "pushAccess",
    params: {
      type: "pushAccess",
      version: person?.version ?? null,
      changed: person ? [person.id] : [],
      sessions: (outcome.sessions ?? []).map((session) => session.id).filter(Boolean),
    },
  };
}

function managerPlanPlan(kind, toChange) {
  return function plan(state, event, now) {
    const change = toChange(kind, event);
    const { outcome, actor } = applyManagerChange(state, event, now, change);
    if (!outcome.ok) return managerFailure(outcome);
    const changes = {};
    const keys = [];
    persistOutcome(state, outcome, changes, keys, now);
    const commands = [];
    const targetId = change.person_id ?? null;
    const target = targetId
      ? outcome.people.find((person) => person.id === targetId) ?? null
      : null;

    if (kind === "remove" || kind === "role") {
      commands.push(pushAccessCommand(target, outcome));
    }
    if (kind === "remove") {
      for (const staffId of outcome.removedStaffIds ?? []) {
        const found = applyStaffRemoval(state, { staffId, now });
        mergeChanged(changes, keys, found);
        appendRemovalLog(state, changes, keys, found, now);
        for (const callId of found.affectedCallIds) {
          appendAudit(
            state,
            changes,
            keys,
            {
              userId: actor?.id ?? null,
              role: actor?.role ?? null,
              action: "access.removed_from_call",
              resource: callId,
              detail: "Removed a person during a call",
            },
            now,
          );
        }
        // Call removal, supervision drop and the relay bye already came from
        // the transfers removal rule (applyStaffRemoval). pushAccess pushes the
        // page refresh for the user and role change.
        commands.push(...found.commands);
      }
    } else if (kind === "reset") {
      const staffIds = new Set(outcome.resetStaffIds ?? []);
      for (const staffId of staffIds) {
        const dropped = applySupervisionDrop({ ...state, ...changes }, { staffId, now });
        mergeChanged(changes, keys, dropped);
        appendRemovalLog(state, changes, keys, dropped, now);
        commands.push(...dropped.commands);
      }
      outcome.droppedSupervisionIds = [
        ...new Set([...(outcome.droppedSupervisionIds ?? []), ...staffIds]),
      ];
    } else if (kind === "role") {
      const before = targetId ? state[`${PERSON_PREFIX}${targetId}`] ?? null : null;
      const roles = roleRecordsFrom(state);
      const oldPermissions = permissionsForRole(roles, before?.role ?? target?.role);
      const newPermissions = permissionsForRole(roles, target?.role);
      const beforeRights = {
        listen: hasPermission(oldPermissions, "call:listen"),
        coach: hasPermission(oldPermissions, "call:coach"),
        join: hasPermission(oldPermissions, "call:join"),
      };
      const afterRights = {
        listen: hasPermission(newPermissions, "call:listen"),
        coach: hasPermission(newPermissions, "call:coach"),
        join: hasPermission(newPermissions, "call:join"),
      };
      const staffIds = new Set(outcome.droppedSupervisionIds ?? []);
      if (
        target?.staff_id &&
        ((beforeRights.listen && !afterRights.listen) ||
          (beforeRights.coach && !afterRights.coach) ||
          (beforeRights.join && !afterRights.join))
      ) {
        staffIds.add(target.staff_id);
      }
      for (const staffId of staffIds) {
        const dropped = applySupervisionDrop({ ...state, ...changes }, {
          staffId,
          now,
          rights: afterRights,
        });
        mergeChanged(changes, keys, dropped);
        appendRemovalLog(state, changes, keys, dropped, now);
        commands.push(...dropped.commands);
      }
      outcome.droppedSupervisionIds = [...staffIds];
      if (before && target) {
        const lostOwn =
          hasPermission(oldPermissions, "call:own") && !hasPermission(newPermissions, "call:own");
        const lostCallbacks =
          hasPermission(oldPermissions, "callbacks:work") &&
          !hasPermission(newPermissions, "callbacks:work");
        if (target.staff_id && (lostOwn || lostCallbacks)) {
          const dropped = applyOfferDrop({ ...state, ...changes }, {
            staffId: target.staff_id,
            now,
            stopCalls: lostOwn,
            stopCallbacks: true,
          });
          mergeChanged(changes, keys, dropped);
          commands.push(...dropped.commands);
        }
      }
    }
    const result = {
      ok: true,
      people: publicList(outcome.people),
      reset_staff_ids: outcome.resetStaffIds ?? [],
      removed_staff_ids: outcome.removedStaffIds ?? [],
      dropped_supervision_ids: outcome.droppedSupervisionIds ?? [],
    };
    return { changes, keys, commands, result };
  };
}

function profileManagerPlan(profileKind, toChange) {
  return function plan(state, event, now) {
    const { actor } = actorFor(state, event.session_id);
    const people = peopleFrom(state);
    const sessions = recordsWithPrefix(state, SESSION_PREFIX).map((entry) => entry.value);
    const baseChange = toChange(profileKind, event);
    const targetId = baseChange.person_id ?? null;
    const target = targetId ? people.find((person) => person.id === targetId) ?? null : null;
    let kind = profileKind;
    let change = { ...baseChange };
    if (profileKind === "role" && event.role === undefined) {
      kind = "lines";
      if (target) change.role = target.role;
    }
    const descriptor = planProfileChange(state, change, { kind, target });
    change.staff_id = descriptor.staffId;
    const outcome = applyChange(people, sessions, change, actor, now, roleRecordsFrom(state));
    if (!outcome.ok) return managerFailure(outcome);
    const built = buildProfileWrite(state, change, descriptor, { kind, target, now });
    if (!built.ok) return refusal(built.error);
    const changes = {};
    const keys = [];
    persistOutcome(state, outcome, changes, keys, now);
    const commands = [];
    const newTargetId = change.person_id ?? null;
    const newTarget = newTargetId
      ? outcome.people.find((person) => person.id === newTargetId) ?? null
      : null;
    if (profileKind === "role") commands.push(pushAccessCommand(newTarget, outcome));
    const oldStaff = target ? normalizeStaffId(target.staff_id) : null;
    if (oldStaff && oldStaff !== descriptor.staffId && profileKind !== "create") {
      const found = applyStaffRemoval(state, { staffId: oldStaff, now });
      mergeChanged(changes, keys, found);
      appendRemovalLog(state, changes, keys, found, now);
      for (const callId of found.affectedCallIds) {
        appendAudit(
          state,
          changes,
          keys,
          {
            userId: actor?.id ?? null,
            role: actor?.role ?? null,
            action: "access.removed_from_call",
            resource: callId,
            detail: "Changed a person's staff profile during a call",
          },
          now,
        );
      }
      commands.push(...found.commands);
    }
    if (built.profile) {
      const key = `agent:${built.profile.id}`;
      changes[key] = built.profile;
      if (!keys.includes(key)) keys.push(key);
    }
    if (profileKind === "role") {
      for (const staffId of outcome.droppedSupervisionIds ?? []) {
        const dropped = applySupervisionDrop(state, { staffId, now });
        mergeChanged(changes, keys, dropped);
        appendRemovalLog(state, changes, keys, dropped, now);
        commands.push(...dropped.commands);
      }
    }
    if (kind === "lines" || kind === "role") {
      const affected = [];
      if (built.profile && oldStaff === built.profile.id) {
        const oldSkills = state[`agent:${built.profile.id}`]?.skills;
        affected.push({
          staffId: built.profile.id,
          lostSkills: lostSkillNames(oldSkills, built.profile.skills),
        });
      }
      applyLineSkillEffects(state, changes, keys, commands, now, affected);
    }
    const result = {
      ok: true,
      people: publicList(outcome.people),
      reset_staff_ids: outcome.resetStaffIds ?? [],
      removed_staff_ids: outcome.removedStaffIds ?? [],
      dropped_supervision_ids: outcome.droppedSupervisionIds ?? [],
    };
    return { changes, keys, commands, result };
  };
}

const addPersonPlan = profileManagerPlan("create", (kind, event) => ({
  kind,
  username: event.username,
  display_name: event.display_name,
  role: event.role,
  staff_id: event.staff_id,
  profile: event.profile,
  takes_calls: event.takes_calls,
  line_ids: event.line_ids,
  password_hash: event.password_hash,
  password_salt: event.password_salt,
  ...(event.id !== undefined ? { id: event.id } : {}),
}));

const setRolePlan = profileManagerPlan("role", (kind, event) => ({
  kind,
  person_id: event.person_id,
  role: event.role,
  staff_id: event.staff_id,
  profile: event.profile,
  takes_calls: event.takes_calls,
  line_ids: event.line_ids,
}));

const resetPersonPlan = managerPlanPlan("reset", (kind, event) => ({
  kind,
  person_id: event.person_id,
  password_hash: event.password_hash,
  password_salt: event.password_salt,
}));

const removePersonPlan = managerPlanPlan("remove", (kind, event) => ({
  kind,
  person_id: event.person_id,
}));

const restorePersonPlan = profileManagerPlan("restore", (kind, event) => ({
  kind,
  person_id: event.person_id,
  ...(event.username !== undefined ? { username: event.username } : {}),
  ...(event.display_name !== undefined ? { display_name: event.display_name } : {}),
  ...(event.role !== undefined ? { role: event.role } : {}),
  ...(event.staff_id !== undefined ? { staff_id: event.staff_id } : {}),
  ...(event.profile !== undefined ? { profile: event.profile } : {}),
  ...(event.takes_calls !== undefined ? { takes_calls: event.takes_calls } : {}),
  ...(event.line_ids !== undefined ? { line_ids: event.line_ids } : {}),
  password_hash: event.password_hash,
  password_salt: event.password_salt,
}));

const renamePersonPlan = function renamePersonPlan(state, event, now) {
  const targetId = typeof event.person_id === "string" ? event.person_id : "";
  const target = targetId ? state[`${PERSON_PREFIX}${targetId}`] ?? null : null;
  if (!target) return refusal("not_found");
  if (!target.active) return refusal("already_removed");
  const expected = eventNumber(event.target_version);
  if (expected === null || Number(target.version) !== expected) return refusal("changed");
  const { actor } = actorFor(state, event.session_id);
  const people = peopleFrom(state);
  const sessions = recordsWithPrefix(state, SESSION_PREFIX).map((entry) => entry.value);
  const outcome = applyChange(
    people,
    sessions,
    {
      kind: "rename",
      person_id: targetId,
      ...(event.username !== undefined ? { username: event.username } : {}),
      ...(event.display_name !== undefined ? { display_name: event.display_name } : {}),
    },
    actor,
    now,
    roleRecordsFrom(state),
  );
  if (!outcome.ok) return managerFailure(outcome);
  const changes = {};
  const keys = [];
  persistOutcome(state, outcome, changes, keys, now);
  const updated = outcome.people.find((person) => person.id === targetId);
  if (updated?.staff_id) {
    const key = `agent:${updated.staff_id}`;
    const profile = state[key];
    if (profile && typeof profile === "object" && profile.kind !== "clinician") {
      changes[key] = {
        ...profile,
        display_name: updated.display_name,
        updated_at: isoAt(now),
      };
      if (!keys.includes(key)) keys.push(key);
    }
  }
  const commands = [pushAccessCommand(updated, outcome)];
  return {
    changes,
    keys,
    commands,
    result: { ok: true, people: publicList(outcome.people) },
  };
};

function lineStaffAllowedIds(state) {
  if (!personLoginEnabled()) return null;
  const roles = roleRecordsFrom(state);
  const ids = new Set();
  for (const person of peopleFrom(state)) {
    if (!person?.active) continue;
    const staffId = normalizeStaffId(person.staff_id);
    if (!staffId) continue;
    if (!roleTakesCalls(roleRecord(roles, person.role))) continue;
    const profile = state[`agent:${staffId}`];
    if (!profile || typeof profile !== "object" || profile.kind === "clinician") continue;
    ids.add(staffId);
  }
  return ids;
}

function skillNameList(skills) {
  return (Array.isArray(skills) ? skills : [])
    .map((entry) => (typeof entry === "string" ? entry : entry?.skill))
    .filter(Boolean);
}

function lostSkillNames(beforeSkills, afterSkills) {
  const next = new Set(skillNameList(afterSkills));
  return new Set(skillNameList(beforeSkills).filter((skill) => !next.has(skill)));
}

function lineNamesForAudit(state) {
  const rows = [];
  for (const [key, value] of Object.entries(state)) {
    if (!key.startsWith("queue:") || !value || typeof value !== "object") continue;
    const id = String(value.id ?? key.slice("queue:".length));
    const skill = String(value.skill ?? id);
    const name = String(value.name ?? id).trim() || id;
    rows.push({ skill, name });
  }
  return rows;
}

function lineIdsForStateSkills(state, skills) {
  const held = new Set(skillNameList(skills));
  const ids = [];
  for (const [key, value] of Object.entries(state)) {
    if (!key.startsWith("queue:") || !value || typeof value !== "object") continue;
    const id = String(value.id ?? key.slice("queue:".length));
    if (held.has(value.skill ?? id)) ids.push(id);
  }
  return ids.sort();
}

function applyLineSkillEffects(state, changes, keys, commands, now, affected) {
  const working = { ...state };
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete working[key];
    else working[key] = value;
  }
  const outcome = runEnginePlan(
    working,
    now,
    "lines.staffChanged",
    {},
    (engine) => {
      const released = [];
      for (const item of affected) {
        if (!item.lostSkills?.size) continue;
        for (const call of engine.snapshot({ view: false }).calls) {
          if (!call || typeof call !== "object") continue;
          if (call.connected_at) continue;
          if (!["queued", "agent_ringing"].includes(call.state)) continue;
          if (call.offered_agent_id !== item.staffId && call.agent_id !== item.staffId) continue;
          if (!call.skill || !item.lostSkills.has(call.skill)) continue;
          const result = engine.rejectQueued(item.staffId, call.id);
          released.push(...(result?.commands ?? []));
        }
      }
      return { ok: true, commands: released };
    },
    (engine) => offerWaitingCalls(engine, now),
  );
  for (const key of outcome.keys ?? []) {
    changes[key] = Object.prototype.hasOwnProperty.call(working, key) ? working[key] : null;
    if (!keys.includes(key)) keys.push(key);
  }
  commands.push(...(outcome.commands ?? []));
}

const staffLinesPlan = function staffLinesPlan(state, event, now) {
  const { actor } = actorFor(state, event.session_id);
  const rawUpdates = Array.isArray(event.updates) ? event.updates : [];
  if (rawUpdates.length === 0) return refusal("lines_required");
  const allowedIds = lineStaffAllowedIds(state);
  const changes = {};
  const keys = [];
  const lostByStaff = new Map();
  const auditRows = [];
  const allLines = lineNamesForAudit(state);
  let changed = 0;
  for (const update of rawUpdates) {
    const staffId = normalizeStaffId(update?.staff_id);
    if (!staffId) return refusal("not_found");
    if (allowedIds && !allowedIds.has(staffId)) return refusal("profile_not_found");
    const key = `agent:${staffId}`;
    const profile = state[key];
    if (!profile || typeof profile !== "object" || profile.kind === "clinician") {
      return refusal("profile_not_found");
    }
    if (update.started_line_ids !== undefined) {
      if (!Array.isArray(update.started_line_ids)) return refusal("lines_required");
      const startedCheck = parseLineIds(state, update.started_line_ids);
      if (!startedCheck.ok) return refusal("changed");
      const startedIds = [...new Set(startedCheck.items.map((item) => item.id))].sort();
      const savedIds = lineIdsForStateSkills(state, profile.skills);
      if (
        startedIds.length !== savedIds.length ||
        startedIds.some((id, index) => id !== savedIds[index])
      ) {
        return refusal("changed");
      }
    }
    if (!Array.isArray(update?.line_ids)) return refusal("lines_required");
    const lineCheck = parseLineIds(state, update.line_ids);
    if (!lineCheck.ok) return refusal(lineCheck.error);
    const nextSkills = skillsFromLines(lineCheck.items);
    const current = Array.isArray(profile.skills) ? profile.skills : [];
    const currentSkills = current.map((entry) => (typeof entry === "string" ? entry : entry?.skill));
    const nextNames = nextSkills.map((entry) => entry.skill);
    const same =
      currentSkills.length === nextNames.length &&
      nextNames.every((skill) => currentSkills.includes(skill));
    if (same) continue;
    const lost = lostByStaff.get(staffId) ?? new Set();
    for (const skill of lostSkillNames(profile.skills, nextSkills)) lost.add(skill);
    lostByStaff.set(staffId, lost);
    changes[key] = { ...profile, skills: nextSkills, updated_at: isoAt(now) };
    if (!keys.includes(key)) keys.push(key);
    const beforeSkills = new Set(currentSkills);
    const afterSkills = new Set(nextNames);
    const displayName =
      String(profile.display_name ?? profile.id ?? staffId).trim() || staffId;
    const added = allLines
      .filter((line) => afterSkills.has(line.skill) && !beforeSkills.has(line.skill))
      .map((line) => line.name);
    const removed = allLines
      .filter((line) => beforeSkills.has(line.skill) && !afterSkills.has(line.skill))
      .map((line) => line.name);
    const parts = [];
    if (added.length) {
      parts.push(`added ${added.map((name) => JSON.stringify(name)).join(", ")}`);
    }
    if (removed.length) {
      parts.push(`removed ${removed.map((name) => JSON.stringify(name)).join(", ")}`);
    }
    auditRows.push({
      userId: actor?.id ?? null,
      role: actor?.role ?? null,
      action: "lines.staff_changed",
      resource: null,
      detail: parts.length
        ? `Changed ${JSON.stringify(displayName)}'s lines: ${parts.join("; ")}`
        : "Changed who answers which line",
    });
    changed += 1;
  }
  const commands = [];
  if (changed > 0) {
    for (const entry of auditRows) appendAudit(state, changes, keys, entry, now);
    applyLineSkillEffects(
      state,
      changes,
      keys,
      commands,
      now,
      [...lostByStaff.entries()].map(([staffId, lostSkills]) => ({ staffId, lostSkills })),
    );
  }
  return { changes, keys, commands, result: { ok: true, changed } };
};

function touchSessionPlan(state, event, now) {
  const sessionId = String(event.session_id ?? "");
  const session = sessionId ? state[`${SESSION_PREFIX}${sessionId}`] ?? null : null;
  if (!session) return refusal("signed_out");
  if (session.revoked_at) return refusal("signed_out");
  const touched = touchSession(session, now, Boolean(event.force));
  if (!touched.changed) {
    return {
      changes: {},
      keys: [],
      commands: [],
      result: { ok: true, changed: false, session: clone(touched.session) },
    };
  }
  const key = `${SESSION_PREFIX}${session.id}`;
  return {
    changes: { [key]: touched.session },
    keys: [key],
    commands: [],
    result: { ok: true, changed: true, session: clone(touched.session) },
  };
}

export function peoplePlans() {
  return {
    "access.firstAdmin": firstAdminPlan,
    "access.setupAttempt": setupAttemptPlan,
    "access.signIn": signInPlan,
    "access.signOut": signOutPlan,
    "access.unlock": unlockPlan,
    "access.changePassword": changePasswordPlan,
    "access.addPerson": addPersonPlan,
    "access.setRole": setRolePlan,
    "access.resetPerson": resetPersonPlan,
    "access.removePerson": removePersonPlan,
    "access.restorePerson": restorePersonPlan,
    "access.renamePerson": renamePersonPlan,
    "lines.staffChanged": staffLinesPlan,
    "access.touchSession": touchSessionPlan,
    ...rolesPlans(),
  };
}

// ---------------------------------------------------------------------------
// Authorization: one rule per event type, and one wrapper around the plans.
// A person action always names its session; webhooks, the sound program and
// ticks name an internal actor instead. Every plan must have a rule or the
// wrapper refuses to be built (the table test fails on a new event).
// ---------------------------------------------------------------------------

export const ACCESS_RULES = Object.freeze({
  ...ROLE_ACCESS_RULES,
  "records.clear": { kind: "internal" },
  "access.firstAdmin": { kind: "public" },
  "access.setupAttempt": { kind: "public" },
  "access.signIn": { kind: "public" },
  "access.signOut": { kind: "person", action: "auth:sign_out", target: false },
  "access.unlock": { kind: "unlock" },
  "access.changePassword": { kind: "person", action: "auth:change_password", target: false },
  "access.touchSession": { kind: "person", action: "auth:change_password", target: false },
  "access.addPerson": { kind: "person", action: "users:manage", target: false },
  "access.setRole": { kind: "person", action: "users:manage", target: true },
  "access.resetPerson": { kind: "person", action: "users:manage", target: true },
  "access.removePerson": { kind: "person", action: "users:manage", target: true },
  "access.restorePerson": { kind: "person", action: "users:manage", target: true },
  "access.renamePerson": { kind: "person", action: "users:manage", target: true },
  "lines.staffChanged": { kind: "person", action: "lines:manage" },

  "call.tick": { kind: "internal" },
  "call.inboundInitiated": { kind: "internal" },
  "call.inboundAnswered": { kind: "internal" },
  "call.onAgentAnswered": { kind: "internal" },
  "call.speakEnded": { kind: "internal" },
  "call.gatherEnded": { kind: "internal" },
  "call.dtmfReceived": { kind: "internal" },
  "call.machineDetection": { kind: "internal" },
  "call.hangupReceived": { kind: "internal" },
  "call.hangupPossiblyOpen": { kind: "internal" },
  "call.hangupConfirmed": { kind: "internal" },
  "call.enqueueInbound": { kind: "person", action: "call:own" },
  "call.startInboundIvr": { kind: "internal" },
  "call.routeIvr": { kind: "internal" },
  "call.startOutbound": { kind: "person", action: "call:own", own: true, requiresAgentId: true },
  "call.answerQueued": { kind: "person", action: "call:own", own: true, requiresAgentId: true },
  "call.answerNotSaved": { kind: "internal" },
  "call.rejectQueued": { kind: "person", action: "call:own", own: true, requiresAgentId: true },
  "call.offerQueuedCalls": { kind: "internal" },
  "call.attachControlId": { kind: "internal" },
  "call.noteCallerSpeechStarted": { kind: "internal" },
  "call.noteCallerSpeechEnded": { kind: "internal" },
  "call.acceptAgentLeg": { kind: "either", action: "call:own", own: true },
  "call.expireAcceptance": { kind: "internal" },
  "call.onCustomerAnswered": { kind: "internal" },
  "call.onConsultAnswered": { kind: "internal" },
  "call.onBridged": { kind: "internal" },
  "call.recordConference": { kind: "internal" },
  "call.onStreamStarted": { kind: "internal" },
  "call.onStreamStartAccepted": { kind: "internal" },
  "call.startRingStream": { kind: "internal" },
  "call.onRelayTelnyxConnected": { kind: "internal" },
  "call.browserStreamFailed": { kind: "internal" },
  "call.softphoneReturnCaller": { kind: "internal" },
  "call.onRelayTelnyxLost": { kind: "internal" },
  "call.onStaffLost": { kind: "internal" },
  "call.onStaffConnected": { kind: "internal" },
  "call.expireSoftphone": { kind: "internal" },
  "call.pendingSoftphoneStreamTimeouts": { kind: "internal" },
  "call.pendingStaffReconnectChecks": { kind: "internal" },
  "call.deferStaffReconnect": { kind: "internal" },
  "call.setBrowserPresence": { kind: "internal" },
  "call.clearBrowserPresence": { kind: "internal" },
  "call.setPresenceGraceUntil": { kind: "internal" },
  "call.unknown": { kind: "person", action: "call:own", own: true },
  "call.hold": { kind: "person", action: "call:own", own: true },
  "call.unhold": { kind: "person", action: "call:own", own: true },
  "call.mute": { kind: "person", action: "call:own", own: true },
  "call.confirmControl": { kind: "internal" },
  "call.commandFailed": { kind: "internal" },
  "call.transferResult": { kind: "internal" },
  "call.relayFailed": { kind: "internal" },
  "call.sendDtmf": { kind: "person", action: "call:own", own: true },
  "call.coldTransfer": { kind: "either", action: "call:transfer", own: true },
  "call.warmTransferStart": { kind: "either", action: "call:transfer", own: true },
  "call.warmTransferCancel": { kind: "either", action: "call:transfer", own: true },
  "call.warmTransferComplete": { kind: "either", action: "call:transfer", own: true },
  "call.completeColdTransfer": { kind: "either", action: "call:transfer", own: true },
  "call.cancelColdTransfer": { kind: "either", action: "call:transfer", own: true },
  "call.cleanupTransferredLegs": { kind: "internal" },
  "call.reconcileCall": { kind: "internal" },
  "call.tickQueues": { kind: "internal" },
  "call.refreshQueuePositions": { kind: "internal" },
  "call.hangup": { kind: "person", action: "call:own", own: true },
  "call.recordingResult": { kind: "internal" },
  "call.recordingError": { kind: "internal" },
  "recording.pause": { kind: "either", action: "recording:control", own: true },
  "recording.resume": { kind: "either", action: "recording:control", own: true },
  "call.failCall": { kind: "internal" },
  "call.dialFailed": { kind: "internal" },
  "call.ringStreamRefused": { kind: "internal" },
  "call.dispose": { kind: "person", action: "outcome:own", own: true },
  "call.createCallback": { kind: "either", action: "callbacks:work", own: true },
  "call.createCallbackFromCall": {
    kind: "either",
    action: "callbacks:work",
    own: true,
    callbackOwn: true,
  },
  "call.startCallback": {
    kind: "either",
    action: "callbacks:work",
    own: true,
    requiresAgentId: true,
  },
  "call.cancelCallback": {
    kind: "either",
    action: "callbacks:work",
    own: true,
    callbackOwn: true,
  },
  "call.completeCallback": {
    kind: "either",
    action: "callbacks:work",
    own: true,
    callbackOwn: true,
  },
  "call.findCallByControlId": { kind: "internal" },
  "call.markLegControl": { kind: "internal" },
  "call.setAgentStatus": {
    kind: "either",
    action: "agent:own",
    own: true,
    requiresAgentId: true,
  },
  "call.setAgentEndpoint": {
    kind: "either",
    action: "agent:own",
    own: true,
    requiresAgentId: true,
  },
  "call.clearAgentEndpoint": {
    kind: "either",
    action: "agent:own",
    own: true,
    requiresAgentId: true,
  },
  "call.upsertAgent": { kind: "person", action: "settings:write" },
  "call.upsertQueue": { kind: "person", action: "lines:manage" },
  "call.upsertRoute": { kind: "person", action: "routing:write" },
  "call.removeRoute": { kind: "person", action: "routing:write" },
  "call.setDispositions": { kind: "person", action: "settings:write" },
  "call.updateSettings": { kind: "either", action: "settings:write" },
  "call.getAgent": {
    kind: "either",
    action: "agent:own",
    own: true,
    requiresAgentId: true,
  },
  "relay.event": { kind: "internal" },
  "webhook.voice": { kind: "internal" },
  "history.written": { kind: "internal" },
  "app.bootstrap": { kind: "internal" },
  "agent.status": {
    kind: "either",
    action: "agent:own",
    own: true,
    requiresAgentId: true,
  },
  "draft.save": { kind: "person", action: "call:own", own: true, requiresAgentId: true },
  "draft.delete": { kind: "person", action: "call:own", own: true, requiresAgentId: true },
  "app.presence": {
    kind: "person",
    action: "agent:own",
    own: true,
    requiresAgentId: true,
  },
  "recording.settings": { kind: "either", action: "settings:write" },
  "settings.routing": { kind: "person", action: "routing:write" },
  "settings.telnyx": { kind: "person", action: "settings:write" },
  "settings.branding": { kind: "person", action: "settings:write" },
  "menu.saveDraft": { kind: "person", action: "routing:write" },
  "menu.discardDraft": { kind: "person", action: "routing:write" },
  "menu.publish": { kind: "person", action: "routing:write" },
  "menu.putBack": { kind: "person", action: "routing:write" },
  "callbacks:claim": {
    kind: "person",
    action: "callbacks:work",
    own: true,
    requiresAgentId: true,
    callbackOwn: true,
    callbackLine: true,
  },
  "callbacks:decline": {
    kind: "person",
    action: "callbacks:work",
    own: true,
    requiresAgentId: true,
    callbackOwn: true,
    callbackLine: true,
  },
  "callbacks:reopen": {
    kind: "person",
    action: "callbacks:work",
    own: true,
    callbackOwn: true,
    callbackLine: true,
  },
  "callbacks:close": {
    kind: "person",
    action: "callbacks:work",
    own: true,
    callbackOwn: true,
    callbackLine: true,
  },
  "callbacks:create": { kind: "person", action: "callbacks:work", own: true, callbackLine: true },
  "callbacks:retry": {
    kind: "person",
    action: "callbacks:work",
    own: true,
    requiresAgentId: true,
    callbackOwn: true,
    callbackLine: true,
  },
  "lines:save_settings": { kind: "person", action: "lines:manage" },
  "app.retention": { kind: "internal" },
  "app.retention.drafts": { kind: "internal" },

  "transfer.start": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.bringIn": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.answer": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.decline": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.cancel": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.bringEveryoneIn": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.sendNow": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.goBack": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.back": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.take": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.leave": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.hangUp": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.saveOutcome": { kind: "person", action: "call:transfer", own: true, requiresAgentId: true, transfer: true },
  "transfer.targetConnected": { kind: "internal" },
  "transfer.offerExpired": { kind: "internal" },
  "transfer.outsideEvent": { kind: "internal" },
  "transfer.outsideTimer": { kind: "internal" },
  "transfer.lineAnswer": { kind: "internal" },
  "transfer.userLive": { kind: "internal" },
  "transfer.confirmTimeout": { kind: "internal" },
  "transfer.participantLost": { kind: "internal" },
  "supervision.start": { kind: "person", action: "call:listen", staffActor: true },
  "supervision.mode": {
    kind: "person",
    action: "call:listen",
    modeAction: true,
    staffActor: true,
  },
  "supervision.stop": { kind: "person", action: null, signedIn: true, staffActor: true },
  "supervision.reap": { kind: "internal" },
  "supervision.reconcile": { kind: "internal" },
  "transfer.participantBack": { kind: "internal" },
  "transfer.callerEnded": { kind: "internal" },
  "transfer.tick": { kind: "internal" },
  "transfer.reap": { kind: "internal" },
  "transfer.enqueueLine": { kind: "either", action: "call:transfer" },
});

const VALID_RULE_KINDS = new Set(["public", "internal", "person", "either", "unlock"]);

function deny(reason, extra = {}) {
  return { ok: false, allow: false, allowed: false, denied: true, reason, ...extra };
}

function allowAuth(extra = {}) {
  return { ok: true, allow: true, allowed: true, denied: false, ...extra };
}

function isInternalEvent(event) {
  const actor = event?.actor;
  return (
    event?.internal === true ||
    actor === "internal" ||
    actor?.internal === true ||
    actor?.type === "internal" ||
    actor?.kind === "internal"
  );
}

function eventSessionId(event) {
  if (typeof event?.session_id === "string" && event.session_id) return event.session_id;
  if (typeof event?.by?.sessionId === "string" && event.by.sessionId) return event.by.sessionId;
  const actor = event?.actor;
  if (actor && typeof actor === "object") {
    if (typeof actor.session_id === "string" && actor.session_id) return actor.session_id;
    if (typeof actor.sessionId === "string" && actor.sessionId) return actor.sessionId;
  }
  return null;
}

function eventAgentId(event) {
  const candidates = [
    event?.agentId,
    event?.agent_id,
    event?.input?.agentId,
    event?.input?.agent_id,
  ];
  for (const value of candidates) {
    if (typeof value === "string" && value) return value;
  }
  return null;
}

function eventNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function staffStateFromState(state, staffId) {
  if (!staffId) return null;
  const override = state[`access:staff:${staffId}`];
  if (override && typeof override === "object") {
    const liveCall = Boolean(override.liveCall ?? override.on_call);
    const wrapUp = Boolean(override.wrapUp);
    return {
      status: override.status || "Away",
      offered: Boolean(override.offered),
      liveCall,
      wrapUp,
      finishingCall: Boolean(override.finishingCall ?? (liveCall || wrapUp)),
      on_call: override.on_call ?? (liveCall ? "inbound" : null),
    };
  }
  const agent = state[`agent:${staffId}`] ?? null;
  if (!agent) return null;
  let offered = false;
  let liveCall = false;
  let wrapUp = false;
  for (const [key, call] of Object.entries(state)) {
    if (!key.startsWith("call:") || !call || typeof call !== "object") continue;
    const mine =
      call.agent_id === staffId || (call.state === "queued" && call.offered_agent_id === staffId);
    if (!mine) continue;
    if (call.state === "agent_ringing") offered = true;
    if (
      ["initiating", "agent_ringing", "agent_answered", "customer_dialing", "bridged", "held", "transferring"].includes(
        call.state,
      )
    ) {
      liveCall = true;
    }
    if (call.state === "agent_answered") offered = true;
    if (
      ["ended", "transferred"].includes(call.state) &&
      !call.disposition &&
      (call.state === "transferred" || Boolean(call.connected_at))
    ) {
      wrapUp = true;
    }
  }
  return {
    status: agent.status || "Away",
    offered,
    liveCall,
    wrapUp,
    finishingCall: liveCall || wrapUp,
    on_call: liveCall ? "inbound" : null,
  };
}

// Which staff member may send a transfer event: the owner starts, brings in,
// cancels, sends now, goes back or hangs up; the asked colleague answers,
// declines, takes or leaves; anyone with a live part (or a joining/asked
// colleague) may leave; only a part's own person saves its outcome.
function transferStaffAllowed(state, event, staffId) {
  const callId = typeof event?.callId === "string" ? event.callId : null;
  const call = callId ? state[`call:${callId}`] : null;
  if (!call || typeof call !== "object") return "not_own";
  const tr = call.transfer && typeof call.transfer === "object" ? call.transfer : null;
  const asked = Boolean(
    tr &&
      tr.target?.kind === "agent" &&
      (tr.to === staffId || tr.target?.id === staffId),
  );
  const owner = call.agent_id === staffId;
  switch (event?.type) {
    case "transfer.start":
    case "transfer.bringIn":
    case "transfer.cancel":
    case "transfer.bringEveryoneIn":
    case "transfer.sendNow":
    case "transfer.goBack":
    case "transfer.hangUp":
      return owner ? null : "not_own";
    case "transfer.back": {
      if (owner) return null;
      if (call.owner_lost_at == null) return "not_own";
      if (tr && tr.from === staffId) return null;
      const candidates = Array.isArray(call.owner_lost_candidates)
        ? call.owner_lost_candidates
        : [];
      return candidates.some((entry) => (entry?.agentId ?? entry?.id) === staffId)
        ? null
        : "not_own";
    }
    case "transfer.answer":
    case "transfer.decline":
    case "transfer.take":
      return asked ? null : "not_own";
    case "transfer.leave": {
      const openPart =
        Array.isArray(call.parts) &&
        call.parts.some(
          (part) =>
            part &&
            part.agent_id === staffId &&
            part.ended_at == null &&
            part.role !== "joined_out_loud",
        );
      const joiningTarget = Boolean(call.joining && call.joining.agentId === staffId);
      const joiningOwner = Boolean(call.joining && call.agent_id === staffId);
      const askedLeaving = Boolean(
        asked && tr && ["offering", "accepting", "consulting"].includes(tr.state),
      );
      return openPart || joiningTarget || joiningOwner || askedLeaving ? null : "not_own";
    }
    case "transfer.saveOutcome": {
      const partId = typeof event?.partId === "string" ? event.partId : null;
      const part =
        partId && Array.isArray(call.parts)
          ? call.parts.find((row) => row && row.id === partId)
          : null;
      return part && part.agent_id === staffId ? null : "not_own";
    }
    default:
      return "not_own";
  }
}

// Callbacks belong to the line they came from: the signed-in staff member
// must exist and carry that line's skill. The line comes from the callback
// record or the line named for a new callback.
function callbackOfferIsLive(callback, now) {
  if (!callback?.offered_agent_id) return false;
  const until = Date.parse(String(callback.offer_expires_at ?? ""));
  return !Number.isFinite(until) || until > Number(now);
}

function callbackStaffAllowed(state, event, staffId) {
  const callbackId = typeof event?.callbackId === "string" ? event.callbackId : null;
  const callback = callbackId ? state[`callback:${callbackId}`] : null;
  if (!callbackId && event?.type !== "callbacks:create") {
    return "not_own";
  }
  if (callbackId && (!callback || typeof callback !== "object")) return "not_own";
  let lineId = callback?.queue_id ?? callback?.line_id ?? null;
  if (!lineId && event?.type === "callbacks:create") {
    lineId =
      typeof event?.lineId === "string" && event.lineId
        ? event.lineId
        : typeof event?.queueId === "string" && event.queueId
          ? event.queueId
          : null;
  }
  if (!lineId) return "not_own";
  const line = state[`queue:${lineId}`];
  if (!line || typeof line !== "object") return "not_own";
  const skill = callback?.skill ?? line.skill ?? null;
  const agent = state[`agent:${staffId}`] ?? null;
  if (!agent || typeof agent !== "object") return "not_own";
  if (!skill || !agentHasSkill(agent, skill)) return "not_own";
  return null;
}

// Sign-in off still runs the old signed-in staff rules for agent viewers and
// transfer involvement. The route stamps legacy_viewer from the verified
// viewer; sessionless events without it keep the legacy admin path.
function legacyOwnAllowed(state, rule, event, legacy, now = Date.now()) {
  if (!rule.own || !legacy) return null;
  const type = typeof event?.type === "string" ? event.type : "";
  const callId = typeof event?.callId === "string" ? event.callId : null;
  if (rule.transfer) {
    const actingId = eventAgentId(event) || legacy.agentId || null;
    const call = callId ? state[`call:${callId}`] : null;
    if (!actingId || !call || typeof call !== "object" || !transferInvolved(call, actingId)) {
      return "not_own_forbidden";
    }
    return null;
  }
  const legacyPermissions = Array.isArray(legacy.permissions)
    ? legacy.permissions
    : permissionsForRole([], legacy.role);
  if (!ownOnlyPermissions(legacyPermissions)) return null;
  const agentId = typeof legacy.agentId === "string" ? legacy.agentId : null;
  if (type === "draft.save" || type === "draft.delete") {
    const call = callId
      ? state[`call:${callId}`] ?? state[`history:${callId}`]?.call ?? null
      : null;
    if (call) {
      const own = call.agent_id === agentId || call.offered_agent_id === agentId;
      if (!own) return "not_own";
    }
    return null;
  }
  if (type.startsWith("callbacks:")) {
    const callbackId = typeof event?.callbackId === "string" ? event.callbackId : null;
    const callback = callbackId ? state[`callback:${callbackId}`] : null;
    if (callback) {
      if (callback.agent_id && callback.agent_id !== agentId) return "not_own";
      if (
        callbackOfferIsLive(callback, now) &&
        callback.offered_agent_id !== agentId
      ) {
        return "not_own";
      }
    }
    return null;
  }
  if (type === "call.answerQueued" || type === "call.rejectQueued") {
    const call = callId ? state[`call:${callId}`] : null;
    if (call && call.offered_agent_id && call.offered_agent_id !== agentId) return "not_own";
    return null;
  }
  if (callId) {
    const call = state[`call:${callId}`];
    if (call && typeof call === "object") {
      const owns = call.agent_id === agentId || call.offered_agent_id === agentId;
      if (!owns) return "not_own";
    }
  }
  return null;
}

function ownStaffAllowed(state, rule, event, actor, staffId, now = Date.now()) {
  if (rule.requiresAgentId) {
    const explicit = eventAgentId(event);
    if (!explicit || explicit !== staffId) return "not_own";
  } else {
    const explicit = eventAgentId(event);
    if (explicit && explicit !== staffId) return "not_own";
  }
  const callId = typeof event?.callId === "string" ? event.callId : null;
  if (rule.transfer) {
    const call = callId ? state[`call:${callId}`] : null;
    if (!call || typeof call !== "object") return "not_own";
    if (!transferInvolved(call, staffId)) return "not_own_forbidden";
    const reason = transferStaffAllowed(state, event, staffId);
    if (reason) return reason;
    return null;
  }
  if (rule.callbackLine) {
    const reason = callbackStaffAllowed(state, event, staffId);
    if (reason) return reason;
  } else if (callId) {
    const call = state[`call:${callId}`];
    if (call && typeof call === "object") {
      const owner =
        call.agent_id ??
        (call.state === "queued" || call.state === "agent_ringing"
          ? call.offered_agent_id
          : null);
      if (owner && owner !== staffId) return "not_own";
    }
  }
  if (rule.callbackOwn && actor && ownOnlyPermissions(actor.permissions ?? [])) {
    const callbackId = typeof event?.callbackId === "string" ? event.callbackId : null;
    const callback = callbackId ? state[`callback:${callbackId}`] : null;
    if (callback && callback.agent_id && callback.agent_id !== staffId) return "not_own";
    if (
      callback &&
      callbackOfferIsLive(callback, now) &&
      callback.offered_agent_id !== staffId
    ) {
      return "not_own";
    }
    const call = callId ? state[`call:${callId}`] : null;
    if (call) {
      const owns =
        call.agent_id === staffId ||
        call.offered_agent_id === staffId ||
        call.state === "queued";
      if (!owns) return "not_own";
    }
  }
  return null;
}

function checkRoleTargetVersion(state, event) {
  const roleId = typeof event?.role_id === "string" && event.role_id ? event.role_id : null;
  if (!roleId) return "not_found";
  const record = roleRecord(roleRecordsFrom(state), roleId);
  if (!record) return "not_found";
  const raw =
    event?.target_version !== undefined && event?.target_version !== null
      ? event.target_version
      : event?.role_version;
  const expected = eventNumber(raw);
  if (expected === null || Number(record.version ?? 0) !== expected) return "changed";
  return null;
}

function checkTargetVersion(state, event) {
  const hasTarget = event?.target_version !== undefined && event?.target_version !== null;
  if (!hasTarget) return null;
  const targetId =
    typeof event.person_id === "string" && event.person_id ? event.person_id : null;
  const target = targetId ? state[`${PERSON_PREFIX}${targetId}`] : null;
  if (!target) return "changed";
  const expected = eventNumber(event.target_version);
  if (expected === null || Number(target.version) !== expected) return "changed";
  return null;
}

const SUPERVISION_MODE_RIGHTS = Object.freeze({
  listen: "call:listen",
  coach: "call:coach",
  join: "call:join",
});

export function authorize(state, event, now, rules = ACCESS_RULES) {
  const type = typeof event?.type === "string" ? event.type : "";
  const rule = type && Object.hasOwn(rules, type) ? rules[type] : null;
  if (!rule) return deny("no_rule");
  if (!VALID_RULE_KINDS.has(rule.kind)) return deny("no_rule");

  if (rule.kind === "public") {
    return allowAuth({ actor: { type: "public", public: true, internal: false } });
  }

  const internal = isInternalEvent(event);
  if (rule.kind === "internal") {
    if (!internal) return deny("internal_only");
    return allowAuth({ actor: { type: "internal", internal: true } });
  }
  if (rule.kind === "either" && internal) {
    return allowAuth({ actor: { type: "internal", internal: true } });
  }
  if (rule.kind === "person" && internal) {
    return deny("signed_out");
  }

  const sessionId = eventSessionId(event);
  if (!sessionId) {
    if (event?.by && !event.by.sessionId && !personLoginEnabled()) {
      const legacy =
        event?.legacy_viewer && typeof event.legacy_viewer === "object"
          ? event.legacy_viewer
          : null;
      const actor = {
        type: "legacy",
        internal: false,
        person_id: event.by.personId ?? null,
        role: legacy?.role ?? "admin",
        permissions: legacy
          ? Array.isArray(legacy.permissions)
            ? legacy.permissions
            : permissionsForRole([], legacy.role)
          : permissionsForRole([], "admin"),
      };
      const legacyReason = legacyOwnAllowed(state, rule, event, legacy, now);
      if (legacyReason === "not_own_forbidden") {
        return deny("not_own", { forbidden: true, legacy_denied: true });
      }
      if (legacyReason) return deny(legacyReason, { legacy_denied: true });
      return allowAuth({ actor });
    }
    return deny("signed_out");
  }
  const session = state[`${SESSION_PREFIX}${sessionId}`] ?? null;
  if (!session) return deny("signed_out");
  const person = state[`${PERSON_PREFIX}${session.user_id}`] ?? null;
  if (!person || !person.active) return deny("signed_out");
  if (event?.by?.personId && event.by.personId !== person.id) return deny("not_own");

  const actorVersionValue =
    event?.actor_version !== undefined && event?.actor_version !== null
      ? event.actor_version
      : rule.target
        ? null
        : event?.person_version;
  if (actorVersionValue !== undefined && actorVersionValue !== null) {
    const expected = eventNumber(actorVersionValue);
    if (expected === null || Number(person.version) !== expected) return deny("changed");
  }
  if (rule.target === "role") {
    const roleReason = checkRoleTargetVersion(state, event);
    if (roleReason) return deny(roleReason);
  } else {
    let targetVersionValue = event?.target_version;
    if (
      (targetVersionValue === undefined || targetVersionValue === null) &&
      rule.target &&
      event?.person_version !== undefined &&
      event?.person_version !== null
    ) {
      targetVersionValue = event.person_version;
    }
    if (targetVersionValue !== undefined && targetVersionValue !== null) {
      const targetReason = checkTargetVersion(state, {
        ...event,
        target_version: targetVersionValue,
      });
      if (targetReason) return deny(targetReason);
    }
  }

  const staff = staffStateFromState(state, person.staff_id);
  const roles = roleRecordsFrom(state);
  const permissions = permissionsForRole(roles, person.role);
  const actor = {
    type: "person",
    internal: false,
    person_id: person.id,
    session_id: session.id,
    role: person.role,
    permissions,
    staff_id: person.staff_id ?? null,
    version: person.version,
  };

  if (rule.kind === "unlock") {
    if (session.revoked_at) return deny("revoked");
    const expires = Date.parse(session.expires_at);
    if (!Number.isFinite(expires) || expires <= now) return deny("expired");
    return allowAuth({ actor, person, session, staff });
  }

  let action = rule.action ?? "call:own";
  if (rule.modeAction) {
    const mode = typeof event?.mode === "string" ? event.mode : "";
    const right = Object.hasOwn(SUPERVISION_MODE_RIGHTS, mode)
      ? SUPERVISION_MODE_RIGHTS[mode]
      : null;
    if (!right) return deny("not_allowed", { forbidden: true });
    action = right;
  }
  const access = rule.signedIn
    ? checkAccess(person, session, "auth:sign_out", now, staff, permissions)
    : checkAccess(person, session, action, now, staff, permissions);
  if (!access.allow) return deny(access.reason);

  if (rule.staffActor) {
    const staffId =
      typeof person.staff_id === "string" && person.staff_id.trim()
        ? person.staff_id.trim()
        : null;
    if (!staffId) return deny("staff_link_required");
    const claimed =
      typeof event?.supervisorId === "string" && event.supervisorId.trim()
        ? event.supervisorId.trim()
        : typeof event?.actorId === "string" && event.actorId.trim()
          ? event.actorId.trim()
          : null;
    if (claimed !== staffId) return deny("not_own", { forbidden: true });
  }

  if (rule.own) {
    const staffId =
      typeof person.staff_id === "string" && person.staff_id.trim()
        ? person.staff_id.trim()
        : null;
    if (!staffId) return deny("staff_link_required");
    const ownReason = ownStaffAllowed(state, rule, event, actor, staffId, now);
    if (ownReason === "not_own_forbidden") return deny("not_own", { forbidden: true });
    if (ownReason) return deny(ownReason);
  }

  return allowAuth({ actor, person, session, staff });
}

export function guardedPlans(plans, rules = ACCESS_RULES, options = {}) {
  if (!plans || typeof plans !== "object" || Array.isArray(plans)) {
    throw new TypeError("plans must be an object of event type to plan");
  }
  for (const type of Object.keys(plans)) {
    if (typeof plans[type] !== "function") {
      throw new TypeError(`plan for ${type} must be a function`);
    }
    if (!Object.hasOwn(rules, type)) {
      const error = new Error(`missing access rule for ${type}`);
      error.code = "ACCESS_RULE_MISSING";
      throw error;
    }
  }
  const legacyWhenOff = options?.legacyWhenOff === true;
  const guarded = {};
  for (const [type, plan] of Object.entries(plans)) {
    guarded[type] = function guardedPlan(state, event, now) {
      const auth = authorize(state, event, now, rules);
      const legacyAllowed =
        !auth.allow &&
        legacyWhenOff &&
        !personLoginEnabled() &&
        !eventSessionId(event) &&
        !event?.by?.sessionId &&
        auth.legacy_denied !== true;
      if (!auth.allow && !legacyAllowed) {
        const result = { ok: false, denied: true, reason: auth.reason };
        if (auth.forbidden === true) result.forbidden = true;
        return {
          changes: {},
          keys: [],
          commands: [],
          result,
        };
      }
      return plan(state, event, now);
    };
  }
  return guarded;
}
