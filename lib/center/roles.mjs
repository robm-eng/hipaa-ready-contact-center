// Pure Center plans for role records: create, change, put back and delete.
// No storage, network, clock or Date.now() here: Center passes now and saves
// the returned changes and command specs in the same turn. Role records are
// the source of truth for permissions; a missing record means the starting
// role is in effect.
import {
  STARTING_ROLES,
  STARTING_ROLE_IDS,
  NON_CHOICE_PERMISSIONS,
  roleRecord,
  roleRecordsFrom,
  permissionsForRole,
  validateRolePermissions,
  validateRoleName,
  roleNameToken,
  permissionDiff,
  hasPermission,
  lostSupervisionActions,
} from "../roles.mjs";
import { applySupervisionDrop } from "./access-removal.mjs";
import { removeStaffFromCall } from "../transfers.mjs";
import { captureEngineRecords, engineFromCallRecords } from "./engine-turn.mjs";
import { toCommandSpec } from "./lines.mjs";
import { runTransferCommands } from "./transfers.mjs";

const ROLE_PREFIX = "role:";
const PERSON_PREFIX = "person:";
const LEGACY_AUDIT_PREFIX = "access:audit:";
const AUDIT_HISTORY_PREFIX = "history:audit:";
const SEQ_KEY = "access:seq";
const SEQ_WIDTH = 6;
const ROLE_ID_PATTERN = /^[a-z][a-z0-9_-]{1,39}$/;

const clone = (value) => (value === undefined ? undefined : JSON.parse(JSON.stringify(value)));
const isoAt = (now) => new Date(now).toISOString();

function recordsWithPrefix(state, prefix) {
  return Object.keys(state)
    .filter((key) => key.startsWith(prefix))
    .sort()
    .map((key) => ({ key, value: state[key] }));
}

function peopleFrom(state) {
  return recordsWithPrefix(state, PERSON_PREFIX).map((entry) => entry.value);
}

function maxSeqIn(keys, prefixes) {
  let max = 0;
  for (const key of keys) {
    for (const prefix of prefixes) {
      if (!key.startsWith(prefix)) continue;
      const value = Number(key.slice(prefix.length));
      if (Number.isInteger(value) && value > max) max = value;
    }
  }
  return max;
}

function nextAuditSeq(state, changes, keys) {
  const stored = changes[SEQ_KEY] ?? state[SEQ_KEY];
  let row;
  if (stored && typeof stored === "object") {
    row = { ...stored };
    const known = [...Object.keys(state), ...keys];
    if (!Number.isSafeInteger(row.fail) || row.fail < 0) row.fail = maxSeqIn(known, ["access:fail:"]);
    if (!Number.isSafeInteger(row.audit) || row.audit < 0) {
      row.audit = maxSeqIn(known, [LEGACY_AUDIT_PREFIX, AUDIT_HISTORY_PREFIX]);
    }
  } else {
    const known = [...Object.keys(state), ...keys];
    row = {
      fail: maxSeqIn(known, ["access:fail:"]),
      audit: maxSeqIn(known, [LEGACY_AUDIT_PREFIX, AUDIT_HISTORY_PREFIX]),
    };
  }
  row.audit += 1;
  changes[SEQ_KEY] = row;
  if (!keys.includes(SEQ_KEY)) keys.push(SEQ_KEY);
  return row.audit;
}

function appendAudit(state, changes, keys, actor, action, resource, detail, now) {
  const seq = nextAuditSeq(state, changes, keys);
  const padded = String(seq).padStart(SEQ_WIDTH, "0");
  const key = `${AUDIT_HISTORY_PREFIX}${padded}`;
  changes[key] = {
    id: `audit:${padded}`,
    kind: "audit",
    finishedAt: now,
    audit: {
      userId: actor?.id ?? null,
      role: actor?.role ?? null,
      action,
      resource: resource ?? null,
      detail: detail ?? "",
      at: isoAt(now),
    },
  };
  keys.push(key);
  return key;
}

function actorFor(state, sessionId) {
  const session = sessionId ? state[`session:${sessionId}`] ?? null : null;
  if (!session) return null;
  return state[`${PERSON_PREFIX}${session.user_id}`] ?? null;
}

function refusal(error, extra = {}) {
  return {
    changes: {},
    keys: [],
    commands: [],
    result: { ok: false, error, ...extra },
  };
}

// All roles in display order: the three starting roles (merged with any saved
// record; admin stays locked to every permission) then custom roles.
export function listRoleRecords(records) {
  const stored = roleRecordsFrom(records);
  const starting = STARTING_ROLES.map((role) => roleRecord(stored, role.id));
  const custom = stored
    .filter((role) => !STARTING_ROLE_IDS.includes(role.id))
    .sort(
      (a, b) =>
        String(a.created_at ?? "").localeCompare(String(b.created_at ?? "")) ||
        String(a.id).localeCompare(String(b.id)),
    );
  return [...starting, ...custom];
}

function roleNameTaken(roles, name, exceptId = null) {
  const normalized = String(name ?? "").trim().toLowerCase();
  const all = [
    ...STARTING_ROLES.map((role) => roleRecord(roles, role.id)),
    ...roles.filter((role) => !STARTING_ROLE_IDS.includes(role.id)),
  ];
  return all.some(
    (role) =>
      role &&
      role.id !== exceptId &&
      String(role.name ?? "").trim().toLowerCase() === normalized,
  );
}

function expectedVersion(event) {
  const raw =
    event?.target_version !== undefined && event?.target_version !== null
      ? event.target_version
      : event?.role_version;
  if (raw === undefined || raw === null || raw === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

function versionMatches(record, event) {
  const expected = expectedVersion(event);
  return expected !== null && expected === Number(record?.version ?? 0);
}

function permissionResult(event, preserve = []) {
  const validated = validateRolePermissions(event?.permissions, { preserve });
  if (validated.ok) return validated;
  const extra = {};
  if (validated.permission !== undefined) extra.permission = validated.permission;
  if (validated.need !== undefined) extra.need = validated.need;
  if (validated.missing !== undefined) extra.missing = validated.missing;
  return { ok: false, error: validated.error, extra };
}

function diffText(added, removed) {
  return `added: ${added.join(", ") || "none"}; removed: ${removed.join(", ") || "none"}`;
}

function mergeFound(changes, keys, found) {
  for (const [key, value] of Object.entries(found?.changes ?? {})) {
    changes[key] = value;
    if (!keys.includes(key)) keys.push(key);
  }
  for (const key of found?.keys ?? []) {
    if (!keys.includes(key)) keys.push(key);
  }
}

function mergedState(state, changes) {
  return { ...state, ...changes };
}

function pushAccessCommand(changedIds, version) {
  return {
    kind: "command",
    command: "pushAccess",
    params: {
      type: "pushAccess",
      version: version ?? null,
      changed: [...changedIds],
      sessions: [],
    },
  };
}

// Withdraw unaccepted offers from staff who lost the right to take them.
// Connected calls belong to the person until they finish and wrap up, so this
// never touches a call they already answered or started.
export function applyOfferDrop(state, { staffId, now, stopCalls = true, stopCallbacks = true } = {}) {
  const engine = engineFromCallRecords(state);
  const before = captureEngineRecords(engine);
  const outbox = [];
  const stoppedCallIds = [];
  const stoppedCallbackIds = [];
  const stamp = isoAt(now);

  if (stopCalls) {
    for (const rawCall of engine.snapshot({ view: false }).calls) {
      if (!rawCall || typeof rawCall !== "object") continue;
      const offered = rawCall.offered_agent_id === staffId || rawCall.agent_id === staffId;
      if (!offered) continue;
      const unaccepted = rawCall.state === "queued" || rawCall.state === "agent_ringing";
      if (!unaccepted) continue;
      const result = removeStaffFromCall(rawCall, {
        staffId,
        now,
        reason: "role_changed",
      });
      if (!result.ok) continue;
      engine.replaceRecords({ calls: [result.call] });
      const ctx = { engine, callId: result.call.id, now, events: [], notices: [] };
      outbox.push(...runTransferCommands(ctx, result.commands ?? []).map(toCommandSpec));
      stoppedCallIds.push(result.call.id);
    }
  }

  if (stopCallbacks) {
    for (const rawCallback of engine.snapshot({ view: false }).callbacks) {
      if (!rawCallback || rawCallback.offered_agent_id !== staffId) continue;
      if (rawCallback.status !== "pending") continue;
      const callback = clone(rawCallback);
      callback.offered_agent_id = null;
      callback.offer_expires_at = null;
      callback.updated_at = stamp;
      engine.replaceRecords({ callbacks: [callback] });
      stoppedCallbackIds.push(callback.id);
    }
  }

  if (stopCalls) {
    const agent = engine.getAgent(staffId);
    if (agent && typeof agent === "object") {
      const calls = engine.snapshot({ view: false }).calls ?? [];
      const busyWithCall = calls.some(
        (call) =>
          call &&
          call.agent_id === staffId &&
          (!["ended", "transferred"].includes(call.state) ||
            ((call.state === "ended" || call.state === "transferred") &&
              !call.disposition &&
              (call.state === "transferred" || Boolean(call.connected_at)))),
      );
      const next = clone(agent);
      if (busyWithCall) {
        // Finish the call and its wrap-up, then land Offline instead of Available.
        next.status = "Busy";
        next.pending_status = "Offline";
      } else {
        next.status = "Offline";
        next.pending_status = null;
      }
      if (next.status !== agent.status || next.pending_status !== agent.pending_status) {
        next.updated_at = stamp;
        engine.replaceRecords({ agents: [next] });
      }
    }
  }

  const after = captureEngineRecords(engine);
  const changes = {};
  const keys = [];
  for (const key of Object.keys(after)) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    changes[key] = clone(after[key]);
    keys.push(key);
  }
  return { changes, keys, commands: outbox, stoppedCallIds, stoppedCallbackIds };
}

function applyRoleEffects(state, changes, keys, commands, { roleId, oldPermissions, newPermissions, now }) {
  const affected = peopleFrom(state).filter(
    (person) => person.active && person.role === roleId,
  );
  const droppedSupervisionIds = [];
  const stoppedOfferIds = [];
  const afterRights = {
    listen: hasPermission(newPermissions, "call:listen"),
    coach: hasPermission(newPermissions, "call:coach"),
    join: hasPermission(newPermissions, "call:join"),
  };
  for (const person of affected) {
    const staffId = person.staff_id;
    if (!staffId) continue;
    const lostSupervision =
      lostSupervisionActions(oldPermissions, newPermissions).length > 0;
    if (lostSupervision) {
      const found = applySupervisionDrop(mergedState(state, changes), {
        staffId,
        now,
        rights: afterRights,
      });
      mergeFound(changes, keys, found);
      commands.push(...found.commands);
      droppedSupervisionIds.push(staffId);
    }
    const lostOwn =
      hasPermission(oldPermissions, "call:own") && !hasPermission(newPermissions, "call:own");
    const lostCallbacks =
      hasPermission(oldPermissions, "callbacks:work") &&
      !hasPermission(newPermissions, "callbacks:work");
    if (lostOwn || lostCallbacks) {
      const found = applyOfferDrop(mergedState(state, changes), {
        staffId,
        now,
        stopCalls: lostOwn,
        stopCallbacks: true,
      });
      mergeFound(changes, keys, found);
      commands.push(...found.commands);
      stoppedOfferIds.push(...found.stoppedCallIds, ...found.stoppedCallbackIds);
    }
  }
  if (affected.length > 0) {
    commands.push(
      pushAccessCommand(
        affected.map((person) => person.id),
        null,
      ),
    );
  }
  return {
    affectedPeople: affected.map((person) => person.id),
    droppedSupervisionIds,
    stoppedOfferIds,
  };
}

function createRolePlan(state, event, now) {
  const actor = actorFor(state, event.session_id);
  const roles = roleRecordsFrom(state);
  const checkedName = validateRoleName(event?.name);
  if (!checkedName.ok) return refusal(checkedName.error);
  const name = checkedName.name;
  if (roleNameTaken(roles, name)) return refusal("name_taken");
  const id = typeof event?.role_id === "string" ? event.role_id.trim() : "";
  if (!ROLE_ID_PATTERN.test(id)) return refusal("invalid_id");
  if (roleRecord(roles, id) || STARTING_ROLE_IDS.includes(id)) return refusal("id_taken");
  const validated = permissionResult(event, []);
  if (!validated.ok) return refusal(validated.error, validated.extra);

  const stamp = isoAt(now);
  const record = {
    id,
    name,
    permissions: validated.permissions,
    built_in: false,
    version: 1,
    created_at: stamp,
    updated_at: stamp,
  };
  const changes = {};
  const keys = [];
  const key = `${ROLE_PREFIX}${id}`;
  changes[key] = record;
  keys.push(key);
  appendAudit(
    state,
    changes,
    keys,
    actor,
    "role.created",
    id,
    `Created role ${roleNameToken(name)} with ${validated.permissions.length} permissions`,
    now,
  );
  return {
    changes,
    keys,
    commands: [],
    result: {
      ok: true,
      role: clone(record),
      roles: listRoleRecords(mergedState(state, changes)),
    },
  };
}

function changeRolePlan(state, event, now) {
  const actor = actorFor(state, event.session_id);
  const roles = roleRecordsFrom(state);
  const roleId = typeof event?.role_id === "string" ? event.role_id : "";
  const record = roleRecord(roles, roleId);
  if (!record) return refusal("not_found");
  if (roleId === "admin") return refusal("admin_locked");
  if (!versionMatches(record, event)) return refusal("changed");

  const builtIn = STARTING_ROLE_IDS.includes(roleId);
  const preserve = builtIn
    ? (record.permissions ?? []).filter((name) => NON_CHOICE_PERMISSIONS.has(name))
    : [];
  const validated = permissionResult(event, preserve);
  if (!validated.ok) return refusal(validated.error, validated.extra);

  let nextName = record.name;
  if (event?.name !== undefined) {
    const checkedName = validateRoleName(event.name);
    if (!checkedName.ok) return refusal(checkedName.error);
    nextName = checkedName.name;
  }
  if (!nextName) return refusal("name_required");
  if (roleNameTaken(roles, nextName, roleId)) return refusal("name_taken");

  const oldPermissions = Array.isArray(record.permissions) ? [...record.permissions] : [];
  const newPermissions = validated.permissions;
  const { added, removed } = permissionDiff(oldPermissions, newPermissions);
  const nextRecord = {
    id: roleId,
    name: nextName,
    permissions: newPermissions,
    built_in: builtIn,
    version: Number(record.version ?? 0) + 1,
    created_at: record.created_at ?? isoAt(now),
    updated_at: isoAt(now),
  };

  const changes = {};
  const keys = [];
  const key = `${ROLE_PREFIX}${roleId}`;
  changes[key] = clone(nextRecord);
  keys.push(key);

  const commands = [];
  const effects = applyRoleEffects(state, changes, keys, commands, {
    roleId,
    oldPermissions,
    newPermissions,
    now,
  });
  if (commands.length > 0) {
    const last = commands[commands.length - 1];
    if (last?.params?.type === "pushAccess") last.params.version = nextRecord.version;
  }
  const renameText =
    nextName !== record.name
      ? `renamed from ${roleNameToken(record.name)} to ${roleNameToken(nextName)}; `
      : "";
  appendAudit(
    state,
    changes,
    keys,
    actor,
    "role.changed",
    roleId,
    `Changed role ${roleNameToken(nextName)}: ${renameText}${diffText(added, removed)}`,
    now,
  );

  return {
    changes,
    keys,
    commands,
    result: {
      ok: true,
      role: clone(nextRecord),
      roles: listRoleRecords(mergedState(state, changes)),
      affected_people: effects.affectedPeople,
      dropped_supervision_ids: effects.droppedSupervisionIds,
      stopped_offer_ids: effects.stoppedOfferIds,
    },
  };
}

function putBackRolePlan(state, event, now) {
  const actor = actorFor(state, event.session_id);
  const roles = roleRecordsFrom(state);
  const roleId = typeof event?.role_id === "string" ? event.role_id : "";
  const record = roleRecord(roles, roleId);
  if (!record) return refusal("not_found");
  if (roleId === "admin") return refusal("admin_locked");
  if (!STARTING_ROLE_IDS.includes(roleId)) return refusal("not_built_in");
  if (!versionMatches(record, event)) return refusal("changed");

  const starting = STARTING_ROLES.find((role) => role.id === roleId);
  const oldPermissions = Array.isArray(record.permissions) ? [...record.permissions] : [];
  const newPermissions = [...starting.permissions];
  const { added, removed } = permissionDiff(oldPermissions, newPermissions);
  const nextRecord = {
    id: roleId,
    name: starting.name,
    permissions: newPermissions,
    built_in: true,
    version: Number(record.version ?? 0) + 1,
    created_at: record.created_at ?? isoAt(now),
    updated_at: isoAt(now),
  };
  const changes = {};
  const keys = [];
  const key = `${ROLE_PREFIX}${roleId}`;
  changes[key] = clone(nextRecord);
  keys.push(key);

  const commands = [];
  const effects = applyRoleEffects(state, changes, keys, commands, {
    roleId,
    oldPermissions,
    newPermissions,
    now,
  });
  if (commands.length > 0) {
    const last = commands[commands.length - 1];
    if (last?.params?.type === "pushAccess") last.params.version = nextRecord.version;
  }
  appendAudit(
    state,
    changes,
    keys,
    actor,
    "role.put_back",
    roleId,
    `Put back role ${roleNameToken(starting.name)} to the starting set: ${diffText(added, removed)}`,
    now,
  );
  return {
    changes,
    keys,
    commands,
    result: {
      ok: true,
      role: clone(nextRecord),
      roles: listRoleRecords(mergedState(state, changes)),
      affected_people: effects.affectedPeople,
      dropped_supervision_ids: effects.droppedSupervisionIds,
      stopped_offer_ids: effects.stoppedOfferIds,
    },
  };
}

function deleteRolePlan(state, event, now) {
  const actor = actorFor(state, event.session_id);
  const roles = roleRecordsFrom(state);
  const roleId = typeof event?.role_id === "string" ? event.role_id : "";
  const record = roleRecord(roles, roleId);
  if (!record) return refusal("not_found");
  if (roleId === "admin") return refusal("admin_locked");
  if (STARTING_ROLE_IDS.includes(roleId)) return refusal("built_in_not_deletable");
  if (!versionMatches(record, event)) return refusal("changed");

  const holders = peopleFrom(state).filter(
    (person) => person.active && person.role === roleId,
  );
  if (holders.length > 0) {
    const people = holders.map((person) => person.display_name || person.username || person.id);
    return refusal("role_in_use", { people });
  }
  const changes = {};
  const keys = [];
  const key = `${ROLE_PREFIX}${roleId}`;
  changes[key] = null;
  keys.push(key);
  appendAudit(
    state,
    changes,
    keys,
    actor,
    "role.deleted",
    roleId,
    `Deleted role ${roleNameToken(record.name)}`,
    now,
  );
  return {
    changes,
    keys,
    commands: [],
    result: {
      ok: true,
      deleted: roleId,
      roles: listRoleRecords(mergedState(state, changes)),
    },
  };
}

export function rolesPlans() {
  return {
    "access.createRole": createRolePlan,
    "access.changeRole": changeRolePlan,
    "access.putBackRole": putBackRolePlan,
    "access.deleteRole": deleteRolePlan,
  };
}

export const ROLE_ACCESS_RULES = Object.freeze({
  "access.createRole": { kind: "person", action: "roles:manage" },
  "access.changeRole": { kind: "person", action: "roles:manage", target: "role" },
  "access.putBackRole": { kind: "person", action: "roles:manage", target: "role" },
  "access.deleteRole": { kind: "person", action: "roles:manage", target: "role" },
});
